//! Native Windows shell context menu (IContextMenu).
//!
//! Builds the same menu Explorer shows for a set of files or for a folder
//! background, displays it with TrackPopupMenuEx and invokes the chosen verb.

use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};

use windows::core::{Interface, PCSTR, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    DefSubclassProc, IContextMenu, IContextMenu2, IContextMenu3, IShellFolder,
    RemoveWindowSubclass, SHBindToParent, SHCreateShellItemArrayFromIDLists, SHParseDisplayName,
    SetWindowSubclass, BHID_SFUIObject, CMF_CANRENAME, CMF_EXPLORE, CMF_NORMAL,
    CMINVOKECOMMANDINFO, CMINVOKECOMMANDINFOEX, GCS_VERBA, GCS_VERBW,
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

fn clear_menu_ctx() {
    let _ = MENU_CTX3.try_with(|cell| {
        if let Ok(mut slot) = cell.try_borrow_mut() {
            *slot = None;
        }
    });
    let _ = MENU_CTX2.try_with(|cell| {
        if let Ok(mut slot) = cell.try_borrow_mut() {
            *slot = None;
        }
    });
}

fn free_pidls(pidls: &mut Vec<*mut ITEMIDLIST>) {
    for pidl in pidls.drain(..) {
        if !pidl.is_null() {
            unsafe { CoTaskMemFree(Some(pidl as *const _)) };
        }
    }
}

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
    let result = catch_unwind(AssertUnwindSafe(|| {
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
                    windows::Win32::UI::WindowsAndMessaging::HMENU(
                        wparam.0 as *mut std::ffi::c_void,
                    ),
                );
            }
            // Clone the interface out of the thread-local before calling into
            // shell code: HandleMenuMsg2 can pump messages and re-enter this
            // subclass procedure, so holding a RefCell borrow across the COM
            // call would panic. try_borrow also keeps re-entrancy safe.
            let ctx3 = MENU_CTX3.with(|cell| {
                cell.try_borrow()
                    .ok()
                    .and_then(|slot| slot.as_ref().cloned())
            });
            let mut result = LRESULT(0);
            let mut forwarded = false;
            if let Some(ctx) = ctx3 {
                match unsafe { ctx.HandleMenuMsg2(msg, wparam, lparam, Some(&mut result)) } {
                    Ok(()) => forwarded = true,
                    Err(err) => {
                        #[cfg(debug_assertions)]
                        eprintln!("[rx] HandleMenuMsg2({msg:#x}) failed: {:?}", err.code());
                        #[cfg(not(debug_assertions))]
                        let _ = &err;
                    }
                }
            }
            if !forwarded {
                let ctx2 = MENU_CTX2.with(|cell| {
                    cell.try_borrow()
                        .ok()
                        .and_then(|slot| slot.as_ref().cloned())
                });
                if let Some(ctx) = ctx2 {
                    if unsafe { ctx.HandleMenuMsg(msg, wparam, lparam) }.is_ok() {
                        forwarded = true;
                    }
                }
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
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }));
    match result {
        Ok(result) => result,
        Err(_) => {
            #[cfg(debug_assertions)]
            eprintln!("[rx] menu subclass panic on msg {msg:#x}");
            LRESULT(0)
        }
    }
}

pub enum ShellMenuOutcome {
    None,
    Rename,
    Created(PathBuf),
}

fn list_entry_names(dir: &Path) -> std::collections::HashSet<String> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return std::collections::HashSet::new();
    };
    rd.filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_lowercase())
        .collect()
}

fn find_single_new_entry(dir: &Path, before: &std::collections::HashSet<String>) -> Option<PathBuf> {
    let rd = std::fs::read_dir(dir).ok()?;
    let mut created: Vec<PathBuf> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if !before.contains(&name) {
            created.push(entry.path());
            if created.len() > 1 {
                return None;
            }
        }
    }
    created.into_iter().next()
}

