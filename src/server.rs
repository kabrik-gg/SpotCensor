use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::sync::mpsc::{self, TrySendError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

use crate::downloader::TagRequest;
use crate::normalize::TrackEntry;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackQuery {
    #[serde(default)]
    uri: String,
    title: String,
    #[serde(default)]
    artists: Vec<String>,
    album: Option<String>,
    duration_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct PrefetchBody {
    #[serde(default)]
    tracks: Vec<TrackQuery>,
}

#[derive(Debug, Deserialize)]
struct IgnoreBody {
    uri: String,
    ignore: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomBody {
    uri: String,
    file_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordBody {
    #[serde(default)]
    uri: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
    #[serde(default)]
    ym_id: String,
}

#[derive(Debug, Deserialize)]
struct WaveSettingsBody {
    #[serde(default)]
    character: Option<String>,
    #[serde(default)]
    language: Option<String>,
    #[serde(default)]
    mood: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WaveFeedbackBody {
    action: String,
    #[serde(default)]
    track_uri: Option<String>,
    #[serde(default)]
    artist: Option<String>,
    #[serde(default)]
    channel: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusResponse {
    enabled: bool,
    quiet_mode: bool,
    ready: bool,
    syncing: bool,
    generation: u64,
    db_count: usize,
    resolved_count: usize,
    lyrics_count: usize,
    cached_files: usize,
    cache_size_bytes: u64,
    tracks_dir: String,
    replaced_today: u64,
    replaced_total: u64,
    last_error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LyricsResponse {
    found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ym_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    synced_lyrics: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plain_lyrics: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    spotify_color_lyrics: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MatchResponse {
    matched: bool,
    ignored: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    ym_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    already_cached: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_album: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrepareResponse {
    matched: bool,
    ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    ym_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    already_cached: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SoundCloudPrepareQuery {
    #[serde(default)]
    uri: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artists: Vec<String>,
    #[serde(default)]
    album: Option<String>,
    #[serde(default)]
    duration_ms: Option<u64>,
    #[serde(default)]
    #[serde(alias = "saveToCustom")]
    save_to_automatic: Option<bool>,
    #[serde(default)]
    manual: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SoundCloudPrepareResponse {
    matched: bool,
    ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    ym_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sc_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sc_artist: Option<String>,
    saved_to_automatic: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotifyBody {
    #[serde(default)]
    title: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    warning: bool,
    #[serde(default = "default_true")]
    silent: bool,
}

mod prefetch;
use prefetch::{PrefetchJob, PrefetchPool};

/// Starts the local HTTP API server on `127.0.0.1:<port>` using a bounded worker pool.
pub fn spawn_server(state: Arc<AppState>, port: u16) -> Result<(), String> {
    const HTTP_WORKERS: usize = 16;
    const HTTP_QUEUE_CAP: usize = 64;

    let addr = format!("127.0.0.1:{port}");
    let listener = std::net::TcpListener::bind(&addr).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse {
            format!("ADDR_IN_USE:{addr}")
        } else {
            format!("failed to bind {addr}: {e}")
        }
    })?;
    let server = Server::from_listener(listener, None)
        .map_err(|e| format!("failed to create HTTP server on {addr}: {e}"))?;
    state
        .logger
        .info(crate::private_event!("HTTP API listening on http://{addr}"));

    let session_key =
        Arc::new(crate::ipc::random_key().map_err(|_| "Cannot initialize local authentication")?);
    let prefetch_pool = PrefetchPool::spawn(Arc::clone(&state));
    let (tx, rx) = mpsc::sync_channel::<Request>(HTTP_QUEUE_CAP);
    let shared_rx = Arc::new(Mutex::new(rx));

    for _ in 0..HTTP_WORKERS {
        let st = Arc::clone(&state);
        let pool = Arc::clone(&prefetch_pool);
        let worker_rx = Arc::clone(&shared_rx);
        let session_key = Arc::clone(&session_key);
        thread::spawn(move || loop {
            let req = {
                let Ok(guard) = worker_rx.lock() else {
                    return;
                };
                match guard.recv() {
                    Ok(r) => r,
                    Err(_) => return,
                }
            };
            handle_request(req, &st, &pool, port, &session_key);
        });
    }

    thread::spawn(move || {
        for request in server.incoming_requests() {
            if let Err(TrySendError::Full(req)) = tx.try_send(request) {
                send_json(
                    req,
                    503,
                    &serde_json::json!({ "error": "server busy" }),
                    None,
                );
            }
        }
    });

    Ok(())
}

fn is_allowed_origin(origin: &str) -> bool {
    matches!(
        origin.trim().to_ascii_lowercase().as_str(),
        "https://xpui.app.spotify.com" | "https://open.spotify.com" | "sp://xpui"
    )
}

enum OriginCheck {
    Missing,
    Allowed(String),
    Forbidden,
}

fn check_origin(request: &Request) -> OriginCheck {
    let mut origins = request
        .headers()
        .iter()
        .filter(|h| h.field.equiv("Origin"))
        .map(|h| h.value.as_str().trim().to_string());
    let Some(first) = origins.next() else {
        return OriginCheck::Missing;
    };
    if origins.next().is_some() {
        return OriginCheck::Forbidden;
    }
    if is_allowed_origin(&first) {
        OriginCheck::Allowed(first)
    } else {
        OriginCheck::Forbidden
    }
}

fn is_allowed_host(request: &Request, port: u16) -> bool {
    let mut hosts = request
        .headers()
        .iter()
        .filter(|h| h.field.equiv("Host"))
        .map(|h| h.value.as_str().trim().to_ascii_lowercase());
    let Some(first) = hosts.next() else {
        return false;
    };
    if hosts.next().is_some() {
        return false;
    }
    first == format!("127.0.0.1:{port}") || first == format!("localhost:{port}")
}

fn has_key(request: &Request, name: &'static str, expected: &str) -> bool {
    let mut values = request.headers().iter().filter(|h| h.field.equiv(name));
    let valid = values
        .next()
        .is_some_and(|h| crate::ipc::matches_key(expected, h.value.as_str()));
    valid && values.next().is_none()
}

fn cors_headers(allowed_origin: Option<&str>) -> Vec<Header> {
    let mut pairs = vec![("Cache-Control", "no-store")];
    if let Some(origin) = allowed_origin {
        pairs.push(("Access-Control-Allow-Origin", origin));
        pairs.push(("Vary", "Origin"));
        pairs.push(("Access-Control-Allow-Methods", "GET, POST, OPTIONS"));
        pairs.push((
            "Access-Control-Allow-Headers",
            "Content-Type, X-SpotCensor-Key, X-SpotCensor-Session",
        ));
        pairs.push(("Access-Control-Allow-Private-Network", "true"));
        pairs.push(("Access-Control-Max-Age", "600"));
    }
    pairs
        .into_iter()
        .filter_map(|(k, v)| Header::from_bytes(k.as_bytes(), v.as_bytes()).ok())
        .collect()
}

fn send_json<T: Serialize>(request: Request, code: u16, payload: &T, allowed_origin: Option<&str>) {
    let body = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    let mut resp = Response::from_string(body).with_status_code(StatusCode(code));
    if let Ok(ct) = Header::from_bytes("Content-Type", "application/json; charset=utf-8") {
        resp.add_header(ct);
    }
    for h in cors_headers(allowed_origin) {
        resp.add_header(h);
    }
    let _ = request.respond(resp);
}

fn send_empty(request: Request, code: u16, allowed_origin: Option<&str>) {
    let mut resp = Response::empty(StatusCode(code));
    for h in cors_headers(allowed_origin) {
        resp.add_header(h);
    }
    let _ = request.respond(resp);
}

const MAX_JSON_BODY_BYTES: usize = 1024 * 1024;

fn read_json_body<T: for<'de> Deserialize<'de>>(request: &mut Request) -> Result<T, (u16, String)> {
    if request
        .body_length()
        .is_some_and(|len| len > MAX_JSON_BODY_BYTES)
    {
        return Err((413, "request body exceeds 1 MiB limit".to_string()));
    }
    let mut raw = Vec::new();
    request
        .as_reader()
        .take((MAX_JSON_BODY_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| (400u16, e.to_string()))?;
    if raw.len() > MAX_JSON_BODY_BYTES {
        return Err((413, "request body exceeds 1 MiB limit".to_string()));
    }
    serde_json::from_slice(&raw).map_err(|e| (400u16, e.to_string()))
}

fn find_match(state: &AppState, q: &TrackQuery) -> Option<TrackEntry> {
    let guard = state.index.read().ok()?;
    guard
        .match_spotify(&q.title, &q.artists, q.album.as_deref(), q.duration_ms)
        .cloned()
}

fn custom_track_key(uri: &str) -> String {
    let raw = uri.strip_prefix("spotify:track:").unwrap_or(uri);
    let clean: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    if clean.is_empty() {
        "track".to_string()
    } else {
        clean
    }
}

fn fnv1a_64_hex(s: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in s.as_bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn send_lyrics_not_found(request: Request, allowed_origin: Option<&str>) {
    send_json(
        request,
        200,
        &LyricsResponse {
            found: false,
            source: None,
            ym_id: None,
            synced_lyrics: None,
            plain_lyrics: None,
            spotify_color_lyrics: None,
        },
        allowed_origin,
    );
}

fn handle_request(
    mut request: Request,
    state: &Arc<AppState>,
    prefetch_pool: &Arc<PrefetchPool>,
    port: u16,
    session_key: &str,
) {
    if !is_allowed_host(&request, port) {
        send_json(
            request,
            403,
            &serde_json::json!({ "error": "forbidden host" }),
            None,
        );
        return;
    }

    let origin_header = match check_origin(&request) {
        OriginCheck::Allowed(o) => Some(o),
        OriginCheck::Missing => None,
        OriginCheck::Forbidden => {
            send_json(
                request,
                403,
                &serde_json::json!({ "error": "forbidden origin" }),
                None,
            );
            return;
        }
    };
    let allowed_origin = origin_header.as_deref();

    if request.method() == &Method::Options {
        send_empty(request, 204, allowed_origin);
        return;
    }

    let path = request.url().split('?').next().unwrap_or("");
    if path == "/api/session" && request.method() == &Method::Post {
        let valid = crate::ipc::installation_key(&state.paths)
            .ok()
            .flatten()
            .is_some_and(|key| has_key(&request, "X-SpotCensor-Key", &key));
        if valid {
            send_json(
                request,
                200,
                &serde_json::json!({"session":session_key}),
                allowed_origin,
            );
        } else {
            send_json(
                request,
                403,
                &serde_json::json!({"error":"invalid installation key"}),
                allowed_origin,
            );
        }
        return;
    }
    if !has_key(&request, "X-SpotCensor-Session", session_key) {
        send_json(
            request,
            401,
            &serde_json::json!({"error":"invalid session"}),
            allowed_origin,
        );
        return;
    }
    match (request.method(), path) {
        (&Method::Get, "/api/status") => {
            let (enabled, sync, today, total) = {
                let enabled = state.is_enabled();
                let sync = state
                    .sync_status
                    .read()
                    .map(|s| s.clone())
                    .unwrap_or_default();
                let (today, total) = state
                    .stats
                    .lock()
                    .map(|mut s| {
                        s.roll_day();
                        (s.replaced_today, s.replaced_total)
                    })
                    .unwrap_or((0, 0));
                (enabled, sync, today, total)
            };

            let (cached_files, cache_size_bytes) = state.downloader.cache_stats();
            let resp = StatusResponse {
                enabled,
                quiet_mode: state.is_quiet_mode(),
                ready: sync.ready,
                syncing: sync.syncing,
                generation: sync.generation,
                db_count: sync.db_count,
                resolved_count: sync.resolved_count,
                lyrics_count: sync.lyrics_count,
                cached_files,
                cache_size_bytes,
                tracks_dir: if allowed_origin.is_some() {
                    state.paths.tracks_dir.to_string_lossy().into_owned()
                } else {
                    String::new()
                },
                replaced_today: today,
                replaced_total: total,
                last_error: sync.last_error,
            };
            send_json(request, 200, &resp, allowed_origin);
        }

        (&Method::Post, "/api/lyrics") => {
            let mut q: TrackQuery = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };
            if !state.is_enabled() || (!q.uri.is_empty() && state.is_ignored(&q.uri)) {
                send_lyrics_not_found(request, allowed_origin);
                return;
            }
            q.title = crate::normalize::strip_spotcensor_suffix(&q.title).to_string();

            let matched = find_match(state, &q);
            if let Some(ref entry) = matched {
                if let Some(lrc_url) = entry.lyrics_url.as_deref() {
                    match state
                        .lyrics
                        .fetch_or_cached(&entry.ym_id, lrc_url, &state.logger)
                    {
                        Ok(parsed) => {
                            state.logger.info(crate::private_event!(
                                "Lyrics HIT: {} - {} -> ym:{}",
                                q.artists.join(", "),
                                q.title,
                                entry.ym_id
                            ));
                            let color = state.lyrics.to_spotify_color_lyrics_with_provider(
                                &parsed,
                                "SpotCensor (FkCensorData)",
                            );
                            send_json(
                                request,
                                200,
                                &LyricsResponse {
                                    found: true,
                                    source: Some("fkcensor".to_string()),
                                    ym_id: Some(entry.ym_id.clone()),
                                    synced_lyrics: if parsed.lines.is_empty() {
                                        None
                                    } else {
                                        Some(parsed.synced_lyrics)
                                    },
                                    plain_lyrics: Some(parsed.plain_lyrics),
                                    spotify_color_lyrics: Some(color),
                                },
                                allowed_origin,
                            );
                            return;
                        }
                        Err(err) => {
                            state.logger.warn(crate::private_event!(
                                "Lyrics fetch failed for {} ({}): {err}",
                                q.title,
                                entry.ym_id
                            ));
                        }
                    }
                }
            }

            if state.online_fallback_enabled()
                && !q.title.trim().is_empty()
                && !q.artists.is_empty()
            {
                let cache_key = fnv1a_64_hex(&format!(
                    "v2|{:?}|{}|{:?}|{}|{:?}|{:?}",
                    matched.as_ref().map(|e| &e.ym_id),
                    q.uri,
                    q.artists,
                    q.title,
                    q.album,
                    q.duration_ms
                ));

                if let Some(parsed) = state.lyrics.fetch_from_lrclib(
                    &cache_key,
                    &q.title,
                    &q.artists,
                    q.album.as_deref(),
                    q.duration_ms,
                    &state.logger,
                ) {
                    state.logger.info(crate::private_event!(
                        "Lyrics HIT (LRCLIB): {} - {}",
                        q.artists.join(", "),
                        q.title
                    ));
                    let color = state
                        .lyrics
                        .to_spotify_color_lyrics_with_provider(&parsed, "SpotCensor (LRCLIB)");
                    send_json(
                        request,
                        200,
                        &LyricsResponse {
                            found: true,
                            source: Some("lrclib".to_string()),
                            ym_id: matched.map(|e| e.ym_id),
                            synced_lyrics: if parsed.lines.is_empty() {
                                None
                            } else {
                                Some(parsed.synced_lyrics)
                            },
                            plain_lyrics: Some(parsed.plain_lyrics),
                            spotify_color_lyrics: Some(color),
                        },
                        allowed_origin,
                    );
                    return;
                }
            }

            send_lyrics_not_found(request, allowed_origin);
        }

        (&Method::Post, "/api/match") => {
            let q: TrackQuery = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };

            let ignored = !state.is_enabled() || state.is_ignored(&q.uri);
            if ignored {
                send_json(
                    request,
                    200,
                    &MatchResponse {
                        matched: false,
                        ignored: true,
                        ym_id: None,
                        already_cached: None,
                        local_title: None,
                        local_artist: None,
                        local_album: None,
                    },
                    allowed_origin,
                );
                return;
            }

            let tag_suffix = state.is_tag_suffix();
            let artists_str = q.artists.join(", ");
            if let Some(custom_path) = state.get_custom_file(&q.uri) {
                let custom_key = custom_track_key(&q.uri);
                let custom_ym_id = format!("custom_{custom_key}");
                let tag_req = TagRequest {
                    spotify_title: &q.title,
                    spotify_artists: &q.artists,
                    spotify_album: q.album.as_deref(),
                    tag_suffix,
                };
                let (local_title, local_artist, local_album) =
                    crate::downloader::Downloader::planned_tags_parts(
                        &custom_key,
                        &[],
                        None,
                        &tag_req,
                    );
                let cached = crate::downloader::Downloader::custom_file_version(&custom_path)
                    .ok()
                    .and_then(|(_, ver)| {
                        state.downloader.is_cached_by_id(
                            &custom_ym_id,
                            Some(&ver),
                            &local_title,
                            &local_artist,
                            &local_album,
                        )
                    });
                state.logger.info(crate::private_event!(
                    "Match HIT (custom): {artists_str} - {} -> {custom_ym_id}",
                    q.title
                ));
                send_json(
                    request,
                    200,
                    &MatchResponse {
                        matched: true,
                        ignored: false,
                        ym_id: Some(custom_ym_id),
                        already_cached: Some(cached.is_some()),
                        local_title: Some(local_title),
                        local_artist: Some(local_artist),
                        local_album: Some(local_album),
                    },
                    allowed_origin,
                );
                return;
            }

            match find_match(state, &q) {
                Some(entry) => {
                    state.logger.info(crate::private_event!(
                        "Match HIT: {artists_str} - {} -> ym:{}",
                        q.title,
                        entry.ym_id
                    ));
                    let tag_req = TagRequest {
                        spotify_title: &q.title,
                        spotify_artists: &q.artists,
                        spotify_album: q.album.as_deref(),
                        tag_suffix,
                    };
                    let cached = state.downloader.is_cached(&entry, &tag_req);
                    let (local_title, local_artist, local_album) =
                        crate::downloader::Downloader::planned_tags(&entry, &tag_req);
                    send_json(
                        request,
                        200,
                        &MatchResponse {
                            matched: true,
                            ignored: false,
                            ym_id: Some(entry.ym_id),
                            already_cached: Some(cached.is_some()),
                            local_title: Some(local_title),
                            local_artist: Some(local_artist),
                            local_album: Some(local_album),
                        },
                        allowed_origin,
                    );
                }
                None => {
                    state.logger.info(crate::private_event!(
                        "Match MISS: {artists_str} - {}",
                        q.title
                    ));
                    send_json(
                        request,
                        200,
                        &MatchResponse {
                            matched: false,
                            ignored: false,
                            ym_id: None,
                            already_cached: None,
                            local_title: None,
                            local_artist: None,
                            local_album: None,
                        },
                        allowed_origin,
                    );
                }
            }
        }

        (&Method::Post, "/api/prepare") => {
            let q: TrackQuery = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };

            if !state.is_enabled() || state.is_ignored(&q.uri) {
                send_json(
                    request,
                    200,
                    &PrepareResponse {
                        matched: false,
                        ready: false,
                        ym_id: None,
                        local_title: None,
                        local_artist: None,
                        local_album: None,
                        already_cached: None,
                        error: None,
                    },
                    allowed_origin,
                );
                return;
            }

            let tag_suffix = state.is_tag_suffix();
            let tag_req = TagRequest {
                spotify_title: &q.title,
                spotify_artists: &q.artists,
                spotify_album: q.album.as_deref(),
                tag_suffix,
            };

            if let Some(custom_path) = state.get_custom_file(&q.uri) {
                let custom_key = custom_track_key(&q.uri);
                match state.downloader.prepare_from_local_file(
                    &custom_key,
                    &custom_path,
                    &tag_req,
                    &state.logger,
                ) {
                    Ok(prep) => {
                        if !prep.already_cached {
                            state
                                .downloader
                                .enforce_cache_limit(state.max_cache_mb(), &state.logger);
                        }
                        send_json(
                            request,
                            200,
                            &PrepareResponse {
                                matched: true,
                                ready: true,
                                ym_id: Some(prep.ym_id),
                                local_title: Some(prep.local_title),
                                local_artist: Some(prep.local_artist),
                                local_album: Some(prep.local_album),
                                already_cached: Some(prep.already_cached),
                                error: None,
                            },
                            allowed_origin,
                        );
                    }
                    Err(err) => {
                        state.logger.error(crate::private_event!(
                            "Custom prepare failed for {}: {err}",
                            q.title
                        ));
                        send_json(
                            request,
                            200,
                            &PrepareResponse {
                                matched: true,
                                ready: false,
                                ym_id: Some(format!("custom_{custom_key}")),
                                local_title: None,
                                local_artist: None,
                                local_album: None,
                                already_cached: None,
                                error: Some(err.to_string()),
                            },
                            allowed_origin,
                        );
                    }
                }
                return;
            }

            let Some(entry) = find_match(state, &q) else {
                send_json(
                    request,
                    200,
                    &PrepareResponse {
                        matched: false,
                        ready: false,
                        ym_id: None,
                        local_title: None,
                        local_artist: None,
                        local_album: None,
                        already_cached: None,
                        error: None,
                    },
                    allowed_origin,
                );
                return;
            };

            let _fg = state.downloader.begin_foreground();
            match state.downloader.prepare(&entry, &tag_req, &state.logger) {
                Ok(prep) => {
                    if !prep.already_cached {
                        state
                            .downloader
                            .enforce_cache_limit(state.max_cache_mb(), &state.logger);
                    }
                    send_json(
                        request,
                        200,
                        &PrepareResponse {
                            matched: true,
                            ready: true,
                            ym_id: Some(prep.ym_id),
                            local_title: Some(prep.local_title),
                            local_artist: Some(prep.local_artist),
                            local_album: Some(prep.local_album),
                            already_cached: Some(prep.already_cached),
                            error: None,
                        },
                        allowed_origin,
                    );
                }
                Err(err) => {
                    state.logger.error(crate::private_event!(
                        "Prepare failed for {} ({}): {err}",
                        q.title,
                        entry.ym_id
                    ));
                    send_json(
                        request,
                        200,
                        &PrepareResponse {
                            matched: true,
                            ready: false,
                            ym_id: Some(entry.ym_id),
                            local_title: None,
                            local_artist: None,
                            local_album: None,
                            already_cached: None,
                            error: Some(err.to_string()),
                        },
                        allowed_origin,
                    );
                }
            }
        }

        (&Method::Post, "/api/prefetch") => {
            if !state
                .settings
                .read()
                .is_ok_and(|settings| settings.automatic_prefetch)
            {
                send_json(
                    request,
                    200,
                    &serde_json::json!({"queued":0,"acceptedIndices":[]}),
                    allowed_origin,
                );
                return;
            }
            let body: PrefetchBody = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };

            let tag_suffix = state.settings.read().map_or(true, |s| s.tag_suffix);
            let mut accepted = Vec::new();
            let mut queued = 0;
            for (i, q) in body.tracks.into_iter().take(10).enumerate() {
                if !state.is_enabled()
                    || state.is_ignored(&q.uri)
                    || state.get_custom_file(&q.uri).is_some()
                {
                    continue;
                }
                let Some(entry) = find_match(state, &q) else {
                    continue;
                };
                let tag_req = TagRequest {
                    spotify_title: &q.title,
                    spotify_artists: &q.artists,
                    spotify_album: q.album.as_deref(),
                    tag_suffix,
                };
                if state.downloader.is_cached(&entry, &tag_req).is_some() {
                    accepted.push(i);
                    continue;
                }

                if prefetch_pool.enqueue(PrefetchJob {
                    uri: q.uri,
                    entry,
                    title: q.title,
                    artists: q.artists,
                    album: q.album,
                    tag_suffix,
                }) {
                    queued += 1;
                    accepted.push(i);
                }
            }

            send_json(
                request,
                200,
                &serde_json::json!({ "queued": queued, "acceptedIndices": accepted }),
                allowed_origin,
            );
        }

        (&Method::Post, "/api/recovery") => {
            let q: TrackQuery = match read_json_body(&mut request) {
                Ok(q) => q,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({"error":e}),
                        allowed_origin,
                    );
                    return;
                }
            };
            send_json(
                request,
                200,
                &serde_json::json!({"allowed":state.is_enabled() && !state.is_ignored(&q.uri)}),
                allowed_origin,
            );
        }

        (&Method::Post, "/api/soundcloud/prepare") => {
            let q: SoundCloudPrepareQuery = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };

            let _fg = state.downloader.begin_foreground();
            if !state.is_enabled() || state.is_ignored(&q.uri) {
                send_json(
                    request,
                    200,
                    &serde_json::json!({"ready":false,"ignored":true}),
                    allowed_origin,
                );
                return;
            }
            if !q.manual && !state.online_fallback_enabled() {
                send_json(
                    request,
                    200,
                    &serde_json::json!({"ready":false}),
                    allowed_origin,
                );
                return;
            }
            let matched = match state.soundcloud.search_best_track(
                &q.title,
                &q.artists,
                q.duration_ms,
                &state.logger,
            ) {
                Ok(Some(m)) => m,
                Ok(None) => {
                    send_json(
                        request,
                        200,
                        &SoundCloudPrepareResponse {
                            matched: false,
                            ready: false,
                            ym_id: None,
                            local_title: None,
                            local_artist: None,
                            local_album: None,
                            sc_title: None,
                            sc_artist: None,
                            saved_to_automatic: false,
                            error: Some("not found on SoundCloud".to_string()),
                        },
                        allowed_origin,
                    );
                    return;
                }
                Err(err) => {
                    state.logger.warn(crate::private_event!(
                        "SoundCloud search failed for {}: {err}",
                        q.title
                    ));
                    send_json(
                        request,
                        200,
                        &SoundCloudPrepareResponse {
                            matched: false,
                            ready: false,
                            ym_id: None,
                            local_title: None,
                            local_artist: None,
                            local_album: None,
                            sc_title: None,
                            sc_artist: None,
                            saved_to_automatic: false,
                            error: Some(err.to_string()),
                        },
                        allowed_origin,
                    );
                    return;
                }
            };

            let (bytes, fmt) = match state
                .soundcloud
                .download_track_audio(&matched, &state.logger)
            {
                Ok((raw_bytes, fmt)) => {
                    if fmt == crate::downloader::AudioFormat::M4a
                        && crate::mp4_remux::is_fragmented_mp4(&raw_bytes)
                    {
                        match crate::mp4_remux::normalize_m4a_bytes(raw_bytes) {
                            Ok(flat) => (flat, fmt),
                            Err(err) => {
                                state.logger.warn(crate::private_event!(
                                    "SoundCloud fMP4 remux failed for sc:{}: {err}",
                                    matched.sc_id
                                ));
                                send_json(
                                    request,
                                    200,
                                    &SoundCloudPrepareResponse {
                                        matched: true,
                                        ready: false,
                                        ym_id: Some(format!("sc_{}", matched.sc_id)),
                                        local_title: None,
                                        local_artist: None,
                                        local_album: None,
                                        sc_title: Some(matched.title),
                                        sc_artist: Some(matched.artist),
                                        saved_to_automatic: false,
                                        error: Some(err.to_string()),
                                    },
                                    allowed_origin,
                                );
                                return;
                            }
                        }
                    } else {
                        (raw_bytes, fmt)
                    }
                }
                Err(err) => {
                    state.logger.warn(crate::private_event!(
                        "SoundCloud download failed for sc:{}: {err}",
                        matched.sc_id
                    ));
                    send_json(
                        request,
                        200,
                        &SoundCloudPrepareResponse {
                            matched: true,
                            ready: false,
                            ym_id: Some(format!("sc_{}", matched.sc_id)),
                            local_title: None,
                            local_artist: None,
                            local_album: None,
                            sc_title: Some(matched.title),
                            sc_artist: Some(matched.artist),
                            saved_to_automatic: false,
                            error: Some(err.to_string()),
                        },
                        allowed_origin,
                    );
                    return;
                }
            };

            let tag_suffix = state.is_tag_suffix();
            let tag_req = TagRequest {
                spotify_title: &q.title,
                spotify_artists: &q.artists,
                spotify_album: q.album.as_deref(),
                tag_suffix,
            };

            if !state.is_enabled() || state.is_ignored(&q.uri) {
                send_json(
                    request,
                    200,
                    &serde_json::json!({"ready":false,"ignored":true}),
                    allowed_origin,
                );
                return;
            }
            let persist_automatic =
                q.save_to_automatic.unwrap_or(true) && q.uri.starts_with("spotify:track:");
            let mut saved_to_automatic = false;
            let prep_res = if persist_automatic {
                match state.save_automatic_audio(&q.uri, &bytes, fmt.extension()) {
                    Ok(custom_path) => {
                        saved_to_automatic = true;
                        let custom_key = custom_track_key(&q.uri);
                        state.downloader.prepare_from_local_file(
                            &custom_key,
                            &custom_path,
                            &tag_req,
                            &state.logger,
                        )
                    }
                    Err(err) => {
                        state.logger.warn(crate::private_event!(
                            "Failed saving SoundCloud audio to Automatic: {err}"
                        ));
                        state.downloader.prepare_from_bytes(
                            &format!("sc_{}", matched.sc_id),
                            None,
                            &bytes,
                            fmt,
                            &tag_req,
                            &state.logger,
                        )
                    }
                }
            } else {
                state.downloader.prepare_from_bytes(
                    &format!("sc_{}", matched.sc_id),
                    None,
                    &bytes,
                    fmt,
                    &tag_req,
                    &state.logger,
                )
            };

            match prep_res {
                Ok(prep) => {
                    if !prep.already_cached {
                        state
                            .downloader
                            .enforce_cache_limit(state.max_cache_mb(), &state.logger);
                    }
                    send_json(
                        request,
                        200,
                        &SoundCloudPrepareResponse {
                            matched: true,
                            ready: true,
                            ym_id: Some(prep.ym_id),
                            local_title: Some(prep.local_title),
                            local_artist: Some(prep.local_artist),
                            local_album: Some(prep.local_album),
                            sc_title: Some(matched.title),
                            sc_artist: Some(matched.artist),
                            saved_to_automatic,
                            error: None,
                        },
                        allowed_origin,
                    );
                }
                Err(err) => {
                    state.logger.error(crate::private_event!(
                        "SoundCloud prepare failed for sc:{}: {err}",
                        matched.sc_id
                    ));
                    send_json(
                        request,
                        200,
                        &SoundCloudPrepareResponse {
                            matched: true,
                            ready: false,
                            ym_id: Some(format!("sc_{}", matched.sc_id)),
                            local_title: None,
                            local_artist: None,
                            local_album: None,
                            sc_title: Some(matched.title),
                            sc_artist: Some(matched.artist),
                            saved_to_automatic,
                            error: Some(err.to_string()),
                        },
                        allowed_origin,
                    );
                }
            }
        }

        (&Method::Post, "/api/ignore") => {
            let body: IgnoreBody = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };
            let ignored = match state.set_ignored(&body.uri, body.ignore) {
                Ok(v) => v,
                Err(error) => {
                    send_json(
                        request,
                        500,
                        &serde_json::json!({"error":error}),
                        allowed_origin,
                    );
                    return;
                }
            };
            send_json(
                request,
                200,
                &serde_json::json!({ "ok": true, "ignored": ignored }),
                allowed_origin,
            );
        }

        (&Method::Post, "/api/custom") => {
            let body: CustomBody = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };
            match state.set_custom_file(&body.uri, body.file_name) {
                Ok(()) => send_json(
                    request,
                    200,
                    &serde_json::json!({ "ok": true }),
                    allowed_origin,
                ),
                Err(e) => send_json(
                    request,
                    400,
                    &serde_json::json!({ "error": e }),
                    allowed_origin,
                ),
            }
        }

        (&Method::Post, "/api/sync") => {
            let started = state.trigger_force_sync();
            send_json(
                request,
                200,
                &serde_json::json!({ "ok": true, "started": started }),
                allowed_origin,
            );
        }

        (&Method::Post, "/api/toggle") => {
            let enabled = match state.toggle_enabled() {
                Ok(v) => v,
                Err(error) => {
                    send_json(
                        request,
                        500,
                        &serde_json::json!({"error":error}),
                        allowed_origin,
                    );
                    return;
                }
            };
            send_json(
                request,
                200,
                &serde_json::json!({ "enabled": enabled }),
                allowed_origin,
            );
        }

        (&Method::Post, "/api/record") => {
            let body: RecordBody = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };
            state.record_replacement(&body.uri, &body.title, &body.artist, &body.ym_id);
            send_json(
                request,
                200,
                &serde_json::json!({ "ok": true }),
                allowed_origin,
            );
        }

        (&Method::Post, "/api/notify") => {
            let body: NotifyBody = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };
            if body.message.trim().is_empty() {
                send_json(
                    request,
                    400,
                    &serde_json::json!({ "error": "empty message" }),
                    allowed_origin,
                );
                return;
            }
            if state.is_quiet_mode() {
                send_json(
                    request,
                    200,
                    &serde_json::json!({ "ok": true, "shown": false }),
                    allowed_origin,
                );
                return;
            }
            let shown = crate::tray::show_windows_notification(
                &body.title,
                &body.message,
                body.warning,
                body.silent,
            );
            send_json(
                request,
                200,
                &serde_json::json!({ "ok": true, "shown": shown }),
                allowed_origin,
            );
        }

        (&Method::Get, "/api/wave/state") => {
            let wave = state.wave_snapshot();
            send_json(request, 200, &wave, allowed_origin);
        }

        (&Method::Post, "/api/wave/settings") => {
            let body: WaveSettingsBody = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };
            match state.update_wave_settings(
                body.character.as_deref(),
                body.language.as_deref(),
                body.mood.as_deref(),
            ) {
                Ok(wave) => send_json(request, 200, &wave, allowed_origin),
                Err(e) => send_json(
                    request,
                    400,
                    &serde_json::json!({ "error": e }),
                    allowed_origin,
                ),
            }
        }

        (&Method::Post, "/api/wave/feedback") => {
            let body: WaveFeedbackBody = match read_json_body(&mut request) {
                Ok(v) => v,
                Err((code, e)) => {
                    send_json(
                        request,
                        code,
                        &serde_json::json!({ "error": e }),
                        allowed_origin,
                    );
                    return;
                }
            };
            match state.record_wave_feedback(
                &body.action,
                body.track_uri.as_deref(),
                body.artist.as_deref(),
                body.channel.as_deref(),
            ) {
                Ok(wave) => send_json(request, 200, &wave, allowed_origin),
                Err(e) => send_json(
                    request,
                    400,
                    &serde_json::json!({ "error": e }),
                    allowed_origin,
                ),
            }
        }

        (&Method::Post, "/api/wave/reset") => {
            let wave = match state.reset_wave_history() {
                Ok(v) => v,
                Err(error) => {
                    send_json(
                        request,
                        500,
                        &serde_json::json!({"error":error}),
                        allowed_origin,
                    );
                    return;
                }
            };
            send_json(request, 200, &wave, allowed_origin);
        }

        _ => {
            send_json(
                request,
                404,
                &serde_json::json!({ "error": "not found" }),
                allowed_origin,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_allowlist_blocks_external_and_null_origins() {
        assert!(is_allowed_origin("https://xpui.app.spotify.com"));
        assert!(is_allowed_origin("HTTPS://OPEN.SPOTIFY.COM"));
        assert!(is_allowed_origin("sp://xpui"));
        assert!(!is_allowed_origin("https://evil.example"));
        assert!(!is_allowed_origin("null"));
        assert!(!is_allowed_origin(
            "https://xpui.app.spotify.com.evil.example"
        ));
    }
    #[test]
    fn loopback_api_requires_authenticated_session_even_from_spotify_origin() {
        let root = std::env::temp_dir().join(format!(
            "spotcensor-http-{}",
            crate::ipc::random_key().unwrap()
        ));
        let paths = crate::config::AppPaths::from_base_dir(root.clone()).unwrap();
        let state = AppState::load(paths.clone()).unwrap();
        let key = crate::ipc::random_key().unwrap();
        crate::config::write_bytes_atomic(
            &paths.staging_dir,
            &paths.settings_path.with_file_name("ipc-key"),
            key.as_bytes(),
        )
        .unwrap();
        let session = crate::ipc::random_key().unwrap();
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let pool = PrefetchPool::spawn(Arc::clone(&state));
        let running_session = session.clone();
        let worker = thread::spawn(move || {
            for _ in 0..5 {
                let request = server
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .unwrap();
                handle_request(request, &state, &pool, port, &running_session);
            }
        });

        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(4))
            .build();
        let url = format!("http://127.0.0.1:{port}/api");
        let origin = "https://xpui.app.spotify.com";
        let denied = agent
            .get(&format!("{url}/status"))
            .set("Origin", origin)
            .set("X-SpotCensor-Client", "1")
            .call();
        assert!(matches!(denied, Err(ureq::Error::Status(401, _))));
        let denied = agent
            .post(&format!("{url}/session"))
            .set("Origin", origin)
            .call();
        assert!(matches!(denied, Err(ureq::Error::Status(403, _))));
        let denied = agent
            .post(&format!("{url}/session"))
            .set("Origin", "https://example.org")
            .set("X-SpotCensor-Key", &key)
            .call();
        assert!(matches!(denied, Err(ureq::Error::Status(403, _))));
        let bootstrap = agent
            .post(&format!("{url}/session"))
            .set("Origin", origin)
            .set("X-SpotCensor-Key", &key)
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        let response: serde_json::Value = serde_json::from_str(&bootstrap).unwrap();
        assert!(response["session"].as_str() == Some(session.as_str()));
        let status = agent
            .get(&format!("{url}/status"))
            .set("Origin", origin)
            .set("X-SpotCensor-Session", &session)
            .call()
            .unwrap();
        assert_eq!(status.status(), 200);
        worker.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
}
