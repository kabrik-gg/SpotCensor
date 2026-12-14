use std::collections::{HashMap, HashSet};
use std::io::{self, Read};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};

use crate::config::{load_json_or_default, save_json_atomic, AppPaths, Logger};
use crate::error::SpotCensorError;
use crate::normalize::{TrackEntry, TrackIndex};

pub const DEFAULT_LIST_URLS: &[&str] = &[
    "https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json",
    "https://raw.githubusercontent.com/Hazzz895/FckCensorData/main/list_v2.json",
    "https://raw.githubusercontent.com/seuyh/FckCensorDataAdditional/main/list_v2.json",
    "https://raw.githubusercontent.com/gagayhhad-tech/ym-liberty-db/main/list.json",
    "https://github.com/Mag1c3R/Yandex-Music-UnCensored-Tracks/tree/main/tracks",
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
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ParsedAudioEntry {
    pub ym_id: String,
    pub audio_url: String,
    pub fallback_urls: Vec<String>,
    pub version: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct ParsedListV2 {
    pub audio: Vec<ParsedAudioEntry>,
    pub embedded_meta: HashMap<String, CachedTrackMeta>,
    pub lyrics_urls: HashMap<String, String>,
}

/// In-memory HTTP ETag, parsed list, and host speed cache across periodic syncs.
#[derive(Debug, Default)]
pub struct SyncCache {
    etags: HashMap<String, String>,
    parsed_by_url: HashMap<String, ParsedListV2>,
    host_latency_ms: HashMap<String, u64>,
    last_probe_epoch: i64,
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
                if !is_safe_public_http_url(&full_url) {
                    continue;
                }
                if let Some(d) = dur {
                    storage_durations.insert(track_id.clone(), d);
                }
                seen.insert(track_id.clone(), audio.len());
                audio.push(ParsedAudioEntry {
                    ym_id: track_id,
                    audio_url: full_url,
                    fallback_urls: Vec::new(),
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
            if !is_safe_public_http_url(&full_url) {
                continue;
            }
            if let Some(d) = dur {
                storage_durations.insert(tid.clone(), d);
            }
            seen.insert(tid.clone(), audio.len());
            audio.push(ParsedAudioEntry {
                ym_id: tid,
                audio_url: full_url,
                fallback_urls: Vec::new(),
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
            let lrc_url = ensure_https(lrc_raw);
            if is_safe_public_http_url(&lrc_url) {
                lyrics_urls.insert(tid.clone(), lrc_url);
            }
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
        let duration_ms = meta
            .duration_ms
            .or_else(|| storage_durations.get(&tid).copied());

        embedded_meta.insert(
            tid,
            CachedTrackMeta {
                title: full_title,
                artists,
                album: album_title,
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

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let is_cgnat = o[0] == 100 && (o[1] & 0xC0) == 64;
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || o[0] == 0
        || o[0] >= 240
        || is_cgnat)
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ipv4(v4);
            }
            if !v6.is_loopback() && !v6.is_unspecified() {
                if let Some(v4) = v6.to_ipv4() {
                    return is_public_ipv4(v4);
                }
            }
            let s = v6.segments();
            let is_ula = (s[0] & 0xfe00) == 0xfc00;
            let is_link_local = (s[0] & 0xffc0) == 0xfe80;
            let is_site_local = (s[0] & 0xffc0) == 0xfec0;
            !(v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || is_ula
                || is_link_local
                || is_site_local)
        }
    }
}

struct PublicIpResolver;

impl ureq::Resolver for PublicIpResolver {
    fn resolve(&self, netloc: &str) -> io::Result<Vec<SocketAddr>> {
        let addrs: Vec<SocketAddr> = netloc
            .to_socket_addrs()?
            .filter(|a| is_public_ip(a.ip()))
            .collect();
        if addrs.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "blocked non-public target address",
            ));
        }
        Ok(addrs)
    }
}

fn is_all_numeric_ipv4_shorthand(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    !labels.is_empty()
        && labels.iter().all(|label| {
            !label.is_empty()
                && (label.bytes().all(|b| b.is_ascii_digit())
                    || label
                        .strip_prefix("0x")
                        .or_else(|| label.strip_prefix("0X"))
                        .is_some_and(|hex| !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit())))
        })
}

/// Extracts a normalized lowercase hostname from an HTTP/HTTPS URL.
pub fn extract_host(url: &str) -> Option<String> {
    let parsed = Url::parse(url.trim()).ok()?;
    let host = parsed.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// Returns true only for public `http://` or `https://` URLs (blocks local/private/metadata SSRF).
pub fn is_safe_public_http_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return false;
    }
    let Some((scheme, after_scheme)) = trimmed.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let raw_authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    if raw_authority.contains('\\') {
        return false;
    }

    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }

    match parsed.host() {
        Some(Host::Ipv4(ip)) => is_public_ipv4(ip),
        Some(Host::Ipv6(ip)) => is_public_ip(IpAddr::V6(ip)),
        Some(Host::Domain(dom)) => {
            let d = dom.trim_end_matches('.').to_ascii_lowercase();
            if d.is_empty()
                || !d.contains('.')
                || d == "localhost"
                || d.ends_with(".localhost")
                || d.ends_with(".local")
                || d.ends_with(".internal")
                || d.ends_with(".home.arpa")
                || is_all_numeric_ipv4_shorthand(&d)
            {
                return false;
            }
            if let Ok(ip) = d.parse::<Ipv4Addr>() {
                return is_public_ipv4(ip);
            }
            true
        }
        None => false,
    }
}

