use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

/// Known version qualifiers that must match between Spotify and DB tracks.
const VERSION_TAGS: &[&str] = &[
    "radio edit",
    "club mix",
    "sped up",
    "slowed",
    "reverb",
    "remix",
    "acoustic",
    "live",
    "instrumental",
    "nightcore",
    "chopped",
    "demo",
    "extended",
    "karaoke",
    "mashup",
    "cover",
    "vip",
    "orchestral",
];

/// Resolved replacement track metadata stored in `TrackIndex`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackEntry {
    pub ym_id: String,
    pub audio_url: String,
    #[serde(default)]
    pub fallback_urls: Vec<String>,
    pub version: Option<String>,
    pub title: String,
    pub artists: Vec<String>,
    pub album: Option<String>,
    #[serde(default)]
    pub lyrics_url: Option<String>,
    pub duration_ms: Option<u64>,
}

/// Strips SpotCensor's trailing `(*)` marker from a track title.
pub fn strip_spotcensor_suffix(s: &str) -> &str {
    let trimmed = s.trim();
    trimmed
        .strip_suffix("(*)")
        .map(str::trim_end)
        .unwrap_or(trimmed)
}

/// Normalizes text for resilient cross-platform matching:
/// lowercases, maps `ё` -> `е`, strips apostrophes, replaces punctuation/dashes with spaces,
/// and collapses whitespace.
pub fn normalize_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = true;

    for ch in s.chars().flat_map(|c| c.to_lowercase()) {
        let mapped = match ch {
            'ё' => 'е',
            '\'' | '’' | '`' | 'ʼ' => continue,
            c if c.is_alphanumeric() => c,
            _ => ' ',
        };

        if mapped == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(mapped);
            prev_space = false;
        }
    }

    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn canonicalize_version_words(norm: &str) -> String {
    if norm.is_empty() {
        return String::new();
    }
    let replaced = format!(" {norm} ").replace(" speed up ", " sped up ");
    replaced.trim().to_string()
}

/// Extracts version qualifier tags present as whole words/phrases in `s`.
pub fn extract_version_tags(s: &str) -> Vec<&'static str> {
    let norm = normalize_text(s);
    if norm.is_empty() {
        return Vec::new();
    }
    let padded = format!(" {} ", canonicalize_version_words(&norm));
    let mut tags = Vec::new();
    for &tag in VERSION_TAGS {
        let needle = format!(" {tag} ");
        if padded.contains(&needle) {
            tags.push(tag);
        }
    }
    tags
}

fn is_noise_segment(seg_lower: &str) -> bool {
    seg_lower.starts_with("feat")
        || seg_lower.starts_with("ft.")
        || seg_lower.starts_with("ft ")
        || seg_lower.starts_with("with ")
        || seg_lower.starts_with("prod")
        || matches!(
            seg_lower,
            "explicit"
                | "clean"
                | "clean version"
                | "censored"
                | "censored version"
                | "edited"
                | "16+"
                | "18+"
                | "приличная версия"
                | "цензурная версия"
                | "bonus"
                | "bonus track"
                | "original"
                | "original mix"
        )
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || n.len() > h.len() {
        return None;
    }
    h.windows(n.len()).position(|w| w.eq_ignore_ascii_case(n))
}

/// Strips `(feat. ...)`, `(ft. ...)`, `(with ...)`, `(prod. ...)`, noise parentheticals,
/// `; feat. ...` segments inside parentheses, and trailing ` feat. ...` / ` ft. ...` suffixes.
pub fn strip_feat_and_parens(s: &str) -> String {
    let s = strip_spotcensor_suffix(s);
    let mut result = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if ch == '(' || ch == '[' {
            let close = if ch == '(' { ')' } else { ']' };
            if let Some(end_rel) = chars[i + 1..].iter().position(|&c| c == close) {
                let inner: String = chars[i + 1..i + 1 + end_rel].iter().collect();
                let kept: Vec<&str> = inner
                    .split(';')
                    .map(str::trim)
                    .filter(|seg| !seg.is_empty() && !is_noise_segment(&seg.to_lowercase()))
                    .collect();
                if kept.is_empty() {
                    i += end_rel + 2;
                    continue;
                }
                result.push(ch);
                result.push_str(&kept.join("; "));
                result.push(close);
                i += end_rel + 2;
                continue;
            }
        }
        result.push(ch);
        i += 1;
    }

    let earliest = [" feat. ", " feat ", " ft. ", " ft ", " featuring "]
        .iter()
        .filter_map(|marker| find_ascii_case_insensitive(&result, marker))
        .min();
    if let Some(idx) = earliest {
        result.truncate(idx);
    }

    result.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Splits combined artist strings and returns deduplicated normalized artist names.
