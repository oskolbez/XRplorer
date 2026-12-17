//! Native drag-out (OLE DoDragDrop) for files selected in XRplorer.
//!
//! We provide our own small `IDataObject` exposing `CF_HDROP` plus
//! `Preferred DropEffect = DROPEFFECT_COPY`. That is the most widely
//! supported drag format: Windows Explorer, Telegram Desktop, Electron and
//! Qt/Chromium apps all read it. Unlike a shell context-menu data object it
//! does not depend on shell namespace bindings and works for arbitrary paths
//! (including mixed-parent selections).

use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;

use windows::core::{implement, w, HRESULT};
use windows::Win32::Foundation::{
    BOOL, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, DV_E_DVASPECT,
    DV_E_FORMATETC, DV_E_LINDEX, DV_E_TYMED, E_INVALIDARG, E_NOTIMPL, E_OUTOFMEMORY, HGLOBAL,
    HWND, S_OK,
};
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, IAdviseSink, IDataObject, IDataObject_Impl, IEnumFORMATETC,
    IEnumSTATDATA, COINIT_APARTMENTTHREADED, DATADIR_GET, DVASPECT_CONTENT, FORMATETC, STGMEDIUM,
    STGMEDIUM_0, TYMED_HGLOBAL,
};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, CF_HDROP, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
};
use windows::Win32::System::SystemServices::MODIFIERKEYS_FLAGS;
use windows::Win32::UI::Shell::{SHCreateStdEnumFmtEtc, DROPFILES};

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
        S_OK
    }

    fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

#[implement(IDataObject)]
struct FileDataObject {
    paths: Vec<PathBuf>,
    cf_hdrop: u16,
    cf_preferred_effect: u16,
}

impl FileDataObject {
    fn new(paths: &[PathBuf]) -> Self {
        let cf_preferred_effect =
            unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) } as u16;
        Self {
            paths: paths.to_vec(),
            cf_hdrop: CF_HDROP.0,
            cf_preferred_effect,
        }
    }

    fn query_format(&self, pformatetc: *const FORMATETC) -> HRESULT {
        if pformatetc.is_null() {
            return E_INVALIDARG;
        }
        let format = unsafe { &*pformatetc };
        if format.dwAspect != DVASPECT_CONTENT.0 {
            return DV_E_DVASPECT;
        }
        if format.lindex != -1 {
            return DV_E_LINDEX;
        }
        if format.tymed != TYMED_HGLOBAL.0 as u32 {
            return DV_E_TYMED;
        }
        if format.ptd != std::ptr::null_mut() {
            return DV_E_FORMATETC;
        }
        if format.cfFormat == self.cf_hdrop
            || (self.cf_preferred_effect != 0 && format.cfFormat == self.cf_preferred_effect)
        {
            S_OK
        } else {
            DV_E_FORMATETC
        }
    }

    fn alloc_hdrop(&self) -> Result<HGLOBAL, windows::core::Error> {
        let mut wide: Vec<u16> = Vec::new();
        for path in &self.paths {
            wide.extend(path.as_os_str().encode_wide());
            wide.push(0);
        }
        wide.push(0);

        let header = std::mem::size_of::<DROPFILES>();
        let bytes = header
            .checked_add(wide.len().saturating_mul(2))
            .ok_or_else(|| windows::core::Error::from(E_OUTOFMEMORY))?;
        let mem = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes) }?;
        let ptr = unsafe { GlobalLock(mem) };
        if ptr.is_null() {
            let _ = unsafe { windows::Win32::Foundation::GlobalFree(mem) };
            return Err(E_OUTOFMEMORY.into());
        }
        unsafe {
            let dropfiles = ptr as *mut DROPFILES;
            (*dropfiles).pFiles = header as u32;
            (*dropfiles).fWide = true.into();
            std::ptr::copy_nonoverlapping(
                wide.as_ptr(),
                (ptr as *mut u8).add(header) as *mut u16,
                wide.len(),
            );
            let _ = GlobalUnlock(mem);
        }
        Ok(mem)
    }

    fn alloc_effect(&self) -> Result<HGLOBAL, windows::core::Error> {
        let mem = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, 4) }?;
        let ptr = unsafe { GlobalLock(mem) };
        if ptr.is_null() {
            let _ = unsafe { windows::Win32::Foundation::GlobalFree(mem) };
            return Err(E_OUTOFMEMORY.into());
        }
        unsafe {
            // Always advertise a copy so receiving apps never delete the source.
            *(ptr as *mut u32) = DROPEFFECT_COPY.0 as u32;
            let _ = GlobalUnlock(mem);
        }
        Ok(mem)
    }

    fn formats(&self) -> Vec<FORMATETC> {
        let mut formats = vec![FORMATETC {
            cfFormat: self.cf_hdrop,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        }];
        if self.cf_preferred_effect != 0 {
            formats.push(FORMATETC {
                cfFormat: self.cf_preferred_effect,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            });
        }
        formats
    }
}

