use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;

use crate::config::{
    load_json_with_backup, save_json_atomic, write_bytes_atomic, AppPaths, Logger, Overrides,
    Settings, Stats,
};
use crate::db::{self, SyncCache, SyncStatus};
use crate::downloader::{is_safe_file_name, Downloader};
use crate::error::SpotCensorError;
use crate::lyrics::LyricsProvider;
use crate::normalize::TrackIndex;
use crate::soundcloud::SoundCloudClient;
use crate::wave::WaveState;

/// Shared application state accessed by the HTTP server, sync worker, and Win32 tray UI.
pub struct AppState {
    pub paths: AppPaths,
    pub settings: RwLock<Settings>,
    pub overrides: RwLock<Overrides>,
    pub wave: Mutex<WaveState>,
    pub stats: Mutex<Stats>,
    pub index: Arc<RwLock<TrackIndex>>,
    pub sync_status: Arc<RwLock<SyncStatus>>,
    pub downloader: Downloader,
    pub lyrics: LyricsProvider,
    pub soundcloud: SoundCloudClient,
    pub logger: Logger,
    pub sync_cache: Mutex<SyncCache>,
    sync_in_flight: AtomicBool,
}

impl AppState {
    pub fn load(paths: AppPaths) -> Result<Arc<Self>, SpotCensorError> {
        let logger = Logger::new(paths.log_path.clone());

        let (settings, settings_err): (Settings, _) = load_json_with_backup(&paths.settings_path);
        if let Some(msg) = settings_err {
            logger.warn(&format!("settings.json {msg}"));
        }
        let (overrides, overrides_err): (Overrides, _) =
            load_json_with_backup(&paths.overrides_path);
        if let Some(msg) = overrides_err {
            logger.warn(&format!("overrides.json {msg}"));
        }
        let (mut wave, wave_err): (WaveState, _) = load_json_with_backup(&paths.wave_path);
        if let Some(ref msg) = wave_err {
            logger.warn(&format!("wave.json {msg}"));
        }
        if wave.apply_time_decay() && wave_err.is_none() {
            let _ = save_json_atomic(&paths.wave_path, &wave);
        }
        let (mut stats, stats_err): (Stats, _) = load_json_with_backup(&paths.stats_path);
        if let Some(msg) = stats_err {
            logger.warn(&format!("stats.json {msg}"));
        }
        stats.roll_day();

        let downloader = Downloader::new(paths.clone())?;
        let lyrics = LyricsProvider::new(paths.clone())?;
        let soundcloud = SoundCloudClient::new()?;

        Ok(Arc::new(Self {
            paths,
            settings: RwLock::new(settings),
            overrides: RwLock::new(overrides),
            wave: Mutex::new(wave),
            stats: Mutex::new(stats),
            index: Arc::new(RwLock::new(TrackIndex::default())),
            sync_status: Arc::new(RwLock::new(SyncStatus::default())),
            downloader,
            lyrics,
            soundcloud,
            logger,
            sync_cache: Mutex::new(SyncCache::default()),
            sync_in_flight: AtomicBool::new(false),
        }))
    }

    pub fn is_enabled(&self) -> bool {
        self.settings.read().map_or(true, |s| s.enabled)
    }

    pub fn set_enabled(&self, enabled: bool) -> bool {
        if let Ok(mut s) = self.settings.write() {
            s.enabled = enabled;
            let _ = save_json_atomic(&self.paths.settings_path, &*s);
        }
        self.logger.info(if enabled {
            "SpotCensor enabled."
        } else {
            "SpotCensor paused."
        });
        enabled
    }

    pub fn toggle_enabled(&self) -> bool {
        let next = !self.is_enabled();
        self.set_enabled(next)
    }

    pub fn is_quiet_mode(&self) -> bool {
        self.settings.read().is_ok_and(|s| s.quiet_mode)
    }

    pub fn toggle_quiet_mode(&self) -> bool {
        let mut next = false;
        if let Ok(mut s) = self.settings.write() {
            s.quiet_mode = !s.quiet_mode;
            next = s.quiet_mode;
            let _ = save_json_atomic(&self.paths.settings_path, &*s);
        }
        self.logger.info(if next {
            "Quiet mode enabled."
        } else {
            "Quiet mode disabled."
        });
        next
    }

    pub fn is_tag_suffix(&self) -> bool {
        self.settings.read().map_or(true, |s| s.tag_suffix)
    }

