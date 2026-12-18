use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use chrono::{Local, Utc};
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

pub fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

pub fn ensure_real_directory(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !is_reparse_point(&meta) => return Ok(()),
        Ok(_) => return Err(std::io::Error::other("expected a real data directory")),
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err),
        Err(_) => fs::create_dir_all(path)?,
    }
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || is_reparse_point(&meta) {
        return Err(std::io::Error::other("expected a real data directory"));
    }
    Ok(())
}

pub fn open_regular_file(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("missing file directory"))?;
    let directory = fs::symlink_metadata(parent)?;
    if !directory.is_dir() || is_reparse_point(&directory) {
        return Err(std::io::Error::other("unsafe file directory"));
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || is_reparse_point(&meta) {
        return Err(std::io::Error::other("expected a regular file"));
    }
    Ok(file)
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
        for path in [
            &base_dir,
            &tracks_dir,
            &staging_dir,
            &lyrics_dir,
            &custom_dir,
        ] {
            ensure_real_directory(path)?;
        }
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
    pub automatic_sync: bool,
    pub automatic_prefetch: bool,
    pub automatic_online_fallback: bool,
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
            automatic_sync: false,
            automatic_prefetch: false,
            automatic_online_fallback: false,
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

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LOG_LINE_CHARS: usize = 1000;

/// Builds a process- and sequence-unique temporary path in `dir`.
pub fn unique_tmp_path(dir: &Path, stem: &str) -> PathBuf {
    let pid = std::process::id();
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let clean_stem: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let base = if clean_stem.is_empty() {
        "tmp"
    } else {
        clean_stem.as_str()
    };
    dir.join(format!("{base}.{pid}.{seq}.tmp"))
}

/// Atomically replaces `dst` with `tmp` (using `MoveFileExW` on Windows).
pub fn replace_file_atomic(tmp: &Path, dst: &Path) -> Result<(), SpotCensorError> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };

        let src_w: Vec<u16> = tmp
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_w: Vec<u16> = dst
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: both `src_w` and `dst_w` are nul-terminated UTF-16 paths.
        let ok = unsafe {
            MoveFileExW(
                src_w.as_ptr(),
                dst_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            return Err(SpotCensorError::Io(std::io::Error::last_os_error()));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        fs::rename(tmp, dst)?;
        Ok(())
    }
}

/// Writes `bytes` to a unique temporary file in `tmp_dir`, fsyncs, and atomically replaces `dst`.
pub fn write_bytes_atomic(tmp_dir: &Path, dst: &Path, bytes: &[u8]) -> Result<(), SpotCensorError> {
    ensure_real_directory(tmp_dir)?;
    if let Some(parent) = dst.parent() {
        ensure_real_directory(parent)?;
    }
    let stem = dst.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let tmp = unique_tmp_path(tmp_dir, stem);
    let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let write_res = (|| -> Result<(), SpotCensorError> {
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    drop(file);
    let write_res = write_res.and_then(|()| replace_file_atomic(&tmp, dst));
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

/// Loads JSON from a regular file and preserves malformed input for recovery.
pub fn load_json_with_backup<T: DeserializeOwned + Default>(path: &Path) -> (T, Option<String>) {
    let mut bytes = Vec::new();
    match open_regular_file(path).and_then(|mut file| file.read_to_end(&mut bytes)) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return (T::default(), None),
        Err(err) => return (T::default(), Some(format!("read failed: {err}"))),
    }
    let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    match serde_json::from_slice(slice) {
        Ok(val) => (val, None),
        Err(err) => {
            let ts = Utc::now().timestamp();
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("data.json");
            let parent = path.parent().unwrap_or_else(|| Path::new("."));
            let backup = unique_tmp_path(parent, &format!("{file_name}.corrupt.{ts}"));
            let saved = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&backup)
                .and_then(|mut file| file.write_all(&bytes))
                .is_ok();
            let message = if saved {
                "parse failed; corrupt file backed up"
            } else {
                "parse failed; could not back up corrupt file"
            };
            (T::default(), Some(format!("{message}: {err}")))
        }
    }
}

/// Loads JSON from `path`, returning `T::default()` if the file is missing or unreadable.
pub fn load_json_or_default<T: DeserializeOwned + Default>(path: &Path) -> T {
    load_json_with_backup(path).0
}

/// Writes `value` as formatted JSON to a temporary file and atomically renames it over `path`.
pub fn save_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), SpotCensorError> {
    let tmp_dir = path.parent().unwrap_or_else(|| Path::new("."));
    let data = serde_json::to_vec_pretty(value)?;
    write_bytes_atomic(tmp_dir, path, &data)
}

