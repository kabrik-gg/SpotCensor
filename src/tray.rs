use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{GetLastError, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject, HBITMAP};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_SZ,
};
use windows_sys::Win32::UI::Shell::{
    ShellExecuteW, Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO,
    NIIF_NOSOUND, NIIF_USER, NIIF_WARNING, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreateIconIndirect, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyIcon,
    DestroyMenu, DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW, GetWindowLongPtrW,
    KillTimer, PostMessageW, PostQuitMessage, RegisterClassExW, RegisterWindowMessageW,
    SetForegroundWindow, SetTimer, SetWindowLongPtrW, TrackPopupMenu, TranslateMessage,
    GWLP_USERDATA, HICON, ICONINFO, MF_CHECKED, MF_GRAYED, MF_SEPARATOR, MF_STRING, MF_UNCHECKED,
    MSG, SW_SHOWNORMAL, TPM_BOTTOMALIGN, TPM_LEFTALIGN, TPM_RIGHTBUTTON, WM_APP, WM_COMMAND,
    WM_DESTROY, WM_LBUTTONUP, WM_NCDESTROY, WM_NULL, WM_RBUTTONUP, WM_TIMER, WNDCLASSEXW,
    WS_OVERLAPPEDWINDOW,
};

use crate::state::{AppState, NetworkSetting};

const WM_TRAY_CALLBACK: u32 = WM_APP + 1;
const WM_PATCH_DONE: u32 = WM_APP + 2;
const WM_SHOW_TOAST: u32 = WM_APP + 3;
const TIMER_REFRESH_ID: usize = 1;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const RUN_KEY_PATH: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE_NAME: &str = "SpotCensor";
const TOAST_DEDUP_WINDOW: Duration = Duration::from_secs(3);
const MAX_PENDING_TOASTS: usize = 4;

static REPAIR_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);
static TRAY_HWND: AtomicIsize = AtomicIsize::new(0);
static TOAST_QUEUE: Mutex<Option<ToastQueue>> = Mutex::new(None);

#[derive(Clone, Debug, PartialEq, Eq)]
struct ToastNotification {
    title: String,
    body: String,
    warning: bool,
    silent: bool,
}

#[derive(Default)]
struct ToastQueue {
    pending: VecDeque<ToastNotification>,
    last_shown: Option<(String, String, Instant)>,
}

enum ToastPushOutcome {
    Enqueued,
    Deduplicated,
}

impl ToastQueue {
    fn push(&mut self, toast: ToastNotification, now: Instant) -> ToastPushOutcome {
        if let Some((ref last_title, ref last_body, shown_at)) = self.last_shown {
            if last_title == &toast.title
                && last_body == &toast.body
                && now.saturating_duration_since(shown_at) < TOAST_DEDUP_WINDOW
            {
                return ToastPushOutcome::Deduplicated;
            }
        }
        self.last_shown = Some((toast.title.clone(), toast.body.clone(), now));
        while self.pending.len() >= MAX_PENDING_TOASTS {
            self.pending.pop_front();
        }
        self.pending.push_back(toast);
        ToastPushOutcome::Enqueued
    }

    fn take_latest(&mut self) -> Option<ToastNotification> {
        let latest = self.pending.pop_back();
        self.pending.clear();
        latest
    }
}

fn sanitize_toast_title(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(63)
        .collect();
    if cleaned.is_empty() {
        "SpotCensor".to_string()
    } else {
        cleaned
    }
}