    pub fn toggle_tag_suffix(&self) -> bool {
        let mut next = true;
        if let Ok(mut s) = self.settings.write() {
            s.tag_suffix = !s.tag_suffix;
            next = s.tag_suffix;
            let _ = save_json_atomic(&self.paths.settings_path, &*s);
        }
        self.logger.info(if next {
            "Tag suffix (*) enabled."
        } else {
            "Tag suffix (*) disabled."
        });
        next
    }

    pub fn max_cache_mb(&self) -> u64 {
        self.settings.read().map_or(1024, |s| s.max_cache_mb)
    }

    pub fn cycle_max_cache_mb(&self) -> u64 {
        let mut next = 1024;
        if let Ok(mut s) = self.settings.write() {
            next = match s.max_cache_mb {
                512 => 1024,
                1024 => 2048,
                2048 => 0,
                _ => 512,
            };
            s.max_cache_mb = next;
            let _ = save_json_atomic(&self.paths.settings_path, &*s);
        }
        self.logger.info(&format!(
            "Max cache limit set to {}",
            if next == 0 {
                "unlimited".to_string()
            } else {
                format!("{next} MB")
            }
        ));
        self.downloader.enforce_cache_limit(next, &self.logger);
        next
    }

    pub fn get_custom_file(&self, uri: &str) -> Option<PathBuf> {
        if let Ok(o) = self.overrides.read() {
            if let Some(name) = o.custom_files.get(uri) {
                if is_safe_file_name(name) {
                    let candidate = self.paths.custom_dir.join(name);
                    if fs::metadata(&candidate).is_ok_and(|m| m.is_file() && m.len() > 0) {
                        return Some(candidate);
                    }
                }
            }
        }
        if let Some(id) = uri.strip_prefix("spotify:track:") {
            if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) {
                for ext in ["mp3", "m4a"] {
                    let candidate = self.paths.custom_dir.join(format!("{id}.{ext}"));
                    if fs::metadata(&candidate).is_ok_and(|m| m.is_file() && m.len() > 0) {
                        return Some(candidate);
                    }
                }
            }
        }
        None
    }

    pub fn save_custom_audio(
        &self,
        uri: &str,
        bytes: &[u8],
        ext: &str,
    ) -> Result<PathBuf, SpotCensorError> {
        let Some(id) = uri.strip_prefix("spotify:track:") else {
            return Err(SpotCensorError::InvalidAudio(
                "invalid spotify track URI".to_string(),
            ));
        };
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(SpotCensorError::InvalidAudio(
                "invalid spotify track ID".to_string(),
            ));
        }
        if ext != "mp3" && ext != "m4a" {
            return Err(SpotCensorError::InvalidAudio(
                "unsupported custom audio extension".to_string(),
            ));
        }
        if bytes.is_empty() {
            return Err(SpotCensorError::InvalidAudio(
                "custom audio payload is empty".to_string(),
            ));
        }
        let file_name = format!("{id}.{ext}");
        if !is_safe_file_name(&file_name) {
            return Err(SpotCensorError::InvalidAudio(
                "unsafe custom audio filename".to_string(),
            ));
        }
        let dst = self.paths.custom_dir.join(&file_name);
        write_bytes_atomic(&self.paths.staging_dir, &dst, bytes)?;

        let opposite_ext = if ext == "m4a" { "mp3" } else { "m4a" };
        let _ = fs::remove_file(self.paths.custom_dir.join(format!("{id}.{opposite_ext}")));
        if let Ok(mut o) = self.overrides.write() {
            if o.custom_files.remove(uri).is_some() {
                let _ = save_json_atomic(&self.paths.overrides_path, &*o);
            }
        }
        Ok(dst)
    }

    pub fn set_custom_file(&self, uri: &str, file_name: Option<String>) -> Result<(), String> {
        if !uri.starts_with("spotify:track:") {
            return Err("invalid spotify track URI".to_string());
        }
        if let Some(ref name) = file_name {
            if !is_safe_file_name(name) {
                return Err("unsafe file name".to_string());
            }
        }
        if let Ok(mut o) = self.overrides.write() {
            match file_name {
                Some(ref name) => {
                    o.custom_files.insert(uri.to_string(), name.clone());
                }
                None => {
                    o.custom_files.remove(uri);
                }
            }
            save_json_atomic(&self.paths.overrides_path, &*o).map_err(|e| e.to_string())?;
        }
        self.logger.info(&format!(
            "Custom file mapping for {uri} {}",
            if file_name.is_some() { "updated" } else { "removed" }
        ));
        Ok(())
    }

    pub fn is_ignored(&self, uri: &str) -> bool {
        if uri.is_empty() {
            return false;
        }
        self.overrides
            .read()
            .is_ok_and(|o| o.ignore_uris.contains(uri))
    }

    pub fn set_ignored(&self, uri: &str, ignore: bool) -> bool {
        if let Ok(mut o) = self.overrides.write() {
            if ignore {
                o.ignore_uris.insert(uri.to_string());
            } else {
                o.ignore_uris.remove(uri);
            }
            let _ = save_json_atomic(&self.paths.overrides_path, &*o);
        }
        self.logger.info(&format!(
            "Track {uri} {}",
            if ignore { "added to ignore list" } else { "removed from ignore list" }
        ));
        ignore
    }

    pub fn record_replacement(&self, uri: &str, title: &str, artist: &str, ym_id: &str) {
        if let Ok(mut st) = self.stats.lock() {
            st.record_replacement();
            let _ = save_json_atomic(&self.paths.stats_path, &*st);
        }
        self.logger.info(&format!(
            "Replaced: {artist} - {title} ({uri}) -> ym:{ym_id}"
        ));
    }

    pub fn wave_snapshot(&self) -> WaveState {
        self.wave
            .lock()
            .map(|w| w.clone())
            .unwrap_or_default()
    }

    pub fn update_wave_settings(
        &self,
        character: Option<&str>,
        language: Option<&str>,
        mood: Option<&str>,
    ) -> Result<WaveState, String> {
        let mut wave = self
            .wave
            .lock()
            .map_err(|_| "Wave lock poisoned".to_string())?;
        wave.apply_settings(character, language, mood)?;
        let snapshot = wave.clone();
        let _ = save_json_atomic(&self.paths.wave_path, &snapshot);
        Ok(snapshot)
    }

    pub fn record_wave_feedback(
        &self,
        action: &str,
        track_uri: Option<&str>,
        artist: Option<&str>,
        channel: Option<&str>,
    ) -> Result<WaveState, String> {
        let mut wave = self
            .wave
            .lock()
            .map_err(|_| "Wave lock poisoned".to_string())?;
        wave.record_feedback(action, track_uri, artist, channel)?;
        let snapshot = wave.clone();
        let _ = save_json_atomic(&self.paths.wave_path, &snapshot);
        Ok(snapshot)
    }

    pub fn reset_wave_history(&self) -> WaveState {
        if let Ok(mut wave) = self.wave.lock() {
            wave.reset_history();
            let snapshot = wave.clone();
            let _ = save_json_atomic(&self.paths.wave_path, &snapshot);
            return snapshot;
        }
        WaveState::default()
    }

    /// Triggers an asynchronous database sync (respecting HTTP ETag cache) if not already running.
    pub fn trigger_sync(self: &Arc<Self>) -> bool {
        self.trigger_sync_with_force(false)
    }

    /// Triggers an immediate forced database sync bypassing ETag and speed-probe caches.
    pub fn trigger_force_sync(self: &Arc<Self>) -> bool {
        self.downloader.clear_runtime_caches();
        self.trigger_sync_with_force(true)
    }

    fn trigger_sync_with_force(self: &Arc<Self>, force: bool) -> bool {
        if self
            .sync_in_flight
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return false;
        }

        let state = Arc::clone(self);
        let extra_urls = self
            .settings
            .read()
            .map(|s| s.extra_list_urls.clone())
            .unwrap_or_default();
        thread::spawn(move || {
            struct SyncInFlightGuard {
                state: Arc<AppState>,
            }
            impl Drop for SyncInFlightGuard {
                fn drop(&mut self) {
                    self.state.sync_in_flight.store(false, Ordering::SeqCst);
                }
            }
            let _guard = SyncInFlightGuard {
                state: Arc::clone(&state),
            };

            if let Err(err) = db::sync_database(
                &state.paths,
                &extra_urls,
                &state.index,
                &state.sync_status,
                &state.sync_cache,
                force,
                &state.logger,
            ) {
                state.logger.error(&format!("Database sync failed: {err}"));
            }
        });
        true
    }
}
