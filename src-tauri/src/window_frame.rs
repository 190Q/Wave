//! Configures the native frame of the borderless Windows window.
//!
//! A maximized window is handed its monitor's work area one pixel short on
//! every edge that tao believes carries an auto-hidden taskbar, so the taskbar
//! can still be reached with the mouse. That check answers yes for every edge
//! on Windows 11, which leaves the desktop showing along the left, right and
//! bottom of the window, and a strip of non-client area along the top where the
//! title bar buttons ignore the mouse on the first row of pixels. The work area
//! is taken whole instead, so the webview reaches all four edges.

#[cfg(windows)]
fn is_keyboard_menu(message: u32, wparam: usize) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{SC_KEYMENU, WM_SYSCOMMAND};

    message == WM_SYSCOMMAND && wparam & 0xfff0 == SC_KEYMENU as usize
}

#[cfg(windows)]
pub fn configure_window_frame(window: &tauri::WebviewWindow) {
    use std::mem::size_of;

    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MONITOR_DEFAULTTONULL, MONITORINFO, MonitorFromRect,
    };
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowPlacement, NCCALCSIZE_PARAMS, SW_MAXIMIZE, WINDOWPLACEMENT, WM_NCCALCSIZE,
    };

    /// Kept apart from the ids tao and tauri give their own subclasses.
    const ID: usize = 0x5741_5645;

    /// The monitor's work area, but only while the window is maximized.
    fn maximized_work_area(hwnd: HWND, proposed: RECT) -> Option<RECT> {
        let mut placement = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..WINDOWPLACEMENT::default()
        };
        unsafe { GetWindowPlacement(hwnd, &mut placement) }.ok()?;
        if placement.showCmd != SW_MAXIMIZE.0 as u32 {
            return None;
        }

        let monitor = unsafe { MonitorFromRect(&proposed, MONITOR_DEFAULTTONULL) };
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..MONITORINFO::default()
        };
        if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
            return None;
        }
        Some(info.rcWork)
    }

    unsafe extern "system" fn fill(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if is_keyboard_menu(message, wparam.0) {
            return LRESULT(0);
        }

        if message == WM_NCCALCSIZE && wparam.0 != 0 {
            let params = unsafe { &mut *(lparam.0 as *mut NCCALCSIZE_PARAMS) };
            if let Some(area) = maximized_work_area(hwnd, params.rgrc[0]) {
                params.rgrc[0] = area;
                return LRESULT(0);
            }
        }

        // Everything else, including the frame a restored window keeps for its
        // shadow and resize edges, belongs to tao.
        unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
    }

    let Ok(hwnd) = window.hwnd() else {
        return;
    };

    unsafe {
        let _ = SetWindowSubclass(hwnd, Some(fill), ID, 0);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::is_keyboard_menu;
    use windows::Win32::UI::WindowsAndMessaging::{
        SC_CLOSE, SC_KEYMENU, SC_MAXIMIZE, SC_MINIMIZE, SC_MOUSEMENU, SC_RESTORE, WM_KEYDOWN,
        WM_SYSCOMMAND,
    };

    #[test]
    fn only_keyboard_menu_commands_are_suppressed() {
        assert!(is_keyboard_menu(WM_SYSCOMMAND, SC_KEYMENU as usize));
        assert!(is_keyboard_menu(WM_SYSCOMMAND, SC_KEYMENU as usize | 0xf));
        for command in [SC_CLOSE, SC_MAXIMIZE, SC_MINIMIZE, SC_MOUSEMENU, SC_RESTORE] {
            assert!(!is_keyboard_menu(WM_SYSCOMMAND, command as usize));
        }
        assert!(!is_keyboard_menu(WM_KEYDOWN, SC_KEYMENU as usize));
    }
}
