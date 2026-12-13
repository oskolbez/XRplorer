//! Optional Win+E interception while XRplorer runs.
//!
//! Uses a low-level keyboard hook installed on the event-loop thread (the
//! only thread with a message pump). When enabled, Win+E is swallowed and the
//! main window is shown instead of opening Explorer. Disabled by default.

use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Mutex, OnceLock};

use tao::event_loop::EventLoopProxy;
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT, WH_KEYBOARD_LL,
    WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

use crate::UserEvent;

const VK_E: u32 = 0x45;
const VK_LWIN: u32 = 0x5B;
const VK_RWIN: u32 = 0x5C;

static STATE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static PROXY: OnceLock<EventLoopProxy<UserEvent>> = OnceLock::new();
static HOOK: AtomicIsize = AtomicIsize::new(0);
static WIN_DOWN: AtomicBool = AtomicBool::new(false);
static SWALLOW_WIN_UP: AtomicBool = AtomicBool::new(false);

pub fn init(proxy: EventLoopProxy<UserEvent>) {
    let _ = PROXY.set(proxy);
}

pub fn is_installed() -> bool {
    HOOK.load(Ordering::SeqCst) != 0
}

/// Pure part of the hook: should this key event be swallowed as Win+E?
pub fn is_win_e(vk: u32, win_down: bool, is_down: bool) -> bool {
    is_down && win_down && vk == VK_E
}

/// Installs or removes the hook. Must be called on the thread that owns the
/// message loop.
pub fn set_enabled(enabled: bool) -> Result<bool, String> {
    // Serialize check-then-install: concurrent calls must not install two
    // hooks and overwrite HOOK (leaking the first, still-active hook).
    let _guard = STATE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if enabled == is_installed() {
        return Ok(enabled);
    }
    if enabled {
        let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), None, 0) }
            .map_err(|e| format!("Win+E hook failed: {e}"))?;
        HOOK.store(hook.0 as isize, Ordering::SeqCst);
    } else {
        let raw = HOOK.swap(0, Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                let _ = UnhookWindowsHookEx(HHOOK(raw as *mut std::ffi::c_void));
            }
        }
        WIN_DOWN.store(false, Ordering::SeqCst);
        SWALLOW_WIN_UP.store(false, Ordering::SeqCst);
    }
    Ok(enabled)
}

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let msg = wparam.0 as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
        let vk = info.vkCode;

        if vk == VK_LWIN || vk == VK_RWIN {
            if is_down {
                WIN_DOWN.store(true, Ordering::SeqCst);
            } else if is_up {
                WIN_DOWN.store(false, Ordering::SeqCst);
                // The shell would otherwise open the Start menu because it
                // never saw the E press.
                if SWALLOW_WIN_UP.swap(false, Ordering::SeqCst) {
                    return LRESULT(1);
                }
            }
        } else if is_win_e(vk, WIN_DOWN.load(Ordering::SeqCst), is_down) {
            SWALLOW_WIN_UP.store(true, Ordering::SeqCst);
            if let Some(proxy) = PROXY.get() {
                let _ = proxy.send_event(UserEvent::ShowWindow);
            }
            return LRESULT(1);
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_win_e_predicate() {
        assert!(is_win_e(VK_E, true, true));
        assert!(!is_win_e(VK_E, false, true), "E without Win");
        assert!(!is_win_e(VK_E, true, false), "key up");
        assert!(!is_win_e(0x46, true, true), "F is not E");
    }
}
