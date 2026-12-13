//! Windows clipboard interop for file lists (CF_HDROP).
//!
//! This makes copy/cut/paste work between XRplorer and Explorer (or any
//! other app), instead of only inside our own UI.

use std::path::PathBuf;

#[cfg(windows)]
mod imp {
    use super::PathBuf;
    use std::os::windows::ffi::OsStrExt;
    use std::time::Duration;
    use windows::core::w;
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
        SetClipboardData,
    };
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
    };
    use windows::Win32::System::Ole::CF_HDROP;
    use windows::Win32::UI::Shell::{DragQueryFileW, DROPFILES, HDROP};

    const DROPEFFECT_COPY: u32 = 1;
    const DROPEFFECT_MOVE: u32 = 2;

    fn open_clipboard() -> Result<(), String> {
        for _ in 0..8 {
            if unsafe { OpenClipboard(None) }.is_ok() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        Err("Буфер обмена занят другим приложением".into())
    }

    fn set_preferred_effect(cut: bool) {
        unsafe {
            let format = RegisterClipboardFormatW(w!("Preferred DropEffect"));
            if format == 0 {
                return;
            }
            let Ok(mem) = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, 4) else {
                return;
            };
            let ptr = GlobalLock(mem);
            if ptr.is_null() {
                let _ = GlobalFree(mem);
                return;
            }
            *(ptr as *mut u32) = if cut {
                DROPEFFECT_MOVE
            } else {
                DROPEFFECT_COPY
            };
            let _ = GlobalUnlock(mem);
            // On failure the system did not take ownership: free the block
            // instead of leaking it.
            if SetClipboardData(format, HANDLE(mem.0)).is_err() {
                let _ = GlobalFree(mem);
            }
        }
    }

    pub fn set_files(paths: &[PathBuf], cut: bool) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        unsafe {
            let mut wide: Vec<u16> = Vec::new();
            for path in paths {
                wide.extend(path.as_os_str().encode_wide());
                wide.push(0);
            }
            wide.push(0);

            let header = std::mem::size_of::<DROPFILES>();
            let bytes = header + wide.len() * 2;
            // GMEM_ZEROINIT: DROPFILES.pt/fNC must be zero, not garbage.
            let mem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes)
                .map_err(|e| e.to_string())?;
            let ptr = GlobalLock(mem);
            if ptr.is_null() {
                let _ = GlobalFree(mem);
                return Err("GlobalLock failed".into());
            }
            let dropfiles = ptr as *mut DROPFILES;
            (*dropfiles).pFiles = header as u32;
            (*dropfiles).fWide = true.into();
            std::ptr::copy_nonoverlapping(
                wide.as_ptr(),
                (ptr as *mut u8).add(header) as *mut u16,
                wide.len(),
            );
            let _ = GlobalUnlock(mem);

            // Until SetClipboardData succeeds the block is ours: free it on
            // every failure path instead of leaking the HGLOBAL.
            if let Err(e) = open_clipboard() {
                let _ = GlobalFree(mem);
                return Err(e);
            }
            if let Err(e) = EmptyClipboard() {
                let _ = CloseClipboard();
                let _ = GlobalFree(mem);
                return Err(e.to_string());
            }
            match SetClipboardData(CF_HDROP.0 as u32, HANDLE(mem.0)) {
                Ok(_) => {
                    set_preferred_effect(cut);
                    let _ = CloseClipboard();
                    Ok(())
                }
                Err(e) => {
                    let _ = CloseClipboard();
                    let _ = GlobalFree(mem);
                    Err(e.to_string())
                }
            }
        }
    }

    pub fn get_files() -> Result<(Vec<PathBuf>, bool), String> {
        unsafe {
            open_clipboard()?;
            let result = (|| -> Result<(Vec<PathBuf>, bool), String> {
                let handle = GetClipboardData(CF_HDROP.0 as u32).map_err(|e| e.to_string())?;
                let hdrop = HDROP(handle.0);
                let count = DragQueryFileW(hdrop, u32::MAX, None);
                let mut paths = Vec::with_capacity(count as usize);
                for index in 0..count {
                    let len = DragQueryFileW(hdrop, index, None);
                    if len == 0 {
                        continue;
                    }
                    let mut buf = vec![0u16; len as usize + 1];
                    let written = DragQueryFileW(hdrop, index, Some(&mut buf));
                    buf.truncate(written as usize);
                    paths.push(PathBuf::from(String::from_utf16_lossy(&buf)));
                }

                let mut cut = false;
                let format = RegisterClipboardFormatW(w!("Preferred DropEffect"));
                if format != 0 {
                    if let Ok(effect) = GetClipboardData(format) {
                        let mem = HGLOBAL(effect.0);
                        // Another app's block may be smaller than a u32.
                        if GlobalSize(mem) >= 4 {
                            let ptr = GlobalLock(mem);
                            if !ptr.is_null() {
                                cut = (*(ptr as *const u32) & DROPEFFECT_MOVE) != 0;
                                let _ = GlobalUnlock(mem);
                            }
                        }
                    }
                }
                Ok((paths, cut))
            })();
            let _ = CloseClipboard();
            result
        }
    }

    pub fn clear() -> Result<(), String> {
        unsafe {
            open_clipboard()?;
            let result = EmptyClipboard().map_err(|e| e.to_string());
            let _ = CloseClipboard();
            result
        }
    }

    /// Puts Unicode text on the clipboard (CF_UNICODETEXT).
    pub fn set_text(text: &str) -> Result<(), String> {
        const CF_UNICODETEXT: u32 = 13;
        unsafe {
            let mut wide: Vec<u16> = text.encode_utf16().collect();
            wide.push(0);
            let bytes = wide.len() * 2;
            let mem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes)
                .map_err(|e| e.to_string())?;
            let ptr = GlobalLock(mem);
            if ptr.is_null() {
                let _ = GlobalFree(mem);
                return Err("GlobalLock failed".into());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr as *mut u16, wide.len());
            let _ = GlobalUnlock(mem);

            if let Err(e) = open_clipboard() {
                let _ = GlobalFree(mem);
                return Err(e);
            }
            if let Err(e) = EmptyClipboard() {
                let _ = CloseClipboard();
                let _ = GlobalFree(mem);
                return Err(e.to_string());
            }
            match SetClipboardData(CF_UNICODETEXT, HANDLE(mem.0)) {
                Ok(_) => {
                    let _ = CloseClipboard();
                    Ok(())
                }
                Err(e) => {
                    let _ = CloseClipboard();
                    let _ = GlobalFree(mem);
                    Err(e.to_string())
                }
            }
        }
    }
}

#[cfg(windows)]
pub use imp::{clear, get_files, set_files, set_text};

#[cfg(not(windows))]
pub fn set_files(_paths: &[PathBuf], _cut: bool) -> Result<(), String> {
    Err("Clipboard is only supported on Windows".into())
}

#[cfg(not(windows))]
pub fn get_files() -> Result<(Vec<PathBuf>, bool), String> {
    Err("Clipboard is only supported on Windows".into())
}

#[cfg(not(windows))]
pub fn clear() -> Result<(), String> {
    Err("Clipboard is only supported on Windows".into())
}

#[cfg(not(windows))]
pub fn set_text(_text: &str) -> Result<(), String> {
    Err("Clipboard is only supported on Windows".into())
}