/// Strips query, fragment, and userinfo from URLs before logging or returning error strings.
pub fn sanitize_url_for_log(raw_url: &str) -> String {
    if let Ok(mut parsed) = Url::parse(raw_url.trim()) {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.set_query(None);
        parsed.set_fragment(None);
        parsed.into()
    } else {
        raw_url
            .split(['?', '#'])
            .next()
            .unwrap_or("<invalid-url>")
            .chars()
            .take(120)
            .collect()
    }
}

/// Converts a `ureq::Error` into `SpotCensorError::Http` without leaking query secrets.
pub fn sanitize_ureq_error(url: &str, err: ureq::Error) -> SpotCensorError {
    let clean = sanitize_url_for_log(url);
    match err {
        ureq::Error::Status(code, _) => SpotCensorError::Http(format!("{clean}: status code {code}")),
        ureq::Error::Transport(t) => SpotCensorError::Http(format!("{clean}: {:?}", t.kind())),
    }
}

/// Executes an HTTP GET validating every redirect target against `is_safe_public_http_url`.
pub fn safe_get(
    agent: &ureq::Agent,
    url: &str,
    headers: &[(&str, &str)],
) -> Result<ureq::Response, SpotCensorError> {
    const MAX_REDIRECTS: usize = 5;
    let mut current = url.trim().to_string();

    for _hop in 0..=MAX_REDIRECTS {
        if !is_safe_public_http_url(&current) {
            return Err(SpotCensorError::Http(format!(
                "blocked unsafe URL: {}",
                sanitize_url_for_log(&current)
            )));
        }

        let mut req = agent.get(&current);
        for &(k, v) in headers {
            req = req.set(k, v);
        }

        let resp = req.call().map_err(|e| sanitize_ureq_error(&current, e))?;
        let status = resp.status();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(loc) = resp.header("Location") else {
                return Err(SpotCensorError::Http(format!(
                    "{}: redirect {status} missing Location",
                    sanitize_url_for_log(&current)
                )));
            };
            let base = Url::parse(&current)
                .map_err(|e| SpotCensorError::Http(format!("invalid redirect base: {e}")))?;
            let next = base
                .join(loc.trim())
                .map_err(|e| SpotCensorError::Http(format!("invalid redirect Location: {e}")))?;
            current = next.into();
            continue;
        }

        return Ok(resp);
    }

    Err(SpotCensorError::Http(format!(
        "{}: too many redirects",
        sanitize_url_for_log(&current)
    )))
}

const JSDELIVR_MIRROR_HOSTS: &[&str] = &[
    "gcore.jsdelivr.net",
    "fastly.jsdelivr.net",
    "cdn.jsdelivr.net",
];

/// Converts a `raw.githubusercontent.com` URL into fast jsDelivr CDN mirror URLs.
pub fn github_raw_to_jsdelivr_mirrors(url: &str) -> Vec<String> {
    let (base, query) = match url.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (url, None),
    };
    let Some((scheme, after_scheme)) = base.split_once("://") else {
        return Vec::new();
    };
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return Vec::new();
    }
    let Some((host, path)) = after_scheme.split_once('/') else {
        return Vec::new();
    };
    if !host.eq_ignore_ascii_case("raw.githubusercontent.com") {
        return Vec::new();
    }

    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() < 4 {
        return Vec::new();
    }
    let owner = segs[0];
    let repo = segs[1];
    let (branch, file_path) =
        if segs.get(2) == Some(&"refs") && segs.get(3) == Some(&"heads") && segs.len() >= 6 {
            (segs[4], segs[5..].join("/"))
        } else {
            (segs[2], segs[3..].join("/"))
        };
    if file_path.is_empty() {
        return Vec::new();
    }

    let suffix = match query.filter(|q| !q.is_empty()) {
        Some(q) => format!("?{q}"),
        None => String::new(),
    };

    JSDELIVR_MIRROR_HOSTS
        .iter()
        .map(|cdn| format!("https://{cdn}/gh/{owner}/{repo}@{branch}/{file_path}{suffix}"))
        .collect()
}

/// Parses `https://github.com/<owner>/<repo>/tree/<branch>/<dir_path>` into its components.
fn parse_github_tree_url(url: &str) -> Option<(String, String, String, String)> {
    let trimmed = url.trim();
    let without_query = trimmed.split(['?', '#']).next()?.trim_end_matches('/');
    let after_scheme = without_query.strip_prefix("https://")?;
    let (host, path) = after_scheme.split_once('/')?;
    if !host.eq_ignore_ascii_case("github.com") {
        return None;
    }
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() < 5 || segs[2] != "tree" {
        return None;
    }
    let owner = segs[0];
    let repo = segs[1];
    let branch = segs[3];
    let dir_segs = &segs[4..];
    if [owner, repo, branch]
        .iter()
        .chain(dir_segs.iter())
        .any(|s| s.is_empty() || *s == "." || *s == "..")
    {
        return None;
    }
    Some((
        owner.to_string(),
        repo.to_string(),
        branch.to_string(),
        dir_segs.join("/"),
    ))
}

