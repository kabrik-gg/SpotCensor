use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{load_json_or_default, save_json_atomic, AppPaths, Logger};
use crate::error::SpotCensorError;
use crate::normalize::{TrackEntry, TrackIndex};

pub const DEFAULT_LIST_URLS: &[&str] = &[
    "https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json",
    "https://raw.githubusercontent.com/Hazzz895/FckCensorData/main/list_v2.json",
    "https://raw.githubusercontent.com/seuyh/FckCensorDataAdditional/main/list_v2.json",
];
const YM_TRACKS_API_URL: &str = "https://api.music.yandex.net/tracks";
const COMPAT_VERSION: &str = "2.0.0";
const YM_BATCH_SIZE: usize = 100;

/// Live database synchronization state exposed to HTTP status and tray menu.
#[derive(Debug, Clone, Default, Serialize)]
pub struct SyncStatus {
    pub ready: bool,
    pub syncing: bool,
    pub db_count: usize,
    pub resolved_count: usize,
    pub lyrics_count: usize,
    pub last_error: Option<String>,
}

/// Cached track metadata persisted in `db_cache.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedTrackMeta {
    pub title: String,
    pub artists: Vec<String>,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ParsedAudioEntry {
    pub ym_id: String,
    pub audio_url: String,
    pub version: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Default)]
pub struct ParsedListV2 {
    pub audio: Vec<ParsedAudioEntry>,
    pub embedded_meta: HashMap<String, CachedTrackMeta>,
    pub lyrics_urls: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct ListV2Root {
    #[serde(default)]
    sources: Vec<RawSource>,
}

#[derive(Debug, Deserialize)]
struct RawSource {
    #[serde(rename = "supportedVersions")]
    supported_versions: Option<Value>,
    #[serde(default)]
    tracks: HashMap<String, RawTrackMeta>,
    #[serde(default)]
    albums: HashMap<String, RawAlbumMeta>,
    #[serde(rename = "tracksStorages", default)]
    tracks_storages: Vec<RawStorage>,
}

#[derive(Debug, Deserialize)]
struct RawFckCensor {
    lyrics: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawTrackMeta {
    title: Option<String>,
    version: Option<String>,
    #[serde(rename = "coverUri")]
    cover_uri: Option<String>,
    #[serde(rename = "durationMs")]
    duration_ms: Option<u64>,
    #[serde(rename = "__fckCensor")]
    fck_censor: Option<RawFckCensor>,
    #[serde(default)]
    artists: Vec<RawArtist>,
}

#[derive(Debug, Deserialize)]
struct RawArtist {
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawAlbumMeta {
    title: Option<String>,
    #[serde(rename = "coverUri")]
    cover_uri: Option<String>,
    #[serde(default)]
    volumes: Vec<Vec<Value>>,
}

#[derive(Debug, Deserialize)]
struct RawStorage {
    #[serde(rename = "urlTemplate")]
    url_template: Option<String>,
    #[serde(default)]
    tracks: HashMap<String, Value>,
    #[serde(rename = "trackIds", default)]
    track_ids: Vec<Value>,
}

#[derive(Debug, Deserialize)]
struct YmBatchResponse {
    #[serde(default)]
    result: Vec<YmTrackResult>,
}

#[derive(Debug, Deserialize)]
struct YmTrackResult {
    id: Value,
    title: Option<String>,
    version: Option<String>,
    #[serde(rename = "coverUri")]
    cover_uri: Option<String>,
    #[serde(rename = "durationMs")]
    duration_ms: Option<u64>,
    #[serde(default)]
    artists: Vec<RawArtist>,
    #[serde(default)]
    albums: Vec<YmAlbumResult>,
}

#[derive(Debug, Deserialize)]
struct YmAlbumResult {
    title: Option<String>,
    #[serde(rename = "coverUri")]
    cover_uri: Option<String>,
}

/// Normalizes a `coverUri` string (`host/path/%%`) into a full `https://` image URL.
pub fn normalize_cover_url(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    Some(with_scheme.replacen("%%", "400x400", 1))
}

fn ensure_https(url: &str) -> String {
    if url.contains("://") {
        url.to_string()
    } else {
        format!("https://{url}")
    }
}

fn append_version_param(url: &str, v: Option<&str>) -> String {
    match v.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ver) => {
            let sep = if url.contains('?') { '&' } else { '?' };
            format!("{url}{sep}v={ver}")
        }
        None => url.to_string(),
    }
}

fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<u64> = a.split('.').filter_map(|p| p.parse().ok()).collect();
    let pb: Vec<u64> = b.split('.').filter_map(|p| p.parse().ok()).collect();
    let max_len = pa.len().max(pb.len());
    for i in 0..max_len {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        match x.cmp(&y) {
            std::cmp::Ordering::Equal => continue,
            ord => return ord,
        }
    }
    std::cmp::Ordering::Equal
}

