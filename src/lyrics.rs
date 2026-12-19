use std::fmt::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::{AppPaths, Logger};
use crate::error::SpotCensorError;
use crate::normalize::normalize_text;

/// Single timestamped line parsed from an LRC file.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub start_time_ms: u64,
    pub words: String,
}

/// Parsed lyrics payload ready for Spotify color-lyrics and LRCLIB responses.
#[derive(Debug, Clone)]
pub struct ParsedLyrics {
    pub synced_lyrics: String,
    pub plain_lyrics: String,
    pub lines: Vec<LyricLine>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrclibRecord {
    #[serde(default)]
    track_name: String,
    #[serde(default)]
    artist_name: String,
    duration: Option<f64>,
    #[serde(default)]
    instrumental: bool,
    synced_lyrics: Option<String>,
    plain_lyrics: Option<String>,
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

fn non_empty_text(opt: Option<&str>) -> Option<&str> {
    opt.map(str::trim).filter(|s| !s.is_empty())
}

fn has_token_overlap(a: &str, b: &str) -> bool {
    let ta: Vec<&str> = a.split_whitespace().collect();
    let tb: Vec<&str> = b.split_whitespace().collect();
    if ta.is_empty() || tb.is_empty() {
        return false;
    }
    ta.windows(tb.len()).any(|w| w == tb.as_slice())
        || tb.windows(ta.len()).any(|w| w == ta.as_slice())
}

fn pick_best_lrclib_record<'a>(
    records: &'a [LrclibRecord],
    title: &str,
    artists: &[String],
    duration_ms: Option<u64>,
) -> Option<&'a LrclibRecord> {
    let norm_title = normalize_text(title);
    if norm_title.is_empty() {
        return None;
    }
    let norm_artists: Vec<String> = artists
        .iter()
        .map(|a| normalize_text(a))
        .filter(|a| !a.is_empty())
        .collect();

    let mut best: Option<(i64, &'a LrclibRecord)> = None;
    for rec in records {
        if rec.instrumental {
            continue;
        }
        let has_synced = non_empty_text(rec.synced_lyrics.as_deref()).is_some();
        let has_plain = non_empty_text(rec.plain_lyrics.as_deref()).is_some();
        if !has_synced && !has_plain {
            continue;
        }

        let req_tags = crate::normalize::extract_version_tags(title);
        let rec_tags = crate::normalize::extract_version_tags(&rec.track_name);
        if req_tags != rec_tags {
            continue;
        }

        let norm_rec_title = normalize_text(&rec.track_name);
        let title_score = if norm_rec_title == norm_title {
            300
        } else if norm_rec_title.chars().count() >= 3
            && norm_title.chars().count() >= 3
            && has_token_overlap(&norm_rec_title, &norm_title)
        {
            120
        } else {
            continue;
        };

        let norm_rec_artist = normalize_text(&rec.artist_name);
        let artist_matched = !norm_rec_artist.is_empty()
            && norm_artists
                .iter()
                .any(|a| norm_rec_artist == *a || has_token_overlap(&norm_rec_artist, a));
        if !norm_artists.is_empty() && !artist_matched {
            continue;
        }

        let mut score: i64 = title_score + if artist_matched { 250 } else { 0 };
        if has_synced {
            score += 100;
        }

        if let (Some(dur_ms), Some(rec_dur)) = (duration_ms, rec.duration) {
            let diff_sec = ((dur_ms as f64 / 1000.0) - rec_dur).abs();
            if diff_sec > 15.0 {
                continue;
            }
            score += (150.0 - diff_sec * 10.0) as i64;
        }

        if best.is_none_or(|(best_score, _)| score > best_score) {
            best = Some((score, rec));
        }
    }

    best.map(|(_, rec)| rec)
}

fn write_lrc_atomic(
    staging_dir: &Path,
    final_path: &Path,
    text: &str,
) -> Result<(), SpotCensorError> {
    crate::config::write_bytes_atomic(staging_dir, final_path, text.as_bytes())
}

/// Fetches, caches, and parses uncensored `.lrc` lyrics files.
pub struct LyricsProvider {
    paths: AppPaths,
    agent: ureq::Agent,
    refresh_after: std::sync::Mutex<Option<std::time::SystemTime>>,
}

impl LyricsProvider {
    pub fn new(paths: AppPaths) -> Result<Self, SpotCensorError> {
        let agent = crate::db::build_http_agent(25)?;
        Ok(Self {
            paths,
            agent,
            refresh_after: Default::default(),
        })
    }