pub fn split_artists(artists: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for raw in artists {
        let replaced = raw
            .replace(" feat. ", "\n")
            .replace(" Feat. ", "\n")
            .replace(" FEAT. ", "\n")
            .replace(" ft. ", "\n")
            .replace(" Ft. ", "\n")
            .replace(" FT. ", "\n")
            .replace(" featuring ", "\n")
            .replace(" × ", "\n")
            .replace(" x ", "\n")
            .replace(" X ", "\n");

        for part in replaced.split([',', '&', ';', '\n']) {
            let norm = normalize_text(part);
            if !norm.is_empty() && seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }

    out
}

/// Basic Russian-to-Latin transliteration for fallback artist comparison.
pub fn transliterate_cyrillic(s: &str) -> String {
    let norm = normalize_text(s);
    let mut out = String::with_capacity(norm.len() * 2);
    for ch in norm.chars() {
        match ch {
            'а' => out.push('a'),
            'б' => out.push('b'),
            'в' => out.push('v'),
            'г' => out.push('g'),
            'д' => out.push('d'),
            'е' | 'ё' | 'э' => out.push('e'),
            'ж' => out.push_str("zh"),
            'з' => out.push('z'),
            'и' => out.push('i'),
            'й' => out.push('y'),
            'к' => out.push('k'),
            'л' => out.push('l'),
            'м' => out.push('m'),
            'н' => out.push('n'),
            'о' => out.push('o'),
            'п' => out.push('p'),
            'р' => out.push('r'),
            'с' => out.push('s'),
            'т' => out.push('t'),
            'у' => out.push('u'),
            'ф' => out.push('f'),
            'х' => out.push_str("kh"),
            'ц' => out.push_str("ts"),
            'ч' => out.push_str("ch"),
            'ш' => out.push_str("sh"),
            'щ' => out.push_str("shch"),
            'ъ' | 'ь' => {}
            'ы' => out.push('y'),
            'ю' => out.push_str("yu"),
            'я' => out.push_str("ya"),
            other => out.push(other),
        }
    }
    out
}

fn has_token_sequence(haystack: &str, needle: &str) -> bool {
    let h: Vec<&str> = haystack.split_whitespace().collect();
    let n: Vec<&str> = needle.split_whitespace().collect();
    if n.is_empty() || n.len() > h.len() {
        return false;
    }
    h.windows(n.len()).any(|w| w == n.as_slice())
}

fn artists_match(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return true;
    }
    if a.chars().count() >= 4
        && b.chars().count() >= 4
        && (has_token_sequence(a, b) || has_token_sequence(b, a))
    {
        return true;
    }
    let ta = transliterate_cyrillic(a);
    let tb = transliterate_cyrillic(b);
    !ta.is_empty() && ta == tb
}

struct IndexedEntry {
    entry: TrackEntry,
    norm_full_title: String,
    norm_base_title: String,
    version_tags: Vec<&'static str>,
    norm_artists: Vec<String>,
    norm_album: Option<String>,
}

/// In-memory lookup index over resolved replacement tracks.
#[derive(Default)]
pub struct TrackIndex {
    entries: Vec<IndexedEntry>,
    by_title: HashMap<String, Vec<usize>>,
}

impl TrackIndex {
    /// Builds an indexed collection from resolved `TrackEntry` items.
    pub fn build(entries: Vec<TrackEntry>) -> Self {
        let mut indexed = Vec::with_capacity(entries.len());
        let mut by_title: HashMap<String, Vec<usize>> = HashMap::new();

        for entry in entries {
            let norm_full = normalize_text(&entry.title);
            let base = strip_feat_and_parens(&entry.title);
            let norm_base = canonicalize_version_words(&normalize_text(&base));
            if norm_full.is_empty() && norm_base.is_empty() {
                continue;
            }

            let version_tags = extract_version_tags(&entry.title);
            let norm_artists = split_artists(&entry.artists);
            let norm_album = entry
                .album
                .as_deref()
                .map(normalize_text)
                .filter(|s| !s.is_empty());

            let idx = indexed.len();
            indexed.push(IndexedEntry {
                entry,
                norm_full_title: norm_full.clone(),
                norm_base_title: norm_base.clone(),
                version_tags,
                norm_artists,
                norm_album,
            });

            if !norm_base.is_empty() {
                by_title.entry(norm_base.clone()).or_default().push(idx);
            }
            if !norm_full.is_empty() && norm_full != norm_base {
                by_title.entry(norm_full).or_default().push(idx);
            }
        }

        Self {
            entries: indexed,
            by_title,
        }
    }