fn version_satisfies(actual: &str, constraint: &str) -> bool {
    let trimmed = constraint.trim();
    if trimmed.is_empty() {
        return true;
    }
    let (op, ver) = if let Some(rest) = trimmed.strip_prefix(">=") {
        (">=", rest.trim())
    } else if let Some(rest) = trimmed.strip_prefix("<=") {
        ("<=", rest.trim())
    } else if let Some(rest) = trimmed.strip_prefix("!=") {
        ("!=", rest.trim())
    } else if let Some(rest) = trimmed.strip_prefix('>') {
        (">", rest.trim())
    } else if let Some(rest) = trimmed.strip_prefix('<') {
        ("<", rest.trim())
    } else if let Some(rest) = trimmed.strip_prefix('=') {
        ("=", rest.trim())
    } else if let Some(rest) = trimmed.strip_prefix('^') {
        ("^", rest.trim())
    } else if let Some(rest) = trimmed.strip_prefix('~') {
        ("~", rest.trim())
    } else {
        (">=", trimmed)
    };

    let cmp = compare_versions(actual, ver);
    match op {
        ">" => cmp == std::cmp::Ordering::Greater,
        ">=" => cmp != std::cmp::Ordering::Less,
        "<" => cmp == std::cmp::Ordering::Less,
        "<=" => cmp != std::cmp::Ordering::Greater,
        "=" => cmp == std::cmp::Ordering::Equal,
        "!=" => cmp != std::cmp::Ordering::Equal,
        "^" => {
            if cmp == std::cmp::Ordering::Less {
                return false;
            }
            let parts: Vec<u64> = ver.split('.').filter_map(|p| p.parse().ok()).collect();
            let major = parts.first().copied().unwrap_or(0);
            let minor = parts.get(1).copied().unwrap_or(0);
            let patch = parts.get(2).copied().unwrap_or(0);
            let upper = if major > 0 || parts.len() == 1 {
                format!("{}.0.0", major + 1)
            } else if minor > 0 || parts.len() == 2 {
                format!("0.{}.0", minor + 1)
            } else {
                format!("0.0.{}", patch + 1)
            };
            compare_versions(actual, &upper) == std::cmp::Ordering::Less
        }
        "~" => {
            if cmp == std::cmp::Ordering::Less {
                return false;
            }
            let parts: Vec<u64> = ver.split('.').filter_map(|p| p.parse().ok()).collect();
            let major = parts.first().copied().unwrap_or(0);
            let minor = parts.get(1).copied().unwrap_or(0);
            let upper = if parts.len() == 1 {
                format!("{}.0.0", major + 1)
            } else {
                format!("{major}.{}.0", minor + 1)
            };
            compare_versions(actual, &upper) == std::cmp::Ordering::Less
        }
        _ => false,
    }
}

fn source_supported(sv: Option<&Value>) -> bool {
    let Some(val) = sv else {
        return true;
    };
    match val {
        Value::Array(arr) => arr
            .iter()
            .filter_map(Value::as_str)
            .all(|c| version_satisfies(COMPAT_VERSION, c)),
        Value::String(s) => s
            .split('&')
            .all(|c| version_satisfies(COMPAT_VERSION, c)),
        _ => true,
    }
}