    pub fn refresh(&self) {
        *self.refresh_after.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(std::time::SystemTime::now());
    }

    fn cached(&self, path: &Path) -> Option<String> {
        use std::io::Read;
        const MAX_LRC_BYTES: u64 = 512 * 1024;
        let file = crate::config::open_regular_file_under(&self.paths.lyrics_dir, path).ok()?;
        let modified = file.metadata().ok()?.modified().ok()?;
        if self
            .refresh_after
            .lock()
            .ok()?
            .is_some_and(|t| modified < t)
        {
            return None;
        }
        let mut out = String::new();
        file.take(MAX_LRC_BYTES).read_to_string(&mut out).ok()?;
        Some(out)
    }

    /// Loads cached `.lrc` from `%LOCALAPPDATA%\SpotCensor\Lyrics\sc_<ym_id>_<url_hash>.lrc`,
    /// or downloads and caches it from `url`.
    pub fn fetch_or_cached(
        &self,
        ym_id: &str,
        url: &str,
        logger: &Logger,
    ) -> Result<ParsedLyrics, SpotCensorError> {
        let safe_id: String = ym_id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        url.hash(&mut hash);
        let final_path = self
            .paths
            .lyrics_dir
            .join(format!("sc_{safe_id}_{:x}.lrc", hash.finish()));

        let raw_lrc = if let Some(existing) = self.cached(&final_path) {
            if !existing.trim().is_empty() {
                existing
            } else {
                self.download_and_cache(url, &final_path, logger)?
            }
        } else {
            self.download_and_cache(url, &final_path, logger)?
        };

        let cleaned = raw_lrc.trim_start_matches('\u{feff}').to_string();
        let (lines, plain_lyrics) = parse_lrc(&cleaned);
        Ok(ParsedLyrics {
            synced_lyrics: cleaned,
            plain_lyrics,
            lines,
        })
    }

    /// Queries `lrclib.net` (`/api/get` then `/api/search`) and caches the best `.lrc` on disk.
    pub fn fetch_from_lrclib(
        &self,
        cache_key: &str,
        title: &str,
        artists: &[String],
        album: Option<&str>,
        duration_ms: Option<u64>,
        logger: &Logger,
    ) -> Option<ParsedLyrics> {
        let primary_artist = artists
            .first()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())?;
        let trimmed_title = title.trim();
        if trimmed_title.is_empty() {
            return None;
        }

        let safe_key: String = cache_key
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let final_path = self.paths.lyrics_dir.join(format!("lrclib_{safe_key}.lrc"));

        if let Some(existing) = self.cached(&final_path) {
            if !existing.trim().is_empty() {
                let cleaned = existing.trim_start_matches('\u{feff}').to_string();
                let (lines, plain_lyrics) = parse_lrc(&cleaned);
                return Some(ParsedLyrics {
                    synced_lyrics: cleaned,
                    plain_lyrics,
                    lines,
                });
            }
        }

        let mut get_url = format!(
            "https://lrclib.net/api/get?track_name={}&artist_name={}",
            url_encode(trimmed_title),
            url_encode(primary_artist)
        );
        if let Some(alb) = album.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = write!(get_url, "&album_name={}", url_encode(alb));
        }
        if let Some(dur_ms) = duration_ms.filter(|&d| d > 0) {
            let _ = write!(get_url, "&duration={}", dur_ms.saturating_add(500) / 1000);
        }

