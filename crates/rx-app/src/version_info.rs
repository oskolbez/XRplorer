//! Minimal Win32 version-resource reader used by the properties panel.

use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionInfo {
    pub file_version: String,
    pub product_name: String,
    pub file_description: String,
    pub company_name: String,
}

impl VersionInfo {
    pub fn is_empty(&self) -> bool {
        self.file_version.is_empty()
            && self.product_name.is_empty()
            && self.file_description.is_empty()
            && self.company_name.is_empty()
    }
}

#[cfg(windows)]
fn to_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Reads FileVersion / ProductName / FileDescription / CompanyName from the
/// executable's version resource; `None` when the file has none.
#[cfg(windows)]
pub fn read(path: &Path) -> Option<VersionInfo> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut handle = 0u32;
    let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(wide.as_ptr()), Some(&mut handle)) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    unsafe { GetFileVersionInfoW(PCWSTR(wide.as_ptr()), 0, size, data.as_mut_ptr() as *mut _) }
        .ok()?;

    // The translation table gives the language/codepage pairs used in the
    // StringFileInfo keys (there may be several).
    let mut translations: Vec<(u16, u16)> = Vec::new();
    let mut ptr = std::ptr::null_mut();
    let mut len = 0u32;
    let sub = to_wide("\\VarFileInfo\\Translation");
    if unsafe {
        VerQueryValueW(
            data.as_ptr() as *const _,
            PCWSTR(sub.as_ptr()),
            &mut ptr,
            &mut len,
        )
    }
    .as_bool()
        && !ptr.is_null()
        && len >= 4
        && len.is_multiple_of(4)
    {
        // NOTE: for \VarFileInfo\Translation, `len` is in BYTES (pairs of
        // u16), unlike StringFileInfo strings where it is in WCHARs.
        let values =
            unsafe { std::slice::from_raw_parts(ptr as *const u16, (len / 2) as usize) };
        for chunk in values.as_chunks::<2>().0 {
            translations.push((chunk[0], chunk[1]));
        }
    }
    if translations.is_empty() {
        translations.push((0x0409, 0x04b0));
    }

    let read_string = |name: &str| -> String {
        for (lang, codepage) in &translations {
            let sub = to_wide(&format!(
                "\\StringFileInfo\\{lang:04x}{codepage:04x}\\{name}"
            ));
            let mut ptr = std::ptr::null_mut();
            let mut len = 0u32;
            if unsafe {
                VerQueryValueW(
                    data.as_ptr() as *const _,
                    PCWSTR(sub.as_ptr()),
                    &mut ptr,
                    &mut len,
                )
            }
            .as_bool()
                && len > 0
            {
                let slice = unsafe { std::slice::from_raw_parts(ptr as *const u16, len as usize) };
                let text = String::from_utf16_lossy(slice);
                let text = text.trim_end_matches('\0').trim();
                if !text.is_empty() {
                    return text.to_string();
                }
            }
        }
        String::new()
    };

    let info = VersionInfo {
        file_version: read_string("FileVersion"),
        product_name: read_string("ProductName"),
        file_description: read_string("FileDescription"),
        company_name: read_string("CompanyName"),
    };
    (!info.is_empty()).then_some(info)
}

#[cfg(not(windows))]
pub fn read(_path: &Path) -> Option<VersionInfo> {
    None
}
