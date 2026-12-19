use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use url::Url;

use crate::config::Logger;
use crate::db::{build_http_agent_with_timeouts, is_safe_public_http_url, safe_get};
use crate::downloader::{detect_audio_format, validate_decoded_payload, AudioFormat};
use crate::error::SpotCensorError;
use crate::normalize::normalize_text;

const SOUNDCLOUD_HOME_URL: &str = "https://soundcloud.com";
const CLIENT_ID_TTL: Duration = Duration::from_secs(6 * 3600);
const MAX_AUDIO_BYTES: usize = 32 * 1024 * 1024;
const MAX_HLS_SEGMENTS: usize = 250;
const HLS_WORKERS: usize = 4;

const NON_ORIGINAL_KEYWORDS: &[&str] = &[
    "remix",
    "sped up",
    "speed up",
    "slowed",
    "slow",
    "reverb",
    "nightcore",
    "karaoke",
    "instrumental",
    "cover",
    "live",
    "8d",
    "mashup",
    "bass boosted",
    "snippet",
    "слив",
    "отрывок",
    "минус",
];

/// Best matching playable SoundCloud track selected by search scoring.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SoundCloudMatch {
    pub sc_id: u64,
    pub title: String,
    pub artist: String,
    pub duration_ms: u64,
    pub transcoding_url: String,
    pub track_authorization: String,
    pub protocol: String,
    pub mime_type: String,
    pub preset: String,
}

#[derive(Debug, Deserialize)]
struct ScSearchResponse {
    #[serde(default)]
    collection: Vec<ScTrackItem>,
}