fn sanitize_toast_body(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    normalized
        .chars()
        .filter(|c| *c == '\n' || !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(255)
        .collect()
}

/// Enqueues a native Windows tray toast notification and returns whether it was accepted.
pub fn show_windows_notification(title: &str, body: &str, warning: bool, silent: bool) -> bool {
    let clean_body = sanitize_toast_body(body);
    if clean_body.is_empty() {
        return false;
    }
    let clean_title = sanitize_toast_title(title);

    let raw_hwnd = TRAY_HWND.load(Ordering::Acquire);
    if raw_hwnd == 0 {
        return false;
    }

    let toast = ToastNotification {
        title: clean_title,
        body: clean_body,
        warning,
        silent,
    };

    let outcome = {
        let mut guard = match TOAST_QUEUE.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let queue = guard.get_or_insert_with(ToastQueue::default);
        queue.push(toast, Instant::now())
    };

    match outcome {
        ToastPushOutcome::Deduplicated => true,
        // SAFETY: `raw_hwnd` is non-zero while the tray window is alive; cleared before destruction.
        ToastPushOutcome::Enqueued => unsafe {
            PostMessageW(raw_hwnd as HWND, WM_SHOW_TOAST, 0, 0) != 0
        },
    }
}

const CMD_STATUS_HEADER: usize = 1000;
const CMD_TOGGLE_ENABLED: usize = 1001;
const CMD_TOGGLE_TAG_SUFFIX: usize = 1002;
const CMD_TOGGLE_QUIET_MODE: usize = 1003;
const CMD_CYCLE_CACHE_LIMIT: usize = 1004;
const CMD_SYNC_NOW: usize = 1005;
const CMD_REPAIR_PATCH: usize = 1006;
const CMD_OPEN_TRACKS: usize = 1007;
const CMD_OPEN_CUSTOM: usize = 1008;
const CMD_OPEN_LOG: usize = 1009;
const CMD_TOGGLE_AUTOSTART: usize = 1010;
const CMD_CLEAR_CACHE: usize = 1011;
const CMD_EXIT: usize = 1012;
const CMD_AUTO_SYNC: usize = 1013;
const CMD_AUTO_PREFETCH: usize = 1014;
const CMD_ONLINE_FALLBACK: usize = 1015;

const NETWORK_MENU: [(usize, NetworkSetting, &str); 3] = [
    (CMD_AUTO_SYNC, NetworkSetting::Sync, "Обновлять базу в фоне"),
    (
        CMD_AUTO_PREFETCH,
        NetworkSetting::Prefetch,
        "Загружать треки из очереди заранее",
    ),
    (
        CMD_ONLINE_FALLBACK,
        NetworkSetting::OnlineFallback,
        "Искать автоматически в SoundCloud и LRCLIB",
    ),
];

struct TrayContext {
    state: Arc<AppState>,
    icon_active: HICON,
    icon_paused: HICON,
    last_enabled: Cell<bool>,
    last_tooltip: RefCell<String>,
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn copy_wide_fixed<const N: usize>(s: &str, dst: &mut [u16; N]) {
    dst.fill(0);
    for (i, ch) in s.encode_utf16().take(N.saturating_sub(1)).enumerate() {
        dst[i] = ch;
    }
}

fn build_tray_icon(active: bool) -> HICON {
    const SIZE: i32 = 32;
    let mut pixels = vec![0u32; (SIZE * SIZE) as usize];
    let mut mask = vec![0u8; ((SIZE * SIZE) / 8) as usize];

    let center = 15.5_f32;
    let outer_r = 14.5_f32;
    let inner_r = 12.2_f32;

    let accent: u32 = if active {
        0xFF1D_B954 // Spotify green (ARGB)
    } else {
        0xFF6B_7280 // Muted slate gray
    };
    let dark_bg: u32 = 0xFF14_171A;
    let fg_white: u32 = 0xFFF8_FAFC;

    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = x as f32 - center;
            let dy = y as f32 - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let idx = (y * SIZE + x) as usize;

            if dist > outer_r {
                pixels[idx] = 0;
                mask[idx / 8] |= 1 << (7 - (idx % 8));
                continue;
            }

            let mut color = if dist >= inner_r { accent } else { dark_bg };

            // Draw a crisp asterisk/spark mark inside the badge to mirror F_ckCensor's `(*)` tag.
            let adx = dx.abs();
            let ady = dy.abs();
            let on_vert = adx <= 1.2 && ady <= 7.0;
            let on_diag1 = ((dx * 0.5 + dy * 0.866).abs() <= 1.15) && dist <= 7.2;
            let on_diag2 = ((dx * 0.5 - dy * 0.866).abs() <= 1.15) && dist <= 7.2;
            if on_vert || on_diag1 || on_diag2 {
                color = if active { fg_white } else { 0xFFD1_D5DB };
            }

            pixels[idx] = color;
        }
    }

    // SAFETY: `pixels` and `mask` match `SIZE x SIZE` 32bpp BGRA and 1bpp mask dimensions.
    unsafe {
        let hbm_color: HBITMAP = CreateBitmap(SIZE, SIZE, 1, 32, pixels.as_ptr().cast::<c_void>());
        let hbm_mask: HBITMAP = CreateBitmap(SIZE, SIZE, 1, 1, mask.as_ptr().cast::<c_void>());
        let info = ICONINFO {
            fIcon: 1,
            xHotspot: 0,
            yHotspot: 0,
            hbmMask: hbm_mask,
            hbmColor: hbm_color,
        };
        let icon = CreateIconIndirect(&info);
        if !hbm_color.is_null() {
            DeleteObject(hbm_color);
        }
        if !hbm_mask.is_null() {
            DeleteObject(hbm_mask);
        }
        icon
    }
}

fn current_exe_pathbuf() -> Option<PathBuf> {
    std::env::current_exe().ok()
}

fn current_exe_path() -> Option<String> {
    current_exe_pathbuf().map(|p| p.to_string_lossy().into_owned())
}

fn is_autostart_enabled() -> bool {
    let key_w = to_wide(RUN_KEY_PATH);
    let val_w = to_wide(RUN_VALUE_NAME);
    let mut hkey: HKEY = null_mut();
    // SAFETY: valid pointers to nul-terminated UTF-16 strings and output HKEY.
    let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, key_w.as_ptr(), 0, KEY_READ, &mut hkey) };
    if rc != 0 {
        return false;
    }
    // SAFETY: `hkey` is an open registry key; querying value presence only.
    let qrc = unsafe {
        RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
        )
    };
    // SAFETY: `hkey` was opened above.
    unsafe {
        RegCloseKey(hkey);
    }
    qrc == 0
}