/// Parses `FkCensorData` `list_v2.json` using the same precedence rules as `F_ckCensor`.
pub fn parse_list_v2(json_str: &str) -> Result<ParsedListV2, SpotCensorError> {
    let root: ListV2Root = serde_json::from_str(json_str)?;

    let mut storages: Vec<RawStorage> = Vec::new();
    let mut track_meta: HashMap<String, RawTrackMeta> = HashMap::new();
    let mut album_meta: HashMap<String, RawAlbumMeta> = HashMap::new();

    for source in root.sources {
        if !source_supported(source.supported_versions.as_ref()) {
            continue;
        }
        for (k, v) in source.tracks {
            track_meta.entry(k).or_insert(v);
        }
        for (k, v) in source.albums {
            album_meta.entry(k).or_insert(v);
        }
        if !source.tracks_storages.is_empty() {
            let mut next = source.tracks_storages;
            next.append(&mut storages);
            storages = next;
        }
    }

    // Map track_id -> album_id from album volumes so tracks inherit album title/cover.
    let mut track_to_album: HashMap<String, String> = HashMap::new();
    for (album_id, album) in &album_meta {
        for vol in &album.volumes {
            for item in vol {
                let tid = match item {
                    Value::Object(map) => map.get("id").and_then(value_to_string),
                    other => value_to_string(other),
                };
                if let Some(id) = tid {
                    track_to_album.entry(id).or_insert_with(|| album_id.clone());
                }
            }
        }
    }

    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut audio: Vec<ParsedAudioEntry> = Vec::new();
    let mut storage_durations: HashMap<String, u64> = HashMap::new();

    for storage in storages {
        let template = storage.url_template.as_deref();

        for (track_id, val) in storage.tracks {
            if seen.contains_key(&track_id) {
                continue;
            }
            let (raw_url, ver, dur) = match &val {
                Value::Object(obj) => (
                    obj.get("url").and_then(value_to_string),
                    obj.get("v").and_then(value_to_string),
                    obj.get("durationMs").and_then(Value::as_u64),
                ),
                other => (value_to_string(other), None, None),
            };

            let resolved_url = raw_url.and_then(|raw| {
                if raw.contains("://") {
                    Some(raw)
                } else {
                    template.map(|t| t.replace("%%", &raw))
                }
            });

            if let Some(url) = resolved_url.filter(|u| !u.is_empty()) {
                let full_url = ensure_https(&append_version_param(&url, ver.as_deref()));
                if let Some(d) = dur {
                    storage_durations.insert(track_id.clone(), d);
                }
                seen.insert(track_id.clone(), audio.len());
                audio.push(ParsedAudioEntry {
                    ym_id: track_id,
                    audio_url: full_url,
                    version: ver,
                    duration_ms: dur,
                });
            }
        }

        let Some(tmpl) = template else {
            continue;
        };

        for item in storage.track_ids {
            let (track_id, ver, dur) = match &item {
                Value::Object(obj) => (
                    obj.get("id").and_then(value_to_string),
                    obj.get("v").and_then(value_to_string),
                    obj.get("durationMs").and_then(Value::as_u64),
                ),
                other => (value_to_string(other), None, None),
            };
            let Some(tid) = track_id.filter(|s| !s.is_empty()) else {
                continue;
            };
            if seen.contains_key(&tid) {
                continue;
            }
            let raw = tmpl.replace("%%", &tid);
            let full_url = ensure_https(&append_version_param(&raw, ver.as_deref()));
            if let Some(d) = dur {
                storage_durations.insert(tid.clone(), d);
            }
            seen.insert(tid.clone(), audio.len());
            audio.push(ParsedAudioEntry {
                ym_id: tid,
                audio_url: full_url,
                version: ver,
                duration_ms: dur,
            });
        }
    }

    let mut embedded_meta = HashMap::new();
    let mut lyrics_urls = HashMap::new();
    for (tid, meta) in track_meta {
        if let Some(lrc_raw) = meta
            .fck_censor
            .as_ref()
            .and_then(|fc| fc.lyrics.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            lyrics_urls.insert(tid.clone(), ensure_https(lrc_raw));
        }

        let Some(raw_title) = meta.title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) else {
            continue;
        };
        let artists: Vec<String> = meta
            .artists
            .into_iter()
            .filter_map(|a| a.name)
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .collect();
        if artists.is_empty() {
            continue;
        }
        let full_title = match meta.version.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            Some(ver) => format!("{raw_title} ({ver})"),
            None => raw_title,
        };
        let album_info = track_to_album
            .get(&tid)
            .and_then(|aid| album_meta.get(aid));
        let album_title = album_info
            .and_then(|a| a.title.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let cover_url = meta
            .cover_uri
            .as_deref()
            .and_then(normalize_cover_url)
            .or_else(|| album_info.and_then(|a| a.cover_uri.as_deref()).and_then(normalize_cover_url));
        let duration_ms = meta
            .duration_ms
            .or_else(|| storage_durations.get(&tid).copied());

        embedded_meta.insert(
            tid,
            CachedTrackMeta {
                title: full_title,
                artists,
                album: album_title,
                cover_url,
                duration_ms,
            },
        );
    }

    Ok(ParsedListV2 {
        audio,
        embedded_meta,
        lyrics_urls,
    })
}

