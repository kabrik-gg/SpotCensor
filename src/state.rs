use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;

use crate::config::{
    load_json_or_default, save_json_atomic, AppPaths, Logger, Overrides, Settings, Stats,
};
use crate::db::{self, SyncStatus};
use crate::downloader::Downloader;
use crate::error::SpotCensorError;
use crate::lyrics::LyricsProvider;
use crate::normalize::TrackIndex;

/// Shared application state accessed by the HTTP server, sync worker, and Win32 tray UI.
pub struct AppState {
    pub paths: AppPaths,
    pub settings: RwLock<Settings>,
    pub overrides: RwLock<Overrides>,
    pub stats: Mutex<Stats>,
    pub index: Arc<RwLock<TrackIndex>>,
    pub sync_status: Arc<RwLock<SyncStatus>>,
    pub downloader: Downloader,
    pub lyrics: LyricsProvider,
    pub logger: Logger,
    sync_in_flight: AtomicBool,
}

impl AppState {
    pub fn load(paths: AppPaths) -> Result<Arc<Self>, SpotCensorError> {
        let settings: Settings = load_json_or_default(&paths.settings_path);
        let overrides: Overrides = load_json_or_default(&paths.overrides_path);
        let mut stats: Stats = load_json_or_default(&paths.stats_path);
        stats.roll_day();

        let logger = Logger::new(paths.log_path.clone());
        let downloader = Downloader::new(paths.clone())?;
        let lyrics = LyricsProvider::new(paths.clone())?;

        Ok(Arc::new(Self {
            paths,
            settings: RwLock::new(settings),
            overrides: RwLock::new(overrides),
            stats: Mutex::new(stats),
            index: Arc::new(RwLock::new(TrackIndex::default())),
            sync_status: Arc::new(RwLock::new(SyncStatus::default())),
            downloader,
            lyrics,
            logger,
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

    /// Triggers an asynchronous database sync if one is not already running.
    pub fn trigger_sync(self: &Arc<Self>) -> bool {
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
            if let Err(err) = db::sync_database(
                &state.paths,
                &extra_urls,
                &state.index,
                &state.sync_status,
                &state.logger,
            ) {
                state.logger.error(&format!("Database sync failed: {err}"));
            }
            state.sync_in_flight.store(false, Ordering::SeqCst);
        });
        true
    }
}
