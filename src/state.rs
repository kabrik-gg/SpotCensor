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
    automatic_write: Mutex<()>,
    sync_in_flight: AtomicBool,
}

#[derive(Clone, Copy)]
pub enum NetworkSetting {
    Sync,
    Prefetch,
    OnlineFallback,
}

impl NetworkSetting {
    fn field(self, settings: &mut Settings) -> &mut bool {
        match self {
            Self::Sync => &mut settings.automatic_sync,
            Self::Prefetch => &mut settings.automatic_prefetch,
            Self::OnlineFallback => &mut settings.automatic_online_fallback,
        }
    }

    pub fn enabled(self, settings: &Settings) -> bool {
        match self {
            Self::Sync => settings.automatic_sync,
            Self::Prefetch => settings.automatic_prefetch,
            Self::OnlineFallback => settings.automatic_online_fallback,
        }
    }
}

impl AppState {
    pub fn load(paths: AppPaths) -> Result<Arc<Self>, SpotCensorError> {
        let logger = Logger::new(paths.log_path.clone());

        let (mut settings, settings_err): (Settings, _) =
            load_json_with_backup(&paths.settings_path);
        if settings.port != 41957 {
            logger.warn("Both extensions require 127.0.0.1:41957. Ignoring legacy port setting.");
            settings.port = 41957;
        }
        if let Some(msg) = settings_err {
            logger.warn(crate::private_event!("settings.json {msg}"));
        }
        let (overrides, overrides_err): (Overrides, _) =
            load_json_with_backup(&paths.overrides_path);
        if let Some(msg) = overrides_err {
            logger.warn(crate::private_event!("overrides.json {msg}"));
        }
        let (mut wave, wave_err): (WaveState, _) = load_json_with_backup(&paths.wave_path);
        if let Some(ref msg) = wave_err {
            logger.warn(crate::private_event!("wave.json {msg}"));
        }
        if wave.apply_time_decay() && wave_err.is_none() {
            if let Err(e) = save_json_atomic(&paths.wave_path, &wave) {
                logger.warn(crate::private_event!("Cannot persist wave decay: {e}"));
            }
        }
        let (mut stats, stats_err): (Stats, _) = load_json_with_backup(&paths.stats_path);
        if let Some(msg) = stats_err {
            logger.warn(crate::private_event!("stats.json {msg}"));
        }
        stats.roll_day();

        let downloader = Downloader::new(paths.clone())?;
        let lyrics = LyricsProvider::new(paths.clone())?;
        let soundcloud = SoundCloudClient::new()?;
        let (index, status) = db::restore_index(&paths);
        Ok(Arc::new(Self {
            paths,
            settings: RwLock::new(settings),
            overrides: RwLock::new(overrides),
            wave: Mutex::new(wave),
            stats: Mutex::new(stats),
            index: Arc::new(RwLock::new(index)),
            sync_status: Arc::new(RwLock::new(status)),
            downloader,
            lyrics,
            soundcloud,
            logger,
            sync_cache: Mutex::new(SyncCache::default()),
            automatic_write: Mutex::new(()),
            sync_in_flight: AtomicBool::new(false),
        }))
    }

    pub fn online_fallback_enabled(&self) -> bool {
        self.settings
            .read()
            .is_ok_and(|settings| settings.automatic_online_fallback)
    }

    pub fn is_enabled(&self) -> bool {
        self.settings.read().map_or(true, |s| s.enabled)
    }

    fn change_settings<T>(&self, change: impl FnOnce(&mut Settings) -> T) -> Result<T, String> {
        let mut current = self.settings.write().map_err(|_| "Settings unavailable")?;
        let mut next = current.clone();
        let value = change(&mut next);
        self.persist(&self.paths.settings_path, &next)?;
        *current = next;
        Ok(value)
    }

    fn persist<T: serde::Serialize>(
        &self,
        path: &std::path::Path,
        value: &T,
    ) -> Result<(), String> {
        save_json_atomic(path, value).map_err(|e| {
            self.logger.error(crate::private_event!(
                "Failed to save {}: {e}",
                path.display()
            ));
            e.to_string()
        })
    }