/// Parses a GitHub directory HTML listing (`https://github.com/.../tree/<branch>/<dir>`)
/// containing numeric audio filenames such as `<ym_id>.mp3` or `<ym_id>.m4a`.
pub fn parse_github_tree_source(url: &str, html: &str) -> Result<ParsedListV2, SpotCensorError> {
    let Some((owner, repo, branch, dir_path)) = parse_github_tree_url(url) else {
        return Err(SpotCensorError::Http(
            "invalid GitHub tree URL".to_string(),
        ));
    };

    let needle = format!("{dir_path}/");
    let bytes = html.as_bytes();
    let mut seen = HashSet::new();
    let mut audio = Vec::new();
    let mut search_from = 0usize;

    while let Some(rel) = html[search_from..].find(&needle) {
        let after = search_from + rel + needle.len();
        search_from = after;

        let mut digit_end = after;
        while digit_end < bytes.len() && bytes[digit_end].is_ascii_digit() && digit_end - after < 15 {
            digit_end += 1;
        }
        let digit_len = digit_end - after;
        if digit_len == 0 || digit_len > 15 || (digit_end < bytes.len() && bytes[digit_end].is_ascii_digit()) {
            continue;
        }
        if bytes.len().saturating_sub(digit_end) < 4 {
            continue;
        }
        let ext_bytes = &bytes[digit_end..digit_end + 4];
        let ext_lower = if ext_bytes.eq_ignore_ascii_case(b".mp3") {
            "mp3"
        } else if ext_bytes.eq_ignore_ascii_case(b".m4a") {
            "m4a"
        } else {
            continue;
        };

        let end_pos = digit_end + 4;
        if end_pos < bytes.len() {
            let next_b = bytes[end_pos];
            if next_b.is_ascii_alphanumeric() || matches!(next_b, b'/' | b'-' | b'_' | b'.') {
                continue;
            }
        }

        let ym_id = &html[after..digit_end];
        if !seen.insert(ym_id.to_string()) {
            continue;
        }

        let audio_url = format!(
            "https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{dir_path}/{ym_id}.{ext_lower}"
        );
        if !is_safe_public_http_url(&audio_url) {
            continue;
        }

        audio.push(ParsedAudioEntry {
            ym_id: ym_id.to_string(),
            audio_url,
            fallback_urls: Vec::new(),
            version: None,
            duration_ms: None,
        });
    }

    if audio.is_empty() {
        return Err(SpotCensorError::Http(
            "no audio tracks found in GitHub tree listing".to_string(),
        ));
    }

    Ok(ParsedListV2 {
        audio,
        embedded_meta: HashMap::new(),
        lyrics_urls: HashMap::new(),
    })
}

/// Parses GitHub Git Trees API JSON (`https://api.github.com/repos/<owner>/<repo>/git/trees/<branch>?recursive=1`)
/// for numeric audio filenames under `<dir_path>/` preserving original filename casing.
pub fn parse_github_tree_api(url: &str, json_str: &str) -> Result<(ParsedListV2, bool), SpotCensorError> {
    let Some((owner, repo, branch, dir_path)) = parse_github_tree_url(url) else {
        return Err(SpotCensorError::Http("invalid GitHub tree URL".to_string()));
    };
    let val: Value = serde_json::from_str(json_str)?;
    let truncated = val.get("truncated").and_then(Value::as_bool).unwrap_or(false);
    let Some(tree) = val.get("tree").and_then(Value::as_array) else {
        return Err(SpotCensorError::Http("GitHub tree API missing tree array".to_string()));
    };

    let prefix = format!("{dir_path}/");
    let mut seen = HashSet::new();
    let mut audio = Vec::new();

    for item in tree {
        if item.get("type").and_then(Value::as_str) != Some("blob") {
            continue;
        }
        let Some(path) = item.get("path").and_then(Value::as_str) else {
            continue;
        };
        let Some(file_name) = path.strip_prefix(&prefix) else {
            continue;
        };
        if file_name.contains('/') {
            continue;
        }
        let Some((stem, ext)) = file_name.rsplit_once('.') else {
            continue;
        };
        if stem.is_empty()
            || stem.len() > 15
            || !stem.bytes().all(|b| b.is_ascii_digit())
            || (!ext.eq_ignore_ascii_case("mp3") && !ext.eq_ignore_ascii_case("m4a"))
        {
            continue;
        }
        if !seen.insert(stem.to_string()) {
            continue;
        }
        let audio_url = format!(
            "https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{dir_path}/{file_name}"
        );
        if !is_safe_public_http_url(&audio_url) {
            continue;
        }
        audio.push(ParsedAudioEntry {
            ym_id: stem.to_string(),
            audio_url,
            fallback_urls: Vec::new(),
            version: None,
            duration_ms: None,
        });
    }

    if audio.is_empty() {
        return Err(SpotCensorError::Http(
            "no audio tracks found in GitHub tree API".to_string(),
        ));
    }

    Ok((
        ParsedListV2 {
            audio,
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        },
        truncated,
    ))
}

fn parse_source_for_url(url: &str, body: &str) -> Result<ParsedListV2, SpotCensorError> {
    if parse_github_tree_url(url).is_some() {
        parse_github_tree_source(url, body)
    } else {
        parse_source_list(body)
    }
}

