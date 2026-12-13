//! Native drag-out (OLE DoDragDrop) for files selected in XRplorer.

use std::path::PathBuf;

use windows::core::{implement, HRESULT};
use windows::Win32::Foundation::{
    BOOL, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, HWND,
};
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, IDataObject, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_MOVE,
    DROPEFFECT_NONE,
};
use windows::Win32::System::SystemServices::MODIFIERKEYS_FLAGS;

struct ComGuard;
impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

#[implement(IDropSource)]
struct DropSource;

impl IDropSource_Impl for DropSource_Impl {
    fn QueryContinueDrag(&self, escape_pressed: BOOL, key_state: MODIFIERKEYS_FLAGS) -> HRESULT {
        if escape_pressed.as_bool() {
            return DRAGDROP_S_CANCEL;
        }
        // MK_LBUTTON == 0x0001
        if (key_state.0 & 1) == 0 {
            return DRAGDROP_S_DROP;
        }
        HRESULT(0) // S_OK: keep dragging
    }

    fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

/// Runs an OLE drag for `paths`. Blocks until the drop completes or the drag
/// is cancelled; must be called on the UI thread.
pub fn drag_out(hwnd: HWND, paths: &[PathBuf]) -> Result<DROPEFFECT, String> {
    if paths.is_empty() {
        return Ok(DROPEFFECT_NONE);
    }
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = if hr.is_ok() { Some(ComGuard) } else { None };

    let mut pidls_to_free = Vec::new();
    let data_object: IDataObject =
        match super::shell_menu::items_ui_object(paths, hwnd, &mut pidls_to_free) {
            Some(obj) => obj,
            None => {
                // Free accumulated full pidls on the early-exit path too.
                for pidl in pidls_to_free {
                    unsafe { CoTaskMemFree(Some(pidl as *const _)) };
                }
                return Err(
                    "Не удалось создать IDataObject для выбранных файлов".to_string(),
                );
            }
        };

    let drop_source: IDropSource = DropSource.into();
    let mut effect = DROPEFFECT_NONE;
    let hr = unsafe {
        DoDragDrop(
            &data_object,
            &drop_source,
            DROPEFFECT_COPY | DROPEFFECT_MOVE,
            &mut effect,
        )
    };

    for pidl in pidls_to_free {
        unsafe { CoTaskMemFree(Some(pidl as *const _)) };
    }

    if hr.is_ok() {
        Ok(effect)
    } else {
        Err(format!("DoDragDrop failed: {hr:?}"))
    }
}
