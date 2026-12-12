use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use std::sync::Arc;

use windows_sys::Win32::Foundation::{GetLastError, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject, HBITMAP};
use windows_sys::Win32::System::LibraryLoader::{GetModuleFileNameW, GetModuleHandleW};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_SZ,
};
use windows_sys::Win32::UI::Shell::{
    ShellExecuteW, Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE,
    NIM_MODIFY, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreateIconIndirect, CreatePopupMenu, CreateWindowExW, DefWindowProcW,
    DestroyIcon, DestroyMenu, DispatchMessageW, GetCursorPos, GetMessageW, GetWindowLongPtrW,
    KillTimer, PostQuitMessage, RegisterClassExW, SetForegroundWindow, SetTimer,
    SetWindowLongPtrW, TrackPopupMenu, TranslateMessage, GWLP_USERDATA, HICON, ICONINFO,
    MF_CHECKED, MF_GRAYED, MF_SEPARATOR, MF_STRING, MF_UNCHECKED, MSG, SW_SHOWNORMAL, TPM_BOTTOMALIGN,
    TPM_LEFTALIGN, TPM_RIGHTBUTTON, WM_APP, WM_COMMAND, WM_DESTROY, WM_LBUTTONUP, WM_NCDESTROY,
    WM_RBUTTONUP, WM_TIMER, WNDCLASSEXW, WS_OVERLAPPEDWINDOW,
};

use crate::state::AppState;

const WM_TRAY_CALLBACK: u32 = WM_APP + 1;
const TIMER_REFRESH_ID: usize = 1;
const RUN_KEY_PATH: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE_NAME: &str = "SpotCensor";

const CMD_STATUS_HEADER: usize = 1000;
const CMD_TOGGLE_ENABLED: usize = 1001;
const CMD_SYNC_NOW: usize = 1002;
const CMD_OPEN_TRACKS: usize = 1003;
const CMD_OPEN_LOG: usize = 1004;
const CMD_TOGGLE_AUTOSTART: usize = 1005;
const CMD_CLEAR_CACHE: usize = 1006;
const CMD_EXIT: usize = 1007;

struct TrayContext {
    state: Arc<AppState>,
    icon_active: HICON,
    icon_paused: HICON,
    last_enabled: bool,
    last_tooltip: String,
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

fn current_exe_path() -> Option<String> {
    let mut buf = vec![0u16; 1024];
    // SAFETY: `buf` is a writable buffer of `buf.len()` wide chars.
    let len = unsafe { GetModuleFileNameW(null_mut(), buf.as_mut_ptr(), buf.len() as u32) };
    if len == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf[..len as usize]))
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

    let header = if !enabled {
        "SpotCensor — На паузе".to_string()
    } else if sync.syncing && !sync.ready {
        "SpotCensor — Загрузка базы...".to_string()
    } else if sync.syncing {
        format!("SpotCensor — Обновление ({} треков)", sync.resolved_count)
    } else {
        format!("SpotCensor — Активен ({} треков)", sync.resolved_count)
    };

    let tooltip = if !enabled {
        "SpotCensor: на паузе".to_string()
    } else if sync.syncing && !sync.ready {
        "SpotCensor: загрузка базы...".to_string()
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

fn refresh_tray(hwnd: HWND, ctx: &mut TrayContext, force: bool) {
    let (enabled, _, tooltip) = build_status_text(&ctx.state);
    if !force && enabled == ctx.last_enabled && tooltip == ctx.last_tooltip {
        return;
    }
    ctx.last_enabled = enabled;
    ctx.last_tooltip = tooltip.clone();
    let icon = if enabled {
        ctx.icon_active
    } else {
        ctx.icon_paused
    };
    notify_icon(hwnd, NIM_MODIFY, icon, &tooltip);
}

fn show_context_menu(hwnd: HWND, ctx: &TrayContext) {
    let (enabled, header, _) = build_status_text(&ctx.state);
    let autostart = is_autostart_enabled();

    // SAFETY: Win32 popup menu creation, cursor query, and modal menu tracking.
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return;
        }

        let header_w = to_wide(&header);
        AppendMenuW(menu, MF_STRING | MF_GRAYED, CMD_STATUS_HEADER, header_w.as_ptr());
        AppendMenuW(menu, MF_SEPARATOR, 0, null());

        let enabled_flag = if enabled { MF_CHECKED } else { MF_UNCHECKED };
        let label_enabled = to_wide("Включено");
        AppendMenuW(menu, MF_STRING | enabled_flag, CMD_TOGGLE_ENABLED, label_enabled.as_ptr());

        let label_sync = to_wide("Обновить базу сейчас");
        AppendMenuW(menu, MF_STRING, CMD_SYNC_NOW, label_sync.as_ptr());

        let label_tracks = to_wide("Открыть папку треков");
        AppendMenuW(menu, MF_STRING, CMD_OPEN_TRACKS, label_tracks.as_ptr());

        let label_log = to_wide("Открыть журнал");
        AppendMenuW(menu, MF_STRING, CMD_OPEN_LOG, label_log.as_ptr());

        let auto_flag = if autostart { MF_CHECKED } else { MF_UNCHECKED };
        let label_auto = to_wide("Автозапуск с Windows");
        AppendMenuW(menu, MF_STRING | auto_flag, CMD_TOGGLE_AUTOSTART, label_auto.as_ptr());

        let label_clear = to_wide("Очистить кэш треков");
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
        DestroyMenu(menu);
    }
}

