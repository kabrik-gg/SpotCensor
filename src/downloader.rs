use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use id3::{Tag, TagLike, Version};
use serde::{Deserialize, Serialize};

use crate::config::{load_json_or_default, save_json_atomic, AppPaths, Logger};
use crate::error::SpotCensorError;
use crate::normalize::TrackEntry;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AudioFormat {
    Mp3,
    M4a,
}

impl AudioFormat {
    pub(crate) fn extension(self) -> &'static str {
        match self {
            Self::Mp3 => "mp3",
            Self::M4a => "m4a",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Mp3 => "mp3",
            Self::M4a => "m4a",
        }
    }
}

/// Metadata about a prepared local audio file returned to the Spicetify extension.
#[derive(Debug, Clone, Serialize)]
pub struct PreparedTrack {
    pub ym_id: String,
    pub local_title: String,
    pub local_artist: String,
    pub local_album: String,
    pub already_cached: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub url_version: Option<String>,
    pub local_title: String,
    pub local_artist: String,
    pub local_album: String,
    pub file_name: String,
    #[serde(default)]
    pub last_used_at: i64,
}

/// Desired Spotify-aligned metadata tags to stamp onto the downloaded MP3.
pub struct TagRequest<'a> {
    pub spotify_title: &'a str,
    pub spotify_artists: &'a [String],
    pub spotify_album: Option<&'a str>,
    pub tag_suffix: bool,
}

/// RAII guard tracking active user-initiated foreground downloads so background prefetch yields.
pub struct ForegroundGuard<'a> {
    counter: &'a AtomicUsize,
}

impl Drop for ForegroundGuard<'_> {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

const HOST_PENALTY_TTL: Duration = Duration::from_secs(10 * 60);
const INVALID_TRACK_TTL: Duration = Duration::from_secs(5 * 60);
const HEDGE_DELAY: Duration = Duration::from_millis(1500);
const MAX_ATTEMPT_DURATION_FG: Duration = Duration::from_secs(15);
const MAX_ATTEMPT_DURATION_BG: Duration = Duration::from_secs(12);

type MirrorPayload = (Vec<u8>, AudioFormat);
type MirrorAttemptMsg = (usize, String, Result<MirrorPayload, SpotCensorError>);
type TrackPreemptionMap = Arc<Mutex<HashMap<String, usize>>>;

struct TrackForegroundGuard {
    map: TrackPreemptionMap,
    ym_id: String,
}

impl TrackForegroundGuard {
    fn enter(map: &TrackPreemptionMap, ym_id: &str) -> Self {
        if let Ok(mut guard) = map.lock() {
            *guard.entry(ym_id.to_string()).or_insert(0) += 1;
        }
        Self {
            map: Arc::clone(map),
            ym_id: ym_id.to_string(),
        }
    }
}

impl Drop for TrackForegroundGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.map.lock() {
            if let Some(count) = guard.get_mut(&self.ym_id) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    guard.remove(&self.ym_id);
                }
            }
        }
    }
}

fn is_track_preempted(preempt: &Option<(TrackPreemptionMap, String)>) -> bool {
    let Some((map, ym_id)) = preempt else {
        return false;
    };
    map.lock()
        .ok()
        .is_some_and(|guard| guard.get(ym_id).copied().unwrap_or(0) > 0)
}

#[derive(Debug, Default, Clone)]
struct HostPenalty {
    consecutive_failures: u32,
    penalized_until: Option<Instant>,
}

#[derive(Clone)]
struct DownloadCtx {
    agent: ureq::Agent,
    cancel: Option<Arc<AtomicBool>>,
    yield_counter: Option<Arc<AtomicUsize>>,
    preempt_track: Option<(TrackPreemptionMap, String)>,
    deadline: Option<Instant>,
}

impl DownloadCtx {
    fn is_cancelled(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(|c| c.load(Ordering::Relaxed))
            || is_track_preempted(&self.preempt_track)
    }

    fn check_deadline(&self) -> Result<(), SpotCensorError> {
        if let Some(deadline) = self.deadline {
            if Instant::now() >= deadline {
                return Err(SpotCensorError::Http(
                    "mirror attempt timed out".to_string(),
                ));
            }
        }
        Ok(())
    }

    fn remaining_budget(&self) -> Option<Duration> {
        self.deadline
            .map(|d| d.saturating_duration_since(Instant::now()))
    }

    fn yield_to_foreground(&self) -> Result<(), SpotCensorError> {
        if self.is_cancelled() {
            return Err(SpotCensorError::Http("download cancelled".to_string()));
        }
        let Some(counter) = self.yield_counter.as_ref() else {
            return Ok(());
        };
        let mut waited_ms = 0u64;
        while counter.load(Ordering::SeqCst) > 0 && waited_ms < 3_000 {
            if self.is_cancelled() {
                return Err(SpotCensorError::Http("download cancelled".to_string()));
            }
            self.check_deadline()?;
            std::thread::sleep(Duration::from_millis(50));
            waited_ms += 50;
        }
        Ok(())
    }
}

/// Manages concurrent-safe downloading, validation, and audio tagging of replacement tracks.
pub struct Downloader {
    paths: AppPaths,
    manifest: Mutex<HashMap<String, ManifestEntry>>,
    inflight_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    prune_lock: Mutex<()>,
    publication: std::sync::RwLock<()>,
    host_health: Mutex<HashMap<String, HostPenalty>>,
    failed_invalid: Mutex<HashMap<String, Instant>>,
    agent: ureq::Agent,
    active_foreground: Arc<AtomicUsize>,
    foreground_tracks: TrackPreemptionMap,
}

