use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use id3::frame::{Picture, PictureType};
use id3::{Tag, TagLike, Version};
use serde::{Deserialize, Serialize};

use crate::config::{load_json_or_default, save_json_atomic, AppPaths, Logger};
use crate::error::SpotCensorError;
use crate::normalize::TrackEntry;

/// Metadata about a prepared local MP3 file returned to the Spicetify extension.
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

/// Manages concurrent-safe downloading, validation, and ID3v2.3 tagging of replacement MP3s.
pub struct Downloader {
    paths: AppPaths,
    manifest: Mutex<HashMap<String, ManifestEntry>>,
    inflight_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    agent: ureq::Agent,
    active_foreground: AtomicUsize,
}

impl Downloader {
    pub fn new(paths: AppPaths) -> Result<Self, SpotCensorError> {
        let manifest = load_json_or_default(&paths.manifest_path);
        let agent = crate::db::build_http_agent(45)?;

        Ok(Self {
            paths,
            manifest: Mutex::new(manifest),
            inflight_locks: Mutex::new(HashMap::new()),
            agent,
            active_foreground: AtomicUsize::new(0),
        })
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
        let base_title = if req.spotify_title.trim().is_empty() {
            entry.title.trim()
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
            entry.artists.join(", ")
        } else {
            sp_artist
        };

        let local_album = req
            .spotify_album
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(entry.album.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or("SpotCensor")
            .to_string();

        (local_title, local_artist, local_album)
    }

    /// Checks whether a track is already cached with the current version and matching tags.
    pub fn is_cached(&self, entry: &TrackEntry, req: &TagRequest<'_>) -> Option<PreparedTrack> {
        let (local_title, local_artist, local_album) = Self::planned_tags(entry, req);
        let guard = self.manifest.lock().ok()?;
        let item = guard.get(&entry.ym_id)?;
        if item.url_version != entry.version || !is_safe_file_name(&item.file_name) {
            return None;
        }
        let file_path = self.paths.tracks_dir.join(&item.file_name);
        let meta = fs::metadata(&file_path).ok()?;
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

        Some(PreparedTrack {
            ym_id: entry.ym_id.clone(),
            local_title: item.local_title.clone(),
            local_artist: item.local_artist.clone(),
            local_album: item.local_album.clone(),
            already_cached: true,
        })
    }

    /// Returns the number of cached MP3 files currently in `tracks_dir`.
    pub fn cached_file_count(&self) -> usize {
        fs::read_dir(&self.paths.tracks_dir)
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .filter(|e| {
                e.path()
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("mp3"))
            })
            .count()
    }

    /// Deletes all cached MP3 files and clears `downloaded.json`.
    pub fn clear_cache(&self, logger: &Logger) -> Result<usize, SpotCensorError> {
        let mut removed = 0usize;
        for entry in fs::read_dir(&self.paths.tracks_dir)?.flatten() {
            let path = entry.path();
            let is_mp3_or_tmp = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("mp3") || e.eq_ignore_ascii_case("tmp"));
            if is_mp3_or_tmp && fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
        if let Ok(mut guard) = self.manifest.lock() {
            guard.clear();
            let _ = save_json_atomic(&self.paths.manifest_path, &*guard);
        }
        logger.info(&format!("Cleared track cache ({removed} files removed)."));
        Ok(removed)
    }