fn set_autostart(enable: bool) -> bool {
    let key_w = to_wide(RUN_KEY_PATH);
    let val_w = to_wide(RUN_VALUE_NAME);
    let mut hkey: HKEY = null_mut();
    // SAFETY: valid pointers to nul-terminated UTF-16 strings and output HKEY.
    let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, key_w.as_ptr(), 0, KEY_WRITE, &mut hkey) };
    if rc != 0 {
        return false;
    }

    let ok = if enable {
        if let Some(exe) = current_exe_path() {
            let quoted = to_wide(&format!("\"{exe}\""));
            let byte_len = (quoted.len() * size_of::<u16>()) as u32;
            // SAFETY: `quoted` is nul-terminated UTF-16 and `byte_len` includes the nul terminator.
            unsafe {
                RegSetValueExW(
                    hkey,
                    val_w.as_ptr(),
                    0,
                    REG_SZ,
                    quoted.as_ptr().cast::<u8>(),
                    byte_len,
                ) == 0
            }
        } else {
            false
        }
    } else {
        // SAFETY: `hkey` is open for write and `val_w` is nul-terminated UTF-16.
        unsafe { RegDeleteValueW(hkey, val_w.as_ptr()) == 0 }
    };

    // SAFETY: `hkey` was opened above.
    unsafe {
        RegCloseKey(hkey);
    }
    ok
}

fn shell_open(verb: &str, target: &str) {
    let verb_w = to_wide(verb);
    let target_w = to_wide(target);
    // SAFETY: all string pointers are nul-terminated UTF-16 buffers valid for the call.
    unsafe {
        ShellExecuteW(
            null_mut(),
            verb_w.as_ptr(),
            target_w.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        );
    }
}

fn build_status_text(state: &AppState) -> (bool, String, String) {
    let enabled = state.is_enabled();
    let sync = state
        .sync_status
        .read()
        .map(|s| s.clone())
        .unwrap_or_default();

    let has_err = sync.last_error.is_some();
    let header = if !enabled {
        "SpotCensor — На паузе".to_string()
    } else if sync.syncing && !sync.ready {
        "SpotCensor — Загрузка базы...".to_string()
    } else if sync.syncing {
        format!("SpotCensor — Обновление ({} треков)", sync.resolved_count)
    } else if has_err && !sync.ready {
        "SpotCensor — Ошибка синхронизации".to_string()
    } else if has_err {
        format!(
            "SpotCensor — Активен ({} треков, ошибка синхр.)",
            sync.resolved_count
        )
    } else {
        format!("SpotCensor — Активен ({} треков)", sync.resolved_count)
    };

    let tooltip = if !enabled {
        "SpotCensor: на паузе".to_string()
    } else if sync.syncing && !sync.ready {
        "SpotCensor: загрузка базы...".to_string()
    } else if has_err && !sync.ready {
        "SpotCensor: ошибка синхронизации".to_string()
    } else if has_err {
        format!(
            "SpotCensor: активен ({} треков, ошибка синхр.)",
            sync.resolved_count
        )
    } else {
        format!("SpotCensor: активен ({} треков)", sync.resolved_count)
    };

    (enabled, header, tooltip)
}

fn notify_icon(hwnd: HWND, msg: u32, icon: HICON, tooltip: &str) {
    // SAFETY: zeroed `NOTIFYICONDATAW` initialized with exact struct size.
    let mut nid: NOTIFYICONDATAW = unsafe { zeroed() };
    nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid.uCallbackMessage = WM_TRAY_CALLBACK;
    nid.hIcon = icon;
    copy_wide_fixed(tooltip, &mut nid.szTip);
    // SAFETY: `nid` points to valid initialized struct for `Shell_NotifyIconW`.
    unsafe {
        Shell_NotifyIconW(msg, &nid);
    }
}

fn show_balloon_with_flags(
    hwnd: HWND,
    icon: HICON,
    title: &str,
    body: &str,
    info_flags: u32,
) -> bool {
    // SAFETY: zeroed `NOTIFYICONDATAW` initialized with exact struct size.
    let mut nid: NOTIFYICONDATAW = unsafe { zeroed() };
    nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_ICON | NIF_INFO;
    nid.hIcon = icon;
    nid.hBalloonIcon = icon;
    nid.dwInfoFlags = info_flags;
    copy_wide_fixed(title, &mut nid.szInfoTitle);
    copy_wide_fixed(body, &mut nid.szInfo);
    // SAFETY: `nid` points to valid initialized struct for `Shell_NotifyIconW`.
    unsafe { Shell_NotifyIconW(NIM_MODIFY, &nid) != 0 }
}