/// Parses either a `list_v2.json` (`sources`) or a flat `ym-liberty-db` `list.json` (`tracks`).
pub fn parse_source_list(json_str: &str) -> Result<ParsedListV2, SpotCensorError> {
    let value: Value = serde_json::from_str(json_str)?;
    if value.get("sources").is_some() {
        return parse_list_v2(json_str);
    }

    if let Some(tracks_obj) = value.get("tracks").and_then(Value::as_object) {
        let mut seen = HashSet::new();
        let mut audio = Vec::with_capacity(tracks_obj.len());
        for (raw_id, val) in tracks_obj {
            let tid = raw_id.trim();
            if tid.is_empty() || !seen.insert(tid.to_string()) {
                continue;
            }
            let (raw_url, ver, dur) = match val {
                Value::String(s) => (Some(s.clone()), None, None),
                Value::Object(obj) => (
                    obj.get("url").and_then(value_to_string),
                    obj.get("v").and_then(value_to_string),
                    obj.get("durationMs").and_then(Value::as_u64),
                ),
                _ => (None, None, None),
            };
            let Some(url) = raw_url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty()) else {
                continue;
            };
            let full_url = ensure_https(&append_version_param(&url, ver.as_deref()));
            if !is_safe_public_http_url(&full_url) {
                continue;
            }
            audio.push(ParsedAudioEntry {
                ym_id: tid.to_string(),
                audio_url: full_url,
                fallback_urls: Vec::new(),
                version: ver,
                duration_ms: dur,
            });
        }
        return Ok(ParsedListV2 {
            audio,
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        });
    }

    Err(SpotCensorError::Http(
        "unrecognized source list format (expected 'sources' or 'tracks')".to_string(),
    ))
}

pub fn build_http_agent(read_timeout_secs: u64) -> Result<ureq::Agent, SpotCensorError> {
    build_http_agent_with_timeouts(10, read_timeout_secs)
}

pub fn build_http_agent_with_timeouts(
    connect_timeout_secs: u64,
    read_timeout_secs: u64,
) -> Result<ureq::Agent, SpotCensorError> {
    let tls = native_tls::TlsConnector::new()
        .map_err(|e| SpotCensorError::Http(format!("tls init failed: {e}")))?;
    Ok(ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(connect_timeout_secs))
        .timeout_read(Duration::from_secs(read_timeout_secs))
        .timeout_write(Duration::from_secs(10))
        .redirects(0)
        .resolver(PublicIpResolver)
        .user_agent(concat!("SpotCensor/", env!("CARGO_PKG_VERSION")))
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
            fallback_urls: item.fallback_urls.clone(),
            version: item.version.clone(),
            title: m.title.clone(),
            artists: m.artists.clone(),
            album: m.album.clone(),
            lyrics_url: lyrics_urls.get(&item.ym_id).cloned(),
            duration_ms: item.duration_ms.or(m.duration_ms),
        });
    }
    entries
}

fn probe_host_latencies(lists: &[ParsedListV2], logger: &Logger) -> HashMap<String, u64> {
    const PROBE_BYTES: usize = 131_072;

    let mut sample_urls: HashMap<String, String> = HashMap::new();
    for list in lists {
        for entry in &list.audio {
            if let Some(host) = extract_host(&entry.audio_url) {
                sample_urls
                    .entry(host)
                    .or_insert_with(|| entry.audio_url.clone());
            }
            for mirror in github_raw_to_jsdelivr_mirrors(&entry.audio_url) {
                if let Some(host) = extract_host(&mirror) {
                    sample_urls.entry(host).or_insert(mirror);
                }
            }
        }
    }
    if sample_urls.is_empty() {
        return HashMap::new();
    }

    let Ok(agent) = build_http_agent(6) else {
        return HashMap::new();
    };

    let mut probed: Vec<(String, u64)> = thread::scope(|scope| {
        let handles: Vec<_> = sample_urls
            .iter()
            .map(|(host, url)| {
                let agent = &agent;
                let host = host.clone();
                let url = url.as_str();
                scope.spawn(move || {
                    let started = std::time::Instant::now();
                    let range_hdr = format!("bytes=0-{}", PROBE_BYTES - 1);
                    let resp = safe_get(agent, url, &[("Range", &range_hdr)]).ok()?;
                    let mut buf = Vec::with_capacity(PROBE_BYTES);
                    resp.into_reader()
                        .take(PROBE_BYTES as u64)
                        .read_to_end(&mut buf)
                        .ok()?;
                    if buf.len() < 1024 {
                        return None;
                    }
                    if crate::downloader::detect_audio_format(&buf).is_err() {
                        return None;
                    }
                    let elapsed_ms = started.elapsed().as_millis().max(1) as u64;
                    let score_ms = if buf.len() < PROBE_BYTES {
                        elapsed_ms.saturating_mul(PROBE_BYTES as u64) / (buf.len() as u64)
                    } else {
                        elapsed_ms
                    };
                    Some((host, score_ms))
                })
            })
            .collect();

        handles
            .into_iter()
            .filter_map(|h| h.join().ok().flatten())
            .collect()
    });

    probed.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

    if !probed.is_empty() {
        let summary = probed
            .iter()
            .map(|(h, ms)| format!("{h}={ms}ms"))
            .collect::<Vec<_>>()
            .join(", ");
        logger.info(&format!("Host speed probe (128KB): {summary}"));
    }

    probed.into_iter().collect()
}

