//! Native Windows shell context menu (IContextMenu).
//!
//! Builds the same menu Explorer shows for a set of files or for a folder
//! background, displays it with TrackPopupMenuEx and invokes the chosen verb.

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use windows::core::{Interface, PCSTR, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    DefSubclassProc, IContextMenu, IContextMenu2, IContextMenu3, IShellFolder,
    RemoveWindowSubclass, SHBindToParent, SHParseDisplayName, SetWindowSubclass, CMF_EXPLORE,
    CMF_NORMAL, CMINVOKECOMMANDINFO, CMINVOKECOMMANDINFOEX,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreatePopupMenu, DestroyMenu, PostMessageW, SetForegroundWindow, TrackPopupMenuEx,
    SW_SHOWNORMAL, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_DRAWITEM, WM_INITMENUPOPUP,
    WM_MEASUREITEM, WM_MENUCHAR, WM_NULL,
};

struct ComGuard;
impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

thread_local! {
    static MENU_CTX3: RefCell<Option<IContextMenu3>> = const { RefCell::new(None) };
    static MENU_CTX2: RefCell<Option<IContextMenu2>> = const { RefCell::new(None) };
}

const MENU_SUBCLASS_ID: usize = 0x5258;

// Debug helper: prints the items of the popup being initialized together with
// their screen rectangles so automated tests know where to point the cursor.
#[cfg(debug_assertions)]
fn log_menu_items(
    hwnd: windows::Win32::Foundation::HWND,
    menu: windows::Win32::UI::WindowsAndMessaging::HMENU,
) {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetMenuItemCount, GetMenuItemRect, GetMenuStringW, MF_BYPOSITION,
    };
    let count = unsafe { GetMenuItemCount(menu) };
    eprintln!("[rx] popup menu items={count}");
    for index in 0..count.max(0) as u32 {
        let mut buf = [0u16; 256];
        let len = unsafe { GetMenuStringW(menu, index, Some(&mut buf), MF_BYPOSITION) };
        let text = String::from_utf16_lossy(&buf[..len.max(0) as usize]);
        let mut rect = RECT::default();
        let has_rect = unsafe { GetMenuItemRect(hwnd, menu, index, &mut rect) }.is_ok();
        eprintln!(
            "[rx] item {index}: {text:?} rect_ok={has_rect} l={} t={} r={} b={}",
            rect.left, rect.top, rect.right, rect.bottom
        );
    }
}

// Forwards the menu messages shell extensions need (owner-drawn submenus,
// dynamic entries) to IContextMenu3/2 while the popup is tracked.
unsafe extern "system" fn menu_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    if matches!(
        msg,
        WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR
    ) {
        #[cfg(debug_assertions)]
        eprintln!("[rx] subclass got menu msg {msg:#x}");
        #[cfg(debug_assertions)]
        if msg == WM_INITMENUPOPUP {
            log_menu_items(
                hwnd,
                windows::Win32::UI::WindowsAndMessaging::HMENU(wparam.0 as *mut std::ffi::c_void),
            );
        }
        let mut result = LRESULT(0);
        let mut forwarded = false;
        MENU_CTX3.with(|cell| {
            if let Some(ctx) = cell.borrow().as_ref() {
                match ctx.HandleMenuMsg2(msg, wparam, lparam, Some(&mut result)) {
                    Ok(()) => forwarded = true,
                    Err(err) => {
                        #[cfg(debug_assertions)]
                        eprintln!("[rx] HandleMenuMsg2({msg:#x}) failed: {:?}", err.code());
                        #[cfg(not(debug_assertions))]
                        let _ = &err;
                    }
                }
            }
        });
        if !forwarded {
            MENU_CTX2.with(|cell| {
                if let Some(ctx) = cell.borrow().as_ref() {
                    if ctx.HandleMenuMsg(msg, wparam, lparam).is_ok() {
                        forwarded = true;
                    }
                }
            });
        }
        if forwarded {
            #[cfg(debug_assertions)]
            eprintln!("[rx] menu msg {msg:#x} forwarded result={}", result.0);
            if msg == WM_INITMENUPOPUP {
                return LRESULT(0);
            }
            if result.0 != 0 {
                return result;
            }
        }
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// Shows the shell menu for `paths` at screen coordinates (`x`, `y`).
/// When `background` is true, `paths[0]` is the folder whose background menu
/// is requested.
pub fn show(hwnd: HWND, paths: &[PathBuf], x: i32, y: i32, background: bool) {
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = if hr.is_ok() { Some(ComGuard) } else { None };

    let Ok(menu) = (unsafe { CreatePopupMenu() }) else {
        return;
    };

    let mut pidls_to_free: Vec<*mut ITEMIDLIST> = Vec::new();
    let ctx = if background {
        paths
            .first()
            .and_then(|dir| background_menu(dir, hwnd, &mut pidls_to_free))
    } else {
        items_menu(paths, hwnd, &mut pidls_to_free)
    };

    if let Some(ctx) = ctx {
        let query = unsafe { ctx.QueryContextMenu(menu, 0, 1, 0x7FFF, CMF_NORMAL | CMF_EXPLORE) };
        if query.is_ok() {
            unsafe {
                let _ = SetForegroundWindow(hwnd);
            }
            let menu3 = ctx.cast::<IContextMenu3>().ok();
            let menu2 = if menu3.is_none() {
                ctx.cast::<IContextMenu2>().ok()
            } else {
                None
            };
            MENU_CTX3.with(|cell| *cell.borrow_mut() = menu3);
            MENU_CTX2.with(|cell| *cell.borrow_mut() = menu2);
            #[cfg(debug_assertions)]
            eprintln!(
                "[rx] menu ctx3={} ctx2={}",
                MENU_CTX3.with(|cell| cell.borrow().is_some()),
                MENU_CTX2.with(|cell| cell.borrow().is_some())
            );
            let subclassed =
                unsafe { SetWindowSubclass(hwnd, Some(menu_subclass_proc), MENU_SUBCLASS_ID, 0) };
            #[cfg(debug_assertions)]
            eprintln!("[rx] subclass installed={}", subclassed.as_bool());
            #[cfg(not(debug_assertions))]
            let _ = subclassed;
            let command = unsafe {
                TrackPopupMenuEx(
                    menu,
                    (TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_LEFTALIGN).0,
                    x,
                    y,
                    hwnd,
                    None,
                )
            };
            let _ =
                unsafe { RemoveWindowSubclass(hwnd, Some(menu_subclass_proc), MENU_SUBCLASS_ID) };
            MENU_CTX3.with(|cell| *cell.borrow_mut() = None);
            MENU_CTX2.with(|cell| *cell.borrow_mut() = None);
            unsafe {
                let _ = PostMessageW(hwnd, WM_NULL, WPARAM(0), LPARAM(0));
            }
            let command = command.0 as u32;
            if command != 0 {
                invoke(&ctx, hwnd, command);
            }
        }
    }

    unsafe {
        let _ = DestroyMenu(menu);
    }
    for pidl in pidls_to_free {
        unsafe { CoTaskMemFree(Some(pidl as *const _)) };
    }
}

fn invoke(ctx: &IContextMenu, hwnd: HWND, command: u32) {
    let offset = command.saturating_sub(1);
    let info = CMINVOKECOMMANDINFOEX {
        cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
        fMask: 0x0000_4000, // CMIC_MASK_UNICODE
        hwnd,
        lpVerb: PCSTR(offset as usize as *const u8),
        lpVerbW: PCWSTR(offset as usize as *const u16),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    let _ = unsafe { ctx.InvokeCommand(&info as *const _ as *const CMINVOKECOMMANDINFO) };
}

pub(crate) fn parse_pidl(path: &Path) -> Option<*mut ITEMIDLIST> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
    unsafe {
        SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None).ok()?;
    }
    (!pidl.is_null()).then_some(pidl)
}