    pub fn network_setting_enabled(&self, setting: NetworkSetting) -> bool {
        self.settings
            .read()
            .is_ok_and(|settings| setting.enabled(&settings))
    }

    pub fn toggle_network_setting(&self, setting: NetworkSetting) -> Result<bool, String> {
        self.change_settings(|settings| {
            let enabled = setting.field(settings);
            *enabled = !*enabled;
            *enabled
        })
    }

    pub fn toggle_enabled(&self) -> Result<bool, String> {
        self.change_settings(|s| {
            s.enabled = !s.enabled;
            s.enabled
        })
    }

    pub fn is_quiet_mode(&self) -> bool {
        self.settings.read().is_ok_and(|s| s.quiet_mode)
    }

    pub fn toggle_quiet_mode(&self) -> Result<(), String> {
        self.change_settings(|s| s.quiet_mode = !s.quiet_mode)
    }

    pub fn is_tag_suffix(&self) -> bool {
        self.settings.read().map_or(true, |s| s.tag_suffix)
    }

    pub fn toggle_tag_suffix(&self) -> Result<(), String> {
        self.change_settings(|s| s.tag_suffix = !s.tag_suffix)
    }

    pub fn max_cache_mb(&self) -> u64 {
        self.settings.read().map_or(1024, |s| s.max_cache_mb)
    }

    pub fn cycle_max_cache_mb(&self) -> Result<(), String> {
        let next = self.change_settings(|s| {
            s.max_cache_mb = match s.max_cache_mb {
                512 => 1024,
                1024 => 2048,
                2048 => 0,
                _ => 512,
            };
            s.max_cache_mb
        })?;
        self.downloader.enforce_cache_limit(next, &self.logger);
        Ok(())
    }