/// Shows the shell menu for `paths` at screen coordinates (`x`, `y`).
/// When `background` is true, `paths[0]` is the folder whose background menu
/// is requested. Returns `ShellMenuOutcome::Rename` when the user chose the
/// shell "rename" verb, or `Created(path)` when a background menu action
/// created a single new item (e.g. New → Folder).
pub fn show(hwnd: HWND, paths: &[PathBuf], x: i32, y: i32, background: bool) -> ShellMenuOutcome {
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = hr.is_ok().then_some(ComGuard);

    let Ok(menu) = (unsafe { CreatePopupMenu() }) else {
        return ShellMenuOutcome::None;
    };

    let mut pidls_to_free: Vec<*mut ITEMIDLIST> = Vec::new();
    let mut outcome = ShellMenuOutcome::None;
    let result = catch_unwind(AssertUnwindSafe(|| {
        let ctx = if background {
            paths
                .first()
                .and_then(|dir| background_menu(dir, hwnd, &mut pidls_to_free))
        } else {
            items_menu(paths, hwnd, &mut pidls_to_free)
        };

        if let Some(ctx) = ctx {
            let flags = CMF_NORMAL | CMF_EXPLORE | if !background { CMF_CANRENAME } else { 0 };
            let query = unsafe { ctx.QueryContextMenu(menu, 0, 1, 0x7FFF, flags) };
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
                let _ = MENU_CTX3.try_with(|cell| {
                    if let Ok(mut slot) = cell.try_borrow_mut() {
                        *slot = menu3;
                    }
                });
                let _ = MENU_CTX2.try_with(|cell| {
                    if let Ok(mut slot) = cell.try_borrow_mut() {
                        *slot = menu2;
                    }
                });
                #[cfg(debug_assertions)]
                eprintln!(
                    "[rx] menu ctx3={} ctx2={}",
                    MENU_CTX3.with(|cell| cell.try_borrow().ok().map_or(false, |c| c.is_some())),
                    MENU_CTX2.with(|cell| cell.try_borrow().ok().map_or(false, |c| c.is_some()))
                );
                let subclassed = unsafe {
                    SetWindowSubclass(hwnd, Some(menu_subclass_proc), MENU_SUBCLASS_ID, 0)
                };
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
                let _ = unsafe {
                    RemoveWindowSubclass(hwnd, Some(menu_subclass_proc), MENU_SUBCLASS_ID)
                };
                clear_menu_ctx();
                unsafe {
                    let _ = PostMessageW(hwnd, WM_NULL, WPARAM(0), LPARAM(0));
                }
                let command = command.0 as u32;
                if command != 0 {
                    if !background && is_rename_verb(&ctx, command) {
                        outcome = ShellMenuOutcome::Rename;
                    } else if background {
                        let before = paths.first().map(|d| list_entry_names(d));
                        invoke(&ctx, hwnd, command);
                        if let (Some(dir), Some(before_set)) = (paths.first(), before.as_ref()) {
                            if let Some(created) = find_single_new_entry(dir, before_set) {
                                outcome = ShellMenuOutcome::Created(created);
                            }
                        }
                    } else {
                        invoke(&ctx, hwnd, command);
                    }
                }
            }
        }
        // `ctx` (and any IContextMenu2/3 cast) drops here, before the PIDLs
        // it may reference are released below.
    }));

    clear_menu_ctx();
    let _ = unsafe { DestroyMenu(menu) };
    free_pidls(&mut pidls_to_free);
    if result.is_err() {
        #[cfg(debug_assertions)]
        eprintln!("[rx] shell context menu panicked");
    }
    outcome
}