/// Merges multiple parsed track lists, deduplicating by `ym_id` and preferring the fastest healthy host.
pub fn merge_parsed_lists_with_latency(
    lists: Vec<ParsedListV2>,
    host_latency_ms: &HashMap<String, u64>,
) -> ParsedListV2 {
    let mut id_order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, Vec<(usize, ParsedAudioEntry)>> = HashMap::new();
    let mut embedded_meta = HashMap::new();
    let mut lyrics_urls = HashMap::new();

    for (source_idx, list) in lists.into_iter().enumerate() {
        for entry in list.audio {
            if !by_id.contains_key(&entry.ym_id) {
                id_order.push(entry.ym_id.clone());
            }
            by_id
                .entry(entry.ym_id.clone())
                .or_default()
                .push((source_idx, entry));
        }
        for (tid, meta) in list.embedded_meta {
            embedded_meta.entry(tid).or_insert(meta);
        }
        for (tid, url) in list.lyrics_urls {
            lyrics_urls.entry(tid).or_insert(url);
        }
    }

    let mut audio = Vec::with_capacity(id_order.len());
    for tid in id_order {
        let Some(candidates) = by_id.remove(&tid) else {
            continue;
        };

        // Keep stable version/duration from highest-priority source so mirror jitter never invalidates cache.
        let stable_version = candidates.iter().find_map(|(_, c)| c.version.clone());
        let stable_duration = candidates.iter().find_map(|(_, c)| c.duration_ms);

        let mut seen_urls = HashSet::new();
        let mut unique_candidates: Vec<(u64, usize, usize, String)> = Vec::new();
        for (source_idx, c) in candidates {
            let mirrors = github_raw_to_jsdelivr_mirrors(&c.audio_url);
            let expanded = mirrors
                .into_iter()
                .enumerate()
                .chain(std::iter::once((10usize, c.audio_url)));
            for (mirror_rank, url) in expanded {
                if seen_urls.insert(url.clone()) {
                    let latency = extract_host(&url)
                        .and_then(|h| host_latency_ms.get(&h).copied())
                        .unwrap_or(u64::MAX);
                    unique_candidates.push((latency, source_idx, mirror_rank, url));
                }
            }
        }

        unique_candidates
            .sort_by_key(|(latency, source_idx, mirror_rank, _)| (*latency, *source_idx, *mirror_rank));
        let mut urls_iter = unique_candidates.into_iter().map(|(_, _, _, u)| u);
        let Some(primary_url) = urls_iter.next() else {
            continue;
        };
        let fallback_urls: Vec<String> = urls_iter.take(4).collect();

        audio.push(ParsedAudioEntry {
            ym_id: tid,
            audio_url: primary_url,
            fallback_urls,
            version: stable_version,
            duration_ms: stable_duration,
        });
    }

    ParsedListV2 {
        audio,
        embedded_meta,
        lyrics_urls,
    }
}

/// Synchronizes `list_v2.json` sources and resolves missing metadata via Yandex Music API.
struct SyncStatusGuard<'a> {
    status: &'a Arc<RwLock<SyncStatus>>,
}

impl Drop for SyncStatusGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut st) = self.status.write() {
            st.syncing = false;
        }
    }
}

