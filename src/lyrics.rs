use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::config::{AppPaths, Logger};
use crate::error::SpotCensorError;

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

/// Fetches, caches, and parses uncensored `.lrc` lyrics files.
pub struct LyricsProvider {
    paths: AppPaths,
    agent: ureq::Agent,
}

impl LyricsProvider {
    pub fn new(paths: AppPaths) -> Result<Self, SpotCensorError> {
        let agent = crate::db::build_http_agent(25)?;
        Ok(Self { paths, agent })
    }

    /// Loads cached `.lrc` from `%LOCALAPPDATA%\SpotCensor\Lyrics\sc_<ym_id>.lrc`,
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
        let final_path = self.paths.lyrics_dir.join(format!("sc_{safe_id}.lrc"));

        let raw_lrc = if let Ok(existing) = fs::read_to_string(&final_path) {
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

    fn download_and_cache(
        &self,
        url: &str,
        final_path: &Path,
        logger: &Logger,
    ) -> Result<String, SpotCensorError> {
        logger.info(&format!("Downloading lyrics from {url}"));
        let text = self
            .agent
            .get(url)
            .call()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?
            .into_string()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?;

        if text.trim().is_empty() {
            return Err(SpotCensorError::InvalidAudio(
                "downloaded lyrics file is empty".to_string(),
            ));
        }

        let file_name = final_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("lyrics.lrc");
        let tmp_path = self.paths.staging_dir.join(format!("{file_name}.tmp"));
        fs::write(&tmp_path, text.as_bytes())?;
        if let Err(err) = fs::rename(&tmp_path, final_path) {
            if final_path.exists() {
                let _ = fs::remove_file(final_path);
                fs::rename(&tmp_path, final_path)?;
            } else {
                return Err(SpotCensorError::Io(err));
            }
        }
        Ok(text)
    }

    /// Formats `ParsedLyrics` into Spotify's `color-lyrics/v2` response shape.
    pub fn to_spotify_color_lyrics(&self, parsed: &ParsedLyrics) -> serde_json::Value {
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
                "providerDisplayName": "SpotCensor (FkCensorData)",
                "language": "ru",
                "isRtlLanguage": false,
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
        let millis = match frac.len() {
            0 => 0,
            1 => frac.parse::<u64>().ok()? * 100,
            2 => frac.parse::<u64>().ok()? * 10,
            _ => frac[..3].parse::<u64>().ok()?,
        };
        (s, millis)
    } else {
        (sec_str.parse::<u64>().ok()?, 0)
    };

    Some((hours * 3600 + minutes * 60 + sec) * 1000 + ms)
}

/// Parses an LRC document into sorted timestamped `LyricLine`s and plain text.
pub fn parse_lrc(lrc: &str) -> (Vec<LyricLine>, String) {
    let mut lines = Vec::new();
    let mut fallback_plain = Vec::new();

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
                if inside.contains(':')
                    && inside
                        .split(':')
                        .next()
                        .is_some_and(|tag| tag.chars().all(|c| c.is_ascii_alphabetic()))
                {
                    is_meta_tag = true;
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
            lines.push(LyricLine {
                start_time_ms: ms,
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
        let color = provider.to_spotify_color_lyrics(&parsed);
        assert_eq!(color["lyrics"]["syncType"], "LINE_SYNCED");
        assert_eq!(color["lyrics"]["lines"][0]["startTimeMs"], "26050");
        assert_eq!(
            color["lyrics"]["lines"][0]["words"],
            "Всё, что мы любим — секс, наркотики"
        );
    }
}
