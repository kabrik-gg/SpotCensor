use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Local;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::error::SpotCensorError;

/// Filesystem locations under `%LOCALAPPDATA%\SpotCensor`.
#[derive(Debug, Clone)]
pub struct AppPaths {
    pub tracks_dir: PathBuf,
    pub staging_dir: PathBuf,
    pub lyrics_dir: PathBuf,
    pub custom_dir: PathBuf,
    pub wave_path: PathBuf,
    pub db_cache_path: PathBuf,
    pub settings_path: PathBuf,
    pub overrides_path: PathBuf,
    pub manifest_path: PathBuf,
    pub stats_path: PathBuf,
    pub log_path: PathBuf,
}

impl AppPaths {
    /// Resolves standard application paths and ensures directories exist.
    pub fn resolve() -> Result<Self, SpotCensorError> {
        let local_app_data = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        let base_dir = local_app_data.join("SpotCensor");
        Self::from_base_dir(base_dir)
    }

    /// Creates `AppPaths` rooted at `base_dir` and creates required directories.
    pub fn from_base_dir(base_dir: PathBuf) -> Result<Self, SpotCensorError> {
        let tracks_dir = base_dir.join("Tracks");
        let staging_dir = base_dir.join("Staging");
        let lyrics_dir = base_dir.join("Lyrics");
        let custom_dir = base_dir.join("Custom");
        fs::create_dir_all(&base_dir)?;
        fs::create_dir_all(&tracks_dir)?;
        fs::create_dir_all(&staging_dir)?;
        fs::create_dir_all(&lyrics_dir)?;
        fs::create_dir_all(&custom_dir)?;
        Ok(Self {
            db_cache_path: base_dir.join("db_cache.json"),
            settings_path: base_dir.join("settings.json"),
            overrides_path: base_dir.join("overrides.json"),
            wave_path: base_dir.join("wave.json"),
            manifest_path: base_dir.join("downloaded.json"),
            stats_path: base_dir.join("stats.json"),
            log_path: base_dir.join("spotcensor.log"),
            tracks_dir,
            staging_dir,
            lyrics_dir,
            custom_dir,
        })
    }
}

/// Persistent user settings.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub enabled: bool,
    pub port: u16,
    pub sync_interval_mins: u64,
    pub tag_suffix: bool,
    pub max_cache_mb: u64,
    pub quiet_mode: bool,
    pub extra_list_urls: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: true,
            port: 41957,
            sync_interval_mins: 30,
            tag_suffix: true,
            max_cache_mb: 1024,
            quiet_mode: false,
            extra_list_urls: Vec::new(),
        }
    }
}

/// Per-track user overrides (ignored URIs and optional custom local files).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Overrides {
    pub ignore_uris: HashSet<String>,
    pub custom_files: HashMap<String, String>,
}

/// Replacement counters persisted across restarts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Stats {
    pub replaced_total: u64,
    pub replaced_today: u64,
    pub today_date: String,
}

impl Default for Stats {
    fn default() -> Self {
        Self {
            replaced_total: 0,
            replaced_today: 0,
            today_date: today_string(),
        }
    }
}

impl Stats {
    /// Resets the daily counter if the calendar day has changed.
    pub fn roll_day(&mut self) {
        let today = today_string();
        if self.today_date != today {
            self.today_date = today;
            self.replaced_today = 0;
        }
    }

    /// Increments total and daily replacement counts.
    pub fn record_replacement(&mut self) {
        self.roll_day();
        self.replaced_total = self.replaced_total.saturating_add(1);
        self.replaced_today = self.replaced_today.saturating_add(1);
    }
}

fn today_string() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

/// Loads JSON from `path`, returning `T::default()` if the file is missing or unreadable.
pub fn load_json_or_default<T: DeserializeOwned + Default>(path: &Path) -> T {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => T::default(),
    }
}

/// Writes `value` as formatted JSON to a temporary file and atomically renames it over `path`.
pub fn save_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), SpotCensorError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(value)?;
    fs::write(&tmp_path, data)?;
    if let Err(err) = fs::rename(&tmp_path, path) {
        // Fallback for Windows when target exists and rename hits transient sharing/replace behavior.
        if path.exists() {
            let _ = fs::remove_file(path);
            fs::rename(&tmp_path, path)?;
        } else {
            return Err(SpotCensorError::Io(err));
        }
    }
    Ok(())
}

/// Thread-safe append logger writing to `spotcensor.log`.
pub struct Logger {
    path: PathBuf,
    mu: Mutex<()>,
}

impl Logger {
    /// Creates a new logger targeting `path` and rotates if oversized (>2 MB).
    pub fn new(path: PathBuf) -> Self {
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() > 2 * 1024 * 1024 {
                let _ = fs::write(&path, b"");
            }
        }
        Self {
            path,
            mu: Mutex::new(()),
        }
    }

    /// Appends a timestamped log line.
    pub fn log(&self, level: &str, msg: &str) {
        let Ok(_guard) = self.mu.lock() else {
            return;
        };
        let ts = Local::now().format("%Y-%m-%d %H:%M:%S");
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&self.path) {
            let _ = writeln!(f, "[{ts}] [{level}] {msg}");
        }
    }

    pub fn info(&self, msg: &str) {
        self.log("INFO", msg);
    }

    pub fn warn(&self, msg: &str) {
        self.log("WARN", msg);
    }

    pub fn error(&self, msg: &str) {
        self.log("ERROR", msg);
    }
}