    fn lock_for_track(&self, ym_id: &str) -> Arc<Mutex<()>> {
        let mut map = match self.inflight_locks.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        Arc::clone(
            map.entry(ym_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    /// Downloads (if needed) and tags `entry` into `Tracks/sc_<ym_id>.mp3`.
    pub fn prepare(
        &self,
        entry: &TrackEntry,
        req: &TagRequest<'_>,
        logger: &Logger,
    ) -> Result<PreparedTrack, SpotCensorError> {
        let track_lock = self.lock_for_track(&entry.ym_id);
        let _guard = match track_lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        if let Some(cached) = self.is_cached(entry, req) {
            return Ok(cached);
        }

        let (local_title, local_artist, local_album) = Self::planned_tags(entry, req);
        let file_name = format!("sc_{}.mp3", sanitize_id(&entry.ym_id));
        let final_path = self.paths.tracks_dir.join(&file_name);
        let tmp_path = self.paths.staging_dir.join(format!("{file_name}.tmp"));

        // If the MP3 already exists for this version and only tags changed (e.g. suffix setting),
        // re-tag the existing file instead of re-downloading.
        let need_download = match self.manifest.lock() {
            Ok(guard) => guard
                .get(&entry.ym_id)
                .is_none_or(|m| m.url_version != entry.version)
                || !final_path.exists()
                || fs::metadata(&final_path).map_or(true, |m| m.len() == 0),
            Err(_) => true,
        };

        if need_download {
            logger.info(&format!(
                "Downloading track {} ({} - {})",
                entry.ym_id, local_artist, local_title
            ));
            let candidates: Vec<&str> = std::iter::once(entry.audio_url.as_str())
                .chain(entry.fallback_urls.iter().map(String::as_str))
                .collect();
            let mut downloaded_bytes: Option<Vec<u8>> = None;
            let mut last_err: Option<SpotCensorError> = None;

            for (idx, url) in candidates.iter().enumerate() {
                if !crate::db::is_safe_public_http_url(url) {
                    logger.warn(&format!(
                        "Skipped unsafe mirror URL for track {}: {url}",
                        entry.ym_id
                    ));
                    last_err = Some(SpotCensorError::Http("blocked unsafe mirror URL".to_string()));
                    continue;
                }
                match self
                    .download_bytes_fast(url, 64 * 1024 * 1024)
                    .and_then(|bytes| {
                        validate_mp3_magic(&bytes)?;
                        Ok(bytes)
                    }) {
                    Ok(bytes) => {
                        downloaded_bytes = Some(bytes);
                        break;
                    }
                    Err(err) => {
                        if idx + 1 < candidates.len() {
                            logger.warn(&format!(
                                "Mirror #{}/{} failed for track {} ({url}): {err}; trying fallback...",
                                idx + 1,
                                candidates.len(),
                                entry.ym_id
                            ));
                        }
                        last_err = Some(err);
                    }
                }
            }

            let bytes = match downloaded_bytes {
                Some(b) => b,
                None => {
                    return Err(last_err.unwrap_or_else(|| {
                        SpotCensorError::Http("no audio URL candidates available".to_string())
                    }));
                }
            };
            fs::write(&tmp_path, &bytes)?;
        } else {
            fs::copy(&final_path, &tmp_path)?;
        }

        let cover_bytes = if mp3_has_embedded_cover(&tmp_path) {
            None
        } else {
            entry
                .cover_url
                .as_deref()
                .and_then(|url| self.fetch_cover_best_effort(url))
        };

        if let Err(err) = write_id3_v23(
            &tmp_path,
            &local_title,
            &local_artist,
            &local_album,
            cover_bytes.as_ref(),
        ) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        replace_file(&tmp_path, &final_path)?;

        if let Ok(mut guard) = self.manifest.lock() {
            guard.insert(
                entry.ym_id.clone(),
                ManifestEntry {
                    url_version: entry.version.clone(),
                    local_title: local_title.clone(),
                    local_artist: local_artist.clone(),
                    local_album: local_album.clone(),
                    file_name,
                },
            );
            if let Err(e) = save_json_atomic(&self.paths.manifest_path, &*guard) {
                logger.warn(&format!("Failed to persist downloaded.json: {e}"));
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

    fn download_bytes_fast(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>, SpotCensorError> {
        const FIRST_CHUNK: u64 = 512 * 1024;
        const EXTRA_WORKERS: usize = 3;
        const MIN_PARALLEL_REMAINING: u64 = 512 * 1024;

        let resp = self
            .agent
            .get(url)
            .set("Range", &format!("bytes=0-{}", FIRST_CHUNK - 1))
            .call()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?;

        match resp.status() {
            200 => {
                let mut reader = resp.into_reader().take((max_bytes + 1) as u64);
                let mut buf = Vec::new();
                reader.read_to_end(&mut buf)?;
                if buf.len() > max_bytes {
                    return Err(SpotCensorError::InvalidAudio(
                        "downloaded payload exceeds 64 MiB limit".to_string(),
                    ));
                }
                Ok(buf)
            }
            206 => {
                let total_opt = resp
                    .header("Content-Range")
                    .and_then(parse_content_range_total);
                let Some(total) = total_opt else {
                    drop(resp);
                    return self.download_bytes(url, max_bytes);
                };
                if total > max_bytes as u64 {
                    return Err(SpotCensorError::InvalidAudio(
                        "downloaded payload exceeds 64 MiB limit".to_string(),
                    ));
                }

                let mut chunk0 = Vec::with_capacity(FIRST_CHUNK as usize);
                resp.into_reader()
                    .take(FIRST_CHUNK + 1)
                    .read_to_end(&mut chunk0)?;

                let start = chunk0.len() as u64;
                if start >= total {
                    return Ok(chunk0);
                }

                let remaining = total - start;
                let workers = if remaining >= MIN_PARALLEL_REMAINING {
                    EXTRA_WORKERS
                } else {
                    1
                }
                .min(remaining as usize);

                let base = remaining / (workers as u64);
                let rem = remaining % (workers as u64);
                let mut ranges = Vec::with_capacity(workers);
                let mut cursor = start;
                for idx in 0..workers {
                    let len = base + if (idx as u64) < rem { 1 } else { 0 };
                    let end = cursor + len - 1;
                    ranges.push((cursor, end));
                    cursor = end + 1;
                }

                let parts: Vec<Option<Vec<u8>>> = std::thread::scope(|scope| {
                    let handles: Vec<_> = ranges
                        .iter()
                        .map(|&(s, e)| {
                            let agent = &self.agent;
                            scope.spawn(move || -> Option<Vec<u8>> {
                                let expected = (e - s + 1) as usize;
                                let r = agent
                                    .get(url)
                                    .set("Range", &format!("bytes={s}-{e}"))
                                    .call()
                                    .ok()?;
                                if r.status() != 206 {
                                    return None;
                                }
                                let mut buf = Vec::with_capacity(expected);
                                r.into_reader()
                                    .take((expected + 1) as u64)
                                    .read_to_end(&mut buf)
                                    .ok()?;
                                if buf.len() == expected {
                                    Some(buf)
                                } else {
                                    None
                                }
                            })
                        })
                        .collect();

                    handles
                        .into_iter()
                        .map(|h| h.join().ok().flatten())
                        .collect()
                });

                if parts.iter().any(Option::is_none) {
                    return self.download_bytes(url, max_bytes);
                }

                let mut out = Vec::with_capacity(total as usize);
                out.extend_from_slice(&chunk0);
                for part in parts.into_iter().flatten() {
                    out.extend_from_slice(&part);
                }
                Ok(out)
            }
            _ => {
                drop(resp);
                self.download_bytes(url, max_bytes)
            }
        }
    }

    fn download_bytes(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>, SpotCensorError> {
        let resp = self
            .agent
            .get(url)
            .call()
            .map_err(|e| SpotCensorError::Http(e.to_string()))?;

        let mut reader = resp.into_reader().take((max_bytes + 1) as u64);
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf)?;
        if buf.len() > max_bytes {
            return Err(SpotCensorError::InvalidAudio(
                "downloaded payload exceeds 64 MiB limit".to_string(),
            ));
        }
        Ok(buf)
    }

    fn fetch_cover_best_effort(&self, url: &str) -> Option<(Vec<u8>, String)> {
        if !crate::db::is_safe_public_http_url(url) {
            return None;
        }
        let resp = self.agent.get(url).call().ok()?;
        let mime = resp
            .header("Content-Type")
            .unwrap_or("image/jpeg")
            .split(';')
            .next()
            .unwrap_or("image/jpeg")
            .trim()
            .to_string();
        let mut reader = resp.into_reader().take(4 * 1024 * 1024);
        let mut data = Vec::new();
        reader.read_to_end(&mut data).ok()?;
        if data.is_empty() {
            None
        } else {
            Some((data, mime))
        }
    }
}

fn parse_content_range_total(header: &str) -> Option<u64> {
    let total_str = header.rsplit('/').next()?.trim();
    if total_str == "*" || total_str.is_empty() {
        return None;
    }
    let total = total_str.parse::<u64>().ok()?;
    if total == 0 {
        None
    } else {
        Some(total)
    }
}

fn is_safe_file_name(name: &str) -> bool {
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        return false;
    }
    let mut comps = Path::new(name).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

fn mp3_has_embedded_cover(path: &Path) -> bool {
    Tag::read_from_path(path).is_ok_and(|t| t.pictures().next().is_some())
}

fn sanitize_id(id: &str) -> String {
    id.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

fn validate_mp3_magic(bytes: &[u8]) -> Result<(), SpotCensorError> {
    let valid_id3 = bytes.starts_with(b"ID3");
    let valid_mpeg_sync = bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0;
    if valid_id3 || valid_mpeg_sync {
        Ok(())
    } else {
        Err(SpotCensorError::InvalidAudio(
            "response is not an MP3 or ID3 stream".to_string(),
        ))
    }
}

fn write_id3_v23(
    path: &Path,
    title: &str,
    artist: &str,
    album: &str,
    cover: Option<&(Vec<u8>, String)>,
) -> Result<(), SpotCensorError> {
    let mut tag = Tag::read_from_path(path).unwrap_or_else(|_| Tag::new());
    tag.set_title(title);
    tag.set_artist(artist);
    tag.set_album(album);

    let has_picture = tag.pictures().next().is_some();
    if !has_picture {
        if let Some((data, mime)) = cover {
            tag.add_frame(Picture {
                mime_type: mime.clone(),
                picture_type: PictureType::CoverFront,
                description: String::new(),
                data: data.clone(),
            });
        }
    }

    tag.write_to_path(path, Version::Id3v23)?;
    Ok(())
}

fn replace_file(tmp: &Path, dst: &Path) -> Result<(), SpotCensorError> {
    if let Err(err) = fs::rename(tmp, dst) {
        if dst.exists() {
            let _ = fs::remove_file(dst);
            fs::rename(tmp, dst)?;
        } else {
            return Err(SpotCensorError::Io(err));
        }
    }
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

        write_id3_v23(
            &mp3_path,
            "Безумие (*)",
            "ЛСП, Oxxxymiron",
            "Magic City",
            None,
        )
        .expect("write id3v2.3");

        let read_back = Tag::read_from_path(&mp3_path).expect("read id3v2.3");
        assert_eq!(read_back.title(), Some("Безумие (*)"));
        assert_eq!(read_back.artist(), Some("ЛСП, Oxxxymiron"));
        assert_eq!(read_back.album(), Some("Magic City"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_content_range_extracts_total_length() {
        assert_eq!(parse_content_range_total("bytes 0-524287/9106727"), Some(9_106_727));
        assert_eq!(parse_content_range_total("bytes 0-1023/*"), None);
        assert_eq!(parse_content_range_total("bytes 0-0/0"), None);
        assert_eq!(parse_content_range_total("invalid"), None);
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
}