#[derive(Debug, Clone, Deserialize)]
struct ScTrackItem {
    id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    duration: u64,
    #[serde(default)]
    full_duration: u64,
    #[serde(default)]
    policy: String,
    #[serde(default)]
    track_authorization: String,
    #[serde(default)]
    user: ScUser,
    #[serde(default)]
    media: ScMedia,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct ScUser {
    #[serde(default)]
    username: String,
    #[serde(default)]
    verified: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct ScMedia {
    #[serde(default)]
    transcodings: Vec<ScTranscoding>,
}

#[derive(Debug, Clone, Deserialize)]
struct ScTranscoding {
    #[serde(default)]
    url: String,
    #[serde(default)]
    preset: String,
    #[serde(default)]
    format: ScFormat,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct ScFormat {
    #[serde(default)]
    protocol: String,
    #[serde(default)]
    mime_type: String,
}

#[derive(Debug, Deserialize)]
struct ScStreamResolveResponse {
    url: String,
}

/// Pure-Rust SoundCloud search and HLS/progressive audio fetcher.
pub struct SoundCloudClient {
    agent: ureq::Agent,
    client_id: Mutex<Option<(String, Instant)>>,
}

impl SoundCloudClient {
    pub fn new() -> Result<Self, SpotCensorError> {
        let agent = build_http_agent_with_timeouts(5, 12)?;
        Ok(Self {
            agent,
            client_id: Mutex::new(None),
        })
    }

    /// Discovers or returns a cached public web `client_id` from SoundCloud's JS bundle.
    fn get_client_id(&self, force_refresh: bool) -> Result<String, SpotCensorError> {
        if !force_refresh {
            if let Ok(guard) = self.client_id.lock() {
                if let Some((ref id, fetched_at)) = *guard {
                    if fetched_at.elapsed() < CLIENT_ID_TTL {
                        return Ok(id.clone());
                    }
                }
            }
        }

        let html = safe_get(&self.agent, SOUNDCLOUD_HOME_URL, &[])?
            .into_string()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?;

        let script_urls = extract_asset_script_urls(&html);
        let mut found_id: Option<String> = None;

        for script_url in script_urls.into_iter().rev() {
            if !is_safe_public_http_url(&script_url) {
                continue;
            }
            let Ok(resp) = safe_get(&self.agent, &script_url, &[]) else {
                continue;
            };
            let Ok(js) = resp.into_string() else {
                continue;
            };
            if let Some(cid) = extract_client_id_from_js(&js) {
                found_id = Some(cid);
                break;
            }
        }

        let cid = found_id.ok_or_else(|| {
            SpotCensorError::Http("failed to locate SoundCloud client_id".to_string())
        })?;

        if let Ok(mut guard) = self.client_id.lock() {
            *guard = Some((cid.clone(), Instant::now()));
        }

        Ok(cid)
    }

    /// Searches SoundCloud for the closest original full-length match to a Spotify track.
    pub fn search_best_track(
        &self,
        title: &str,
        artists: &[String],
        duration_ms: Option<u64>,
        logger: &Logger,
    ) -> Result<Option<SoundCloudMatch>, SpotCensorError> {
        let clean_title = strip_censor_tags(title);
        if clean_title.is_empty() {
            return Ok(None);
        }

        let primary_artist = artists.first().map(String::as_str).unwrap_or("").trim();
        let search_title = clean_search_title_for_query(&clean_title);
        let query = if primary_artist.is_empty() {
            search_title
        } else if search_title.is_empty() {
            primary_artist.to_string()
        } else {
            format!("{primary_artist} {search_title}")
        };

        let mut cid = self.get_client_id(false)?;
        let search_resp = match self.fetch_search(&query, &cid) {
            Ok(resp) => resp,
            Err(SpotCensorError::Http(msg))
                if msg.contains("status code 401") || msg.contains("status code 403") =>
            {
                cid = self.get_client_id(true)?;
                self.fetch_search(&query, &cid)?
            }
            Err(err) => return Err(err),
        };

        let matched = select_best_candidate(
            &search_resp.collection,
            &clean_title,
            primary_artist,
            duration_ms,
        );

        if let Some(ref m) = matched {
            logger.info(crate::private_event!(
                "SoundCloud HIT: {} - {} -> sc:{} ({} - {}, {} ms, {})",
                if primary_artist.is_empty() {
                    "Unknown"
                } else {
                    primary_artist
                },
                clean_title,
                m.sc_id,
                m.artist,
                m.title,
                m.duration_ms,
                m.preset
            ));
        } else {
            logger.info(crate::private_event!(
                "SoundCloud MISS: {} - {}",
                if primary_artist.is_empty() {
                    "Unknown"
                } else {
                    primary_artist
                },
                clean_title
            ));
        }

        Ok(matched)
    }

    fn fetch_search(
        &self,
        query: &str,
        client_id: &str,
    ) -> Result<ScSearchResponse, SpotCensorError> {
        let url = format!(
            "https://api-v2.soundcloud.com/search/tracks?q={}&client_id={}&limit=10",
            percent_encode(query),
            percent_encode(client_id)
        );
        let text = safe_get(&self.agent, &url, &[])?
            .into_string()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?;
        Ok(serde_json::from_str(&text)?)
    }

    /// Downloads audio bytes (progressive MP3 or segmented HLS AAC `.m4a`) for a SoundCloud match.
    pub fn download_track_audio(
        &self,
        matched: &SoundCloudMatch,
        logger: &Logger,
    ) -> Result<(Vec<u8>, AudioFormat), SpotCensorError> {
        let started = Instant::now();
        if !is_safe_public_http_url(&matched.transcoding_url) {
            return Err(SpotCensorError::Http(
                "unsafe SoundCloud transcoding URL".to_string(),
            ));
        }

        let mut cid = self.get_client_id(false)?;
        let resolved_url = match self.resolve_stream_url(matched, &cid) {
            Ok(u) => u,
            Err(SpotCensorError::Http(msg))
                if msg.contains("status code 401") || msg.contains("status code 403") =>
            {
                cid = self.get_client_id(true)?;
                self.resolve_stream_url(matched, &cid)?
            }
            Err(err) => return Err(err),
        };

        if !is_safe_public_http_url(&resolved_url) {
            return Err(SpotCensorError::Http(
                "unsafe SoundCloud resolved stream URL".to_string(),
            ));
        }

        let (bytes, seg_count) = if matched.protocol.eq_ignore_ascii_case("progressive") {
            let payload = self.fetch_url_bytes(&resolved_url, MAX_AUDIO_BYTES)?;
            (payload, 1usize)
        } else {
            let m3u8_text = safe_get(&self.agent, &resolved_url, &[])?
                .into_string()
                .map_err(|e| SpotCensorError::Http(e.to_string()))?;

            let (init_url, seg_urls) = parse_hls_m3u8(&m3u8_text, &resolved_url)?;
            if seg_urls.is_empty() || seg_urls.len() > MAX_HLS_SEGMENTS {
                return Err(SpotCensorError::InvalidAudio(format!(
                    "unexpected HLS segment count: {}",
                    seg_urls.len()
                )));
            }

            let mut all_urls: Vec<String> = Vec::with_capacity(seg_urls.len() + 1);
            if let Some(init) = init_url {
                if !is_safe_public_http_url(&init) {
                    return Err(SpotCensorError::Http("unsafe HLS init URL".to_string()));
                }
                all_urls.push(init);
            }
            for seg in seg_urls {
                if !is_safe_public_http_url(&seg) {
                    return Err(SpotCensorError::Http("unsafe HLS segment URL".to_string()));
                }
                all_urls.push(seg);
            }

            let count = all_urls.len();
            let combined = self.download_segments_parallel(&all_urls)?;
            (combined, count)
        };

        let fmt = detect_audio_format(&bytes)?;
        validate_decoded_payload(fmt, &bytes)?;

        logger.info(crate::private_event!(
            "Downloaded SoundCloud track {} ({} - {}, {}, {} KB, {} segs) in {} ms",
            matched.sc_id,
            matched.artist,
            matched.title,
            fmt.label(),
            bytes.len() / 1024,
            seg_count,
            started.elapsed().as_millis()
        ));

        Ok((bytes, fmt))
    }

    fn resolve_stream_url(
        &self,
        matched: &SoundCloudMatch,
        client_id: &str,
    ) -> Result<String, SpotCensorError> {
        let sep = if matched.transcoding_url.contains('?') {
            '&'
        } else {
            '?'
        };
        let mut req_url = format!(
            "{}{}client_id={}",
            matched.transcoding_url,
            sep,
            percent_encode(client_id)
        );
        if !matched.track_authorization.trim().is_empty() {
            req_url.push_str("&track_authorization=");
            req_url.push_str(&percent_encode(&matched.track_authorization));
        }

        let text = safe_get(&self.agent, &req_url, &[])?
            .into_string()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?;

        let parsed: ScStreamResolveResponse = serde_json::from_str(&text)?;
        Ok(parsed.url)
    }

    fn fetch_url_bytes(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>, SpotCensorError> {
        let resp = safe_get(&self.agent, url, &[])?;

        let mut reader = resp.into_reader().take((max_bytes + 1) as u64);
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf)?;
        if buf.len() > max_bytes {
            return Err(SpotCensorError::InvalidAudio(
                "SoundCloud audio exceeded maximum 32 MiB limit".to_string(),
            ));
        }
        Ok(buf)
    }

    fn download_segments_parallel(&self, urls: &[String]) -> Result<Vec<u8>, SpotCensorError> {
        type SegmentSlot = Mutex<Option<Result<Vec<u8>, SpotCensorError>>>;

        let total_urls = urls.len();
        let next_idx = AtomicUsize::new(0);
        let total_bytes = AtomicUsize::new(0);
        let aborted = AtomicBool::new(false);
        let slots: Vec<SegmentSlot> = (0..total_urls).map(|_| Mutex::new(None)).collect();

        let worker_count = HLS_WORKERS.min(total_urls.max(1));
        thread::scope(|scope| {
            for _ in 0..worker_count {
                let next_idx = &next_idx;
                let total_bytes = &total_bytes;
                let aborted = &aborted;
                let slots = &slots;
                scope.spawn(move || loop {
                    if aborted.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next_idx.fetch_add(1, Ordering::SeqCst);
                    if idx >= total_urls {
                        break;
                    }
                    let used = total_bytes.load(Ordering::Relaxed);
                    if used >= MAX_AUDIO_BYTES {
                        aborted.store(true, Ordering::Relaxed);
                        break;
                    }
                    let budget = MAX_AUDIO_BYTES.saturating_sub(used).max(1);
                    let mut res = self.fetch_url_bytes(&urls[idx], budget);
                    if let Err(ref err) = res {
                        let retryable = match err {
                            SpotCensorError::InvalidAudio(_) => false,
                            SpotCensorError::Http(msg) => {
                                !msg.contains("status code 403") && !msg.contains("status code 404")
                            }
                            _ => true,
                        };
                        if retryable && !aborted.load(Ordering::Relaxed) {
                            thread::sleep(Duration::from_millis(150));
                            let budget2 = MAX_AUDIO_BYTES
                                .saturating_sub(total_bytes.load(Ordering::Relaxed))
                                .max(1);
                            res = self.fetch_url_bytes(&urls[idx], budget2);
                        }
                    }

                    match res {
                        Ok(chunk) => {
                            let new_total =
                                total_bytes.fetch_add(chunk.len(), Ordering::SeqCst) + chunk.len();
                            if new_total > MAX_AUDIO_BYTES {
                                aborted.store(true, Ordering::Relaxed);
                                if let Ok(mut guard) = slots[idx].lock() {
                                    *guard = Some(Err(SpotCensorError::InvalidAudio(
                                        "SoundCloud combined HLS stream exceeded 32 MiB"
                                            .to_string(),
                                    )));
                                }
                                break;
                            }
                            if let Ok(mut guard) = slots[idx].lock() {
                                *guard = Some(Ok(chunk));
                            }
                        }
                        Err(err) => {
                            aborted.store(true, Ordering::Relaxed);
                            if let Ok(mut guard) = slots[idx].lock() {
                                *guard = Some(Err(err));
                            }
                            break;
                        }
                    }
                });
            }
        });

        let expected = total_bytes.load(Ordering::Relaxed).min(MAX_AUDIO_BYTES);
        let mut combined = Vec::with_capacity(expected);
        for slot in slots {
            let item = slot
                .into_inner()
                .map_err(|_| SpotCensorError::Http("HLS worker mutex poisoned".to_string()))?
                .ok_or_else(|| {
                    SpotCensorError::Http("missing downloaded HLS segment".to_string())
                })?;
            let chunk = item?;
            if combined.len() + chunk.len() > MAX_AUDIO_BYTES {
                return Err(SpotCensorError::InvalidAudio(
                    "SoundCloud combined HLS stream exceeded 32 MiB".to_string(),
                ));
            }
            combined.extend_from_slice(&chunk);
        }
        Ok(combined)
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", byte));
            }
        }
    }
    out
}

fn strip_censor_tags(title: &str) -> String {
    const SUFFIXES: &[&str] = &[
        "(*)",
        "[spotcensor]",
        "(clean version)",
        "(clean)",
        "[clean]",
        "(censored version)",
        "(censored)",
        "[censored]",
        "(edited)",
        "(radio edit)",
        "- radio edit",
        "- clean",
        "- censored",
    ];
    let mut cur = title.trim().to_string();
    loop {
        let trimmed = cur.trim_end();
        let matched_len = SUFFIXES
            .iter()
            .find(|&&tag| {
                trimmed.len() >= tag.len()
                    && trimmed.as_bytes()[trimmed.len() - tag.len()..]
                        .eq_ignore_ascii_case(tag.as_bytes())
                    && trimmed.is_char_boundary(trimmed.len() - tag.len())
            })
            .map(|tag| tag.len());
        match matched_len {
            Some(len) => {
                let cut = trimmed.len() - len;
                cur = trimmed[..cut].trim_end().to_string();
            }
            None => return trimmed.to_string(),
        }
    }
}

fn clean_search_title_for_query(title: &str) -> String {
    if !title.contains('*') {
        return title.to_string();
    }
    title
        .split_whitespace()
        .filter_map(|tok| {
            let stripped: String = tok.chars().filter(|&c| c != '*').collect();
            if stripped.trim().is_empty() {
                None
            } else {
                Some(stripped)
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn wildcard_word_match(pattern: &str, candidate: &str) -> bool {
    let mut pat: Vec<char> = Vec::with_capacity(pattern.len());
    for ch in pattern.chars() {
        if ch == '*' && pat.last() == Some(&'*') {
            continue;
        }
        pat.push(ch);
    }
    if !pat.contains(&'*') || !pat.iter().any(|c| c.is_alphabetic()) {
        return false;
    }
    let cand: Vec<char> = candidate.chars().collect();
    if cand.len() < pattern.chars().count() {
        return false;
    }

    // DP: dp[i][j] = pat[..i] matches cand[..j], where '*' matches 1+ chars.
    let m = pat.len();
    let n = cand.len();
    let mut dp = vec![vec![false; n + 1]; m + 1];
    dp[0][0] = true;
    for i in 1..=m {
        if pat[i - 1] == '*' {
            for j in 1..=n {
                dp[i][j] = dp[i - 1][j - 1] || dp[i][j - 1];
            }
        } else {
            for j in 1..=n {
                if pat[i - 1] == cand[j - 1] {
                    dp[i][j] = dp[i - 1][j - 1];
                }
            }
        }
    }
    dp[m][n]
}

pub(crate) fn matches_masked_title(raw_title: &str, norm_sc_title: &str) -> bool {
    if !raw_title.contains('*') {
        return false;
    }
    let lower = raw_title.to_lowercase().replace('ё', "е");
    let tokens: Vec<String> = lower
        .split(|c: char| !c.is_alphanumeric() && c != '*')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let sc_words: Vec<&str> = norm_sc_title.split_whitespace().collect();
    if tokens.is_empty() || sc_words.is_empty() {
        return false;
    }

    let mut matched_masked = false;
    for tok in &tokens {
        if tok.contains('*') {
            if !tok.chars().any(|c| c.is_alphabetic()) {
                continue;
            }
            if sc_words.iter().any(|w| wildcard_word_match(tok, w)) {
                matched_masked = true;
            } else {
                return false;
            }
        } else if tok.chars().count() >= 2 && !sc_words.contains(&tok.as_str()) {
            return false;
        }
    }
    matched_masked
}

fn extract_asset_script_urls(html: &str) -> Vec<String> {
    let prefix = "https://a-v2.sndcdn.com/assets/";
    let mut urls = Vec::new();
    let mut from = 0usize;
    while let Some(rel) = html[from..].find(prefix) {
        let start = from + rel;
        let rest = &html[start..];
        let end = rest
            .find(['"', '\'', '<', '>', ' ', '\r', '\n'])
            .unwrap_or(rest.len());
        let candidate = &rest[..end];
        let path_part = candidate.split(['?', '#']).next().unwrap_or("");
        if path_part.ends_with(".js") && !urls.iter().any(|u| u == candidate) {
            urls.push(candidate.to_string());
        }
        from = start + prefix.len();
    }
    urls
}

fn extract_client_id_from_js(js: &str) -> Option<String> {
    for (pattern, expected_quote) in [
        ("client_id:\"", Some(b'"')),
        ("client_id:'", Some(b'\'')),
        ("client_id=", None),
    ] {
        let mut from = 0usize;
        while let Some(rel) = js[from..].find(pattern) {
            let start = from + rel + pattern.len();
            let rest = &js[start..];
            let bytes = rest.as_bytes();
            let id_len = bytes
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric())
                .count();
            let next_byte = bytes.get(id_len).copied();
            let valid_delim = match expected_quote {
                Some(q) => next_byte == Some(q),
                None => matches!(next_byte, Some(b'&' | b'"' | b'\'' | b'#')),
            };
            if (20..=40).contains(&id_len) && valid_delim {
                return Some(rest[..id_len].to_string());
            }
            from = start;
        }
    }
    None
}

fn contains_word_phrase(text: &str, phrase: &str) -> bool {
    let text_tokens: Vec<String> = text
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let phrase_tokens: Vec<String> = phrase
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if phrase_tokens.is_empty() || phrase_tokens.len() > text_tokens.len() {
        return false;
    }
    text_tokens
        .windows(phrase_tokens.len())
        .any(|w| w == phrase_tokens.as_slice())
}

/// Returns true if `short` looks like a vowel-stripped/censored form of `long` (e.g., `"скс"` -> `"секс"`).
pub fn is_censored_subsequence(short: &str, long: &str) -> bool {
    let s: Vec<char> = short.chars().collect();
    let l: Vec<char> = long.chars().collect();
    if s.len() < 3 || l.len() <= s.len() || l.len() > s.len() * 2 + 2 {
        return false;
    }
    if s[0] != l[0] {
        return false;
    }
    let mut si = 0usize;
    for ch in l {
        if si < s.len() && ch == s[si] {
            si += 1;
        }
    }
    si == s.len()
}

fn title_has_censored_match(norm_short: &str, norm_sc_title: &str) -> bool {
    if is_censored_subsequence(norm_short, norm_sc_title) {
        return true;
    }
    norm_sc_title
        .split_whitespace()
        .any(|word| is_censored_subsequence(norm_short, word))
}

fn token_overlap_ratio(a: &str, b: &str) -> f64 {
    let ta: Vec<&str> = a.split_whitespace().collect();
    let tb: Vec<&str> = b.split_whitespace().collect();
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let matches = ta.iter().filter(|t| tb.contains(t)).count();
    matches as f64 / ta.len().max(tb.len()) as f64
}

fn pick_best_transcoding(transcodings: &[ScTranscoding]) -> Option<(&ScTranscoding, i32)> {
    let mut best: Option<(&ScTranscoding, i32)> = None;
    for tr in transcodings {
        if tr.url.is_empty() {
            continue;
        }
        let is_prog_mp3 = tr.format.protocol.eq_ignore_ascii_case("progressive")
            && tr
                .format
                .mime_type
                .to_ascii_lowercase()
                .contains("audio/mpeg");
        let is_hls_aac = tr.format.protocol.eq_ignore_ascii_case("hls")
            && tr
                .format
                .mime_type
                .to_ascii_lowercase()
                .contains("audio/mp4");
        if !is_prog_mp3 && !is_hls_aac {
            continue;
        }
        let rank = if is_prog_mp3 {
            100
        } else if tr.preset.eq_ignore_ascii_case("aac_160k") {
            90
        } else if tr.preset.eq_ignore_ascii_case("aac_96k") {
            70
        } else {
            60
        };
        if best.is_none_or(|(_, r)| rank > r) {
            best = Some((tr, rank));
        }
    }
    best
}

fn select_best_candidate(
    collection: &[ScTrackItem],
    clean_title: &str,
    primary_artist: &str,
    duration_ms: Option<u64>,
) -> Option<SoundCloudMatch> {
    let norm_title = normalize_text(clean_title);
    if norm_title.is_empty() && !clean_title.contains('*') {
        return None;
    }
    let norm_artist = normalize_text(primary_artist);
    let target_dur = duration_ms.filter(|&d| d > 0);

    let mut best: Option<(i32, SoundCloudMatch)> = None;

    for item in collection {
        if !item.policy.eq_ignore_ascii_case("ALLOW") {
            continue;
        }
        let min_dur = target_dur
            .filter(|&d| d < 30_000)
            .map_or(30_000, |d| (d / 2).max(3_000));
        if item.duration < min_dur {
            continue;
        }
        if item.full_duration > 0
            && item.duration.saturating_mul(100) < item.full_duration.saturating_mul(80)
        {
            continue;
        }

        let Some((tr, quality_rank)) = pick_best_transcoding(&item.media.transcodings) else {
            continue;
        };

        if NON_ORIGINAL_KEYWORDS.iter().any(|kw| {
            contains_word_phrase(&item.title, kw) && !contains_word_phrase(clean_title, kw)
        }) {
            continue;
        }

        if let Some(target) = target_dur {
            if item.duration.abs_diff(target) > 20_000 {
                continue;
            }
        }

        let norm_sc_user = normalize_text(&item.user.username);
        let norm_sc_title = normalize_text(&item.title);
        if norm_sc_title.is_empty() {
            continue;
        }

        let mut score = 0i32;

        if norm_artist.chars().count() >= 2 {
            let in_user = norm_sc_user == norm_artist || norm_sc_user.contains(&norm_artist);
            let in_title = norm_sc_title.contains(&norm_artist);
            if in_user {
                score += 30;
            } else if in_title {
                score += 15;
            } else {
                continue;
            }
        }

        let clean_sc_title = norm_sc_title
            .strip_prefix(&norm_artist)
            .filter(|rest| rest.is_empty() || rest.starts_with(' '))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&norm_sc_title);

        if !norm_title.is_empty() && (clean_sc_title == norm_title || norm_sc_title == norm_title) {
            score += 35;
        } else if (!norm_title.is_empty()
            && (title_has_censored_match(&norm_title, clean_sc_title)
                || title_has_censored_match(&norm_title, &norm_sc_title)))
            || matches_masked_title(clean_title, clean_sc_title)
            || matches_masked_title(clean_title, &norm_sc_title)
        {
            score += 25;
        } else if !norm_title.is_empty()
            && norm_title.chars().count() >= 3
            && clean_sc_title.chars().count() >= 3
            && (norm_sc_title.contains(&norm_title) || norm_title.contains(clean_sc_title))
        {
            score += 20;
        } else if !norm_title.is_empty() && token_overlap_ratio(&norm_title, clean_sc_title) >= 0.6
        {
            score += 15;
        } else {
            continue;
        }

        if quality_rank >= 90 {
            score += 8;
        }
        if item.user.verified {
            score += 8;
        }
        if let Some(target) = target_dur {
            let diff = item.duration.abs_diff(target);
            if diff <= 5_000 {
                score += 10;
            } else if diff <= 12_000 {
                score += 5;
            }
        }

        if score < 40 {
            continue;
        }

        let cand = SoundCloudMatch {
            sc_id: item.id,
            title: item.title.clone(),
            artist: item.user.username.clone(),
            duration_ms: item.duration,
            transcoding_url: tr.url.clone(),
            track_authorization: item.track_authorization.clone(),
            protocol: tr.format.protocol.clone(),
            mime_type: tr.format.mime_type.clone(),
            preset: tr.preset.clone(),
        };

        if best
            .as_ref()
            .is_none_or(|(best_score, _)| score > *best_score)
        {
            best = Some((score, cand));
        }
    }

    best.map(|(_, m)| m)
}

/// Extracts optional `#EXT-X-MAP:URI="..."` and all ordered HTTP(S) segment URLs from an M3U8 playlist.
/// Rejects encrypted (`#EXT-X-KEY`) and master (`#EXT-X-STREAM-INF`) playlists, and resolves relative URIs.
pub fn parse_hls_m3u8(
    m3u8: &str,
    base_url: &str,
) -> Result<(Option<String>, Vec<String>), SpotCensorError> {
    let base = Url::parse(base_url.trim())
        .map_err(|e| SpotCensorError::Http(format!("invalid HLS base URL: {e}")))?;
    let mut init_url: Option<String> = None;
    let mut segments = Vec::new();

    for raw_line in m3u8.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-BYTERANGE:")
            || (line.starts_with("#EXT-X-MAP:") && line.contains("BYTERANGE="))
        {
            return Err(SpotCensorError::InvalidAudio(
                "byte-range HLS is not supported".into(),
            ));
        }
        if line.starts_with("#EXT-X-KEY:") {
            if !line.to_ascii_uppercase().contains("METHOD=NONE") {
                return Err(SpotCensorError::InvalidAudio(
                    "encrypted HLS stream is not supported".to_string(),
                ));
            }
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF:") {
            return Err(SpotCensorError::InvalidAudio(
                "master HLS playlist is not supported".to_string(),
            ));
        }
        if line.starts_with("#EXT-X-MAP:") {
            if let Some(pos) = line.find("URI=\"") {
                let after = &line[pos + 5..];
                if let Some(end) = after.find('"') {
                    let uri = after[..end].trim();
                    if !uri.is_empty() {
                        if let Ok(resolved) = base.join(uri) {
                            init_url = Some(resolved.into());
                        }
                    }
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Ok(resolved) = base.join(line) {
            if matches!(resolved.scheme(), "http" | "https") {
                segments.push(resolved.into());
            }
        }
    }

    Ok((init_url, segments))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn censored_subsequence_matches_vowel_stripped_titles() {
        assert!(is_censored_subsequence("скс", "секс"));
        assert!(is_censored_subsequence("блт", "блять"));
        assert!(!is_censored_subsequence("ab", "abc"));
        assert!(!is_censored_subsequence("секс", "секс"));
        assert!(!is_censored_subsequence("кс", "секс"));
        assert!(!is_censored_subsequence("кес", "секс"));
    }

    #[test]
    fn parses_hls_m3u8_init_and_ordered_segments() {
        let playlist = "\
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:10
#EXT-X-MAP:URI=\"https://cdn.example.org/init.mp4?token=1\"
#EXTINF:10.0,
https://cdn.example.org/seg000.m4s
#EXTINF:9.5,
https://cdn.example.org/seg001.m4s
#EXT-X-ENDLIST
";
        let (init, segs) =
            parse_hls_m3u8(playlist, "https://cdn.example.org/playlist.m3u8").expect("valid m3u8");
        assert_eq!(
            init.as_deref(),
            Some("https://cdn.example.org/init.mp4?token=1")
        );
        assert_eq!(
            segs,
            vec![
                "https://cdn.example.org/seg000.m4s",
                "https://cdn.example.org/seg001.m4s"
            ]
        );
    }

    #[test]
    fn selects_official_allow_track_over_snip_and_speed_up() {
        let make_tr = |preset: &str, proto: &str, mime: &str| ScTranscoding {
            url: format!("https://api-v2.soundcloud.com/media/{preset}"),
            preset: preset.to_string(),
            format: ScFormat {
                protocol: proto.to_string(),
                mime_type: mime.to_string(),
            },
        };

        let candidates = vec![
            ScTrackItem {
                id: 1650300639,
                title: "Секс".to_string(),
                duration: 30_000,
                full_duration: 131_056,
                policy: "SNIP".to_string(),
                track_authorization: "auth1".to_string(),
                user: ScUser {
                    username: "Lida".to_string(),
                    verified: true,
                },
                media: ScMedia {
                    transcodings: vec![make_tr(
                        "aac_160k",
                        "hls",
                        "audio/mp4; codecs=\"mp4a.40.2\"",
                    )],
                },
            },
            ScTrackItem {
                id: 1650626631,
                title: "Lida — Секс (speed up)".to_string(),
                duration: 100_856,
                full_duration: 100_859,
                policy: "ALLOW".to_string(),
                track_authorization: "auth2".to_string(),
                user: ScUser {
                    username: "Wxsh".to_string(),
                    verified: false,
                },
                media: ScMedia {
                    transcodings: vec![make_tr(
                        "aac_160k",
                        "hls",
                        "audio/mp4; codecs=\"mp4a.40.2\"",
                    )],
                },
            },
            ScTrackItem {
                id: 1650438912,
                title: "Секс".to_string(),
                duration: 139_723,
                full_duration: 139_703,
                policy: "ALLOW".to_string(),
                track_authorization: "auth3".to_string(),
                user: ScUser {
                    username: "Lida".to_string(),
                    verified: false,
                },
                media: ScMedia {
                    transcodings: vec![
                        make_tr("aac_96k", "hls", "audio/mp4; codecs=\"mp4a.40.2\""),
                        make_tr("aac_160k", "hls", "audio/mp4; codecs=\"mp4a.40.2\""),
                    ],
                },
            },
        ];

        let picked = select_best_candidate(&candidates, "Скс", "Lida", Some(131_000))
            .expect("should pick official ALLOW track");
        assert_eq!(picked.sc_id, 1650438912);
        assert_eq!(picked.preset, "aac_160k");
    }

    #[test]
    fn strips_extended_censor_tags_case_insensitively() {
        assert_eq!(strip_censor_tags("Track (Radio Edit)"), "Track");
        assert_eq!(strip_censor_tags("Track (Clean Version)"), "Track");
        assert_eq!(strip_censor_tags("Track [Censored] (*)"), "Track");
        assert_eq!(strip_censor_tags("Track - Clean"), "Track");
    }

    #[test]
    fn matches_asterisk_masked_titles() {
        assert!(matches_masked_title("F**k", "fuck"));
        assert!(matches_masked_title("С*кс", "секс"));
        assert!(matches_masked_title("Бл***", "блять"));
        assert!(!matches_masked_title("Бл***", "привет"));
    }

    #[test]
    fn parse_hls_m3u8_resolves_relative_and_rejects_encrypted_or_master() {
        let base = "https://cf-hls-media.sndcdn.com/playlist/123/playlist.m3u8?Policy=abc";
        let m3u8 = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:5.0,\nseg0.m4s\n";
        let (init, segs) = parse_hls_m3u8(m3u8, base).expect("valid relative m3u8");
        assert_eq!(
            init.as_deref(),
            Some("https://cf-hls-media.sndcdn.com/playlist/123/init.mp4")
        );
        assert_eq!(
            segs,
            vec!["https://cf-hls-media.sndcdn.com/playlist/123/seg0.m4s"]
        );

        let encrypted = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://x/k\"\nseg0.ts\n";
        assert!(parse_hls_m3u8(encrypted, base).is_err());

        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nsub.m3u8\n";
        assert!(parse_hls_m3u8(master, base).is_err());
    }

    #[test]
    fn non_original_keywords_and_client_id_use_boundaries() {
        assert!(!contains_word_phrase("Oliver Tree - Alive", "live"));
        assert!(!contains_word_phrase("Recovery", "cover"));
        assert!(!contains_word_phrase("Слива", "слив"));
        assert!(contains_word_phrase("Track (Slowed + Reverb)", "slowed"));

        let urls = extract_asset_script_urls(
            r#"<script src="https://a-v2.sndcdn.com/assets/app.js?v=1"></script>"#,
        );
        assert_eq!(urls.len(), 1);

        assert_eq!(
            extract_client_id_from_js("client_id=getSoundCloudWebClientId"),
            None
        );
        assert_eq!(
            extract_client_id_from_js("client_id:\"abcdef1234567890abcdef1234\""),
            Some("abcdef1234567890abcdef1234".to_string())
        );
    }
    #[test]
    fn rejects_byte_range_playlists() {
        for tag in [
            "#EXT-X-BYTERANGE:5@0",
            "#EXT-X-MAP:URI=\"a\",BYTERANGE=\"5@0\"",
        ] {
            assert!(parse_hls_m3u8(&format!("{tag}\na"), "https://example.org/a.m3u8").is_err());
        }
    }

    #[test]
    fn strip_censor_tags_handles_unicode_case_length_changes() {
        assert_eq!(strip_censor_tags("ſong (Clean)"), "ſong");
        assert_eq!(strip_censor_tags("İSTANBUL (Radio Edit)"), "İSTANBUL");
    }
}