fn show_balloon(
    hwnd: HWND,
    icon: HICON,
    title: &str,
    body: &str,
    warning: bool,
    silent: bool,
) -> bool {
    let silent_flag = if silent { NIIF_NOSOUND } else { 0 };
    let primary_flags = (if warning { NIIF_WARNING } else { NIIF_USER }) | silent_flag;
    if show_balloon_with_flags(hwnd, icon, title, body, primary_flags) {
        return true;
    }
    let fallback_flags = (if warning { NIIF_WARNING } else { NIIF_INFO }) | silent_flag;
    show_balloon_with_flags(hwnd, icon, title, body, fallback_flags)
}

fn is_spicetify_patch_missing() -> bool {
    let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) else {
        return false;
    };
    let spotify_exe = appdata.join("Spotify").join("Spotify.exe");
    let patched = appdata
        .join("Spotify")
        .join("Apps")
        .join("xpui")
        .join("extensions");
    spotify_exe.exists()
        && ["spotcensor.js", "spotcensor-wave.js"]
            .iter()
            .any(|name| !patched.join(name).is_file())
}

fn find_spicetify_exe(local_app: &std::path::Path, app_data: &std::path::Path) -> Option<PathBuf> {
    let local_exe = local_app.join("spicetify").join("spicetify.exe");
    if local_exe.is_file() {
        return Some(local_exe);
    }
    let roaming_exe = app_data.join("spicetify").join("spicetify.exe");
    if roaming_exe.is_file() {
        return Some(roaming_exe);
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("spicetify.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn repair_spicetify_patch(state: Arc<AppState>, hwnd_raw: isize) {
    if REPAIR_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        state.logger.info("Spicetify repair is already running.");
        return;
    }
    thread::spawn(move || {
        struct RepairGuard;
        impl Drop for RepairGuard {
            fn drop(&mut self) {
                REPAIR_IN_FLIGHT.store(false, Ordering::SeqCst);
            }
        }
        let _guard = RepairGuard;
        let ok = run_spicetify_repair(&state);
        // SAFETY: `hwnd_raw` is our tray message window handle; `PostMessageW` is thread-safe.
        unsafe {
            PostMessageW(hwnd_raw as HWND, WM_PATCH_DONE, usize::from(ok), 0);
        }
    });
}

fn run_spicetify_repair(state: &AppState) -> bool {
    let Some(local_app) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) else {
        state
            .logger
            .error("Spicetify repair failed: LOCALAPPDATA not set.");
        return false;
    };
    let Some(app_data) = std::env::var_os("APPDATA").map(PathBuf::from) else {
        state
            .logger
            .error("Spicetify repair failed: APPDATA not set.");
        return false;
    };

    if crate::ipc::provision_current_installation(&state.paths).is_err() {
        state
            .logger
            .error("Cannot provision authenticated Spotify extensions.");
        return false;
    }

    let Some(spicetify_exe) = find_spicetify_exe(&local_app, &app_data) else {
        state
            .logger
            .error("Spicetify repair failed: spicetify.exe not found.");
        return false;
    };

    for ext_name in ["spotcensor.js", "spotcensor-wave.js"] {
        match Command::new(&spicetify_exe)
            .args(["config", "extensions", ext_name])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(out) if !out.status.success() => {
                let err = String::from_utf8_lossy(&out.stderr);
                state.logger.warn(crate::private_event!(
                    "spicetify config extensions {ext_name} exited {}: {}",
                    out.status,
                    err.trim()
                ));
                return false;
            }
            Err(err) => {
                state.logger.warn(crate::private_event!(
                    "Failed to run spicetify config extensions {ext_name}: {err}"
                ));
                return false;
            }
            _ => {}
        }
    }

    let xpui_spa = app_data.join("Spotify").join("Apps").join("xpui.spa");
    let apply_args: &[&str] = if xpui_spa.is_file() {
        state.logger.info("Running spicetify -n backup apply...");
        &["-n", "backup", "apply"]
    } else {
        state.logger.info("Running spicetify -n apply...");
        &["-n", "apply"]
    };

    match Command::new(&spicetify_exe)
        .args(apply_args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(out) if out.status.success() && !is_spicetify_patch_missing() => {
            state.logger.info("Spicetify patch repaired successfully.");
            true
        }
        Ok(out) => {
            let stdout_s = String::from_utf8_lossy(&out.stdout);
            let stderr_s = String::from_utf8_lossy(&out.stderr);
            state.logger.error(crate::private_event!(
                "spicetify {} failed ({}): stdout=[{}] stderr=[{}]",
                apply_args.join(" "),
                out.status,
                stdout_s.trim(),
                stderr_s.trim()
            ));
            false
        }
        Err(err) => {
            state.logger.error(crate::private_event!(
                "Failed to launch spicetify.exe: {err}"
            ));
            false
        }
    }
}

fn format_cache_limit_label(max_mb: u64) -> String {
    match max_mb {
        0 => "Лимит кэша: Без лимита".to_string(),
        512 => "Лимит кэша: 512 МБ".to_string(),
        1024 => "Лимит кэша: 1 ГБ".to_string(),
        2048 => "Лимит кэша: 2 ГБ".to_string(),
        other => format!("Лимит кэша: {other} МБ"),
    }
}

