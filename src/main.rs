#![windows_subsystem = "windows"]

// Log the static diagnostic label without rendering values supplied by the user or network.
#[macro_export]
macro_rules! private_event {
    ($message:literal $($details:tt)*) => {{
        let _ = format_args!($message $($details)*);
        $message.split('{').next().unwrap_or("").trim_end_matches([' ', ':', '('])
    }};
}

mod config;
mod db;
mod downloader;
mod error;
mod ipc;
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
use crate::state::{AppState, NetworkSetting};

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
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--provision-extensions")
    {
        return ipc::provision_current_installation(&AppPaths::resolve()?);
    }

    let Some(_instance_guard) = acquire_single_instance() else {
        return Ok(());
    };

    let paths = AppPaths::resolve()?;
    let state = AppState::load(paths)?;
    state.logger.info("SpotCensor starting...");

    let (port, sync_interval_mins, automatic_sync) = state
        .settings
        .read()
        .map(|s| {
            (
                s.port,
                s.sync_interval_mins.clamp(5, 1440),
                s.automatic_sync,
            )
        })
        .unwrap_or((41957, 30, false));

    if automatic_sync {
        state.trigger_sync();
    }

    let periodic_state = Arc::clone(&state);
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(sync_interval_mins.saturating_mul(60)));
        if periodic_state.network_setting_enabled(NetworkSetting::Sync) {
            periodic_state.trigger_sync();
        }
    });

    if let Err(err) = server::spawn_server(Arc::clone(&state), port) {
        if let Some(addr) = err.strip_prefix("ADDR_IN_USE:") {
            state.logger.error(crate::private_event!(
                "Local HTTP server failed to start: port {addr} is already in use."
            ));
            let title: Vec<u16> = "SpotCensor\0".encode_utf16().collect();
            let text: Vec<u16> = format!(
                "Не удалось запустить локальный сервер: порт {addr} уже занят другим приложением.\0"
            )
            .encode_utf16()
            .collect();
            // SAFETY: both strings are valid nul-terminated UTF-16 buffers.
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW(
                    std::ptr::null_mut(),
                    text.as_ptr(),
                    title.as_ptr(),
                    windows_sys::Win32::UI::WindowsAndMessaging::MB_OK
                        | windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONERROR,
                );
            }
        } else {
            state.logger.error("Local HTTP server failed to start.");
        }
        anyhow::bail!(err);
    }

    if let Err(err) = tray::run_tray_loop(Arc::clone(&state)) {
        state
            .logger
            .error(crate::private_event!("Tray loop failed: {err}"));
        return Err(err);
    }
    Ok(())
}