        let mut chosen_text: Option<String> = None;
        if let Some(body) = self.fetch_lrclib_text(&get_url) {
            if let Ok(rec) = serde_json::from_str::<LrclibRecord>(&body) {
                if rec.instrumental {
                    return None;
                }
                chosen_text = non_empty_text(rec.synced_lyrics.as_deref())
                    .or_else(|| non_empty_text(rec.plain_lyrics.as_deref()))
                    .map(str::to_string);
            }
        }

        if chosen_text.is_none() {
            let search_url = format!(
                "https://lrclib.net/api/search?track_name={}&artist_name={}",
                url_encode(trimmed_title),
                url_encode(primary_artist)
            );
            let mut records: Vec<LrclibRecord> = self
                .fetch_lrclib_text(&search_url)
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_default();

            if records.is_empty() {
                let q = format!("{primary_artist} {trimmed_title}");
                let fallback_url = format!("https://lrclib.net/api/search?q={}", url_encode(&q));
                records = self
                    .fetch_lrclib_text(&fallback_url)
                    .and_then(|b| serde_json::from_str(&b).ok())
                    .unwrap_or_default();
            }

            if let Some(best) =
                pick_best_lrclib_record(&records, trimmed_title, artists, duration_ms)
            {
                chosen_text = non_empty_text(best.synced_lyrics.as_deref())
                    .or_else(|| non_empty_text(best.plain_lyrics.as_deref()))
                    .map(str::to_string);
            }
        }

        let text = chosen_text?;
        if let Err(err) = write_lrc_atomic(&self.paths.staging_dir, &final_path, &text) {
            logger.warn(crate::private_event!("Failed to cache LRCLIB lyrics: {err}"));
        }
        let cleaned = text.trim_start_matches('\u{feff}').to_string();
        let (lines, plain_lyrics) = parse_lrc(&cleaned);
        Some(ParsedLyrics {
            synced_lyrics: cleaned,
            plain_lyrics,
            lines,
        })
    }

    fn fetch_lrclib_text(&self, url: &str) -> Option<String> {
        let resp = crate::db::safe_get(
            &self.agent,
            url,
            &[(
                "x-user-agent",
                concat!("SpotCensor/", env!("CARGO_PKG_VERSION")),
            )],
        )
        .ok()?;
        if resp.status() != 200 {
            return None;
        }
        resp.into_string().ok()
    }

    fn download_and_cache(
        &self,
        url: &str,
        final_path: &Path,
        logger: &Logger,
    ) -> Result<String, SpotCensorError> {
        if !crate::db::is_safe_public_http_url(url) {
            return Err(SpotCensorError::Http(
                "blocked unsafe lyrics URL".to_string(),
            ));
        }
        logger.info(crate::private_event!(
            "Downloading lyrics from {}",
            crate::db::sanitize_url_for_log(url)
        ));
        let text = crate::db::safe_get(&self.agent, url, &[])?
            .into_string()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?;

        if text.trim().is_empty() {
            return Err(SpotCensorError::InvalidAudio(
                "downloaded lyrics file is empty".to_string(),
            ));
        }

        write_lrc_atomic(&self.paths.staging_dir, final_path, &text)?;
        Ok(text)
    }

    /// Formats `ParsedLyrics` into Spotify's `color-lyrics/v2` response shape with a custom provider label.
    pub fn to_spotify_color_lyrics_with_provider(
        &self,
        parsed: &ParsedLyrics,
        provider_name: &str,
    ) -> serde_json::Value {
        let sync_type = if parsed.lines.is_empty() {
            "UNSYNCED"
        } else {
            "LINE_SYNCED"
        };

        let lines_json: Vec<serde_json::Value> = if parsed.lines.is_empty() {
            parsed
                .plain_lyrics
                .lines()
                .map(|line| {
                    serde_json::json!({
                        "startTimeMs": "0",
                        "words": line,
                        "syllables": [],
                        "endTimeMs": "0"
                    })
                })
                .collect()
        } else {
            parsed
                .lines
                .iter()
                .map(|line| {
                    serde_json::json!({
                        "startTimeMs": line.start_time_ms.to_string(),
                        "words": line.words,
                        "syllables": [],
                        "endTimeMs": "0"
                    })
                })
                .collect()
        };

        serde_json::json!({
            "lyrics": {
                "syncType": sync_type,
                "lines": lines_json,
                "provider": "SpotCensor",
                "providerDisplayName": provider_name,
                "language": "und",
                "isRtlLanguage": parsed.plain_lyrics.chars().find(|c|c.is_alphabetic()).is_some_and(|c| matches!(c as u32,0x590..=0x8ff)),
                "isFullscreen": false
            },
            "colors": {
                "background": -13421773,
                "text": -1,
                "highlightText": -1
            },
            "hasVocalRemoval": false
        })
    }
}

