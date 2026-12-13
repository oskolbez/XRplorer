use serde::{Deserialize, Serialize};
use std::path::Path;

/// The classic Windows attribute bits exposed in the UI.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttributeFlags {
    pub readonly: bool,
    pub hidden: bool,
    pub system: bool,
    pub archive: bool,
}

/// Replaces the read-only/hidden/system/archive bits, keeping everything else
/// (directory, reparse point, offline, ...) untouched.
#[cfg(windows)]
pub fn set_attributes(path: &Path, flags: AttributeFlags) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_FLAGS_AND_ATTRIBUTES};

    const FILE_ATTRIBUTE_READONLY: u32 = 0x1;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
    const FILE_ATTRIBUTE_ARCHIVE: u32 = 0x20;
    const MANAGED: u32 = FILE_ATTRIBUTE_READONLY
        | FILE_ATTRIBUTE_HIDDEN
        | FILE_ATTRIBUTE_SYSTEM
        | FILE_ATTRIBUTE_ARCHIVE;

    let meta = std::fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut attrs = meta.file_attributes() & !MANAGED;
    if flags.readonly {
        attrs |= FILE_ATTRIBUTE_READONLY;
    }
    if flags.hidden {
        attrs |= FILE_ATTRIBUTE_HIDDEN;
    }
    if flags.system {
        attrs |= FILE_ATTRIBUTE_SYSTEM;
    }
    if flags.archive {
        attrs |= FILE_ATTRIBUTE_ARCHIVE;
    }
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    unsafe {
        SetFileAttributesW(PCWSTR(wide.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(attrs))
            .map_err(|e| format!("{}: {e}", path.display()))
    }
}

#[cfg(not(windows))]
pub fn set_attributes(_path: &Path, _flags: AttributeFlags) -> Result<(), String> {
    Err("attributes are only supported on Windows".to_string())
}

/// Sets the creation and/or modification time (Unix milliseconds). `None`
/// leaves the corresponding timestamp untouched.
#[cfg(windows)]
pub fn set_file_times(
    path: &Path,
    created_ms: Option<u64>,
    modified_ms: Option<u64>,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, SetFileTime, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
        FILE_WRITE_ATTRIBUTES, OPEN_EXISTING,
    };

    // 100ns intervals between 1601-01-01 and 1970-01-01.
    const EPOCH_OFFSET_MS: u64 = 11_644_473_600_000;

    fn to_filetime(ms: u64) -> Result<FILETIME, String> {
        let intervals = ms
            .checked_add(EPOCH_OFFSET_MS)
            .and_then(|v| v.checked_mul(10_000))
            .ok_or_else(|| "timestamp out of range".to_string())?;
        Ok(FILETIME {
            dwLowDateTime: intervals as u32,
            dwHighDateTime: (intervals >> 32) as u32,
        })
    }

    if created_ms.is_none() && modified_ms.is_none() {
        return Ok(());
    }
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let created = created_ms.map(to_filetime).transpose()?;
    let modified = modified_ms.map(to_filetime).transpose()?;
    unsafe {
        let handle: HANDLE = CreateFileW(
            PCWSTR(wide.as_ptr()),
            FILE_WRITE_ATTRIBUTES.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            HANDLE::default(),
        )
        .map_err(|e| format!("{}: {e}", path.display()))?;
        let res = SetFileTime(
            handle,
            created.as_ref().map(|f| f as *const _),
            None,
            modified.as_ref().map(|f| f as *const _),
        );
        let _ = CloseHandle(handle);
        res.map_err(|e| format!("{}: {e}", path.display()))
    }
}

#[cfg(not(windows))]
pub fn set_file_times(
    _path: &Path,
    _created_ms: Option<u64>,
    _modified_ms: Option<u64>,
) -> Result<(), String> {
    Err("timestamps are only supported on Windows".to_string())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn test_set_attributes_and_times() {
        use std::os::windows::fs::MetadataExt;

        let path = std::env::temp_dir().join(format!(
            "rx_meta_{}_{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, b"meta").unwrap();

        set_attributes(
            &path,
            AttributeFlags {
                readonly: true,
                hidden: true,
                system: false,
                archive: true,
            },
        )
        .unwrap();
        let attrs = std::fs::metadata(&path).unwrap().file_attributes();
        assert_eq!(attrs & 0x1, 0x1, "readonly");
        assert_eq!(attrs & 0x2, 0x2, "hidden");
        assert_eq!(attrs & 0x20, 0x20, "archive");

        // 2021-06-01T12:00:00Z
        let stamp = 1_622_548_800_000u64;
        set_file_times(&path, Some(stamp), Some(stamp)).unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        let modified = meta
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert_eq!(modified, stamp);

        // Read-only files must be writable again before deletion.
        set_attributes(&path, AttributeFlags::default()).unwrap();
        std::fs::remove_file(&path).unwrap();
    }
}