fn refresh_tray(hwnd: HWND, ctx: &TrayContext, force: bool) {
    let (enabled, _, tooltip) = build_status_text(&ctx.state);
    let unchanged =
        !force && enabled == ctx.last_enabled.get() && *ctx.last_tooltip.borrow() == tooltip;
    if unchanged {
        return;
    }
    ctx.last_enabled.set(enabled);
    *ctx.last_tooltip.borrow_mut() = tooltip.clone();
    let icon = if enabled {
        ctx.icon_active
    } else {
        ctx.icon_paused
    };
    notify_icon(hwnd, NIM_MODIFY, icon, &tooltip);
}

fn show_context_menu(hwnd: HWND, state: &AppState) {
    let (enabled, header, _) = build_status_text(state);
    let autostart = is_autostart_enabled();
    let tag_suffix = state.is_tag_suffix();
    let quiet_mode = state.is_quiet_mode();
    let max_cache_mb = state.max_cache_mb();
    let (cached_count, cached_bytes) = state.downloader.cache_stats();
    let cached_mb = (cached_bytes as f64) / (1024.0 * 1024.0);

    // SAFETY: Win32 popup menu creation, cursor query, and modal menu tracking.
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return;
        }

        let header_w = to_wide(&header);
        AppendMenuW(
            menu,
            MF_STRING | MF_GRAYED,
            CMD_STATUS_HEADER,
            header_w.as_ptr(),
        );
        AppendMenuW(menu, MF_SEPARATOR, 0, null());

        let enabled_flag = if enabled { MF_CHECKED } else { MF_UNCHECKED };
        let label_enabled = to_wide("Включено");
        AppendMenuW(
            menu,
            MF_STRING | enabled_flag,
            CMD_TOGGLE_ENABLED,
            label_enabled.as_ptr(),
        );

        let suffix_flag = if tag_suffix { MF_CHECKED } else { MF_UNCHECKED };
        let label_suffix = to_wide("Показывать (*) в названии");
        AppendMenuW(
            menu,
            MF_STRING | suffix_flag,
            CMD_TOGGLE_TAG_SUFFIX,
            label_suffix.as_ptr(),
        );

        let quiet_flag = if quiet_mode { MF_CHECKED } else { MF_UNCHECKED };
        let label_quiet = to_wide("Тихий режим (без уведомлений)");
        AppendMenuW(
            menu,
            MF_STRING | quiet_flag,
            CMD_TOGGLE_QUIET_MODE,
            label_quiet.as_ptr(),
        );

        let label_limit = to_wide(&format_cache_limit_label(max_cache_mb));
        AppendMenuW(menu, MF_STRING, CMD_CYCLE_CACHE_LIMIT, label_limit.as_ptr());

        AppendMenuW(menu, MF_SEPARATOR, 0, null());

        let label_sync = to_wide("Обновить базу сейчас");
        AppendMenuW(menu, MF_STRING, CMD_SYNC_NOW, label_sync.as_ptr());

        for (command, setting, text) in NETWORK_MENU {
            let check = if state.network_setting_enabled(setting) {
                MF_CHECKED
            } else {
                MF_UNCHECKED
            };
            let label = to_wide(text);
            AppendMenuW(menu, MF_STRING | check, command, label.as_ptr());
        }
        let label_repair = to_wide("Починить патч Spicetify");
        AppendMenuW(menu, MF_STRING, CMD_REPAIR_PATCH, label_repair.as_ptr());

        AppendMenuW(menu, MF_SEPARATOR, 0, null());

        let label_tracks = to_wide("Открыть папку треков");
        AppendMenuW(menu, MF_STRING, CMD_OPEN_TRACKS, label_tracks.as_ptr());

        let label_custom = to_wide("Открыть папку Custom");
        AppendMenuW(menu, MF_STRING, CMD_OPEN_CUSTOM, label_custom.as_ptr());

        let label_log = to_wide("Открыть журнал");
        AppendMenuW(menu, MF_STRING, CMD_OPEN_LOG, label_log.as_ptr());

        let auto_flag = if autostart { MF_CHECKED } else { MF_UNCHECKED };
        let label_auto = to_wide("Автозапуск с Windows");
        AppendMenuW(
            menu,
            MF_STRING | auto_flag,
            CMD_TOGGLE_AUTOSTART,
            label_auto.as_ptr(),
        );

        let label_clear = to_wide(&format!(
            "Очистить кэш треков ({cached_count} шт., {cached_mb:.0} МБ)"
        ));
        AppendMenuW(menu, MF_STRING, CMD_CLEAR_CACHE, label_clear.as_ptr());

        AppendMenuW(menu, MF_SEPARATOR, 0, null());
        let label_exit = to_wide("Выход");
        AppendMenuW(menu, MF_STRING, CMD_EXIT, label_exit.as_ptr());

        let mut pt: POINT = zeroed();
        GetCursorPos(&mut pt);
        SetForegroundWindow(hwnd);
        TrackPopupMenu(
            menu,
            TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON,
            pt.x,
            pt.y,
            0,
            hwnd,
            null(),
        );
        PostMessageW(hwnd, WM_NULL, 0, 0);
        DestroyMenu(menu);
    }
}