impl IDataObject_Impl for FileDataObject_Impl {
    fn GetData(&self, pformatetcin: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
        let hr = self.query_format(pformatetcin);
        if hr.is_err() {
            return Err(hr.into());
        }
        let format = unsafe { &*pformatetcin };
        let mem = if format.cfFormat == self.cf_hdrop {
            self.alloc_hdrop()?
        } else {
            self.alloc_effect()?
        };
        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: mem },
            pUnkForRelease: std::mem::ManuallyDrop::new(None),
        })
    }

    fn GetDataHere(
        &self,
        _pformatetc: *const FORMATETC,
        _pmedium: *mut STGMEDIUM,
    ) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn QueryGetData(&self, pformatetc: *const FORMATETC) -> HRESULT {
        self.query_format(pformatetc)
    }

    fn GetCanonicalFormatEtc(
        &self,
        pformatectin: *const FORMATETC,
        pformatetcout: *mut FORMATETC,
    ) -> HRESULT {
        if pformatectin.is_null() || pformatetcout.is_null() {
            return E_INVALIDARG;
        }
        let hr = self.query_format(pformatectin);
        if hr.is_err() {
            return hr;
        }
        let format = unsafe { &*pformatectin };
        unsafe {
            *pformatetcout = FORMATETC {
                cfFormat: format.cfFormat,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            };
        }
        S_OK
    }

    fn SetData(
        &self,
        _pformatetc: *const FORMATETC,
        _pmedium: *const STGMEDIUM,
        _frelease: BOOL,
    ) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn EnumFormatEtc(&self, dwdirection: u32) -> windows::core::Result<IEnumFORMATETC> {
        if dwdirection != DATADIR_GET.0 as u32 {
            return Err(E_NOTIMPL.into());
        }
        let formats = self.formats();
        unsafe { SHCreateStdEnumFmtEtc(&formats) }
    }

    fn DAdvise(
        &self,
        _pformatetc: *const FORMATETC,
        _advf: u32,
        _padvsink: Option<&IAdviseSink>,
    ) -> windows::core::Result<u32> {
        Err(E_NOTIMPL.into())
    }

    fn DUnadvise(&self, _dwconnection: u32) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn EnumDAdvise(&self) -> windows::core::Result<IEnumSTATDATA> {
        Err(E_NOTIMPL.into())
    }
}

/// Runs an OLE drag for `paths`. Blocks until the drop completes or the drag
/// is cancelled; must be called on the UI thread.
pub fn drag_out(hwnd: HWND, paths: &[PathBuf]) -> Result<DROPEFFECT, String> {
    if paths.is_empty() {
        return Ok(DROPEFFECT_NONE);
    }
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = hr.is_ok().then_some(ComGuard);

    let data_object: IDataObject = FileDataObject::new(paths).into();
    let drop_source: IDropSource = DropSource.into();
    let mut effect = DROPEFFECT_NONE;
    let _ = hwnd;
    let hr = unsafe {
        DoDragDrop(
            &data_object,
            &drop_source,
            DROPEFFECT_COPY,
            &mut effect,
        )
    };

    if hr.is_ok() {
        Ok(effect)
    } else {
        Err(format!("DoDragDrop failed: {hr:?}"))
    }
}