impl Downloader {
    pub fn new(paths: AppPaths) -> Result<Self, SpotCensorError> {
        let manifest = load_json_or_default(&paths.manifest_path);
        let agent = crate::db::build_http_agent_with_timeouts(4, 10)?;

        Ok(Self {
            paths,
            manifest: Mutex::new(manifest),
            inflight_locks: Mutex::new(HashMap::new()),
            prune_lock: Mutex::new(()),
            publication: std::sync::RwLock::new(()),
            host_health: Mutex::new(HashMap::new()),
            failed_invalid: Mutex::new(HashMap::new()),
            agent,
            active_foreground: Arc::new(AtomicUsize::new(0)),
            foreground_tracks: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub fn clear_runtime_caches(&self) {
        if let Ok(mut h) = self.host_health.lock() {
            h.clear();
        }
        if let Ok(mut f) = self.failed_invalid.lock() {
            f.clear();
        }
    }

    pub fn begin_foreground(&self) -> ForegroundGuard<'_> {
        self.active_foreground.fetch_add(1, Ordering::SeqCst);
        ForegroundGuard {
            counter: &self.active_foreground,
        }
    }

    pub fn has_active_foreground(&self) -> bool {
        self.active_foreground.load(Ordering::SeqCst) > 0
    }

    /// Computes the local title/artist/album that will be written to ID3 tags.
    pub fn planned_tags(entry: &TrackEntry, req: &TagRequest<'_>) -> (String, String, String) {
        Self::planned_tags_parts(&entry.title, &entry.artists, entry.album.as_deref(), req)
    }

    pub fn planned_tags_parts(
        fallback_title: &str,
        fallback_artists: &[String],
        fallback_album: Option<&str>,
        req: &TagRequest<'_>,
    ) -> (String, String, String) {
        let base_title = if req.spotify_title.trim().is_empty() {
            fallback_title.trim()
        } else {
            req.spotify_title.trim()
        };
        let local_title = if req.tag_suffix {
            format!("{base_title} (*)")
        } else {
            base_title.to_string()
        };

        let sp_artist = req
            .spotify_artists
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        let local_artist = if sp_artist.is_empty() {
            fallback_artists.join(", ")
        } else {
            sp_artist
        };

        let local_album = req
            .spotify_album
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(fallback_album.map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or("SpotCensor")
            .to_string();

        (local_title, local_artist, local_album)
    }

    /// Checks whether a track is already cached with the current version and matching tags.
    pub fn is_cached(&self, entry: &TrackEntry, req: &TagRequest<'_>) -> Option<PreparedTrack> {
        let (local_title, local_artist, local_album) = Self::planned_tags(entry, req);
        self.is_cached_by_id(
            &entry.ym_id,
            entry.version.as_deref(),
            &local_title,
            &local_artist,
            &local_album,
        )
    }

    pub fn is_cached_by_id(
        &self,
        ym_id: &str,
        expected_version: Option<&str>,
        local_title: &str,
        local_artist: &str,
        local_album: &str,
    ) -> Option<PreparedTrack> {
        let mut guard = self.manifest.lock().ok()?;
        let item = guard.get_mut(ym_id)?;
        if item.url_version.as_deref() != expected_version || !is_safe_file_name(&item.file_name) {
            return None;
        }
        let file_path = self.paths.tracks_dir.join(&item.file_name);
        let meta = crate::config::open_regular_file_under(&self.paths.tracks_dir, &file_path)
            .and_then(|f| f.metadata())
            .ok()?;
        if meta.len() == 0 {
            return None;
        }
        // Only treat as exact cache hit if planned tags haven't changed (e.g. suffix toggle).
        if item.local_title != local_title
            || item.local_artist != local_artist
            || item.local_album != local_album
        {
            return None;
        }

        let result = PreparedTrack {
            ym_id: ym_id.to_string(),
            local_title: item.local_title.clone(),
            local_artist: item.local_artist.clone(),
            local_album: item.local_album.clone(),
            already_cached: true,
        };
        let now = now_unix_secs();
        if now - item.last_used_at >= 60 {
            item.last_used_at = now;
            let _ = save_json_atomic(&self.paths.manifest_path, &*guard);
        }
        Some(result)
    }

    /// Returns `(count, total_bytes)` of cached `.mp3`/`.m4a` files currently in `tracks_dir`.
    pub fn cache_stats(&self) -> (usize, u64) {
        let mut count = 0usize;
        let mut total_bytes = 0u64;
        for entry in fs::read_dir(&self.paths.tracks_dir)
            .into_iter()
            .flatten()
            .flatten()
        {
            let path = entry.path();
            if is_audio_file(&path) {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        count += 1;
                        total_bytes = total_bytes.saturating_add(meta.len());
                    }
                }
            }
        }
        (count, total_bytes)
    }

    /// Evicts oldest-used `.mp3`/`.m4a` files if total cache size exceeds `max_cache_mb` (0 = unlimited).
    pub fn enforce_cache_limit(&self, max_cache_mb: u64, logger: &Logger) -> usize {
        if max_cache_mb == 0 {
            return 0;
        }
        let Ok(_prune_guard) = self.prune_lock.lock() else {
            return 0;
        };
        let limit_bytes = max_cache_mb.saturating_mul(1024 * 1024);
        let now = now_unix_secs();

        let manifest_by_file: HashMap<String, (String, i64)> = self
            .manifest
            .lock()
            .map(|guard| {
                guard
                    .iter()
                    .map(|(ym_id, m)| (m.file_name.clone(), (ym_id.clone(), m.last_used_at)))
                    .collect()
            })
            .unwrap_or_default();

        let mut total_bytes = 0u64;
        let mut entries: Vec<(String, std::path::PathBuf, u64, i64, Option<String>)> = Vec::new();
        for dir_entry in fs::read_dir(&self.paths.tracks_dir)
            .into_iter()
            .flatten()
            .flatten()
        {
            let path = dir_entry.path();
            if !is_audio_file(&path) {
                continue;
            }
            let Ok(meta) = dir_entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let len = meta.len();
            total_bytes = total_bytes.saturating_add(len);
            let file_name = dir_entry.file_name().to_string_lossy().into_owned();
            let (ym_id_opt, last_used) = match manifest_by_file.get(&file_name) {
                Some((id, ts)) if *ts > 0 => (Some(id.clone()), *ts),
                Some((id, _)) => (
                    Some(id.clone()),
                    meta.modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map_or(0, |d| d.as_secs() as i64),
                ),
                None => (
                    None,
                    meta.modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map_or(0, |d| d.as_secs() as i64),
                ),
            };
            entries.push((file_name, path, len, last_used, ym_id_opt));
        }

        if total_bytes <= limit_bytes {
            return 0;
        }

        entries.sort_by_key(|(_, _, _, ts, _)| *ts);

        let mut removed_files = Vec::new();
        for (file_name, path, len, ts, ym_id_opt) in entries {
            if total_bytes <= limit_bytes {
                break;
            }
            if now - ts < 120 {
                continue;
            }
            // Skip files whose track is currently being downloaded or staged.
            let maybe_lock = ym_id_opt.as_ref().and_then(|ym_id| {
                self.inflight_locks
                    .lock()
                    .ok()
                    .and_then(|m| m.get(ym_id).cloned())
            });
            let _track_guard = if let Some(ref lock) = maybe_lock {
                match lock.try_lock() {
                    Ok(g) => Some(g),
                    Err(_) => continue,
                }
            } else {
                None
            };

            if fs::remove_file(&path).is_ok() {
                total_bytes = total_bytes.saturating_sub(len);
                removed_files.push(file_name);
            }
        }

        if !removed_files.is_empty() {
            if let Ok(mut guard) = self.manifest.lock() {
                let removed_set: std::collections::HashSet<&str> =
                    removed_files.iter().map(String::as_str).collect();
                guard.retain(|_, v| !removed_set.contains(v.file_name.as_str()));
                let _ = save_json_atomic(&self.paths.manifest_path, &*guard);
            }
            logger.info(crate::private_event!(
                "LRU cache prune: removed {} file(s) to stay under {} MB limit.",
                removed_files.len(),
                max_cache_mb
            ));
        }

        removed_files.len()
    }

    /// Exclude active writers. Shared Staging also contains lyrics and automatic files.
    pub fn clear_cache(&self, logger: &Logger) -> Result<usize, SpotCensorError> {
        let _exclusive = self.publication.write().unwrap_or_else(|e| e.into_inner());
        let _prune_guard = self.prune_lock.lock();
        crate::config::ensure_real_directory(&self.paths.tracks_dir)?;
        let mut removed = 0usize;
        for entry in fs::read_dir(&self.paths.tracks_dir)?.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.is_file() || crate::config::is_reparse_point(&meta) {
                continue;
            }
            let is_cached_or_tmp = is_audio_file(&path)
                || path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("tmp"));
            if is_cached_or_tmp && fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
        if let Ok(mut guard) = self.manifest.lock() {
            guard.retain(|_, entry| self.paths.tracks_dir.join(&entry.file_name).is_file());
            save_json_atomic(&self.paths.manifest_path, &*guard)?;
        }
        logger.info(crate::private_event!(
            "Cleared track cache ({removed} files removed)."
        ));
        Ok(removed)
    }

