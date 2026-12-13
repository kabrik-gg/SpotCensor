use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::normalize::normalize_text;

pub const RECENT_URIS_CAP: usize = 150;
pub const DISLIKED_URIS_CAP: usize = 1000;

const VALID_CHARACTERS: &[&str] = &["mix", "familiar", "discovery"];
const VALID_LANGUAGES: &[&str] = &["all", "ru", "intl"];
const VALID_MOODS: &[&str] = &["balanced", "energetic", "calm", "sad", "cheerful"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct WaveState {
    pub character: String,
    pub language: String,
    pub mood: String,
    pub disliked_uris: Vec<String>,
    pub disliked_artists: HashMap<String, i32>,
    pub liked_artists: HashMap<String, i32>,
    pub recent_uris: Vec<String>,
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
            self.character = val.to_string();
        }
        if let Some(val) = language {
            if !VALID_LANGUAGES.contains(&val) {
                return Err(format!("Invalid wave language: {val}"));
            }
            self.language = val.to_string();
        }
        if let Some(val) = mood {
            if !VALID_MOODS.contains(&val) {
                return Err(format!("Invalid wave mood: {val}"));
            }
            self.mood = val.to_string();
        }
        Ok(())
    }

    /// Record explicit or implicit feedback (`like`, `dislike`, `skip`, `played`) and update taste maps.
    pub fn record_feedback(
        &mut self,
        action: &str,
        track_uri: Option<&str>,
        artist: Option<&str>,
    ) -> Result<(), String> {
        let uri = track_uri.map(str::trim).filter(|s| !s.is_empty());
        let artist_key = artist
            .map(normalize_text)
            .filter(|s| !s.is_empty());

        match action {
            "like" => {
                if let Some(u) = uri {
                    self.disliked_uris.retain(|item| item != u);
                    self.push_recent_uri(u);
                }
                if let Some(key) = artist_key {
                    bump_weight(&mut self.liked_artists, &key, 3);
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
                if let Some(key) = artist_key {
                    bump_weight(&mut self.disliked_artists, &key, 3);
                }
            }
            "skip" => {
                if let Some(u) = uri {
                    self.push_recent_uri(u);
                }
                if let Some(key) = artist_key {
                    bump_weight(&mut self.disliked_artists, &key, 1);
                }
            }
            "played" => {
                if let Some(u) = uri {
                    self.push_recent_uri(u);
                }
                if let Some(key) = artist_key {
                    bump_weight(&mut self.liked_artists, &key, 1);
                }
            }
            _ => return Err(format!("Invalid wave feedback action: {action}")),
        }

        Ok(())
    }

    /// Clear learned taste history while preserving user filter preferences.
    pub fn reset_history(&mut self) {
        self.disliked_uris.clear();
        self.disliked_artists.clear();
        self.liked_artists.clear();
        self.recent_uris.clear();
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

fn bump_weight(map: &mut HashMap<String, i32>, key: &str, delta: i32) {
    let entry = map.entry(key.to_string()).or_insert(0);
    *entry = (*entry + delta).clamp(0, 100);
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
            .record_feedback("dislike", Some("spotify:track:1"), Some("Artist One"))
            .expect("dislike must succeed");
        assert!(state.disliked_uris.contains(&"spotify:track:1".to_string()));
        assert_eq!(state.disliked_artists.get("artist one"), Some(&3));

        state
            .record_feedback("like", Some("spotify:track:1"), Some("Artist One"))
            .expect("like must succeed");
        assert!(!state.disliked_uris.contains(&"spotify:track:1".to_string()));
        assert_eq!(state.liked_artists.get("artist one"), Some(&3));

        for i in 0..(RECENT_URIS_CAP + 25) {
            let uri = format!("spotify:track:{i}");
            state
                .record_feedback("played", Some(&uri), Some("Artist Two"))
                .expect("played must succeed");
        }
        assert_eq!(state.recent_uris.len(), RECENT_URIS_CAP);
        assert_eq!(
            state.recent_uris.last().map(String::as_str),
            Some("spotify:track:174")
        );

        state.reset_history();
        assert!(state.disliked_uris.is_empty());
        assert!(state.disliked_artists.is_empty());
        assert!(state.liked_artists.is_empty());
        assert!(state.recent_uris.is_empty());
    }
}