    /// Finds the highest-scoring replacement entry for a Spotify track.
    pub fn match_spotify(
        &self,
        title: &str,
        artists: &[String],
        album: Option<&str>,
        duration_ms: Option<u64>,
    ) -> Option<&TrackEntry> {
        let sp_clean = strip_spotcensor_suffix(title);
        let sp_full = normalize_text(sp_clean);
        let sp_base = canonicalize_version_words(&normalize_text(&strip_feat_and_parens(sp_clean)));
        let sp_tags = extract_version_tags(sp_clean);
        let sp_artists = split_artists(artists);
        if sp_artists.is_empty() {
            return None;
        }
        let sp_album = album.map(normalize_text).filter(|s| !s.is_empty());

        let mut candidate_indices: Vec<usize> = Vec::new();
        if let Some(bucket) = self.by_title.get(&sp_base) {
            candidate_indices.extend_from_slice(bucket);
        }
        if sp_full != sp_base {
            if let Some(bucket) = self.by_title.get(&sp_full) {
                for &idx in bucket {
                    if !candidate_indices.contains(&idx) {
                        candidate_indices.push(idx);
                    }
                }
            }
        }

        let mut best: Option<(i64, usize)> = None;
        for idx in candidate_indices {
            let cand = &self.entries[idx];

            // Reject conflicting version qualifiers (e.g. remix vs original).
            if cand.version_tags != sp_tags {
                continue;
            }

            let mut matched_artists = 0i64;
            let mut primary_match = false;
            for (i, sp_a) in sp_artists.iter().enumerate() {
                if cand.norm_artists.iter().any(|ca| artists_match(sp_a, ca)) {
                    matched_artists += 1;
                    if i == 0 && cand.norm_artists.first().is_some_and(|ca| artists_match(sp_a, ca)) {
                        primary_match = true;
                    }
                }
            }
            if matched_artists == 0 {
                continue;
            }

            let mut score: i64 = 0;
            if cand.norm_full_title == sp_full {
                score += 100;
            } else if cand.norm_base_title == sp_base {
                score += 85;
            }

            if primary_match {
                score += 50;
            }
            score += matched_artists * 20;

            if let (Some(a), Some(b)) = (&sp_album, &cand.norm_album) {
                if a == b {
                    score += 30;
                }
            }

            if let (Some(sp_d), Some(cand_d)) = (duration_ms.filter(|&d| d > 0), cand.entry.duration_ms.filter(|&d| d > 0)) {
                let diff = sp_d.abs_diff(cand_d);
                let max_diff = 45_000u64.max(sp_d.min(cand_d).saturating_mul(30) / 100);
                if diff > max_diff {
                    continue;
                }
                if diff <= 15_000 {
                    // Closer duration yields higher tiebreaker bonus (up to +20).
                    score += 20 - (diff / 1000) as i64;
                }
            }

            if best.is_none_or(|(best_score, _)| score > best_score) {
                best = Some((score, idx));
            }
        }

        best.map(|(_, idx)| &self.entries[idx].entry)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_entry(
        id: &str,
        title: &str,
        artists: &[&str],
        album: Option<&str>,
        duration_ms: Option<u64>,
    ) -> TrackEntry {
        TrackEntry {
            ym_id: id.to_string(),
            audio_url: format!("https://example.com/{id}"),
            fallback_urls: Vec::new(),
            version: None,
            title: title.to_string(),
            artists: artists.iter().map(|s| (*s).to_string()).collect(),
            album: album.map(str::to_string),
            lyrics_url: None,
            duration_ms,
        }
    }

    #[test]
    fn normalizes_yo_and_punctuation() {
        assert_eq!(normalize_text("Всё Хорошо — (Test)!"), "все хорошо test");
        assert_eq!(normalize_text("Don't Stop"), "dont stop");
    }

    #[test]
    fn matches_cyrillic_with_feat_stripped() {
        let index = TrackIndex::build(vec![sample_entry(
            "25168291",
            "Безумие",
            &["ЛСП", "Oxxxymiron"],
            Some("Magic City"),
            Some(225_500),
        )]);

        let found = index.match_spotify(
            "Безумие (feat. Oxxxymiron)",
            &["ЛСП".to_string()],
            None,
            Some(225_000),
        );
        assert_eq!(found.map(|t| t.ym_id.as_str()), Some("25168291"));
    }

    #[test]
    fn matches_yo_against_ye() {
        let index = TrackIndex::build(vec![sample_entry(
            "100",
            "Полёт на Марс",
            &["Ёлка"],
            None,
            None,
        )]);

        let found = index.match_spotify("Полет на Марс", &["Елка".to_string()], None, None);
        assert_eq!(found.map(|t| t.ym_id.as_str()), Some("100"));
    }

    #[test]
    fn rejects_remix_collision_with_original() {
        let index = TrackIndex::build(vec![sample_entry(
            "200",
            "Город (Remix)",
            &["Танцы Минус"],
            None,
            None,
        )]);

        let found = index.match_spotify("Город", &["Танцы Минус".to_string()], None, None);
        assert!(found.is_none());
    }

    #[test]
    fn breaks_ties_using_closest_duration() {
        let index = TrackIndex::build(vec![
            sample_entry("1", "Трек", &["Артист"], None, Some(180_000)),
            sample_entry("2", "Трек", &["Артист"], None, Some(220_000)),
        ]);

        let found = index.match_spotify("Трек", &["Артист".to_string()], None, Some(219_200));
        assert_eq!(found.map(|t| t.ym_id.as_str()), Some("2"));
    }

    #[test]
    fn matches_transliterated_artist() {
        let index = TrackIndex::build(vec![sample_entry(
            "300",
            "Москва",
            &["Фараон"],
            None,
            None,
        )]);

        let found = index.match_spotify("Москва", &["Faraon".to_string()], None, None);
        assert_eq!(found.map(|t| t.ym_id.as_str()), Some("300"));
    }

    #[test]
    fn matches_semicolon_remix_with_feat() {
        let index = TrackIndex::build(vec![sample_entry(
            "25168291",
            "Безумие (Remix; feat. Oxxxymiron)",
            &["ЛСП", "Oxxxymiron"],
            None,
            None,
        )]);

        let found = index.match_spotify("Безумие (Remix)", &["ЛСП".to_string()], None, None);
        assert_eq!(found.map(|t| t.ym_id.as_str()), Some("25168291"));
    }

    #[test]
    fn matches_speed_up_with_sped_up() {
        let index = TrackIndex::build(vec![sample_entry(
            "400",
            "Выродок (Speed Up)",
            &["Артист"],
            None,
            None,
        )]);

        let found = index.match_spotify("Выродок (Sped Up)", &["Артист".to_string()], None, None);
        assert_eq!(found.map(|t| t.ym_id.as_str()), Some("400"));
    }

    #[test]
    fn matches_censored_edition_suffix_against_base_title() {
        let index = TrackIndex::build(vec![sample_entry(
            "500",
            "Тампоны! (Приличная версия)",
            &["Артист"],
            None,
            None,
        )]);

        let found = index.match_spotify("Тампоны!", &["Артист".to_string()], None, None);
        assert_eq!(found.map(|t| t.ym_id.as_str()), Some("500"));
    }

    #[test]
    fn strip_feat_and_parens_handles_unicode_case_length_changes() {
        assert_eq!(strip_feat_and_parens("GROẞE LIEBE feat. Artist"), "GROẞE LIEBE");
        assert_eq!(strip_feat_and_parens("İSTANBUL ft. Guest"), "İSTANBUL");
    }

    #[test]
    fn artists_match_requires_token_boundaries_and_duration_threshold_rejects_mismatch() {
        assert!(!artists_match("face", "scarface"));
        assert!(!artists_match("mark", "markul"));
        assert!(artists_match("big baby tape", "baby tape"));

        let index = TrackIndex::build(vec![sample_entry(
            "600",
            "Same Title",
            &["Same Artist"],
            None,
            Some(180_000),
        )]);
        assert!(index
            .match_spotify("Same Title", &["Same Artist".to_string()], None, Some(300_000))
            .is_none());
        assert!(index
            .match_spotify("Same Title", &["Same Artist".to_string()], None, Some(185_000))
            .is_some());
    }

    #[test]
    fn is_noise_segment_strips_extended_censor_and_age_tags() {
        let index = TrackIndex::build(vec![sample_entry(
            "700",
            "Song",
            &["Artist"],
            None,
            None,
        )]);
        for variant in [
            "Song (Clean Version)",
            "Song (16+)",
            "Song (18+)",
            "Song (Censored)",
            "Song (Edited)",
        ] {
            let found = index.match_spotify(variant, &["Artist".to_string()], None, None);
            assert_eq!(
                found.map(|t| t.ym_id.as_str()),
                Some("700"),
                "failed for {variant}"
            );
        }
    }
}