fn parse_timestamp_ms(stamp: &str) -> Option<u64> {
    let parts: Vec<&str> = stamp.trim().split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }

    // Handle `[mm:ss:cc]` colon-separated centiseconds before `[hh:mm:ss]`.
    if parts.len() == 3
        && !parts[2].contains('.')
        && parts[2].len() == 2
        && parts[2].bytes().all(|b| b.is_ascii_digit())
    {
        let minutes = parts[0].parse::<u64>().ok()?;
        let sec = parts[1].parse::<u64>().ok()?;
        let ms = parts[2].parse::<u64>().ok()?.checked_mul(10)?;
        return minutes
            .checked_mul(60)?
            .checked_add(sec)?
            .checked_mul(1000)?
            .checked_add(ms);
    }

    let (hours, minutes, sec_str) = if parts.len() == 3 {
        (
            parts[0].parse::<u64>().ok()?,
            parts[1].parse::<u64>().ok()?,
            parts[2],
        )
    } else {
        (0u64, parts[0].parse::<u64>().ok()?, parts[1])
    };

    let (sec, ms) = if let Some((s_part, frac_part)) = sec_str.split_once(['.', ':']) {
        let s = s_part.parse::<u64>().ok()?;
        let frac = frac_part.trim();
        if !frac.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let millis = match frac.len() {
            0 => 0,
            1 => frac.parse::<u64>().ok()?.checked_mul(100)?,
            2 => frac.parse::<u64>().ok()?.checked_mul(10)?,
            _ => frac[..3].parse::<u64>().ok()?,
        };
        (s, millis)
    } else {
        (sec_str.parse::<u64>().ok()?, 0)
    };

    hours
        .checked_mul(3600)?
        .checked_add(minutes.checked_mul(60)?)?
        .checked_add(sec)?
        .checked_mul(1000)?
        .checked_add(ms)
}