pub fn build_http_agent(read_timeout_secs: u64) -> Result<ureq::Agent, SpotCensorError> {
    let tls = native_tls::TlsConnector::new()
        .map_err(|e| SpotCensorError::Http(format!("tls init failed: {e}")))?;
    Ok(ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(read_timeout_secs))
        .timeout_write(Duration::from_secs(10))
        .user_agent("SpotCensor/1.0")
        .tls_connector(Arc::new(tls))
        .build())
}

fn fetch_ym_batch(agent: &ureq::Agent, ids: &[&str]) -> Result<Vec<YmTrackResult>, SpotCensorError> {
    let body = format!("track-ids={}", ids.join(","));
    let mut last_err = String::new();

    for attempt in 0..=2 {
        let resp = agent
            .post(YM_TRACKS_API_URL)
            .set("Content-Type", "application/x-www-form-urlencoded")
            .send_string(&body);

        match resp {
            Ok(r) => {
                let text = r
                    .into_string()
                    .map_err(|e| SpotCensorError::Http(e.to_string()))?;
                let parsed: YmBatchResponse = serde_json::from_str(&text)?;
                return Ok(parsed.result);
            }
            Err(e) => {
                last_err = e.to_string();
                if attempt < 2 {
                    thread::sleep(Duration::from_millis(250 * (attempt + 1) as u64));
                }
            }
        }
    }

    Err(SpotCensorError::Http(last_err))
}

fn build_entries(
    audio: &[ParsedAudioEntry],
    embedded: &HashMap<String, CachedTrackMeta>,
    cache: &HashMap<String, CachedTrackMeta>,
    lyrics_urls: &HashMap<String, String>,
) -> Vec<TrackEntry> {
    let mut entries = Vec::with_capacity(audio.len());
    for item in audio {
        let meta = embedded
            .get(&item.ym_id)
            .or_else(|| cache.get(&item.ym_id));
        let Some(m) = meta else {
            continue;
        };
        if m.title.is_empty() || m.artists.is_empty() {
            continue;
        }
        entries.push(TrackEntry {
            ym_id: item.ym_id.clone(),
            audio_url: item.audio_url.clone(),
            version: item.version.clone(),
            title: m.title.clone(),
            artists: m.artists.clone(),
            album: m.album.clone(),
            cover_url: m.cover_url.clone(),
            lyrics_url: lyrics_urls.get(&item.ym_id).cloned(),
            duration_ms: item.duration_ms.or(m.duration_ms),
        });
    }
    entries
}

/// Merges multiple parsed `list_v2.json` sources while preserving earlier source priority.
pub fn merge_parsed_lists(lists: Vec<ParsedListV2>) -> ParsedListV2 {
    let mut merged = ParsedListV2::default();
    let mut seen_ids = HashSet::new();

    for list in lists {
        for entry in list.audio {
            if seen_ids.insert(entry.ym_id.clone()) {
                merged.audio.push(entry);
            }
        }
        for (tid, meta) in list.embedded_meta {
            merged.embedded_meta.entry(tid).or_insert(meta);
        }
        for (tid, url) in list.lyrics_urls {
            merged.lyrics_urls.entry(tid).or_insert(url);
        }
    }

    merged
}

/// Synchronizes `list_v2.json` sources and resolves missing metadata via Yandex Music API.
pub fn sync_database(
    paths: &AppPaths,
    extra_urls: &[String],
    index: &Arc<RwLock<TrackIndex>>,
    status: &Arc<RwLock<SyncStatus>>,
    logger: &Logger,
) -> Result<(), SpotCensorError> {
    if let Ok(mut st) = status.write() {
        if st.syncing {
            return Ok(());
        }
        st.syncing = true;
        st.last_error = None;
    }

    let res = sync_database_inner(paths, extra_urls, index, status, logger);

    if let Ok(mut st) = status.write() {
        st.syncing = false;
        if let Err(ref e) = res {
            st.last_error = Some(e.to_string());
        }
    }

    res
}