fn is_rename_verb(ctx: &IContextMenu, command: u32) -> bool {
    let offset = command.saturating_sub(1) as usize;
    let mut wide = [0u16; 64];
    let ok_w = unsafe {
        ctx.GetCommandString(
            offset,
            GCS_VERBW,
            None,
            windows::core::PSTR(wide.as_mut_ptr() as *mut u8),
            wide.len() as u32,
        )
    }
    .is_ok();
    if ok_w {
        let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        let verb = String::from_utf16_lossy(&wide[..end]);
        return verb.eq_ignore_ascii_case("rename");
    }
    let mut ansi = [0u8; 64];
    let ok_a = unsafe {
        ctx.GetCommandString(
            offset,
            GCS_VERBA,
            None,
            windows::core::PSTR(ansi.as_mut_ptr()),
            ansi.len() as u32,
        )
    }
    .is_ok();
    if ok_a {
        let end = ansi.iter().position(|&c| c == 0).unwrap_or(ansi.len());
        let verb = String::from_utf8_lossy(&ansi[..end]);
        return verb.eq_ignore_ascii_case("rename");
    }
    false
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
    let _ = catch_unwind(AssertUnwindSafe(|| {
        let _ = unsafe { ctx.InvokeCommand(&info as *const _ as *const CMINVOKECOMMANDINFO) };
    }));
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

/// Creates a shell UI object (IContextMenu, IDataObject, ...) for `paths`.
///
/// Full PIDLs are appended to `to_free` (caller frees them with
/// `CoTaskMemFree`). The child pointer returned by `SHBindToParent` is an
/// interior pointer into the full PIDL, NOT a separately allocated block: it
/// must never be passed to `CoTaskMemFree`. Doing so corrupts the heap and
/// used to crash the app on right-click.
///
/// Paths from the same parent folder go through `IShellFolder::GetUIObjectOf`;
/// mixed-parent selections fall back to
/// `SHCreateShellItemArrayFromIDLists` + `IShellItemArray::BindToHandler`.
pub(crate) fn items_ui_object<T: windows::core::Interface>(
    paths: &[PathBuf],
    hwnd: HWND,
    to_free: &mut Vec<*mut ITEMIDLIST>,
) -> Option<T> {
    if paths.is_empty() {
        return None;
    }

    let mut full_pidls: Vec<*const ITEMIDLIST> = Vec::with_capacity(paths.len());
    let mut children: Vec<*const ITEMIDLIST> = Vec::with_capacity(paths.len());
    let mut parent: Option<IShellFolder> = None;
    let mut same_parent = true;
    let mut first_parent: Option<(*const u8, usize)> = None;

    for path in paths {
        let Some(pidl) = parse_pidl(path) else {
            return None;
        };
        to_free.push(pidl);
        let mut child: *mut ITEMIDLIST = std::ptr::null_mut();
        let Ok(folder) = (unsafe { SHBindToParent(pidl, Some(&mut child)) }) else {
            return None;
        };
        if child.is_null() {
            return None;
        }
        let offset = (child as usize).saturating_sub(pidl as usize);
        if offset == 0 {
            return None;
        }
        // The bytes of the full PIDL before `child` are exactly the parent
        // PIDL prefix (including its terminator), so equal prefixes mean the
        // items share a parent folder.
        let prefix_ptr = pidl as *const u8;
        match first_parent {
            None => first_parent = Some((prefix_ptr, offset)),
            Some((first_ptr, first_len)) => {
                if first_len != offset {
                    same_parent = false;
                } else {
                    let first = unsafe { std::slice::from_raw_parts(first_ptr, first_len) };
                    let current = unsafe { std::slice::from_raw_parts(prefix_ptr, offset) };
                    if first != current {
                        same_parent = false;
                    }
                }
            }
        }
        if parent.is_none() {
            parent = Some(folder);
        }
        full_pidls.push(pidl as *const ITEMIDLIST);
        children.push(child as *const ITEMIDLIST);
    }

    if same_parent {
        if let Some(folder) = parent.as_ref() {
            if let Ok(obj) = unsafe { folder.GetUIObjectOf(hwnd, &children, None) } {
                return Some(obj);
            }
        }
    }

    // Mixed parents (or GetUIObjectOf failed): ask the shell item array for
    // the combined UI object.
    let array = unsafe { SHCreateShellItemArrayFromIDLists(&full_pidls) }.ok()?;
    unsafe { array.BindToHandler(None, &BHID_SFUIObject) }.ok()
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
    if child.is_null() {
        return None;
    }
    // `child` is borrowed from `pidl`; do not free it.
    let folder: IShellFolder = unsafe { parent.BindToObject(child, None) }.ok()?;
    unsafe { folder.CreateViewObject(hwnd).ok() }
}
