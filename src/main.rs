#![windows_subsystem = "windows"]

mod config;
mod db;
mod downloader;
mod error;
mod lyrics;
mod mp4_remux;
mod normalize;
mod server;
mod soundcloud;
mod state;
mod tray;
mod wave;

use std::ptr::null;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
use windows_sys::Win32::System::Threading::CreateMutexW;

use crate::config::AppPaths;
use crate::state::AppState;

struct SingleInstanceGuard(HANDLE);

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` is a valid mutex handle returned by `CreateMutexW`.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

fn acquire_single_instance() -> Option<SingleInstanceGuard> {
    let name: Vec<u16> = "Local\\SpotCensorSingleInstance"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `name` is a valid nul-terminated UTF-16 string.
    let handle = unsafe { CreateMutexW(null(), 0, name.as_ptr()) };
    if handle.is_null() {
        return None;
    }
    // SAFETY: `GetLastError` immediately inspects the `CreateMutexW` result.
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        // SAFETY: closes duplicate handle before exiting.
        unsafe {
            CloseHandle(handle);
        }
        return None;
    }
    Some(SingleInstanceGuard(handle))
}

fn main() -> anyhow::Result<()> {
    let Some(_instance_guard) = acquire_single_instance() else {
        return Ok(());
    };

    let paths = AppPaths::resolve()?;
    let state = AppState::load(paths)?;
    state.logger.info("SpotCensor starting...");

    let (port, sync_interval_mins) = state
        .settings
        .read()
        .map(|s| (s.port, s.sync_interval_mins.clamp(5, 1440)))
        .unwrap_or((41957, 30));

    // Start initial DB sync immediately in background.
    state.trigger_sync();

    // Periodic background DB sync thread.
    let periodic_state = Arc::clone(&state);
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(sync_interval_mins.saturating_mul(60)));
        periodic_state.trigger_sync();
    });

    if let Err(err) = server::spawn_server(Arc::clone(&state), port) {
        state.logger.error(&err);
        anyhow::bail!(err);
    }

    if let Err(err) = tray::run_tray_loop(Arc::clone(&state)) {
        state.logger.error(&format!("Tray loop failed: {err}"));
        return Err(err);
    }
    Ok(())
}