fn sync_database_inner(
    paths: &AppPaths,
    extra_urls: &[String],
    index: &Arc<RwLock<TrackIndex>>,
    status: &Arc<RwLock<SyncStatus>>,
    logger: &Logger,
) -> Result<(), SpotCensorError> {
    let agent = build_http_agent(25)?;
    let mut urls: Vec<String> = DEFAULT_LIST_URLS.iter().map(|s| (*s).to_string()).collect();
    for url in extra_urls {
        let trimmed = url.trim();
        if !trimmed.is_empty() && !urls.iter().any(|u| u == trimmed) {
            urls.push(trimmed.to_string());
        }
    }

    logger.info(&format!("Fetching {} list_v2.json source(s)...", urls.len()));

    let mut parsed_lists = Vec::new();
    let mut last_fetch_err: Option<SpotCensorError> = None;

    for (idx, url) in urls.iter().enumerate() {
        match agent
            .get(url)
            .call()
            .map_err(|e| SpotCensorError::Http(e.to_string()))
            .and_then(|r| r.into_string().map_err(|e| SpotCensorError::Http(e.to_string())))
            .and_then(|body| parse_list_v2(&body))
        {
            Ok(parsed_one) => {
                logger.info(&format!(
                    "Source #{} ({}) loaded: {} tracks",
                    idx + 1,
                    url,
                    parsed_one.audio.len()
                ));
                parsed_lists.push(parsed_one);
            }
            Err(err) => {
                logger.warn(&format!("Failed to load source #{} ({url}): {err}", idx + 1));
                last_fetch_err = Some(err);
            }
        }
    }

    if parsed_lists.is_empty() {
        return Err(last_fetch_err
            .unwrap_or_else(|| SpotCensorError::Http("no database sources available".to_string())));
    }

    let parsed = merge_parsed_lists(parsed_lists);
    let db_count = parsed.audio.len();
    let lyrics_count = parsed.lyrics_urls.len();
    let mut cache: HashMap<String, CachedTrackMeta> = load_json_or_default(&paths.db_cache_path);

    // Build an immediate index from embedded + cached metadata so matching works while missing IDs resolve.
    let initial_entries = build_entries(
        &parsed.audio,
        &parsed.embedded_meta,
        &cache,
        &parsed.lyrics_urls,
    );
    let initial_resolved = initial_entries.len();
    if let Ok(mut idx) = index.write() {
        *idx = TrackIndex::build(initial_entries);
    }
    if let Ok(mut st) = status.write() {
        st.db_count = db_count;
        st.resolved_count = initial_resolved;
        st.lyrics_count = lyrics_count;
        st.ready = initial_resolved > 0;
    }

    // Collect real YM IDs missing from both embedded metadata and local cache.
    let missing_ids: Vec<String> = parsed
        .audio
        .iter()
        .filter(|a| !parsed.embedded_meta.contains_key(&a.ym_id) && !cache.contains_key(&a.ym_id))
        .map(|a| a.ym_id.clone())
        .collect();

    if !missing_ids.is_empty() {
        logger.info(&format!(
            "Resolving {} track metadata entries via Yandex Music API...",
            missing_ids.len()
        ));

        let mut updated_batches = 0usize;
        for chunk in missing_ids.chunks(YM_BATCH_SIZE) {
            let refs: Vec<&str> = chunk.iter().map(String::as_str).collect();
            match fetch_ym_batch(&agent, &refs) {
                Ok(tracks) => {
                    for t in tracks {
                        let Some(tid) = value_to_string(&t.id) else {
                            continue;
                        };
                        let Some(raw_title) = t.title.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                            continue;
                        };
                        let artists: Vec<String> = t
                            .artists
                            .into_iter()
                            .filter_map(|a| a.name)
                            .map(|n| n.trim().to_string())
                            .filter(|n| !n.is_empty())
                            .collect();
                        if artists.is_empty() {
                            continue;
                        }
                        let title = match t.version.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                            Some(v) => format!("{raw_title} ({v})"),
                            None => raw_title,
                        };
                        let first_album = t.albums.into_iter().next();
                        let album = first_album
                            .as_ref()
                            .and_then(|a| a.title.as_deref())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        let cover_url = t
                            .cover_uri
                            .as_deref()
                            .and_then(normalize_cover_url)
                            .or_else(|| {
                                first_album
                                    .as_ref()
                                    .and_then(|a| a.cover_uri.as_deref())
                                    .and_then(normalize_cover_url)
                            });

                        cache.insert(
                            tid,
                            CachedTrackMeta {
                                title,
                                artists,
                                album,
                                cover_url,
                                duration_ms: t.duration_ms,
                            },
                        );
                    }
                    updated_batches += 1;
                    if updated_batches.is_multiple_of(5) {
                        let _ = save_json_atomic(&paths.db_cache_path, &cache);
                    }
                }
                Err(e) => {
                    logger.warn(&format!("YM batch resolve error: {e}"));
                }
            }
            thread::sleep(Duration::from_millis(80));
        }

        if let Err(e) = save_json_atomic(&paths.db_cache_path, &cache) {
            logger.warn(&format!("Failed to save db_cache.json: {e}"));
        }
    }

    let final_entries = build_entries(
        &parsed.audio,
        &parsed.embedded_meta,
        &cache,
        &parsed.lyrics_urls,
    );
    let resolved_count = final_entries.len();
    if let Ok(mut idx) = index.write() {
        *idx = TrackIndex::build(final_entries);
    }
    if let Ok(mut st) = status.write() {
        st.db_count = db_count;
        st.resolved_count = resolved_count;
        st.lyrics_count = lyrics_count;
        st.ready = resolved_count > 0;
    }

    logger.info(&format!(
        "DB sync complete: {resolved_count}/{db_count} tracks indexed."
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_list_v2_with_templates_versions_and_album_inheritance() {
        let sample = r#"{
          "sources": [
            {
              "supportedVersions": ">=2.0.0",
              "tracks": {
                "25168291": {
                  "__fckCensor": { "lyrics": "raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/lyrics/25168291.lrc" }
                },
                "600000001000000": {
                  "title": "Уле=Еле",
                  "artists": [{ "name": "GONE.Fludd" }, { "name": "M00NCHILD" }]
                }
              },
              "albums": {
                "11856084": {
                  "title": "Test Album",
                  "coverUri": "avatars.yandex.net/get-music-content/1/2/%%",
                  "volumes": [[{ "id": "600000001000000" }]]
                }
              },
              "tracksStorages": [
                {
                  "urlTemplate": "raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/%%",
                  "tracks": {
                    "25168291": { "url": "override_id", "v": 42, "durationMs": 225500 }
                  },
                  "trackIds": [
                    { "id": "25168291", "v": 1 },
                    { "id": "600000001000000", "v": 7 }
                  ]
                }
              ]
            },
            {
              "supportedVersions": ">=99.0.0",
              "tracksStorages": [
                {
                  "urlTemplate": "bad.example.com/%%",
                  "trackIds": [{ "id": "999999" }]
                }
              ]
            }
          ]
        }"#;

        let parsed = parse_list_v2(sample).expect("parse sample list_v2");
        assert_eq!(parsed.audio.len(), 2);

        let override_track = parsed
            .audio
            .iter()
            .find(|a| a.ym_id == "25168291")
            .expect("override track");
        assert_eq!(
            override_track.audio_url,
            "https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/override_id?v=42"
        );
        assert_eq!(override_track.duration_ms, Some(225500));

        let synth = parsed
            .embedded_meta
            .get("600000001000000")
            .expect("synthetic track meta");
        assert_eq!(synth.title, "Уле=Еле");
        assert_eq!(synth.album.as_deref(), Some("Test Album"));
        assert_eq!(
            synth.cover_url.as_deref(),
            Some("https://avatars.yandex.net/get-music-content/1/2/400x400")
        );
        assert_eq!(
            parsed.lyrics_urls.get("25168291").map(String::as_str),
            Some("https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/lyrics/25168291.lrc")
        );
    }

    #[test]
    fn merges_multiple_lists_preserving_primary_priority() {
        let primary = ParsedListV2 {
            audio: vec![ParsedAudioEntry {
                ym_id: "1".to_string(),
                audio_url: "https://primary.example/1".to_string(),
                version: Some("1".to_string()),
                duration_ms: Some(1000),
            }],
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        };
        let secondary = ParsedListV2 {
            audio: vec![
                ParsedAudioEntry {
                    ym_id: "1".to_string(),
                    audio_url: "https://secondary.example/1".to_string(),
                    version: Some("2".to_string()),
                    duration_ms: Some(2000),
                },
                ParsedAudioEntry {
                    ym_id: "2".to_string(),
                    audio_url: "https://secondary.example/2".to_string(),
                    version: None,
                    duration_ms: Some(3000),
                },
            ],
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        };

        let merged = merge_parsed_lists(vec![primary, secondary]);
        assert_eq!(merged.audio.len(), 2);
        assert_eq!(merged.audio[0].audio_url, "https://primary.example/1");
        assert_eq!(merged.audio[1].audio_url, "https://secondary.example/2");
    }
}