unsafe extern "system" fn tray_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    // SAFETY: `GWLP_USERDATA` holds `*mut TrayContext` assigned during window setup until `WM_NCDESTROY`.
    let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut TrayContext;

    match msg {
        WM_TRAY_CALLBACK => {
            let ev = (lparam & 0xFFFF) as u32;
            if (ev == WM_RBUTTONUP || ev == WM_LBUTTONUP) && !ptr.is_null() {
                // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                let ctx = unsafe { &*ptr };
                show_context_menu(hwnd, ctx);
            }
            0
        }
        WM_TIMER => {
            if wparam == TIMER_REFRESH_ID && !ptr.is_null() {
                // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                let ctx = unsafe { &mut *ptr };
                refresh_tray(hwnd, ctx, false);
            }
            0
        }
        WM_COMMAND => {
            if !ptr.is_null() {
                // SAFETY: `ptr` is valid on the UI thread until `WM_NCDESTROY`.
                let ctx = unsafe { &mut *ptr };
                let cmd = wparam & 0xFFFF;
                match cmd {
                    CMD_TOGGLE_ENABLED => {
                        ctx.state.toggle_enabled();
                        refresh_tray(hwnd, ctx, true);
                    }
                    CMD_SYNC_NOW => {
                        ctx.state.trigger_sync();
                        refresh_tray(hwnd, ctx, true);
                    }
                    CMD_OPEN_TRACKS => {
                        let path = ctx.state.paths.tracks_dir.to_string_lossy().into_owned();
                        shell_open("explore", &path);
                    }
                    CMD_OPEN_LOG => {
                        let path = ctx.state.paths.log_path.to_string_lossy().into_owned();
                        shell_open("open", &path);
                    }
                    CMD_TOGGLE_AUTOSTART => {
                        let next = !is_autostart_enabled();
                        set_autostart(next);
                    }
                    CMD_CLEAR_CACHE => {
                        let _ = ctx.state.downloader.clear_cache(&ctx.state.logger);
                    }
                    CMD_EXIT => {
                        // SAFETY: `hwnd` is our message window.
                        unsafe {
                            PostQuitMessage(0);
                        }
                    }
                    _ => {}
                }
            }
            0
        }
        WM_DESTROY => {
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

    let icon_active = build_tray_icon(true);
    let icon_paused = build_tray_icon(false);
    let (enabled, _, tooltip) = build_status_text(&state);

    let ctx = Box::new(TrayContext {
        state,
        icon_active,
        icon_paused,
        last_enabled: enabled,
        last_tooltip: tooltip.clone(),
    });
    let ctx_ptr = Box::into_raw(ctx);

    // SAFETY: stores owned `TrayContext` pointer in `GWLP_USERDATA` until `WM_NCDESTROY`.
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, ctx_ptr as isize);
    }

    let initial_icon = if enabled { icon_active } else { icon_paused };
    notify_icon(hwnd, NIM_ADD, initial_icon, &tooltip);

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