/// Parses an LRC document into sorted timestamped `LyricLine`s and plain text.
pub fn parse_lrc(lrc: &str) -> (Vec<LyricLine>, String) {
    let mut lines = Vec::new();
    let mut fallback_plain = Vec::new();
    let mut offset_ms: i64 = 0;

    for raw in lrc.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Parse zero or more `[mm:ss.xx]` prefixes on this line.
        let mut rest = trimmed;
        let mut stamps = Vec::new();
        let mut is_meta_tag = false;

        while rest.starts_with('[') {
            let Some(close_idx) = rest.find(']') else {
                break;
            };
            let inside = &rest[1..close_idx];
            if let Some(ms) = parse_timestamp_ms(inside) {
                stamps.push(ms);
                rest = rest[close_idx + 1..].trim_start();
            } else {
                if let Some((tag, val)) = inside.split_once(':') {
                    if tag.trim().eq_ignore_ascii_case("offset") {
                        if let Ok(parsed_off) = val.trim().parse::<i64>() {
                            offset_ms = parsed_off;
                        }
                        is_meta_tag = true;
                    } else if tag.chars().all(|c| c.is_ascii_alphabetic()) {
                        is_meta_tag = true;
                    }
                }
                break;
            }
        }

        if is_meta_tag && stamps.is_empty() {
            continue;
        }

        let text = rest.trim();
        if stamps.is_empty() {
            fallback_plain.push(text.to_string());
            continue;
        }

        let words = if text.is_empty() { "♪" } else { text };
        for ms in stamps {
            let shifted = (i64::try_from(ms).unwrap_or(i64::MAX))
                .saturating_sub(offset_ms)
                .max(0) as u64;
            lines.push(LyricLine {
                start_time_ms: shifted,
                words: words.to_string(),
            });
        }
    }

    lines.sort_by_key(|l| l.start_time_ms);

    let plain = if lines.is_empty() {
        fallback_plain.join("\n")
    } else {
        lines
            .iter()
            .map(|l| l.words.as_str())
            .filter(|w| !w.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    };

    (lines, plain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn parses_cyrillic_lrc_and_builds_color_lyrics() {
        let lrc = "\u{feff}[ar:Jah Khalib]\n[00:26.05] Всё, что мы любим — секс, наркотики\n[00:28.96] Секс, наркотики, секс, наркотики\n";
        let (lines, plain) = parse_lrc(lrc);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].start_time_ms, 26_050);
        assert_eq!(lines[0].words, "Всё, что мы любим — секс, наркотики");
        assert!(plain.contains("секс, наркотики"));

        let paths = AppPaths::from_base_dir(
            std::env::temp_dir().join(format!("spotcensor_lrc_test_{}", std::process::id())),
        )
        .expect("temp paths");
        let provider = LyricsProvider::new(paths).expect("lyrics provider");
        let parsed = ParsedLyrics {
            synced_lyrics: lrc.to_string(),
            plain_lyrics: plain,
            lines,
        };
        let color =
            provider.to_spotify_color_lyrics_with_provider(&parsed, "SpotCensor (FkCensorData)");
        assert_eq!(color["lyrics"]["syncType"], "LINE_SYNCED");
        assert_eq!(color["lyrics"]["lines"][0]["startTimeMs"], "26050");
        assert_eq!(
            color["lyrics"]["lines"][0]["words"],
            "Всё, что мы любим — секс, наркотики"
        );
    }

    #[test]
    fn url_encodes_cyrillic_and_spaces_for_lrclib() {
        assert_eq!(url_encode("Trap Luv"), "Trap%20Luv");
        assert_eq!(
            url_encode("Безумие"),
            "%D0%91%D0%B5%D0%B7%D1%83%D0%BC%D0%B8%D0%B5"
        );
    }

    #[test]
    fn picks_synced_closest_duration_lrclib_record() {
        let records = vec![
            LrclibRecord {
                track_name: "Trap Luv".to_string(),
                artist_name: "Big Baby Tape".to_string(),
                duration: Some(135.0),
                instrumental: false,
                synced_lyrics: None,
                plain_lyrics: Some("plain only".to_string()),
            },
            LrclibRecord {
                track_name: "Trap Luv".to_string(),
                artist_name: "Big Baby Tape".to_string(),
                duration: Some(136.0),
                instrumental: false,
                synced_lyrics: Some("[00:10.00] synced line".to_string()),
                plain_lyrics: Some("synced line".to_string()),
            },
            LrclibRecord {
                track_name: "Trap Luv (Live)".to_string(),
                artist_name: "Big Baby Tape".to_string(),
                duration: Some(200.0),
                instrumental: false,
                synced_lyrics: Some("[00:10.00] live".to_string()),
                plain_lyrics: None,
            },
        ];

        let picked = pick_best_lrclib_record(
            &records,
            "Trap Luv",
            &["Big Baby Tape".to_string()],
            Some(135_000),
        )
        .expect("picked record");
        assert_eq!(
            picked.synced_lyrics.as_deref(),
            Some("[00:10.00] synced line")
        );
    }

    #[test]
    fn parse_timestamp_ms_rejects_non_ascii_and_overflow() {
        assert_eq!(parse_timestamp_ms("00:12.текст"), None);
        assert_eq!(parse_timestamp_ms("99999999999999999:00.00"), None);
        assert_eq!(parse_timestamp_ms("01:02.34"), Some(62_340));
        assert_eq!(parse_timestamp_ms("01:23:45"), Some(83_450));
    }

    #[test]
    fn pick_best_lrclib_prefers_exact_plain_over_unrelated_synced_and_applies_offset() {
        let records = vec![
            LrclibRecord {
                track_name: "Wrong Song".to_string(),
                artist_name: "Other Artist".to_string(),
                duration: Some(135.0),
                instrumental: false,
                synced_lyrics: Some("[00:10.00] wrong".to_string()),
                plain_lyrics: None,
            },
            LrclibRecord {
                track_name: "Trap Luv".to_string(),
                artist_name: "Big Baby Tape".to_string(),
                duration: Some(135.0),
                instrumental: false,
                synced_lyrics: None,
                plain_lyrics: Some("exact plain".to_string()),
            },
        ];
        let picked = pick_best_lrclib_record(
            &records,
            "Trap Luv",
            &["Big Baby Tape".to_string()],
            Some(135_000),
        )
        .expect("exact plain match picked");
        assert_eq!(picked.plain_lyrics.as_deref(), Some("exact plain"));

        let (lines, _) = parse_lrc("[offset:+500]\n[00:10.00] line");
        assert_eq!(lines[0].start_time_ms, 9_500);
    }

    #[test]
    fn unknown_language_rtl_and_forced_refresh() {
        let dir = std::env::temp_dir().join(format!("sc-rtl-{}", std::process::id()));
        let paths = AppPaths::from_base_dir(dir.clone()).unwrap();
        let path = paths.lyrics_dir.join("sample.lrc");
        let p = LyricsProvider::new(paths).unwrap();
        let sample = ParsedLyrics {
            plain_lyrics: "123 مرحبا".into(),
            synced_lyrics: String::new(),
            lines: Vec::new(),
        };
        let value = p.to_spotify_color_lyrics_with_provider(&sample, "test");
        assert_eq!(value["lyrics"]["language"], "und");
        assert_eq!(value["lyrics"]["isRtlLanguage"], true);
        fs::write(&path, "old").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60))
            .unwrap();
        assert!(p.cached(&path).is_some());
        p.refresh();
        assert!(p.cached(&path).is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pick_best_lrclib_rejects_mismatched_version_tags() {
        let records = vec![
            LrclibRecord {
                track_name: "Track (Live)".to_string(),
                artist_name: "Artist".to_string(),
                duration: Some(180.0),
                instrumental: false,
                synced_lyrics: Some("[00:05.00] live".to_string()),
                plain_lyrics: None,
            },
            LrclibRecord {
                track_name: "Track (Remix)".to_string(),
                artist_name: "Artist".to_string(),
                duration: Some(181.0),
                instrumental: false,
                synced_lyrics: Some("[00:05.00] remix".to_string()),
                plain_lyrics: None,
            },
        ];
        assert!(pick_best_lrclib_record(
            &records,
            "Track",
            &["Artist".to_string()],
            Some(180_000),
        )
        .is_none());

        let live = pick_best_lrclib_record(
            &records,
            "Track (Live)",
            &["Artist".to_string()],
            Some(180_000),
        )
        .expect("live version matches");
        assert_eq!(live.track_name, "Track (Live)");
    }
}