unsafe extern "system" fn tray_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        tray_wnd_proc_inner(hwnd, msg, wparam, lparam)
    }))
    .unwrap_or(0)
}

unsafe fn tray_wnd_proc_inner(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // SAFETY: `GWLP_USERDATA` holds `*mut TrayContext` assigned during window setup until `WM_NCDESTROY`.
    let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut TrayContext;

    match msg {
        WM_TRAY_CALLBACK => {
            let ev = (lparam & 0xFFFF) as u32;
            if (ev == WM_RBUTTONUP || ev == WM_LBUTTONUP) && !ptr.is_null() {
                // Clone `Arc<AppState>` and drop `&TrayContext` before `TrackPopupMenu` runs its nested loop.
                let state = {
                    // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                    let ctx = unsafe { &*ptr };
                    Arc::clone(&ctx.state)
                };
                show_context_menu(hwnd, &state);
            }
            0
        }
        WM_PATCH_DONE => {
            if !ptr.is_null() {
                let icon = {
                    // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                    let ctx = unsafe { &*ptr };
                    if ctx.last_enabled.get() {
                        ctx.icon_active
                    } else {
                        ctx.icon_paused
                    }
                };
                if wparam != 0 {
                    show_balloon(
                        hwnd,
                        icon,
                        "SpotCensor",
                        "Патч Spicetify восстановлен. Перезапустите Spotify (Ctrl+Shift+R).",
                        false,
                        false,
                    );
                } else {
                    show_balloon(
                        hwnd,
                        icon,
                        "SpotCensor",
                        "Не удалось восстановить патч Spicetify. Подробности в журнале.",
                        true,
                        false,
                    );
                }
            }
            0
        }
        WM_SHOW_TOAST => {
            if !ptr.is_null() {
                let maybe_toast = {
                    let mut guard = match TOAST_QUEUE.lock() {
                        Ok(g) => g,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    guard.as_mut().and_then(ToastQueue::take_latest)
                };
                if let Some(toast) = maybe_toast {
                    let (quiet_mode, icon, state) = {
                        // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                        let ctx = unsafe { &*ptr };
                        let icon = if ctx.last_enabled.get() {
                            ctx.icon_active
                        } else {
                            ctx.icon_paused
                        };
                        (ctx.state.is_quiet_mode(), icon, Arc::clone(&ctx.state))
                    };
                    if quiet_mode {
                        return 0;
                    }
                    if !show_balloon(
                        hwnd,
                        icon,
                        &toast.title,
                        &toast.body,
                        toast.warning,
                        toast.silent,
                    ) {
                        state.logger.warn(
                            "Shell_NotifyIconW failed to display Windows toast notification.",
                        );
                    }
                }
            }
            0
        }
        WM_TIMER => {
            if wparam == TIMER_REFRESH_ID && !ptr.is_null() {
                let maybe_update = {
                    // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                    let ctx = unsafe { &*ptr };
                    let (enabled, _, tooltip) = build_status_text(&ctx.state);
                    let unchanged =
                        enabled == ctx.last_enabled.get() && *ctx.last_tooltip.borrow() == tooltip;
                    if unchanged {
                        None
                    } else {
                        ctx.last_enabled.set(enabled);
                        *ctx.last_tooltip.borrow_mut() = tooltip.clone();
                        let icon = if enabled {
                            ctx.icon_active
                        } else {
                            ctx.icon_paused
                        };
                        Some((icon, tooltip))
                    }
                };
                if let Some((icon, tooltip)) = maybe_update {
                    notify_icon(hwnd, NIM_MODIFY, icon, &tooltip);
                }
            }
            0
        }
        WM_COMMAND => {
            if !ptr.is_null() {
                let state = {
                    // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                    let ctx = unsafe { &*ptr };
                    Arc::clone(&ctx.state)
                };
                let cmd = wparam & 0xFFFF;
                match cmd {
                    CMD_TOGGLE_ENABLED => {
                        if state.toggle_enabled().is_err() {
                            show_windows_notification(
                                "SpotCensor",
                                "Не удалось сохранить настройки",
                                true,
                                false,
                            );
                        }
                        // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                        let ctx = unsafe { &*ptr };
                        refresh_tray(hwnd, ctx, true);
                    }
                    CMD_TOGGLE_TAG_SUFFIX => {
                        if state.toggle_tag_suffix().is_err() {
                            show_windows_notification(
                                "SpotCensor",
                                "Не удалось сохранить настройки",
                                true,
                                false,
                            );
                        }
                    }
                    CMD_TOGGLE_QUIET_MODE => {
                        if state.toggle_quiet_mode().is_err() {
                            show_windows_notification(
                                "SpotCensor",
                                "Не удалось сохранить настройки",
                                true,
                                false,
                            );
                        }
                    }
                    CMD_CYCLE_CACHE_LIMIT => {
                        if state.cycle_max_cache_mb().is_err() {
                            show_windows_notification(
                                "SpotCensor",
                                "Не удалось сохранить настройки",
                                true,
                                false,
                            );
                        }
                    }
                    CMD_SYNC_NOW => {
                        state.trigger_force_sync();
                        // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                        let ctx = unsafe { &*ptr };
                        refresh_tray(hwnd, ctx, true);
                    }
                    CMD_AUTO_SYNC | CMD_AUTO_PREFETCH | CMD_ONLINE_FALLBACK => {
                        if let Some((_, setting, _)) =
                            NETWORK_MENU.iter().find(|(id, _, _)| *id == cmd)
                        {
                            match state.toggle_network_setting(*setting) {
                                Ok(true) if matches!(setting, NetworkSetting::Sync) => {
                                    state.trigger_sync();
                                }
                                Ok(_) => {}
                                Err(_) => {
                                    show_windows_notification(
                                        "SpotCensor",
                                        "Не удалось сохранить настройки",
                                        true,
                                        false,
                                    );
                                }
                            }
                        }
                    }
                    CMD_REPAIR_PATCH => {
                        repair_spicetify_patch(state, hwnd as isize);
                    }
                    CMD_OPEN_TRACKS => {
                        let path = state.paths.tracks_dir.to_string_lossy().into_owned();
                        shell_open("explore", &path);
                    }
                    CMD_OPEN_CUSTOM => {
                        let path = state.paths.custom_dir.to_string_lossy().into_owned();
                        shell_open("explore", &path);
                    }
                    CMD_OPEN_LOG => {
                        let path = state.paths.log_path.to_string_lossy().into_owned();
                        shell_open("open", &path);
                    }
                    CMD_TOGGLE_AUTOSTART => {
                        let next = !is_autostart_enabled();
                        set_autostart(next);
                    }
                    CMD_CLEAR_CACHE => {
                        thread::spawn(move || {
                            if let Err(e) = state.downloader.clear_cache(&state.logger) {
                                let _ = e;
                                state.logger.error("Track cache cleanup failed.");
                                show_windows_notification(
                                    "SpotCensor",
                                    "Не удалось очистить кэш",
                                    true,
                                    false,
                                );
                            }
                        });
                    }
                    CMD_EXIT => {
                        // SAFETY: `DestroyWindow` triggers `WM_DESTROY` (removing tray icon) and `WM_NCDESTROY`.
                        unsafe {
                            DestroyWindow(hwnd);
                        }
                    }
                    _ => {}
                }
            }
            0
        }
        WM_DESTROY => {
            TRAY_HWND.store(0, Ordering::Release);
            // SAFETY: removes tray icon and stops timer before message loop exits.
            unsafe {
                KillTimer(hwnd, TIMER_REFRESH_ID);
                let nid: NOTIFYICONDATAW = NOTIFYICONDATAW {
                    cbSize: size_of::<NOTIFYICONDATAW>() as u32,
                    hWnd: hwnd,
                    uID: 1,
                    ..zeroed()
                };
                Shell_NotifyIconW(NIM_DELETE, &nid);
                PostQuitMessage(0);
            }
            0
        }
        WM_NCDESTROY => {
            TRAY_HWND.store(0, Ordering::Release);
            if !ptr.is_null() {
                // SAFETY: reclaims ownership of `Box<TrayContext>` created in `run_tray_loop`.
                let ctx = unsafe { Box::from_raw(ptr) };
                unsafe {
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                    if !ctx.icon_active.is_null() {
                        DestroyIcon(ctx.icon_active);
                    }
                    if !ctx.icon_paused.is_null() {
                        DestroyIcon(ctx.icon_paused);
                    }
                }
            }
            // SAFETY: default cleanup for `WM_NCDESTROY`.
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        _ => {
            let tb_msg = TASKBAR_CREATED_MSG.load(Ordering::Relaxed);
            if tb_msg != 0 && msg == tb_msg && !ptr.is_null() {
                let (icon, tooltip) = {
                    // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                    let ctx = unsafe { &*ptr };
                    let icon = if ctx.last_enabled.get() {
                        ctx.icon_active
                    } else {
                        ctx.icon_paused
                    };
                    (icon, ctx.last_tooltip.borrow().clone())
                };
                notify_icon(hwnd, NIM_ADD, icon, &tooltip);
                return 0;
            }
            // SAFETY: forwards unhandled window messages to default Win32 handler.
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
    }
}

/// Runs the blocking Win32 tray icon event loop on the main thread.
pub fn run_tray_loop(state: Arc<AppState>) -> anyhow::Result<()> {
    let class_name = to_wide("SpotCensorTrayWindowClass");
    let window_name = to_wide("SpotCensorTray");

    // SAFETY: queries current module HINSTANCE for registering window class.
    let hinstance = unsafe { GetModuleHandleW(null()) };

    // SAFETY: all fields of `WNDCLASSEXW` are zero-initialized except required class attributes.
    let wc = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        lpfnWndProc: Some(tray_wnd_proc),
        hInstance: hinstance,
        lpszClassName: class_name.as_ptr(),
        // SAFETY: `zeroed()` completes remaining optional fields.
        ..unsafe { zeroed() }
    };

    // SAFETY: `wc` is properly initialized and `class_name` remains alive for the call.
    let atom = unsafe { RegisterClassExW(&wc) };
    if atom == 0 {
        // SAFETY: `GetLastError` is thread-safe Win32 call.
        anyhow::bail!("RegisterClassExW failed with error {}", unsafe {
            GetLastError()
        });
    }

    // SAFETY: creates hidden top-level message window for tray notifications and popup menu.
    let hwnd = unsafe {
        CreateWindowExW(
            0,
            class_name.as_ptr(),
            window_name.as_ptr(),
            WS_OVERLAPPEDWINDOW,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            hinstance,
            null(),
        )
    };
    if hwnd.is_null() {
        // SAFETY: `GetLastError` is thread-safe Win32 call.
        anyhow::bail!("CreateWindowExW failed with error {}", unsafe {
            GetLastError()
        });
    }
    TRAY_HWND.store(hwnd as isize, Ordering::Release);

    let icon_active = build_tray_icon(true);
    let icon_paused = build_tray_icon(false);
    let (enabled, _, tooltip) = build_status_text(&state);

    let state_for_check = Arc::clone(&state);
    let ctx = Box::new(TrayContext {
        state,
        icon_active,
        icon_paused,
        last_enabled: Cell::new(enabled),
        last_tooltip: RefCell::new(tooltip.clone()),
    });
    let ctx_ptr = Box::into_raw(ctx);

    // SAFETY: stores owned `TrayContext` pointer in `GWLP_USERDATA` until `WM_NCDESTROY`.
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, ctx_ptr as isize);
    }

    let tb_name = to_wide("TaskbarCreated");
    // SAFETY: `tb_name` is a nul-terminated UTF-16 string.
    let tb_msg = unsafe { RegisterWindowMessageW(tb_name.as_ptr()) };
    TASKBAR_CREATED_MSG.store(tb_msg, Ordering::Relaxed);

    let initial_icon = if enabled { icon_active } else { icon_paused };
    notify_icon(hwnd, NIM_ADD, initial_icon, &tooltip);

    if is_spicetify_patch_missing() {
        state_for_check
            .logger
            .warn("Spicetify patch missing in Spotify xpui (Spotify may have updated).");
        if !state_for_check.is_quiet_mode() {
            show_balloon(
                hwnd,
                initial_icon,
                "SpotCensor",
                "Spotify обновился — выберите «Починить патч Spicetify» в меню трея.",
                true,
                false,
            );
        }
    }

    // SAFETY: starts periodic timer on our message window to refresh tray status.
    unsafe {
        SetTimer(hwnd, TIMER_REFRESH_ID, 1500, None);
    }

    // SAFETY: standard Win32 message loop for the hidden tray window.
    unsafe {
        let mut msg: MSG = zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_toast_title_and_body_strip_controls_and_bound_length() {
        assert_eq!(sanitize_toast_title(" \x07\n "), "SpotCensor");
        assert_eq!(
            sanitize_toast_title("a".repeat(90).as_str())
                .chars()
                .count(),
            63
        );

        let body = sanitize_toast_body("Artist — Title\r\nЭтот трек\x00 недоступен.\r");
        assert_eq!(body, "Artist — Title\nЭтот трек недоступен.");
        assert_eq!(sanitize_toast_body(&"б".repeat(300)).chars().count(), 255);
    }

    #[test]
    fn toast_queue_deduplicates_within_window_and_caps_pending() {
        let mut q = ToastQueue::default();
        let t0 = Instant::now();
        let make = |n: usize| ToastNotification {
            title: "SpotCensor".to_string(),
            body: format!("Track {n}"),
            warning: false,
            silent: true,
        };

        assert!(matches!(q.push(make(1), t0), ToastPushOutcome::Enqueued));
        assert!(matches!(
            q.push(make(1), t0 + Duration::from_secs(1)),
            ToastPushOutcome::Deduplicated
        ));
        assert!(matches!(
            q.push(make(1), t0 + Duration::from_secs(4)),
            ToastPushOutcome::Enqueued
        ));

        for i in 2..=7 {
            assert!(matches!(
                q.push(make(i), t0 + Duration::from_secs(5 + i as u64)),
                ToastPushOutcome::Enqueued
            ));
        }
        assert_eq!(q.pending.len(), MAX_PENDING_TOASTS);
        assert_eq!(q.take_latest().expect("latest").body, "Track 7");
        assert!(q.pending.is_empty());
    }
}
