use std::collections::HashMap;

use chrono::Local;
use serde::{Deserialize, Serialize};

use crate::normalize::normalize_text;

pub const RECENT_URIS_CAP: usize = 250;
pub const DISLIKED_URIS_CAP: usize = 1000;

const VALID_CHARACTERS: &[&str] = &["mix", "familiar", "discovery"];
const VALID_LANGUAGES: &[&str] = &["all", "ru", "intl"];
const VALID_MOODS: &[&str] = &["balanced", "energetic", "calm", "sad", "cheerful"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ChannelArm {
    pub alpha: f64,
    pub beta: f64,
}

impl Default for ChannelArm {
    fn default() -> Self {
        Self {
            alpha: 2.0,
            beta: 2.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct WaveState {
    pub character: String,
    pub language: String,
    pub mood: String,
    pub disliked_uris: Vec<String>,
    pub disliked_artists: HashMap<String, i32>,
    pub liked_artists: HashMap<String, i32>,
    pub recent_uris: Vec<String>,
    pub channel_stats: HashMap<String, ChannelArm>,
    pub last_decay_day: Option<String>,
}

impl Default for WaveState {
    fn default() -> Self {
        Self {
            character: "mix".to_string(),
            language: "all".to_string(),
            mood: "balanced".to_string(),
            disliked_uris: Vec::new(),
            disliked_artists: HashMap::new(),
            liked_artists: HashMap::new(),
            recent_uris: Vec::new(),
            channel_stats: HashMap::new(),
            last_decay_day: None,
        }
    }
}

impl WaveState {
    /// Validate and update wave tuning options (`character`, `language`, `mood`).
    pub fn apply_settings(
        &mut self,
        character: Option<&str>,
        language: Option<&str>,
        mood: Option<&str>,
    ) -> Result<(), String> {
        if let Some(val) = character {
            if !VALID_CHARACTERS.contains(&val) {
                return Err(format!("Invalid wave character: {val}"));
            }
        }
        if let Some(val) = language {
            if !VALID_LANGUAGES.contains(&val) {
                return Err(format!("Invalid wave language: {val}"));
            }
        }
        if let Some(val) = mood {
            if !VALID_MOODS.contains(&val) {
                return Err(format!("Invalid wave mood: {val}"));
            }
        }

        if let Some(val) = character {
            self.character = val.to_string();
        }
        if let Some(val) = language {
            self.language = val.to_string();
        }
        if let Some(val) = mood {
            self.mood = val.to_string();
        }
        Ok(())
    }

    /// Decay learned artist and bandit weights once per calendar day.
    pub fn apply_time_decay(&mut self) -> bool {
        let today = Local::now().format("%Y-%m-%d").to_string();
        self.apply_time_decay_for_day(&today)
    }

    fn apply_time_decay_for_day(&mut self, today: &str) -> bool {
        match self.last_decay_day.as_deref() {
            Some(prev) if prev == today => return false,
            Some(prev) => {
                let days = chrono::NaiveDate::parse_from_str(today, "%Y-%m-%d")
                    .ok()
                    .zip(chrono::NaiveDate::parse_from_str(prev, "%Y-%m-%d").ok())
                    .map_or(1, |(now, then)| {
                        (now - then).num_days().clamp(0, 365) as i32
                    });
                if days == 0 {
                    return false;
                }
                for _ in 0..days {
                    decay_artist_map(&mut self.liked_artists, 0.92);
                    decay_artist_map(&mut self.disliked_artists, 0.92);
                }
                let factor = 0.90_f64.powi(days);
                for arm in self.channel_stats.values_mut() {
                    arm.alpha = (2.0 + (arm.alpha - 2.0) * factor).clamp(1.0, 60.0);
                    arm.beta = (2.0 + (arm.beta - 2.0) * factor).clamp(1.0, 60.0);
                }
            }
            None => {}
        }
        self.last_decay_day = Some(today.to_string());
        true
    }

    /// Record explicit or implicit feedback (`like`, `replay`, `completed`, `played`, `skip`, `hard_skip`, `dislike`).
    pub fn record_feedback(
        &mut self,
        action: &str,
        track_uri: Option<&str>,
        artist: Option<&str>,
        channel: Option<&str>,
    ) -> Result<(), String> {
        let (artist_liked_delta, artist_disliked_delta, arm_alpha_delta, arm_beta_delta) =
            match action {
                "like" => (4, 0, 2.0, 0.0),
                "replay" => (3, 0, 1.5, 0.0),
                "completed" => (2, 0, 1.2, 0.0),
                "played" => (1, 0, 0.6, 0.0),
                "skip" => (0, 1, 0.0, 0.8),
                "hard_skip" => (0, 2, 0.0, 1.8),
                "dislike" => (0, 4, 0.0, 2.5),
                _ => return Err(format!("Invalid wave feedback action: {action}")),
            };

        self.apply_time_decay();

        let uri = track_uri.map(str::trim).filter(|s| !s.is_empty());
        let artist_key = artist
            .and_then(|s| s.split(',').next())
            .map(normalize_text)
            .filter(|s| !s.is_empty());
        let channel_key = channel
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);

        match action {
            "like" => {
                if let Some(u) = uri {
                    self.disliked_uris.retain(|item| item != u);
                    self.push_recent_uri(u);
                }
            }
            "dislike" => {
                if let Some(u) = uri {
                    if !self.disliked_uris.iter().any(|item| item == u) {
                        self.disliked_uris.push(u.to_string());
                        if self.disliked_uris.len() > DISLIKED_URIS_CAP {
                            let excess = self.disliked_uris.len() - DISLIKED_URIS_CAP;
                            self.disliked_uris.drain(..excess);
                        }
                    }
                    self.push_recent_uri(u);
                }
            }
            _ => {
                if let Some(u) = uri {
                    self.push_recent_uri(u);
                }
            }
        }

        if let Some(key) = artist_key {
            if artist_liked_delta > 0 {
                bump_weight(&mut self.liked_artists, &key, artist_liked_delta);
                if action == "like" {
                    reduce_weight(&mut self.disliked_artists, &key, 2);
                }
            }
            if artist_disliked_delta > 0 {
                bump_weight(&mut self.disliked_artists, &key, artist_disliked_delta);
                if action == "dislike" {
                    reduce_weight(&mut self.liked_artists, &key, 2);
                }
            }
        }

        if let Some(ch) = channel_key {
            let arm = self.channel_stats.entry(ch).or_default();
            arm.alpha = (arm.alpha + arm_alpha_delta).clamp(1.0, 60.0);
            arm.beta = (arm.beta + arm_beta_delta).clamp(1.0, 60.0);
        }

        Ok(())
    }

    /// Clear learned taste history while preserving user filter preferences.
    pub fn reset_history(&mut self) {
        self.disliked_uris.clear();
        self.disliked_artists.clear();
        self.liked_artists.clear();
        self.recent_uris.clear();
        self.channel_stats.clear();
        self.last_decay_day = None;
    }

    fn push_recent_uri(&mut self, uri: &str) {
        self.recent_uris.retain(|item| item != uri);
        self.recent_uris.push(uri.to_string());
        if self.recent_uris.len() > RECENT_URIS_CAP {
            let excess = self.recent_uris.len() - RECENT_URIS_CAP;
            self.recent_uris.drain(..excess);
        }
    }
}

fn decay_artist_map(map: &mut HashMap<String, i32>, factor: f64) {
    map.retain(|_, w| {
        let next = ((*w as f64) * factor).floor() as i32;
        if next <= 0 {
            false
        } else {
            *w = next;
            true
        }
    });
}

fn bump_weight(map: &mut HashMap<String, i32>, key: &str, delta: i32) {
    let entry = map.entry(key.to_string()).or_insert(0);
    *entry = (*entry + delta).clamp(0, 100);
}

fn reduce_weight(map: &mut HashMap<String, i32>, key: &str, delta: i32) {
    if let Some(entry) = map.get_mut(key) {
        let next = *entry - delta;
        if next <= 0 {
            map.remove(key);
        } else {
            *entry = next;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wave_state_validates_settings_and_defaults() {
        let mut state = WaveState::default();
        assert_eq!(state.character, "mix");
        assert_eq!(state.language, "all");
        assert_eq!(state.mood, "balanced");

        state
            .apply_settings(Some("discovery"), Some("ru"), Some("energetic"))
            .expect("valid settings must succeed");
        assert_eq!(state.character, "discovery");
        assert_eq!(state.language, "ru");
        assert_eq!(state.mood, "energetic");

        assert!(state.apply_settings(Some("invalid"), None, None).is_err());
        assert!(state.apply_settings(None, Some("fr"), None).is_err());
        assert!(state.apply_settings(None, None, Some("angry")).is_err());
        assert_eq!(state.character, "discovery");
    }

    #[test]
    fn wave_feedback_updates_taste_and_caps_recent() {
        let mut state = WaveState::default();

        state
            .record_feedback("dislike", Some("spotify:track:1"), Some("Artist One"), None)
            .expect("dislike must succeed");
        assert!(state.disliked_uris.contains(&"spotify:track:1".to_string()));
        assert_eq!(state.disliked_artists.get("artist one"), Some(&4));

        state
            .record_feedback("like", Some("spotify:track:1"), Some("Artist One"), None)
            .expect("like must succeed");
        assert!(!state.disliked_uris.contains(&"spotify:track:1".to_string()));
        assert_eq!(state.liked_artists.get("artist one"), Some(&4));

        for i in 0..(RECENT_URIS_CAP + 25) {
            let uri = format!("spotify:track:{i}");
            state
                .record_feedback("played", Some(&uri), Some("Artist Two"), None)
                .expect("played must succeed");
        }
        assert_eq!(state.recent_uris.len(), RECENT_URIS_CAP);
        assert_eq!(
            state.recent_uris.last().map(String::as_str),
            Some("spotify:track:274")
        );

        state.reset_history();
        assert!(state.disliked_uris.is_empty());
        assert!(state.disliked_artists.is_empty());
        assert!(state.liked_artists.is_empty());
        assert!(state.recent_uris.is_empty());
        assert!(state.channel_stats.is_empty());
        assert!(state.last_decay_day.is_none());
    }

    #[test]
    fn wave_feedback_updates_channel_bandit_arms_and_continuous_actions() {
        let mut state = WaveState::default();

        state
            .record_feedback(
                "completed",
                Some("spotify:track:a"),
                Some("Art A"),
                Some("related"),
            )
            .expect("completed must succeed");
        state
            .record_feedback(
                "replay",
                Some("spotify:track:a"),
                Some("Art A"),
                Some("related"),
            )
            .expect("replay must succeed");
        state
            .record_feedback(
                "hard_skip",
                Some("spotify:track:b"),
                Some("Art B"),
                Some("playlist"),
            )
            .expect("hard_skip must succeed");

        let rel = state.channel_stats.get("related").expect("related arm");
        assert!((rel.alpha - 4.7).abs() < 1e-6);
        assert!((rel.beta - 2.0).abs() < 1e-6);
        assert_eq!(state.liked_artists.get("art a"), Some(&5));

        let pl = state.channel_stats.get("playlist").expect("playlist arm");
        assert!((pl.alpha - 2.0).abs() < 1e-6);
        assert!((pl.beta - 3.8).abs() < 1e-6);
        assert_eq!(state.disliked_artists.get("art b"), Some(&2));
    }

    #[test]
    fn wave_time_decay_attenuates_old_weights_once_per_day() {
        let mut state = WaveState::default();
        state.liked_artists.insert("artist x".to_string(), 20);
        state.disliked_artists.insert("artist y".to_string(), 1);
        state.channel_stats.insert(
            "mix".to_string(),
            ChannelArm {
                alpha: 12.0,
                beta: 2.0,
            },
        );
        state.last_decay_day = Some("2026-12-12".to_string());

        assert!(state.apply_time_decay_for_day("2026-12-13"));
        assert_eq!(state.liked_artists.get("artist x"), Some(&18));
        assert!(!state.disliked_artists.contains_key("artist y"));
        let mix = state.channel_stats.get("mix").expect("mix arm");
        assert!((mix.alpha - 11.0).abs() < 1e-6);

        // Same day should not decay again.
        assert!(!state.apply_time_decay_for_day("2026-12-13"));
        assert_eq!(state.liked_artists.get("artist x"), Some(&18));
    }

    #[test]
    fn wave_feedback_uses_primary_artist_attenuates_opposite_and_validates_atomically() {
        let mut state = WaveState::default();
        assert!(state
            .apply_settings(Some("familiar"), None, Some("bad_mood"))
            .is_err());
        assert_eq!(state.character, "mix");

        assert!(state
            .record_feedback(
                "invalid_action",
                Some("spotify:track:1"),
                Some("Artist A"),
                None
            )
            .is_err());
        assert!(state.last_decay_day.is_none());

        state
            .record_feedback(
                "dislike",
                Some("spotify:track:1"),
                Some("Artist A, Artist B"),
                None,
            )
            .expect("dislike");
        assert_eq!(state.disliked_artists.get("artist a"), Some(&4));
        assert!(!state.disliked_artists.contains_key("artist a artist b"));

        state
            .record_feedback(
                "like",
                Some("spotify:track:1"),
                Some("Artist A, Artist C"),
                None,
            )
            .expect("like");
        assert_eq!(state.disliked_artists.get("artist a"), Some(&2));
        assert_eq!(state.liked_artists.get("artist a"), Some(&4));
    }
    #[test]
    fn calendar_decay_matches_daily_runs() {
        let mut a = WaveState::default();
        a.liked_artists.insert("x".into(), 100);
        a.apply_time_decay_for_day("2026-01-01");
        let mut b = a.clone();
        a.apply_time_decay_for_day("2026-01-04");
        for day in 2..=4 {
            b.apply_time_decay_for_day(&format!("2026-01-0{day}"));
        }
        assert_eq!(a.liked_artists, b.liked_artists);
    }
}
