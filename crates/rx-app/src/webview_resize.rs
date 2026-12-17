//! Windows-only workaround for WebView2 resize artifacts.
//!
//! wry resizes the `WRY_WEBVIEW` container child asynchronously in its
//! `WM_SIZE` parent subclass (`SWP_ASYNCWINDOWPOS`). During interactive
//! resizing the child therefore lags behind the top-level window, exposing
//! client area that tao never erases (its window class has no background
//! brush unless `with_background_color` is set). The exposed strips flash
//! white and can stay unpainted until something else invalidates the window.
//!
//! After wry has updated the WebView2 controller bounds we synchronously
//! resize the container to the client rect, paint the parent/container with
//! the WebView background color in any exposed area, and flush a full redraw
//! when a live resize ends.

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    CreateSolidBrush, DeleteObject, FillRect, RedrawWindow, HDC, HGDIOBJ, RDW_ERASE,
    RDW_INVALIDATE, RDW_UPDATENOW,
};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GetClientRect, GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_STYLE,
    SIZE_MINIMIZED, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOOWNERZORDER,
    SWP_NOZORDER, WM_ENTERSIZEMOVE, WM_ERASEBKGND, WM_EXITSIZEMOVE, WM_NCDESTROY, WM_SIZE,
    WS_CLIPCHILDREN,
};

/// Matches the WebView2 default background color set in `main.rs`.
pub const BACKGROUND_RGBA: (u8, u8, u8, u8) = (32, 32, 32, 255);
const BACKGROUND_COLORREF: COLORREF = COLORREF(0x0020_2020);

const MAIN_SUBCLASS_ID: usize = 0x5257;
const CONTAINER_SUBCLASS_ID: usize = 0x5256;

struct State {
    container: HWND,
    in_sizing: bool,
}

unsafe fn fill_background(hwnd: HWND, hdc: HDC) -> bool {
    let mut rect = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) }.is_err() {
        return false;
    }
    let brush = unsafe { CreateSolidBrush(BACKGROUND_COLORREF) };
    if brush.0.is_null() {
        return false;
    }
    unsafe {
        FillRect(hdc, &rect, brush);
        let _ = DeleteObject(HGDIOBJ(brush.0));
    }
    true
}

unsafe extern "system" fn container_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    match msg {
        WM_ERASEBKGND => {
            if unsafe { fill_background(hwnd, HDC(wparam.0 as _)) } {
                return LRESULT(1);
            }
            unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
        }
        WM_NCDESTROY => {
            let _ = unsafe {
                RemoveWindowSubclass(hwnd, Some(container_subclass_proc), CONTAINER_SUBCLASS_ID)
            };
            unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
        }
        _ => unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) },
    }
}

unsafe fn container_for(hwnd: HWND, state: &mut State) -> Option<HWND> {
    if !state.container.0.is_null() {
        return Some(state.container);
    }
    let container = unsafe {
        FindWindowExW(hwnd, HWND::default(), w!("WRY_WEBVIEW"), PCWSTR::null())
    }
    .ok()?;
    if container.0.is_null() {
        return None;
    }
    let _ = unsafe {
        SetWindowSubclass(
            container,
            Some(container_subclass_proc),
            CONTAINER_SUBCLASS_ID,
            0,
        )
    };
    state.container = container;
    Some(container)
}

unsafe fn sync_container(hwnd: HWND, state: &mut State, force_update: bool) {
    let Some(container) = (unsafe { container_for(hwnd, state) }) else {
        return;
    };
    let mut rect = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) }.is_err() {
        return;
    }
    let width = (rect.right - rect.left).max(0);
    let height = (rect.bottom - rect.top).max(0);
    if width == 0 || height == 0 {
        return;
    }

    // Resize the container synchronously. wry already called `SetBounds` on
    // the WebView2 controller before our subclass ran; the extra async
    // `SetWindowPos` it posted is a no-op once we have applied the same rect.
    let _ = unsafe {
        SetWindowPos(
            container,
            HWND::default(),
            0,
            0,
            width,
            height,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
        )
    };

    let flags = RDW_INVALIDATE | RDW_ERASE;
    let _ = unsafe { RedrawWindow(hwnd, None, HRGN_NULL, flags) };
    let flags = if force_update {
        flags | RDW_UPDATENOW
    } else {
        flags
    };
    let _ = unsafe { RedrawWindow(container, None, HRGN_NULL, flags) };
    if force_update {
        let _ = unsafe { RedrawWindow(hwnd, None, HRGN_NULL, flags) };
    }
}

// `RedrawWindow` accepts a nullable HRGN; windows-rs 0.58 takes the handle by
// value rather than as an `Option`, so use the default (null) handle.
const HRGN_NULL: windows::Win32::Graphics::Gdi::HRGN =
    windows::Win32::Graphics::Gdi::HRGN(std::ptr::null_mut());

unsafe extern "system" fn main_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    dwrefdata: usize,
) -> LRESULT {
    let state = dwrefdata as *mut State;
    match msg {
        WM_ENTERSIZEMOVE => {
            if !state.is_null() {
                unsafe { (*state).in_sizing = true };
            }
            unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
        }
        WM_SIZE => {
            let result = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
            if wparam.0 != SIZE_MINIMIZED as usize && !state.is_null() {
                let state = unsafe { &mut *state };
                let force_update = !state.in_sizing;
                unsafe { sync_container(hwnd, state, force_update) };
            }
            result
        }
        WM_EXITSIZEMOVE => {
            let result = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
            if !state.is_null() {
                let state = unsafe { &mut *state };
                state.in_sizing = false;
                unsafe { sync_container(hwnd, state, true) };
            }
            result
        }
        WM_NCDESTROY => {
            if !state.is_null() {
                drop(unsafe { Box::from_raw(state) });
            }
            unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
        }
        _ => unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) },
    }
}

/// Installs the resize workaround on the main tao window after its WebView2
/// child has been created.
pub fn install(window: &tao::window::Window) {
    use tao::platform::windows::WindowExtWindows;

    let hwnd = HWND(window.hwnd() as _);
    if hwnd.0.is_null() {
        return;
    }
    unsafe {
        // Keep every repaint of the parent clipped to the areas not covered
        // by the WebView container, so erasing the parent can never paint over
        // the web content.
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let _ = SetWindowLongPtrW(hwnd, GWL_STYLE, style | WS_CLIPCHILDREN.0 as isize);
        let _ = SetWindowPos(
            hwnd,
            HWND::default(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );

        let mut state = Box::new(State {
            container: HWND::default(),
            in_sizing: false,
        });
        sync_container(hwnd, &mut state, false);
        let raw = Box::into_raw(state);
        if !SetWindowSubclass(hwnd, Some(main_subclass_proc), MAIN_SUBCLASS_ID, raw as usize)
            .as_bool()
        {
            drop(Box::from_raw(raw));
        }
    }
}