fn rotate_log_if_needed(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > MAX_LOG_BYTES {
            let backup = path.with_extension("log.1");
            let _ = replace_file_atomic(path, &backup);
        }
    }
}

fn sanitize_log_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

/// Thread-safe append logger writing to `spotcensor.log`.
pub struct Logger {
    path: PathBuf,
    mu: Mutex<()>,
}

impl Logger {
    /// Creates a new logger targeting `path` and rotates if oversized (>2 MB).
    pub fn new(path: PathBuf) -> Self {
        rotate_log_if_needed(&path);
        Self {
            path,
            mu: Mutex::new(()),
        }
    }

    /// Appends a timestamped log line with control-char sanitization and runtime rotation.
    pub fn log(&self, level: &str, msg: &str) {
        let Ok(_guard) = self.mu.lock() else {
            return;
        };
        rotate_log_if_needed(&self.path);
        let safe_level = sanitize_log_text(level, 16);
        let safe_msg = sanitize_log_text(msg, MAX_LOG_LINE_CHARS);
        let ts = Local::now().format("%Y-%m-%d %H:%M:%S");
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            let _ = writeln!(f, "[{ts}] [{safe_level}] {safe_msg}");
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_bytes_atomic_and_load_with_backup_handle_bom_and_corruption() {
        let dir = std::env::temp_dir().join(format!("spotcensor_cfg_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test dir");

        let target = dir.join("wave.json");
        write_bytes_atomic(&dir, &target, b"\xEF\xBB\xBF{\"enabled\":false}").expect("write bom");
        let (loaded, err): (Settings, _) = load_json_with_backup(&target);
        assert!(!loaded.enabled);
        assert!(err.is_none());

        fs::write(&target, b"{not valid json").expect("write corrupt");
        let (fallback, warn): (Settings, _) = load_json_with_backup(&target);
        assert!(fallback.enabled);
        assert!(warn.is_some());
        let has_backup = fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .any(|e| e.file_name().to_string_lossy().contains(".corrupt."));
        assert!(has_backup);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn logger_sanitizes_control_chars_and_rotates_oversized_file() {
        let dir = std::env::temp_dir().join(format!("spotcensor_log_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test dir");
        let log_path = dir.join("spotcensor.log");

        fs::write(&log_path, vec![b'x'; (MAX_LOG_BYTES + 32) as usize]).expect("seed big log");
        let logger = Logger::new(log_path.clone());
        logger.info("line1\r\nFAKE\tENTRY");

        let backup = log_path.with_extension("log.1");
        assert!(backup.exists());
        let content = fs::read_to_string(&log_path).expect("read rotated log");
        assert!(content.contains("line1  FAKE ENTRY"));
        assert!(!content.contains("FAKE\n"));

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn concurrent_atomic_writes_leave_complete_json_and_no_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "spotcensor-atomic-{}",
            crate::ipc::random_key().unwrap()
        ));
        ensure_real_directory(&dir).unwrap();
        let path = dir.join("settings.json");
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            let writers = (0..4)
                .map(|writer| {
                    let barrier = &barrier;
                    let path = &path;
                    scope.spawn(move || {
                        let data = serde_json::json!({"writer":writer,"payload":"x".repeat(4096)});
                        barrier.wait();
                        save_json_atomic(path, &data).is_ok()
                    })
                })
                .collect::<Vec<_>>();
            let completed = writers
                .into_iter()
                .map(|w| w.join().unwrap())
                .filter(|ok| *ok)
                .count();
            assert!(completed > 0);
        });
        let result: serde_json::Value = load_json_or_default(&path);
        assert!(result["writer"].as_u64().is_some_and(|id| id < 4));
        assert_eq!(result["payload"].as_str().unwrap(), "x".repeat(4096));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }
}