fn items_menu(
    paths: &[PathBuf],
    hwnd: HWND,
    to_free: &mut Vec<*mut ITEMIDLIST>,
) -> Option<IContextMenu> {
    items_ui_object(paths, hwnd, to_free)
}

/// Creates a shell UI object (IContextMenu, IDataObject, ...) for `paths`,
/// which must share the same parent folder. Full pidls are appended to
/// `to_free` (caller frees them). Child pidls from `SHBindToParent` are
/// caller-owned too and are freed here once the object is created.
pub(crate) fn items_ui_object<T: windows::core::Interface>(
    paths: &[PathBuf],
    hwnd: HWND,
    to_free: &mut Vec<*mut ITEMIDLIST>,
) -> Option<T> {
    let mut children: Vec<*const ITEMIDLIST> = Vec::with_capacity(paths.len());
    let mut parent: Option<IShellFolder> = None;
    let mut complete = true;

    for path in paths {
        let Some(pidl) = parse_pidl(path) else {
            complete = false;
            break;
        };
        to_free.push(pidl);
        let mut child: *mut ITEMIDLIST = std::ptr::null_mut();
        let Ok(folder) = (unsafe { SHBindToParent(pidl, Some(&mut child)) }) else {
            complete = false;
            break;
        };
        if parent.is_none() {
            parent = Some(folder);
        }
        children.push(child as *const _);
    }

    let result = if complete {
        parent.and_then(|folder| unsafe { folder.GetUIObjectOf(hwnd, &children, None).ok() })
    } else {
        None
    };
    for child in children {
        if !child.is_null() {
            unsafe { CoTaskMemFree(Some(child as *const _)) };
        }
    }
    result
}

fn background_menu(
    dir: &Path,
    hwnd: HWND,
    to_free: &mut Vec<*mut ITEMIDLIST>,
) -> Option<IContextMenu> {
    let pidl = parse_pidl(dir)?;
    to_free.push(pidl);
    let mut child: *mut ITEMIDLIST = std::ptr::null_mut();
    let parent: IShellFolder = unsafe { SHBindToParent(pidl, Some(&mut child)) }.ok()?;
    let bound = unsafe { parent.BindToObject(child, None) };
    if !child.is_null() {
        unsafe { CoTaskMemFree(Some(child as *const _)) };
    }
    let folder: IShellFolder = bound.ok()?;
    unsafe { folder.CreateViewObject(hwnd).ok() }
}