    pub fn get_custom_file(&self, uri: &str) -> Option<PathBuf> {
        if let Ok(o) = self.overrides.read() {
            if let Some(name) = o.custom_files.get(uri) {
                if is_safe_file_name(name) {
                    let candidate = self.paths.custom_dir.join(name);
                    if crate::config::open_regular_file_under(&self.paths.custom_dir, &candidate)
                        .and_then(|f| f.metadata())
                        .is_ok_and(|m| m.len() > 0)
                    {
                        return Some(candidate);
                    }
                }
            }
        }
        if let Some(id) = uri.strip_prefix("spotify:track:") {
            if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) {
                for ext in ["mp3", "m4a"] {
                    let file_name = format!("{id}.{ext}");
                    if !is_safe_file_name(&file_name) {
                        continue;
                    }
                    let candidate = self.paths.custom_dir.join(&file_name);
                    if crate::config::open_regular_file_under(&self.paths.custom_dir, &candidate)
                        .and_then(|f| f.metadata())
                        .is_ok_and(|m| m.len() > 0)
                    {
                        return Some(candidate);
                    }
                }
                let auto = self.paths.custom_dir.with_file_name("Automatic");
                for ext in ["mp3", "m4a"] {
                    let file_name = format!("{id}.{ext}");
                    if !is_safe_file_name(&file_name) {
                        continue;
                    }
                    let path = auto.join(&file_name);
                    if crate::config::open_regular_file_under(&auto, &path)
                        .and_then(|f| f.metadata())
                        .is_ok_and(|m| m.len() > 0)
                    {
                        return Some(path);
                    }
                }
            }
        }
        None
    }

    pub fn save_automatic_audio(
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
        let auto = self.paths.custom_dir.with_file_name("Automatic");
        if let Some(base_dir) = self.paths.custom_dir.parent() {
            crate::config::ensure_real_directory_under(base_dir, &auto)?;
        } else {
            crate::config::ensure_real_directory(&auto)?;
        }
        let _writing = self
            .automatic_write
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dst = auto.join(&file_name);
        write_bytes_atomic(&self.paths.staging_dir, &dst, bytes)?;
        let other = if ext == "m4a" { "mp3" } else { "m4a" };
        let _ = fs::remove_file(auto.join(format!("{id}.{other}")));
        Ok(dst)
    }

    pub fn set_custom_file(&self, uri: &str, file_name: Option<String>) -> Result<(), String> {
        if !uri.starts_with("spotify:track:") {
            return Err("invalid spotify track URI".to_string());
        }
        if let Some(ref name) = file_name {
            if !is_safe_file_name(name)
                || !std::path::Path::new(name)
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|ext| {
                        ext.eq_ignore_ascii_case("mp3") || ext.eq_ignore_ascii_case("m4a")
                    })
                || crate::config::open_regular_file(&self.paths.custom_dir.join(name)).is_err()
            {
                return Err("unsafe file name".to_string());
            }
        }
        let mut current = self
            .overrides
            .write()
            .map_err(|_| "Overrides unavailable")?;
        let mut next = current.clone();
        if let Some(name) = &file_name {
            next.custom_files.insert(uri.to_string(), name.clone());
        } else {
            next.custom_files.remove(uri);
        }
        self.persist(&self.paths.overrides_path, &next)?;
        *current = next;
        self.logger.info(crate::private_event!(
            "Custom file mapping for {uri} {}",
            if file_name.is_some() {
                "updated"
            } else {
                "removed"
            }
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

    pub fn set_ignored(&self, uri: &str, ignore: bool) -> Result<bool, String> {
        let mut current = self
            .overrides
            .write()
            .map_err(|_| "Overrides unavailable")?;
        let mut next = current.clone();
        if ignore {
            next.ignore_uris.insert(uri.to_string());
        } else {
            next.ignore_uris.remove(uri);
        }
        self.persist(&self.paths.overrides_path, &next)?;
        *current = next;
        Ok(ignore)
    }

    pub fn record_replacement(&self, uri: &str, title: &str, artist: &str, ym_id: &str) {
        if let Ok(mut st) = self.stats.lock() {
            st.record_replacement();
            let _ = self.persist(&self.paths.stats_path, &*st);
        }
        self.logger.info(crate::private_event!(
            "Replaced: {artist} - {title} ({uri}) -> ym:{ym_id}"
        ));
    }

    pub fn wave_snapshot(&self) -> WaveState {
        self.wave.lock().map(|w| w.clone()).unwrap_or_default()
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
        let mut next = wave.clone();
        next.apply_settings(character, language, mood)?;
        self.persist(&self.paths.wave_path, &next)?;
        *wave = next.clone();
        Ok(next)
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
        let mut next = wave.clone();
        next.record_feedback(action, track_uri, artist, channel)?;
        self.persist(&self.paths.wave_path, &next)?;
        *wave = next.clone();
        Ok(next)
    }

    pub fn reset_wave_history(&self) -> Result<WaveState, String> {
        let mut wave = self.wave.lock().map_err(|_| "Wave unavailable")?;
        let mut next = wave.clone();
        next.reset_history();
        self.persist(&self.paths.wave_path, &next)?;
        *wave = next.clone();
        Ok(next)
    }

    /// Triggers an asynchronous database sync (respecting HTTP ETag cache) if not already running.
    pub fn trigger_sync(self: &Arc<Self>) -> bool {
        self.trigger_sync_with_force(false)
    }

    /// Triggers an immediate forced database sync bypassing ETag and speed-probe caches.
    pub fn trigger_force_sync(self: &Arc<Self>) -> bool {
        self.downloader.clear_runtime_caches();
        self.lyrics.refresh();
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
                state
                    .logger
                    .error(crate::private_event!("Database sync failed: {err}"));
            }
        });
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn automatic_recordings_preserve_manual_sources_and_index_survives_restart() {
        let dir = std::env::temp_dir().join(format!("sc-priority-{}", std::process::id()));
        let paths = AppPaths::from_base_dir(dir.clone()).unwrap();
        let manual = paths.custom_dir.join("abc.m4a");
        fs::write(&manual, b"manual").unwrap();
        let state = AppState::load(paths.clone()).unwrap();
        let uri = "spotify:track:abc";
        state
            .save_automatic_audio(uri, b"automatic", "mp3")
            .unwrap();
        assert_eq!(state.get_custom_file(uri), Some(manual.clone()));
        assert_eq!(fs::read(manual).unwrap(), b"manual");
        fs::write(paths.custom_dir.join("chosen.mp3"), b"chosen").unwrap();
        state
            .set_custom_file(uri, Some("chosen.mp3".into()))
            .unwrap();
        state.save_automatic_audio(uri, b"new", "m4a").unwrap();
        assert_eq!(
            state.get_custom_file(uri),
            Some(paths.custom_dir.join("chosen.mp3"))
        );
        save_json_atomic(&dir.join("index-v1.json"),&serde_json::json!([{"ym_id":"1","title":"Title","artists":["Artist"],"audio_url":"https://example.org/a"}])).unwrap();
        let (index, status) = db::restore_index(&paths);
        assert!(status.ready);
        assert!(index
            .match_spotify("Title", &["Artist".into()], None, None)
            .is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_writes_do_not_change_live_preferences() {
        let dir = std::env::temp_dir().join(format!("sc-failed-write-{}", std::process::id()));
        let mut paths = AppPaths::from_base_dir(dir.clone()).unwrap();
        // Directories cannot be atomically replaced by JSON files.
        paths.settings_path = paths.tracks_dir.clone();
        paths.overrides_path = paths.custom_dir.clone();
        paths.wave_path = paths.lyrics_dir.clone();
        let state = AppState::load(paths).unwrap();
        let before = state.is_enabled();
        assert!(state.toggle_enabled().is_err());
        assert_eq!(state.is_enabled(), before);
        assert!(state.set_ignored("spotify:track:x", true).is_err());
        assert!(!state.is_ignored("spotify:track:x"));
        assert!(state.update_wave_settings(None, None, Some("sad")).is_err());
        assert_ne!(state.wave_snapshot().mood, "sad");
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn network_switches_default_to_off_and_persist_independently() {
        let dir = std::env::temp_dir().join(format!(
            "spotcensor-network-{}",
            crate::ipc::random_key().unwrap()
        ));
        let paths = AppPaths::from_base_dir(dir.clone()).unwrap();
        let state = AppState::load(paths.clone()).unwrap();
        for setting in [
            NetworkSetting::Sync,
            NetworkSetting::Prefetch,
            NetworkSetting::OnlineFallback,
        ] {
            assert!(!state.network_setting_enabled(setting));
        }
        assert!(state
            .toggle_network_setting(NetworkSetting::Prefetch)
            .unwrap());
        assert!(!state.network_setting_enabled(NetworkSetting::Sync));
        assert!(!state.network_setting_enabled(NetworkSetting::OnlineFallback));
        let restored = AppState::load(paths).unwrap();
        assert!(restored.network_setting_enabled(NetworkSetting::Prefetch));
        assert!(!restored
            .toggle_network_setting(NetworkSetting::Prefetch)
            .unwrap());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn get_custom_file_rejects_dos_device_ids_and_empty_automatic_files() {
        let dir = std::env::temp_dir().join(format!(
            "spotcensor-custom-guard-{}",
            crate::ipc::random_key().unwrap()
        ));
        let paths = AppPaths::from_base_dir(dir.clone()).unwrap();
        let auto = paths.custom_dir.with_file_name("Automatic");
        crate::config::ensure_real_directory_under(&dir, &auto).unwrap();
        fs::write(auto.join("empty123.mp3"), b"").unwrap();
        fs::write(auto.join("valid123.mp3"), b"ID3test").unwrap();

        let state = AppState::load(paths).unwrap();
        assert!(state.get_custom_file("spotify:track:CON").is_none());
        assert!(state.get_custom_file("spotify:track:empty123").is_none());
        assert!(state.get_custom_file("spotify:track:valid123").is_some());
        fs::remove_dir_all(dir).unwrap();
    }
}