    fn lock_for_track(&self, ym_id: &str) -> Arc<Mutex<()>> {
        let mut map = match self.inflight_locks.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if map.len() > 256 {
            map.retain(|k, v| k == ym_id || Arc::strong_count(v) > 1);
        }
        Arc::clone(
            map.entry(ym_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    /// Downloads (if needed) and tags `entry` into `Tracks/sc_<ym_id>.(mp3|m4a)` with foreground priority.
    pub fn prepare(
        &self,
        entry: &TrackEntry,
        req: &TagRequest<'_>,
        logger: &Logger,
    ) -> Result<PreparedTrack, SpotCensorError> {
        self.prepare_with_priority(entry, req, logger, true)
    }

    /// Downloads (if needed) and tags `entry` in background, yielding bandwidth to foreground tracks.
    pub fn prepare_background(
        &self,
        entry: &TrackEntry,
        req: &TagRequest<'_>,
        logger: &Logger,
    ) -> Result<PreparedTrack, SpotCensorError> {
        self.prepare_with_priority(entry, req, logger, false)
    }

    fn prepare_with_priority(
        &self,
        entry: &TrackEntry,
        req: &TagRequest<'_>,
        logger: &Logger,
        is_foreground: bool,
    ) -> Result<PreparedTrack, SpotCensorError> {
        let _preparing = self.publication.read().unwrap_or_else(|e| e.into_inner());
        let _track_fg = if is_foreground {
            Some(TrackForegroundGuard::enter(
                &self.foreground_tracks,
                &entry.ym_id,
            ))
        } else {
            None
        };
        let track_lock = self.lock_for_track(&entry.ym_id);
        let _guard = match track_lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        if let Some(cached) = self.is_cached(entry, req) {
            return Ok(cached);
        }

        let (local_title, local_artist, local_album) = Self::planned_tags(entry, req);
        let (existing_name, version_matches) = match self.manifest.lock() {
            Ok(guard) => match guard.get(&entry.ym_id) {
                Some(m) if is_safe_file_name(&m.file_name) => {
                    (Some(m.file_name.clone()), m.url_version == entry.version)
                }
                _ => (None, false),
            },
            Err(_) => (None, false),
        };
        let cached_path = existing_name
            .as_deref()
            .map(|name| self.paths.tracks_dir.join(name));
        let need_download = !version_matches
            || cached_path
                .as_ref()
                .is_none_or(|p| !p.exists() || fs::metadata(p).map_or(true, |m| m.len() == 0));

        let (file_name, fmt, tmp_path) = if need_download {
            if is_foreground && self.is_recently_invalid(&entry.ym_id) {
                return Err(SpotCensorError::InvalidAudio(
                    "track recently failed validation across all mirrors".to_string(),
                ));
            }

            logger.info(crate::private_event!(
                "Downloading track {} ({} - {})",
                entry.ym_id,
                local_artist,
                local_title
            ));
            let started = Instant::now();
            let raw_candidates: Vec<&str> = std::iter::once(entry.audio_url.as_str())
                .chain(entry.fallback_urls.iter().map(String::as_str))
                .collect();

            let mut safe_urls: Vec<String> = Vec::with_capacity(raw_candidates.len());
            let mut last_err: Option<SpotCensorError> = None;
            for url in raw_candidates {
                if !crate::db::is_safe_public_http_url(url) {
                    logger.warn(crate::private_event!(
                        "Skipped unsafe mirror URL for track {}: {url}",
                        entry.ym_id
                    ));
                    last_err = Some(SpotCensorError::Http(
                        "blocked unsafe mirror URL".to_string(),
                    ));
                } else {
                    safe_urls.push(url.to_string());
                }
            }

            let ordered = self.order_urls_by_health(safe_urls);
            let mut downloaded: Option<(String, Vec<u8>, AudioFormat)> = None;
            let mut invalid_blobs: HashSet<String> = HashSet::new();
            let mut tested_indices: HashSet<usize> = HashSet::new();
            let total_candidates = ordered.len();

            if is_foreground && total_candidates >= 2 {
                let idx0 = 0usize;
                let host0 = crate::db::extract_host(&ordered[0]);
                let idx1 = ordered
                    .iter()
                    .enumerate()
                    .skip(1)
                    .find(|(_, u)| crate::db::extract_host(u) != host0)
                    .map_or(1, |(i, _)| i);

                let cancel = Arc::new(AtomicBool::new(false));
                let (tx, rx) = mpsc::channel::<MirrorAttemptMsg>();

                let spawn_mirror =
                    |idx: usize,
                     url: String,
                     cancel_flag: Arc<AtomicBool>,
                     sender: mpsc::Sender<MirrorAttemptMsg>| {
                        let ctx = DownloadCtx {
                            agent: self.agent.clone(),
                            cancel: Some(cancel_flag),
                            yield_counter: None,
                            preempt_track: None,
                            deadline: Some(Instant::now() + MAX_ATTEMPT_DURATION_FG),
                        };
                        std::thread::spawn(move || {
                            let res = download_bytes_fast_ctx(&ctx, &url, 64 * 1024 * 1024);
                            let _ = sender.send((idx, url, res));
                        });
                    };

                tested_indices.insert(idx0);
                spawn_mirror(idx0, ordered[idx0].clone(), Arc::clone(&cancel), tx.clone());

                let mut pending_replies = 0usize;
                match rx.recv_timeout(HEDGE_DELAY) {
                    Ok((_idx, win_url, Ok((bytes, fmt)))) => {
                        cancel.store(true, Ordering::Relaxed);
                        self.record_url_success(&win_url);
                        downloaded = Some((win_url, bytes, fmt));
                    }
                    Ok((idx, fail_url, Err(err))) => {
                        last_err = Some(self.handle_mirror_failure(
                            idx,
                            total_candidates,
                            &fail_url,
                            err,
                            &entry.ym_id,
                            &mut invalid_blobs,
                            logger,
                        ));
                        let blob1 = canonical_blob_key(&ordered[idx1]);
                        let skip1 = blob1.as_ref().is_some_and(|k| invalid_blobs.contains(k));
                        if !skip1 {
                            tested_indices.insert(idx1);
                            spawn_mirror(idx1, ordered[idx1].clone(), Arc::clone(&cancel), tx);
                            pending_replies = 1;
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        let blob1 = canonical_blob_key(&ordered[idx1]);
                        let skip1 = blob1.as_ref().is_some_and(|k| invalid_blobs.contains(k));
                        pending_replies = if skip1 {
                            1usize
                        } else {
                            tested_indices.insert(idx1);
                            spawn_mirror(idx1, ordered[idx1].clone(), Arc::clone(&cancel), tx);
                            2usize
                        };
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {}
                }

                if downloaded.is_none() && pending_replies > 0 {
                    let hedge_deadline = Instant::now() + MAX_ATTEMPT_DURATION_FG;
                    for _ in 0..pending_replies {
                        let rem = hedge_deadline.saturating_duration_since(Instant::now());
                        if rem.is_zero() {
                            cancel.store(true, Ordering::Relaxed);
                            last_err = Some(SpotCensorError::Http(
                                "hedged download timed out".to_string(),
                            ));
                            break;
                        }
                        if let Ok((idx, url, res)) = rx.recv_timeout(rem) {
                            match res {
                                Ok((bytes, fmt)) => {
                                    cancel.store(true, Ordering::Relaxed);
                                    self.record_url_success(&url);
                                    downloaded = Some((url, bytes, fmt));
                                    break;
                                }
                                Err(err) => {
                                    last_err = Some(self.handle_mirror_failure(
                                        idx,
                                        total_candidates,
                                        &url,
                                        err,
                                        &entry.ym_id,
                                        &mut invalid_blobs,
                                        logger,
                                    ));
                                }
                            }
                        } else {
                            cancel.store(true, Ordering::Relaxed);
                            last_err = Some(SpotCensorError::Http(
                                "hedged download timed out".to_string(),
                            ));
                            break;
                        }
                    }
                }
            }

            if downloaded.is_none() {
                let attempt_budget = if is_foreground {
                    MAX_ATTEMPT_DURATION_FG
                } else {
                    MAX_ATTEMPT_DURATION_BG
                };
                let max_seq_idx = if is_foreground { total_candidates } else { 2 };

                for (idx, url) in ordered.iter().enumerate() {
                    if idx >= max_seq_idx {
                        break;
                    }
                    if tested_indices.contains(&idx) {
                        continue;
                    }
                    let blob_key = canonical_blob_key(url);
                    if blob_key.as_ref().is_some_and(|k| invalid_blobs.contains(k)) {
                        continue;
                    }
                    let seq_ctx = DownloadCtx {
                        agent: self.agent.clone(),
                        cancel: None,
                        yield_counter: if is_foreground {
                            None
                        } else {
                            Some(Arc::clone(&self.active_foreground))
                        },
                        preempt_track: if is_foreground {
                            None
                        } else {
                            Some((Arc::clone(&self.foreground_tracks), entry.ym_id.clone()))
                        },
                        deadline: Some(Instant::now() + attempt_budget),
                    };
                    match download_bytes_fast_ctx(&seq_ctx, url, 64 * 1024 * 1024) {
                        Ok((bytes, fmt)) => {
                            self.record_url_success(url);
                            downloaded = Some((url.clone(), bytes, fmt));
                            break;
                        }
                        Err(err) => {
                            if !is_foreground && seq_ctx.is_cancelled() {
                                return Err(err);
                            }
                            last_err = Some(self.handle_mirror_failure(
                                idx,
                                total_candidates,
                                url,
                                err,
                                &entry.ym_id,
                                &mut invalid_blobs,
                                logger,
                            ));
                        }
                    }
                }
            }

            let (winner_url, bytes, fmt) = match downloaded {
                Some(triple) => triple,
                None => {
                    let err = last_err.unwrap_or_else(|| {
                        SpotCensorError::Http("no audio URL candidates available".to_string())
                    });
                    if is_foreground && matches!(err, SpotCensorError::InvalidAudio(_)) {
                        self.mark_invalid_track(&entry.ym_id);
                    }
                    return Err(err);
                }
            };

            let bytes = if fmt == AudioFormat::M4a {
                crate::mp4_remux::normalize_m4a_bytes(bytes)?
            } else {
                bytes
            };

            let host_label =
                crate::db::extract_host(&winner_url).unwrap_or_else(|| "mirror".to_string());
            logger.info(crate::private_event!(
                "Downloaded track {} from {} ({}, {} KB) in {} ms",
                entry.ym_id,
                host_label,
                fmt.label(),
                bytes.len() / 1024,
                started.elapsed().as_millis()
            ));

            let name = format!("sc_{}.{}", sanitize_id(&entry.ym_id), fmt.extension());
            crate::config::ensure_real_directory(&self.paths.staging_dir)?;
            let tmp = crate::config::unique_tmp_path(&self.paths.staging_dir, &name);
            let mut out = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)?;
            use std::io::Write as _;
            if let Err(err) = out.write_all(&bytes) {
                drop(out);
                let _ = fs::remove_file(&tmp);
                return Err(err.into());
            }
            (name, fmt, tmp)
        } else {
            let name =
                existing_name.unwrap_or_else(|| format!("sc_{}.mp3", sanitize_id(&entry.ym_id)));
            let src = self.paths.tracks_dir.join(&name);
            crate::config::ensure_real_directory(&self.paths.staging_dir)?;
            let tmp = crate::config::unique_tmp_path(&self.paths.staging_dir, &name);
            let mut src_file = crate::config::open_regular_file_under(&self.paths.tracks_dir, &src)?;
            let mut out = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)?;
            if let Err(err) = std::io::copy(&mut src_file, &mut out) {
                drop(out);
                let _ = fs::remove_file(&tmp);
                return Err(err.into());
            }
            drop(out);
            let mut header = [0u8; 16];
            let read_len = fs::File::open(&tmp)
                .and_then(|mut f| f.read(&mut header))
                .unwrap_or(0);
            let fmt = detect_audio_format(&header[..read_len]).unwrap_or_else(|_| {
                if name.ends_with(".m4a") {
                    AudioFormat::M4a
                } else {
                    AudioFormat::Mp3
                }
            });
            if fmt == AudioFormat::M4a {
                if let Ok(existing_bytes) = fs::read(&tmp) {
                    if crate::mp4_remux::is_fragmented_mp4(&existing_bytes) {
                        let normalized = crate::mp4_remux::normalize_m4a_bytes(existing_bytes)?;
                        if let Err(err) = fs::write(&tmp, &normalized) {
                            let _ = fs::remove_file(&tmp);
                            return Err(err.into());
                        }
                    }
                }
            }
            (name, fmt, tmp)
        };

        if let Err(err) = write_audio_tags(
            &tmp_path,
            fmt,
            &local_title,
            &local_artist,
            &local_album,
            true,
        ) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        crate::config::ensure_real_directory(&self.paths.tracks_dir)?;
        let final_path = self.paths.tracks_dir.join(&file_name);
        if let Err(err) = crate::config::replace_file_atomic(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        let stale_ext = match fmt {
            AudioFormat::Mp3 => AudioFormat::M4a.extension(),
            AudioFormat::M4a => AudioFormat::Mp3.extension(),
        };
        let stale_name = format!("sc_{}.{stale_ext}", sanitize_id(&entry.ym_id));
        if stale_name != file_name {
            let _ = fs::remove_file(self.paths.tracks_dir.join(&stale_name));
        }

        if let Ok(mut guard) = self.manifest.lock() {
            guard.insert(
                entry.ym_id.clone(),
                ManifestEntry {
                    url_version: entry.version.clone(),
                    local_title: local_title.clone(),
                    local_artist: local_artist.clone(),
                    local_album: local_album.clone(),
                    file_name,
                    last_used_at: now_unix_secs(),
                },
            );
            if let Err(e) = save_json_atomic(&self.paths.manifest_path, &*guard) {
                logger.warn(crate::private_event!(
                    "Failed to persist downloaded.json: {e}"
                ));
            }
        }

        Ok(PreparedTrack {
            ym_id: entry.ym_id.clone(),
            local_title,
            local_artist,
            local_album,
            already_cached: false,
        })
    }

    /// Computes a deterministic version token for a user-supplied custom MP3 file.
    pub fn custom_file_version(source_path: &Path) -> Result<(u64, String), SpotCensorError> {
        let meta = crate::config::open_regular_file(source_path)?.metadata()?;
        let len = meta.len();
        if len == 0 || len > 64 * 1024 * 1024 {
            return Err(SpotCensorError::InvalidAudio(
                "custom MP3 size must be between 1 byte and 64 MiB".to_string(),
            ));
        }
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        source_path.hash(&mut hash);
        let mut file = crate::config::open_regular_file(source_path)?.take(len);
        let mut buffer = [0; 65536];
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            hash.write(&buffer[..n]);
        }
        Ok((len, format!("custom-v2:{len}:{:x}", hash.finish())))
    }

    /// Validates, tags, and stages a local custom MP3 from `%LOCALAPPDATA%\SpotCensor\Custom\`.
    pub fn prepare_from_local_file(
        &self,
        custom_key: &str,
        source_path: &Path,
        req: &TagRequest<'_>,
        logger: &Logger,
    ) -> Result<PreparedTrack, SpotCensorError> {
        let _preparing = self.publication.read().unwrap_or_else(|e| e.into_inner());
        let (_, ver) = Self::custom_file_version(source_path)?;
        let ym_id = format!("custom_{}", sanitize_id(custom_key));
        let track_lock = self.lock_for_track(&ym_id);
        let _guard = match track_lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        let (local_title, local_artist, local_album) =
            Self::planned_tags_parts(custom_key, &[], None, req);

        if let Some(cached) = self.is_cached_by_id(
            &ym_id,
            Some(&ver),
            &local_title,
            &local_artist,
            &local_album,
        ) {
            return Ok(cached);
        }

        let mut bytes = Vec::new();
        crate::config::open_regular_file(source_path)?
            .take(64 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > 64 * 1024 * 1024 {
            return Err(SpotCensorError::InvalidAudio(
                "custom audio exceeds 64 MiB".into(),
            ));
        }
        let fmt = detect_audio_format(&bytes)?;
        let prep = self.stage_validated_audio(
            &ym_id,
            Some(ver),
            &bytes,
            fmt,
            local_title,
            local_artist,
            local_album,
            false,
            logger,
        )?;
        logger.info(crate::private_event!(
            "Prepared custom local audio for {ym_id}"
        ));
        Ok(prep)
    }

    /// Validates, tags, and stages in-memory downloaded audio bytes (e.g. SoundCloud fallback).
    pub(crate) fn prepare_from_bytes(
        &self,
        cache_id: &str,
        version: Option<&str>,
        bytes: &[u8],
        fmt: AudioFormat,
        req: &TagRequest<'_>,
        logger: &Logger,
    ) -> Result<PreparedTrack, SpotCensorError> {
        let _preparing = self.publication.read().unwrap_or_else(|e| e.into_inner());
        let ym_id = sanitize_id(cache_id);
        let track_lock = self.lock_for_track(&ym_id);
        let _guard = match track_lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        let (local_title, local_artist, local_album) =
            Self::planned_tags_parts(&ym_id, &[], None, req);

        if let Some(cached) =
            self.is_cached_by_id(&ym_id, version, &local_title, &local_artist, &local_album)
        {
            return Ok(cached);
        }

        self.stage_validated_audio(
            &ym_id,
            version.map(str::to_string),
            bytes,
            fmt,
            local_title,
            local_artist,
            local_album,
            true,
            logger,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn stage_validated_audio(
        &self,
        ym_id: &str,
        url_version: Option<String>,
        bytes: &[u8],
        fmt: AudioFormat,
        local_title: String,
        local_artist: String,
        local_album: String,
        strip_pictures: bool,
        logger: &Logger,
    ) -> Result<PreparedTrack, SpotCensorError> {
        validate_decoded_payload(fmt, bytes)?;
        let normalized_m4a =
            if fmt == AudioFormat::M4a && crate::mp4_remux::is_fragmented_mp4(bytes) {
                Some(crate::mp4_remux::normalize_m4a_bytes(bytes.to_vec())?)
            } else {
                None
            };
        let payload: &[u8] = normalized_m4a.as_deref().unwrap_or(bytes);
        let safe_stem = sanitize_id(ym_id);
        let file_name = format!("sc_{safe_stem}.{}", fmt.extension());
        let final_path = self.paths.tracks_dir.join(&file_name);
        let tmp_path = crate::config::unique_tmp_path(&self.paths.staging_dir, &file_name);
        fs::write(&tmp_path, payload)?;

        if let Err(err) = write_audio_tags(
            &tmp_path,
            fmt,
            &local_title,
            &local_artist,
            &local_album,
            strip_pictures,
        ) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        if let Err(err) = crate::config::replace_file_atomic(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        // Remove stale opposite-extension file so Spotify does not index duplicate local files.
        let opposite_ext = if fmt == AudioFormat::M4a {
            "mp3"
        } else {
            "m4a"
        };
        let stale_path = self
            .paths
            .tracks_dir
            .join(format!("sc_{safe_stem}.{opposite_ext}"));
        let _ = fs::remove_file(&stale_path);

        if let Ok(mut guard) = self.manifest.lock() {
            guard.insert(
                ym_id.to_string(),
                ManifestEntry {
                    url_version,
                    local_title: local_title.clone(),
                    local_artist: local_artist.clone(),
                    local_album: local_album.clone(),
                    file_name,
                    last_used_at: now_unix_secs(),
                },
            );
            if let Err(e) = save_json_atomic(&self.paths.manifest_path, &*guard) {
                logger.warn(crate::private_event!(
                    "Failed to persist downloaded.json: {e}"
                ));
            }
        }

        Ok(PreparedTrack {
            ym_id: ym_id.to_string(),
            local_title,
            local_artist,
            local_album,
            already_cached: false,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_mirror_failure(
        &self,
        idx: usize,
        total_candidates: usize,
        url: &str,
        err: SpotCensorError,
        ym_id: &str,
        invalid_blobs: &mut HashSet<String>,
        logger: &Logger,
    ) -> SpotCensorError {
        self.record_url_result_error(url, &err);
        if matches!(err, SpotCensorError::InvalidAudio(_)) {
            if let Some(key) = canonical_blob_key(url) {
                invalid_blobs.insert(key);
            }
        }
        if idx + 1 < total_candidates {
            logger.warn(crate::private_event!(
                "Mirror #{}/{} failed for track {} ({url}): {err}; trying fallback...",
                idx + 1,
                total_candidates,
                ym_id
            ));
        }
        err
    }

    fn is_recently_invalid(&self, ym_id: &str) -> bool {
        let Ok(mut map) = self.failed_invalid.lock() else {
            return false;
        };
        let now = Instant::now();
        map.retain(|_, &mut until| until > now);
        map.get(ym_id).is_some_and(|&until| until > now)
    }

    fn mark_invalid_track(&self, ym_id: &str) {
        if let Ok(mut map) = self.failed_invalid.lock() {
            map.insert(ym_id.to_string(), Instant::now() + INVALID_TRACK_TTL);
        }
    }

    fn record_url_success(&self, url: &str) {
        let Some(host) = crate::db::extract_host(url) else {
            return;
        };
        if let Ok(mut map) = self.host_health.lock() {
            record_host_success(&mut map, &host);
        }
    }

    fn record_url_result_error(&self, url: &str, err: &SpotCensorError) {
        if !should_penalize_error(err) {
            return;
        }
        let Some(host) = crate::db::extract_host(url) else {
            return;
        };
        if let Ok(mut map) = self.host_health.lock() {
            record_host_failure(&mut map, &host, Instant::now());
        }
    }

    fn order_urls_by_health(&self, urls: Vec<String>) -> Vec<String> {
        let Ok(mut map) = self.host_health.lock() else {
            return urls;
        };
        let now = Instant::now();
        let (healthy, penalized): (Vec<String>, Vec<String>) = urls.into_iter().partition(|u| {
            crate::db::extract_host(u).is_none_or(|h| !is_host_penalized(&mut map, &h, now))
        });
        healthy.into_iter().chain(penalized).collect()
    }
}

fn should_penalize_error(err: &SpotCensorError) -> bool {
    match err {
        SpotCensorError::InvalidAudio(_) => false,
        SpotCensorError::Http(msg) => {
            !msg.contains("status code 404") && !msg.contains("cancelled")
        }
        SpotCensorError::Io(_) => true,
        _ => false,
    }
}

fn record_host_failure(map: &mut HashMap<String, HostPenalty>, host: &str, now: Instant) {
    let entry = map.entry(host.to_string()).or_default();
    entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
    if entry.consecutive_failures >= 2 {
        entry.penalized_until = Some(now + HOST_PENALTY_TTL);
    }
}

fn record_host_success(map: &mut HashMap<String, HostPenalty>, host: &str) {
    map.remove(host);
}

fn is_host_penalized(map: &mut HashMap<String, HostPenalty>, host: &str, now: Instant) -> bool {
    let Some(entry) = map.get_mut(host) else {
        return false;
    };
    if let Some(until) = entry.penalized_until {
        if now < until {
            return true;
        }
        entry.penalized_until = None;
        entry.consecutive_failures = 0;
    }
    false
}

mod transfer;
use transfer::download_bytes_fast_ctx;
#[cfg(test)]
use transfer::parse_content_range;

fn now_unix_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mp3") || ext.eq_ignore_ascii_case("m4a"))
}

pub fn is_safe_file_name(name: &str) -> bool {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.contains(':')
        || name.chars().any(char::is_control)
        || name.ends_with('.')
        || name.ends_with(' ')
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("");
    let upper = stem.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        return false;
    }
    let mut comps = Path::new(name).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

fn sanitize_id(id: &str) -> String {
    id.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

fn canonical_blob_key(url: &str) -> Option<String> {
    let base = url.split(['?', '#']).next()?;
    let after_scheme = base.split_once("://")?.1;
    let (host, rest) = after_scheme.split_once('/')?;
    let host_lc = host.to_ascii_lowercase();
    let parts: Vec<&str> = rest.split('/').collect();

    if host_lc == "raw.githubusercontent.com" && parts.len() >= 4 {
        let path_start = if parts.get(2) == Some(&"refs")
            && matches!(parts.get(3).copied(), Some("heads" | "tags"))
            && parts.len() > 5
        {
            5
        } else {
            3
        };
        let rel = parts[path_start..].join("/");
        return Some(format!(
            "gh:{}/{}/{}",
            parts[0].to_ascii_lowercase(),
            parts[1].to_ascii_lowercase(),
            rel.to_ascii_lowercase()
        ));
    }

    if host_lc.ends_with(".jsdelivr.net") && parts.first() == Some(&"gh") && parts.len() >= 4 {
        let repo = parts[2].split_once('@').map_or(parts[2], |(r, _)| r);
        let rel = parts[3..].join("/");
        return Some(format!(
            "gh:{}/{}/{}",
            parts[1].to_ascii_lowercase(),
            repo.to_ascii_lowercase(),
            rel.to_ascii_lowercase()
        ));
    }

    None
}

fn mp4_has_aac_codec(bytes: &[u8]) -> bool {
    fn read_u32_be(buf: &[u8], off: usize) -> Option<u32> {
        let s = buf.get(off..off.checked_add(4)?)?;
        Some(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn read_u64_be(buf: &[u8], off: usize) -> Option<u64> {
        let s = buf.get(off..off.checked_add(8)?)?;
        Some(u64::from_be_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
        ]))
    }
    fn scan_boxes(buf: &[u8], mut pos: usize, end: usize, depth: u8) -> bool {
        if depth > 8 {
            return false;
        }
        while pos.saturating_add(8) <= end {
            let Some(sz32) = read_u32_be(buf, pos) else {
                break;
            };
            let box_type = &buf[pos + 4..pos + 8];
            let (header_len, box_size) = if sz32 == 1 {
                let Some(sz64) = read_u64_be(buf, pos + 8) else {
                    break;
                };
                if sz64 < 16 {
                    break;
                }
                let Ok(sz) = usize::try_from(sz64) else {
                    break;
                };
                (16usize, sz)
            } else if sz32 == 0 {
                (8usize, end.saturating_sub(pos))
            } else if sz32 >= 8 {
                (8usize, sz32 as usize)
            } else {
                break;
            };
            let Some(box_end) = pos.checked_add(box_size) else {
                break;
            };
            if box_end > end {
                break;
            }
            let body_start = pos + header_len;
            if box_type == b"stsd" {
                // FullBox: 4 bytes version/flags + 4 bytes entry_count
                let mut epos = body_start.saturating_add(8);
                while epos.saturating_add(8) <= box_end {
                    let Some(esz) = read_u32_be(buf, epos) else {
                        break;
                    };
                    if esz < 8 {
                        break;
                    }
                    let Some(eend) = epos.checked_add(esz as usize) else {
                        break;
                    };
                    if eend > box_end {
                        break;
                    }
                    if &buf[epos + 4..epos + 8] == b"mp4a" {
                        return true;
                    }
                    epos = eend;
                }
            } else if matches!(box_type, b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl")
                && scan_boxes(buf, body_start, box_end, depth + 1)
            {
                return true;
            }
            pos = box_end;
        }
        false
    }
    scan_boxes(bytes, 0, bytes.len(), 0)
}

pub(crate) fn validate_decoded_payload(
    fmt: AudioFormat,
    bytes: &[u8],
) -> Result<(), SpotCensorError> {
    if fmt == AudioFormat::M4a && !mp4_has_aac_codec(bytes) {
        return Err(SpotCensorError::InvalidAudio(
            "M4A container does not contain AAC (mp4a) audio".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn detect_audio_format(header: &[u8]) -> Result<AudioFormat, SpotCensorError> {
    let valid_id3 = header.starts_with(b"ID3");
    let valid_mpeg_sync = header.len() >= 2 && header[0] == 0xFF && (header[1] & 0xE0) == 0xE0;
    if valid_id3 || valid_mpeg_sync {
        return Ok(AudioFormat::Mp3);
    }
    if header.len() >= 8 && &header[4..8] == b"ftyp" {
        return Ok(AudioFormat::M4a);
    }
    Err(SpotCensorError::InvalidAudio(
        "response is not a supported MP3 or M4A audio stream".to_string(),
    ))
}

fn write_audio_tags(
    path: &Path,
    fmt: AudioFormat,
    title: &str,
    artist: &str,
    album: &str,
    strip_pictures: bool,
) -> Result<(), SpotCensorError> {
    match fmt {
        AudioFormat::Mp3 => write_id3_v23(path, title, artist, album, strip_pictures),
        AudioFormat::M4a => write_mp4_tags(path, title, artist, album, strip_pictures),
    }
}

fn write_mp4_tags(
    path: &Path,
    title: &str,
    artist: &str,
    album: &str,
    strip_pictures: bool,
) -> Result<(), SpotCensorError> {
    let mut tag = mp4ameta::Tag::read_from_path(path)
        .map_err(|e| SpotCensorError::InvalidAudio(format!("mp4 tag read error: {e}")))?;
    tag.set_title(title);
    tag.set_artist(artist);
    tag.set_album(album);
    if strip_pictures {
        tag.remove_artworks();
    }
    tag.write_to_path(path)
        .map_err(|e| SpotCensorError::InvalidAudio(format!("mp4 tag write error: {e}")))?;
    Ok(())
}

fn write_id3_v23(
    path: &Path,
    title: &str,
    artist: &str,
    album: &str,
    strip_pictures: bool,
) -> Result<(), SpotCensorError> {
    let mut tag = Tag::read_from_path(path).unwrap_or_else(|_| Tag::new());
    tag.set_title(title);
    tag.set_artist(artist);
    tag.set_album(album);
    if strip_pictures {
        tag.remove_all_pictures();
    }

    tag.write_to_path(path, Version::Id3v23)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_reads_cyrillic_id3_v23_tags() {
        let dir = std::env::temp_dir().join(format!("spotcensor_id3_test_{}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let mp3_path = dir.join("test.mp3");

        // Minimal MPEG frame header + zero padding.
        let mut frame = vec![0u8; 417];
        frame[0] = 0xFF;
        frame[1] = 0xFB;
        frame[2] = 0x90;
        frame[3] = 0x00;
        fs::write(&mp3_path, &frame).expect("write dummy mp3");

        let mut initial = Tag::new();
        initial.add_frame(id3::frame::Picture {
            mime_type: "image/jpeg".to_string(),
            picture_type: id3::frame::PictureType::CoverFront,
            description: String::new(),
            data: vec![0xFF, 0xD8, 0xFF],
        });
        initial
            .write_to_path(&mp3_path, Version::Id3v23)
            .expect("seed initial picture");

        write_id3_v23(
            &mp3_path,
            "Безумие (*)",
            "ЛСП, Oxxxymiron",
            "Magic City",
            true,
        )
        .expect("write id3v2.3");

        let read_back = Tag::read_from_path(&mp3_path).expect("read id3v2.3");
        assert_eq!(read_back.title(), Some("Безумие (*)"));
        assert_eq!(read_back.artist(), Some("ЛСП, Oxxxymiron"));
        assert_eq!(read_back.album(), Some("Magic City"));
        assert!(read_back.pictures().next().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_content_range_extracts_total_length() {
        assert_eq!(
            parse_content_range("bytes 0-524287/9106727"),
            Some((0, 524287, 9_106_727))
        );
        assert_eq!(parse_content_range("bytes 0-1023/*"), None);
        assert_eq!(parse_content_range("bytes 0-0/0"), None);
        assert_eq!(parse_content_range("invalid"), None);
    }

    #[test]
    fn safe_file_name_blocks_path_traversal() {
        assert!(is_safe_file_name("sc_25168291.mp3"));
        assert!(!is_safe_file_name(""));
        assert!(!is_safe_file_name("../secret.mp3"));
        assert!(!is_safe_file_name("..\\secret.mp3"));
        assert!(!is_safe_file_name("sub/track.mp3"));
        assert!(!is_safe_file_name("C:\\Windows\\win.ini"));
    }

    #[test]
    fn enforce_cache_limit_evicts_oldest_files_first() {
        let dir = std::env::temp_dir().join(format!("spotcensor_lru_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let paths = AppPaths::from_base_dir(dir.clone()).expect("temp paths");
        let logger = Logger::new(paths.log_path.clone());
        let dl = Downloader::new(paths.clone()).expect("downloader");

        let one_mb = vec![0xFFu8; 1024 * 1024];
        fs::write(paths.tracks_dir.join("sc_old.mp3"), &one_mb).expect("write old");
        fs::write(paths.tracks_dir.join("sc_new.mp3"), &one_mb).expect("write new");

        let now = now_unix_secs();
        {
            let mut guard = dl.manifest.lock().expect("manifest lock");
            guard.insert(
                "old".to_string(),
                ManifestEntry {
                    url_version: None,
                    local_title: "Old (*)".to_string(),
                    local_artist: "A".to_string(),
                    local_album: "Alb".to_string(),
                    file_name: "sc_old.mp3".to_string(),
                    last_used_at: now - 600,
                },
            );
            guard.insert(
                "new".to_string(),
                ManifestEntry {
                    url_version: None,
                    local_title: "New (*)".to_string(),
                    local_artist: "B".to_string(),
                    local_album: "Alb".to_string(),
                    file_name: "sc_new.mp3".to_string(),
                    last_used_at: now - 300,
                },
            );
        }

        let evicted = dl.enforce_cache_limit(1, &logger);
        assert_eq!(evicted, 1);
        assert!(!paths.tracks_dir.join("sc_old.mp3").exists());
        assert!(paths.tracks_dir.join("sc_new.mp3").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prepare_from_local_file_tags_and_caches_custom_mp3() {
        let dir =
            std::env::temp_dir().join(format!("spotcensor_custom_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let paths = AppPaths::from_base_dir(dir.clone()).expect("temp paths");
        let logger = Logger::new(paths.log_path.clone());
        let dl = Downloader::new(paths.clone()).expect("downloader");

        let src_mp3 = paths.custom_dir.join("custom_track.mp3");
        let mut frame = vec![0u8; 417];
        frame[0] = 0xFF;
        frame[1] = 0xFB;
        frame[2] = 0x90;
        frame[3] = 0x00;
        fs::write(&src_mp3, &frame).expect("write custom mp3");

        let artists = vec!["TestArtist".to_string()];
        let req = TagRequest {
            spotify_title: "TestTrack",
            spotify_artists: &artists,
            spotify_album: Some("TestAlbum"),
            tag_suffix: true,
        };

        let first = dl
            .prepare_from_local_file("track123", &src_mp3, &req, &logger)
            .expect("first prepare");
        assert!(!first.already_cached);
        assert_eq!(first.local_title, "TestTrack (*)");

        let second = dl
            .prepare_from_local_file("track123", &src_mp3, &req, &logger)
            .expect("second prepare");
        assert!(second.already_cached);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detect_audio_format_accepts_mp3_and_m4a_and_rejects_html() {
        assert_eq!(
            detect_audio_format(b"ID3\x03\x00").ok(),
            Some(AudioFormat::Mp3)
        );
        assert_eq!(
            detect_audio_format(&[0xFF, 0xFB, 0x90, 0x00]).ok(),
            Some(AudioFormat::Mp3)
        );
        assert_eq!(
            detect_audio_format(b"\x00\x00\x00\x1CftypM4A ").ok(),
            Some(AudioFormat::M4a)
        );
        assert_eq!(
            detect_audio_format(b"\x00\x00\x00\x1Cftypiso5").ok(),
            Some(AudioFormat::M4a)
        );
        assert!(detect_audio_format(b"<!DOCTYPE html>").is_err());
        assert!(detect_audio_format(b"ftyp").is_err());
    }

    #[test]
    fn canonical_blob_key_deduplicates_jsdelivr_and_raw_github_urls() {
        let a = canonical_blob_key(
            "https://cdn.jsdelivr.net/gh/fcensor-data/FkCensorData_11@main/tracks/29727292?v=123",
        );
        let b = canonical_blob_key(
            "https://gcore.jsdelivr.net/gh/fcensor-data/FkCensorData_11@main/tracks/29727292?v=123",
        );
        let c = canonical_blob_key(
            "https://raw.githubusercontent.com/fcensor-data/FkCensorData_11/refs/heads/main/tracks/29727292?v=123",
        );
        let other_repo = canonical_blob_key(
            "https://cdn.jsdelivr.net/gh/Hazzz895/FckCensorData@main/tracks/29727292",
        );
        assert_eq!(
            a.as_deref(),
            Some("gh:fcensor-data/fkcensordata_11/tracks/29727292")
        );
        assert_eq!(a, b);
        assert_eq!(b, c);
        assert_ne!(a, other_repo);
        assert_eq!(
            canonical_blob_key("https://huggingface.co/datasets/x/y/resolve/main/1"),
            None
        );
    }

    #[test]
    fn mp4_aac_codec_check_distinguishes_aac_from_opus_and_flac() {
        fn wrap(ty: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let len = (8 + payload.len()) as u32;
            let mut out = Vec::with_capacity(len as usize);
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(ty);
            out.extend_from_slice(payload);
            out
        }
        let make_m4a = |codec: &[u8; 4]| {
            let entry = wrap(codec, &[0u8; 8]);
            let mut stsd_payload = vec![0u8; 8];
            stsd_payload[4..8].copy_from_slice(&1u32.to_be_bytes());
            stsd_payload.extend_from_slice(&entry);
            let stsd = wrap(b"stsd", &stsd_payload);
            let stbl = wrap(b"stbl", &stsd);
            let minf = wrap(b"minf", &stbl);
            let mdia = wrap(b"mdia", &minf);
            let trak = wrap(b"trak", &mdia);
            let moov = wrap(b"moov", &trak);
            let mut out = wrap(b"ftyp", b"M4A \x00\x00\x00\x00");
            out.extend_from_slice(&moov);
            out
        };
        let aac_m4a = make_m4a(b"mp4a");
        let opus_mp4 = make_m4a(b"Opus");
        let flac_mp4 = make_m4a(b"fLaC");
        let mut fake_mdat = make_m4a(b"Opus");
        fake_mdat.extend_from_slice(&wrap(b"mdat", b"mp4a"));

        assert!(mp4_has_aac_codec(&aac_m4a));
        assert!(!mp4_has_aac_codec(&opus_mp4));
        assert!(!mp4_has_aac_codec(&flac_mp4));
        assert!(!mp4_has_aac_codec(&fake_mdat));
        assert!(validate_decoded_payload(AudioFormat::M4a, &aac_m4a).is_ok());
        assert!(validate_decoded_payload(AudioFormat::M4a, &opus_mp4).is_err());
    }

    #[test]
    fn host_health_penalizes_after_two_failures_and_resets_on_success() {
        let mut map = HashMap::new();
        let t0 = Instant::now();

        record_host_failure(&mut map, "slow.example", t0);
        assert!(!is_host_penalized(&mut map, "slow.example", t0));

        record_host_failure(&mut map, "slow.example", t0);
        assert!(is_host_penalized(&mut map, "slow.example", t0));

        record_host_success(&mut map, "slow.example");
        assert!(!is_host_penalized(&mut map, "slow.example", t0));
    }

    #[test]
    fn is_safe_file_name_blocks_ads_and_dos_device_names() {
        assert!(is_safe_file_name("track_123.m4a"));
        assert!(!is_safe_file_name("CON.mp3"));
        assert!(!is_safe_file_name("nul"));
        assert!(!is_safe_file_name("a:stream.mp3"));
        assert!(!is_safe_file_name("bad."));
        assert!(!is_safe_file_name("../x.mp3"));
    }

    #[test]
    fn clear_cache_includes_m4a_but_preserves_shared_staging() {
        let dir = std::env::temp_dir().join(format!("spotcensor_dl_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let paths = AppPaths::from_base_dir(dir.clone()).expect("paths");
        let dl = Downloader::new(paths.clone()).expect("downloader");
        let logger = Logger::new(paths.log_path.clone());

        fs::write(paths.tracks_dir.join("sc_1.mp3"), b"12345").expect("write mp3");
        fs::write(paths.tracks_dir.join("sc_2.m4a"), b"1234567").expect("write m4a");
        fs::write(paths.staging_dir.join("stale.tmp"), b"99").expect("write staging tmp");

        let (count, bytes) = dl.cache_stats();
        assert_eq!(count, 2);
        assert_eq!(bytes, 12);

        let removed = dl.clear_cache(&logger).expect("clear");
        assert_eq!(removed, 2);
        assert_eq!(dl.cache_stats(), (0, 0));
        assert!(paths.staging_dir.join("stale.tmp").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn track_foreground_guard_preempts_background_and_clears_on_drop() {
        let map: TrackPreemptionMap = Arc::new(Mutex::new(HashMap::new()));
        let preempt = Some((Arc::clone(&map), "137300019".to_string()));
        let ctx = DownloadCtx {
            agent: ureq::agent(),
            cancel: None,
            yield_counter: None,
            preempt_track: preempt,
            deadline: None,
        };
        assert!(!ctx.is_cancelled());

        {
            let _g1 = TrackForegroundGuard::enter(&map, "137300019");
            assert!(ctx.is_cancelled());
            assert!(matches!(
                ctx.yield_to_foreground(),
                Err(SpotCensorError::Http(_))
            ));
            {
                let _g2 = TrackForegroundGuard::enter(&map, "137300019");
                assert!(ctx.is_cancelled());
            }
            assert!(ctx.is_cancelled());
        }

        assert!(!ctx.is_cancelled());
        assert!(map.lock().expect("lock").is_empty());
    }
    #[test]
    fn rejects_invalid_ranges_and_distinguishes_same_size_edits() {
        assert_eq!(parse_content_range("bytes 5-9/10"), Some((5, 9, 10)));
        for bad in ["items 0-5/10", "bytes 6-5/10", "bytes 0-10/10"] {
            assert!(parse_content_range(bad).is_none());
        }
        let path = std::env::temp_dir().join(format!("sc-version-{}.mp3", std::process::id()));
        fs::write(&path, b"abc").unwrap();
        let a = Downloader::custom_file_version(&path).unwrap();
        fs::write(&path, b"def").unwrap();
        assert_ne!(a, Downloader::custom_file_version(&path).unwrap());
        fs::remove_file(path).unwrap();
    }
}