pub fn sync_database(
    paths: &AppPaths,
    extra_urls: &[String],
    index: &Arc<RwLock<TrackIndex>>,
    status: &Arc<RwLock<SyncStatus>>,
    sync_cache: &Mutex<SyncCache>,
    force: bool,
    logger: &Logger,
) -> Result<(), SpotCensorError> {
    if let Ok(mut st) = status.write() {
        if st.syncing {
            return Ok(());
        }
        st.syncing = true;
        st.last_error = None;
    }
    let _guard = SyncStatusGuard { status };

    let res = sync_database_inner(paths, extra_urls, index, status, sync_cache, force, logger);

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
    sync_cache: &Mutex<SyncCache>,
    force: bool,
    logger: &Logger,
) -> Result<(), SpotCensorError> {
    let agent = build_http_agent(25)?;
    let mut urls: Vec<String> = DEFAULT_LIST_URLS.iter().map(|s| (*s).to_string()).collect();
    for url in extra_urls {
        let trimmed = url.trim();
        if !trimmed.is_empty() && !urls.iter().any(|u| u == trimmed) {
            if is_safe_public_http_url(trimmed) {
                urls.push(trimmed.to_string());
            } else {
                logger.warn(&format!("Skipped unsafe extra_list_urls entry: {trimmed}"));
            }
        }
    }

    let now_epoch = chrono::Utc::now().timestamp();
    let (prev_etags, prev_parsed, prev_latency, last_probe_epoch) = sync_cache
        .lock()
        .map(|sc| {
            (
                sc.etags.clone(),
                sc.parsed_by_url.clone(),
                sc.host_latency_ms.clone(),
                sc.last_probe_epoch,
            )
        })
        .unwrap_or_default();

    logger.info(&format!("Fetching {} track list source(s)...", urls.len()));

    let mut parsed_lists = Vec::new();
    let mut new_etags = HashMap::new();
    let mut new_parsed = HashMap::new();
    let mut any_changed = false;
    let mut last_fetch_err: Option<SpotCensorError> = None;

    for (idx, url) in urls.iter().enumerate() {
        let mut req_headers: Vec<(&str, &str)> = Vec::new();
        if !force {
            if let (Some(etag), Some(_)) = (prev_etags.get(url), prev_parsed.get(url)) {
                req_headers.push(("If-None-Match", etag.as_str()));
            }
        }

        if let Some((owner, repo, branch, _)) = parse_github_tree_url(url) {
            let api_url = format!(
                "https://api.github.com/repos/{owner}/{repo}/git/trees/{branch}?recursive=1"
            );
            let mut api_headers = vec![("Accept", "application/vnd.github+json")];
            if !force {
                if let (Some(etag), Some(_)) = (prev_etags.get(url), prev_parsed.get(url)) {
                    api_headers.push(("If-None-Match", etag.as_str()));
                }
            }
            if let Ok(resp) = safe_get(&agent, &api_url, &api_headers) {
                if resp.status() == 304 {
                    if let Some(cached_one) = prev_parsed.get(url).cloned() {
                        if let Some(etag) = prev_etags.get(url) {
                            new_etags.insert(url.clone(), etag.clone());
                        }
                        new_parsed.insert(url.clone(), cached_one.clone());
                        parsed_lists.push(cached_one);
                        continue;
                    }
                } else {
                    let api_etag = resp
                        .header("ETag")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    if let Ok(body) = resp.into_string() {
                        if let Ok((parsed_one, false)) = parse_github_tree_api(url, &body) {
                            logger.info(&format!(
                                "Source #{} ({}) loaded via GitHub API: {} tracks",
                                idx + 1,
                                url,
                                parsed_one.audio.len()
                            ));
                            if let Some(tag) = api_etag {
                                new_etags.insert(url.clone(), tag);
                            }
                            new_parsed.insert(url.clone(), parsed_one.clone());
                            any_changed = true;
                            parsed_lists.push(parsed_one);
                            continue;
                        }
                    }
                }
            }
        }

        match safe_get(&agent, url, &req_headers) {
            Ok(resp) if resp.status() == 304 => {
                if let Some(cached_one) = prev_parsed.get(url).cloned() {
                    if let Some(etag) = prev_etags.get(url) {
                        new_etags.insert(url.clone(), etag.clone());
                    }
                    new_parsed.insert(url.clone(), cached_one.clone());
                    parsed_lists.push(cached_one);
                }
            }
            Ok(resp) => {
                let etag = resp
                    .header("ETag")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let parsed_res = resp
                    .into_string()
                    .map_err(|e| SpotCensorError::Http(e.to_string()))
                    .and_then(|body| parse_source_for_url(url, &body));
                match parsed_res {
                    Ok(parsed_one) => {
                        logger.info(&format!(
                            "Source #{} ({}) loaded: {} tracks",
                            idx + 1,
                            url,
                            parsed_one.audio.len()
                        ));
                        if let Some(tag) = etag {
                            new_etags.insert(url.clone(), tag);
                        }
                        new_parsed.insert(url.clone(), parsed_one.clone());
                        any_changed = true;
                        parsed_lists.push(parsed_one);
                    }
                    Err(err) => {
                        logger.warn(&format!("Failed to load source #{} ({url}): {err}", idx + 1));
                        if let Some(cached_one) = prev_parsed.get(url).cloned() {
                            if let Some(tag) = prev_etags.get(url) {
                                new_etags.insert(url.clone(), tag.clone());
                            }
                            new_parsed.insert(url.clone(), cached_one.clone());
                            parsed_lists.push(cached_one);
                        } else {
                            last_fetch_err = Some(err);
                        }
                    }
                }
            }
            Err(err) => {
                let http_err = SpotCensorError::Http(err.to_string());
                logger.warn(&format!(
                    "Failed to load source #{} ({url}): {http_err}",
                    idx + 1
                ));
                if let Some(cached_one) = prev_parsed.get(url).cloned() {
                    if let Some(tag) = prev_etags.get(url) {
                        new_etags.insert(url.clone(), tag.clone());
                    }
                    new_parsed.insert(url.clone(), cached_one.clone());
                    parsed_lists.push(cached_one);
                } else {
                    last_fetch_err = Some(http_err);
                }
            }
        }
    }

    if parsed_lists.is_empty() {
        return Err(last_fetch_err
            .unwrap_or_else(|| SpotCensorError::Http("no database sources available".to_string())));
    }

    let need_probe = force || prev_latency.is_empty() || now_epoch - last_probe_epoch >= 3 * 3600;
    let already_ready = status.read().is_ok_and(|s| s.ready);
    if !force && !any_changed && !need_probe && already_ready {
        if let Ok(mut sc) = sync_cache.lock() {
            sc.etags = new_etags;
            sc.parsed_by_url = new_parsed;
        }
        logger.info(&format!(
            "DB sync: all {} source(s) unchanged (304 Not Modified).",
            parsed_lists.len()
        ));
        return Ok(());
    }

    let (host_latency, probe_epoch) = if need_probe {
        (probe_host_latencies(&parsed_lists, logger), now_epoch)
    } else {
        (prev_latency, last_probe_epoch)
    };
    if let Ok(mut sc) = sync_cache.lock() {
        sc.etags = new_etags;
        sc.parsed_by_url = new_parsed;
        sc.host_latency_ms = host_latency.clone();
        sc.last_probe_epoch = probe_epoch;
    }

    let parsed = merge_parsed_lists_with_latency(parsed_lists, &host_latency);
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
                        cache.insert(
                            tid,
                            CachedTrackMeta {
                                title,
                                artists,
                                album,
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
                fallback_urls: Vec::new(),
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
                    fallback_urls: Vec::new(),
                    version: Some("2".to_string()),
                    duration_ms: Some(2000),
                },
                ParsedAudioEntry {
                    ym_id: "2".to_string(),
                    audio_url: "https://secondary.example/2".to_string(),
                    fallback_urls: Vec::new(),
                    version: None,
                    duration_ms: Some(3000),
                },
            ],
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        };

        let merged = merge_parsed_lists_with_latency(vec![primary, secondary], &HashMap::new());
        assert_eq!(merged.audio.len(), 2);
        assert_eq!(merged.audio[0].audio_url, "https://primary.example/1");
        assert_eq!(
            merged.audio[0].fallback_urls,
            vec!["https://secondary.example/1".to_string()]
        );
        assert_eq!(merged.audio[1].audio_url, "https://secondary.example/2");
    }

    #[test]
    fn extract_host_parses_domain_and_strips_port_and_userinfo() {
        assert_eq!(
            extract_host("https://user:pass@Raw.GitHubUserContent.com:8443/a/b?v=1#x").as_deref(),
            Some("raw.githubusercontent.com")
        );
        assert_eq!(
            extract_host("https://huggingface.co/datasets/naloz/YMliberty/resolve/main/tracks/1.mp3")
                .as_deref(),
            Some("huggingface.co")
        );
        assert_eq!(extract_host("not-a-url"), None);
    }

    #[test]
    fn parses_flat_list_json_format() {
        let sample = r#"{
          "tracks": {
            "17198343": "https://huggingface.co/datasets/naloz/YMliberty/resolve/main/tracks/17198343.mp3",
            "148716946": { "url": "raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/148716946", "v": 3, "durationMs": 185000 },
            "": "https://example.com/skip.mp3"
          }
        }"#;

        let parsed = parse_source_list(sample).expect("parse flat list.json");
        assert_eq!(parsed.audio.len(), 2);
        let hf = parsed
            .audio
            .iter()
            .find(|e| e.ym_id == "17198343")
            .expect("hf entry");
        assert_eq!(
            hf.audio_url,
            "https://huggingface.co/datasets/naloz/YMliberty/resolve/main/tracks/17198343.mp3"
        );
        let gh = parsed
            .audio
            .iter()
            .find(|e| e.ym_id == "148716946")
            .expect("gh entry");
        assert_eq!(
            gh.audio_url,
            "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/148716946?v=3"
        );
        assert_eq!(gh.version.as_deref(), Some("3"));
        assert_eq!(gh.duration_ms, Some(185000));
    }

    #[test]
    fn merges_lists_deduplicating_and_picking_fastest_host_with_fallbacks() {
        let primary = ParsedListV2 {
            audio: vec![ParsedAudioEntry {
                ym_id: "100".to_string(),
                audio_url: "https://slow.example/tracks/100".to_string(),
                fallback_urls: Vec::new(),
                version: Some("v-primary".to_string()),
                duration_ms: Some(210_000),
            }],
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        };
        let secondary = ParsedListV2 {
            audio: vec![
                ParsedAudioEntry {
                    ym_id: "100".to_string(),
                    audio_url: "https://fast.example/tracks/100.mp3".to_string(),
                    fallback_urls: Vec::new(),
                    version: Some("v-secondary".to_string()),
                    duration_ms: Some(999_999),
                },
                ParsedAudioEntry {
                    ym_id: "200".to_string(),
                    audio_url: "https://fast.example/tracks/200.mp3".to_string(),
                    fallback_urls: Vec::new(),
                    version: None,
                    duration_ms: None,
                },
            ],
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        };

        let mut latencies = HashMap::new();
        latencies.insert("slow.example".to_string(), 450);
        latencies.insert("fast.example".to_string(), 120);

        let merged = merge_parsed_lists_with_latency(vec![primary, secondary], &latencies);
        assert_eq!(merged.audio.len(), 2);

        let t100 = &merged.audio[0];
        assert_eq!(t100.ym_id, "100");
        assert_eq!(t100.audio_url, "https://fast.example/tracks/100.mp3");
        assert_eq!(
            t100.fallback_urls,
            vec!["https://slow.example/tracks/100".to_string()]
        );
        assert_eq!(t100.version.as_deref(), Some("v-primary"));
        assert_eq!(t100.duration_ms, Some(210_000));

        assert_eq!(merged.audio[1].ym_id, "200");
        assert!(merged.audio[1].fallback_urls.is_empty());
    }

    #[test]
    fn github_raw_to_jsdelivr_converts_refs_heads_and_short_urls() {
        let refs_url = "https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/25168291?v=42";
        let mirrors = github_raw_to_jsdelivr_mirrors(refs_url);
        assert_eq!(
            mirrors,
            vec![
                "https://gcore.jsdelivr.net/gh/fcensor-data/FkCensorData_01@main/tracks/25168291?v=42",
                "https://fastly.jsdelivr.net/gh/fcensor-data/FkCensorData_01@main/tracks/25168291?v=42",
                "https://cdn.jsdelivr.net/gh/fcensor-data/FkCensorData_01@main/tracks/25168291?v=42",
            ]
        );

        let short_url = "https://raw.githubusercontent.com/seuyh/FckCensorDataAdditional/main/tracks/123";
        let short_mirrors = github_raw_to_jsdelivr_mirrors(short_url);
        assert_eq!(
            short_mirrors[0],
            "https://gcore.jsdelivr.net/gh/seuyh/FckCensorDataAdditional@main/tracks/123"
        );

        assert!(github_raw_to_jsdelivr_mirrors("https://huggingface.co/a/b/c").is_empty());
    }

    #[test]
    fn safe_public_http_url_rejects_private_loopback_and_file_schemes() {
        assert!(is_safe_public_http_url(
            "https://raw.githubusercontent.com/fcensor-data/FkCensorData/main/list_v2.json"
        ));
        assert!(is_safe_public_http_url("http://198.51.100.20/track.mp3"));
        assert!(!is_safe_public_http_url("file:///C:/Windows/System32/cmd.exe"));
        assert!(!is_safe_public_http_url("https://localhost:41957/api/status"));
        assert!(!is_safe_public_http_url("http://127.0.0.1:41957/api/status"));
        assert!(!is_safe_public_http_url("http://169.254.169.254/latest/meta-data/"));
        assert!(!is_safe_public_http_url("http://10.0.0.5/track.mp3"));
        assert!(!is_safe_public_http_url("http://192.168.1.10/track.mp3"));
        assert!(!is_safe_public_http_url("http://[::1]:41957/"));
        assert!(!is_safe_public_http_url("https://intranet/secret"));
    }

    #[test]
    fn sync_cache_default_and_cloned_list_merge_consistently() {
        let cache = SyncCache::default();
        assert!(cache.etags.is_empty());
        assert!(cache.parsed_by_url.is_empty());
        let list = ParsedListV2 {
            audio: vec![ParsedAudioEntry {
                ym_id: "123".to_string(),
                audio_url: "https://cdn.example/123.mp3".to_string(),
                fallback_urls: Vec::new(),
                version: None,
                duration_ms: Some(180_000),
            }],
            embedded_meta: HashMap::new(),
            lyrics_urls: HashMap::new(),
        };
        let cloned = list.clone();
        let merged = merge_parsed_lists_with_latency(vec![cloned], &cache.host_latency_ms);
        assert_eq!(merged.audio.len(), 1);
        assert_eq!(merged.audio[0].ym_id, "123");
    }

    #[test]
    fn parses_github_tree_source_with_dedup_and_extensions() {
        let url = "https://github.com/Mag1c3R/Yandex-Music-UnCensored-Tracks/tree/main/tracks";
        let html = r#"
            {"name":"107773575.mp3","path":"tracks/107773575.mp3"}
            <a href="/Mag1c3R/Yandex-Music-UnCensored-Tracks/blob/main/tracks/107773575.mp3">107773575.mp3</a>
            {"name":"148490042.M4A","path":"tracks/148490042.M4A"}
            {"name":"readme.txt","path":"tracks/readme.txt"}
            {"name":"123abc.mp3","path":"tracks/123abc.mp3"}
            {"name":"9999999999999999.mp3","path":"tracks/9999999999999999.mp3"}
        "#;
        let parsed = parse_github_tree_source(url, html).expect("github tree parses");
        assert_eq!(parsed.audio.len(), 2);
        assert_eq!(parsed.audio[0].ym_id, "107773575");
        assert_eq!(
            parsed.audio[0].audio_url,
            "https://raw.githubusercontent.com/Mag1c3R/Yandex-Music-UnCensored-Tracks/main/tracks/107773575.mp3"
        );
        assert_eq!(parsed.audio[1].ym_id, "148490042");
        assert_eq!(
            parsed.audio[1].audio_url,
            "https://raw.githubusercontent.com/Mag1c3R/Yandex-Music-UnCensored-Tracks/main/tracks/148490042.m4a"
        );
    }

    #[test]
    fn ssrf_url_validation_blocks_bypasses_and_sanitizes_errors() {
        assert!(is_safe_public_http_url("https://raw.githubusercontent.com/a/b/main/c.json"));
        assert!(!is_safe_public_http_url("http://127.0.0.1\\@example.com/"));
        assert!(!is_safe_public_http_url("http://localhost./api"));
        assert!(!is_safe_public_http_url("http://127.1/api"));
        assert!(!is_safe_public_http_url("http://0177.0.0.1/api"));
        assert!(!is_safe_public_http_url("http://0x7f.0.0.1/api"));
        assert!(!is_safe_public_http_url("http://[::1]/api"));
        assert!(!is_safe_public_http_url("http://[::ffff:127.0.0.1]/api"));
        assert!(!is_safe_public_http_url("https://user:pass@example.com/"));

        assert_eq!(
            sanitize_url_for_log("https://api-v2.soundcloud.com/search?client_id=SECRET&q=a"),
            "https://api-v2.soundcloud.com/search"
        );
    }

    #[test]
    fn github_tree_parser_does_not_panic_on_non_ascii_after_digits() {
        let url = "https://github.com/Mag1c3R/Yandex-Music-UnCensored-Tracks/tree/main/tracks";
        let html = "tracks/12345.Прив tracks/67890.mp3";
        let parsed = parse_github_tree_source(url, html).expect("parses valid entry");
        assert_eq!(parsed.audio.len(), 1);
        assert_eq!(parsed.audio[0].ym_id, "67890");
    }

    #[test]
    fn github_tree_api_preserves_case_and_surfaces_truncated() {
        let url = "https://github.com/Mag1c3R/Yandex-Music-UnCensored-Tracks/tree/main/tracks";
        let json = r#"{
            "truncated": true,
            "tree": [
                {"path": "tracks/12345.M4A", "type": "blob"},
                {"path": "tracks/sub/999.mp3", "type": "blob"},
                {"path": "other/555.mp3", "type": "blob"}
            ]
        }"#;
        let (parsed, truncated) = parse_github_tree_api(url, json).expect("api parses");
        assert!(truncated);
        assert_eq!(parsed.audio.len(), 1);
        assert_eq!(
            parsed.audio[0].audio_url,
            "https://raw.githubusercontent.com/Mag1c3R/Yandex-Music-UnCensored-Tracks/main/tracks/12345.M4A"
        );
    }
}
