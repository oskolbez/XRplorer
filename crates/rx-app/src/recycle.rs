//! Windows Recycle Bin browsing, restoring and purging.
//!
//! The bin is read directly from `X:\$Recycle.Bin\<SID>\`: every deleted item
//! is a pair of `$I<id><ext>` (metadata) and `$R<id><ext>` (the payload).
//! Working with the files instead of the shell namespace keeps the logic pure
//! and testable, and lets us restore items without invoking shell verbs.

use rx_core::unique_dest_path;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecycleItem {
    /// Full path of the `$I` metadata file (stable id for restore/purge).
    pub id: String,
    pub name: String,
    pub original_path: String,
    pub size: u64,
    pub deleted_ms: u64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecycleInfo {
    pub original_path: String,
    pub size: u64,
    pub deleted_ms: u64,
}

/// FILETIME (100ns ticks since 1601-01-01) -> Unix milliseconds.
fn filetime_to_unix_ms(ft: u64) -> u64 {
    const EPOCH_DIFF: u64 = 116_444_736_000_000_000; // 1601 -> 1970 in 100ns ticks
    ft.saturating_sub(EPOCH_DIFF) / 10_000
}

/// Parses a `$I` metadata file (format v1: Vista..Win10; v2: Win10 1903+).
pub fn parse_recycle_info(data: &[u8]) -> Option<RecycleInfo> {
    if data.len() < 24 {
        return None;
    }
    let u64_at = |off: usize| -> Option<u64> {
        data.get(off..off + 8)
            .and_then(|s| s.try_into().ok())
            .map(u64::from_le_bytes)
    };
    let version = u64_at(0)?;
    if version != 1 && version != 2 {
        return None;
    }
    let size = u64_at(8)?;
    let filetime = u64_at(16)?;

    let path_bytes = if version >= 2 {
        let chars = data
            .get(24..28)
            .and_then(|s| s.try_into().ok())
            .map(u32::from_le_bytes)? as usize;
        let end = 28usize
            .saturating_add(chars.saturating_mul(2))
            .min(data.len());
        &data[28..end]
    } else {
        &data[24..]
    };

    let units: Vec<u16> = path_bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes(*c))
        .collect();
    let original_path: String = String::from_utf16_lossy(&units)
        .trim_end_matches('\0')
        .to_string();
    if original_path.is_empty() {
        return None;
    }
    Some(RecycleInfo {
        original_path,
        size,
        deleted_ms: filetime_to_unix_ms(filetime),
    })
}

/// Reads a `$I` record with a hard size cap: real records are tiny, and a
/// crafted multi-GB `$Ixxxx` on removable/shared media must not OOM the
/// listing.
fn read_info_capped(path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    const MAX_INFO_BYTES: u64 = 1024 * 1024;
    let mut data = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(MAX_INFO_BYTES + 1)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() as u64 > MAX_INFO_BYTES {
        return None;
    }
    Some(data)
}

fn payload_path(info_path: &Path) -> Option<PathBuf> {
    let name = info_path.file_name()?.to_string_lossy();
    if !name.starts_with("$I") {
        return None;
    }
    Some(info_path.with_file_name(format!("$R{}", &name[2..])))
}

fn name_from_path(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

/// Adds the items found in one `$Recycle.Bin\<SID>` directory.
fn scan_sid_dir(sid_dir: &Path, out: &mut Vec<RecycleItem>) {
    let Ok(read_dir) = std::fs::read_dir(sid_dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        let info_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("$I") {
            continue;
        }
        let payload = match payload_path(&info_path) {
            Some(p) if p.exists() => p,
            _ => continue,
        };
        let Some(data) = read_info_capped(&info_path) else {
            continue;
        };
        let Some(info) = parse_recycle_info(&data) else {
            continue;
        };
        let is_dir = payload.is_dir();
        let actual_size = if is_dir {
            info.size
        } else {
            std::fs::metadata(&payload)
                .map(|m| m.len())
                .unwrap_or(info.size)
        };
        out.push(RecycleItem {
            id: info_path.to_string_lossy().into_owned(),
            name: name_from_path(&info.original_path),
            original_path: info.original_path,
            size: actual_size,
            deleted_ms: info.deleted_ms,
            is_dir,
        });
    }
}

fn scan_bin_root(bin_root: &Path, out: &mut Vec<RecycleItem>) {
    let Ok(read_dir) = std::fs::read_dir(bin_root) else {
        return;
    };
    for sid in read_dir.flatten() {
        if sid.path().is_dir() {
            scan_sid_dir(&sid.path(), out);
        }
    }
}

/// Lists every item in the recycle bins of all present drives, newest first.
pub fn list_items() -> Vec<RecycleItem> {
    let mut out = Vec::new();
    for letter in 'A'..='Z' {
        let root = PathBuf::from(format!("{letter}:\\"));
        if !root.exists() {
            continue;
        }
        scan_bin_root(&root.join("$Recycle.Bin"), &mut out);
    }
    out.sort_by_key(|i| std::cmp::Reverse(i.deleted_ms));
    out
}

/// Only `$I` files directly inside a `$Recycle.Bin\<SID>` directory may
/// be touched. The path is canonicalized first (so `..\..\` tricks
/// resolve away) and must then have exactly two components after the
/// `$Recycle.Bin` component: the SID directory and the `$I` file name.
fn validate_id(id: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(id);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !name.starts_with("$I") {
        return Err(format!("Not a recycle metadata file: {id}"));
    }
    let resolved = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
    let parts: Vec<String> = resolved
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    let anchored = parts
        .iter()
        .rposition(|p| p.eq_ignore_ascii_case("$Recycle.Bin"))
        .is_some_and(|pos| parts.len() == pos + 3);
    if !anchored {
        return Err(format!("Path is outside $Recycle.Bin: {id}"));
    }
    Ok(path)
}

/// Cross-volume move with a copy fallback (recycle bins and originals may be
/// on different drives).
fn move_path(from: &Path, to: &Path) -> std::io::Result<()> {
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    if from.is_dir() {
        copy_dir(from, to)?;
        std::fs::remove_dir_all(from)
    } else {
        std::fs::copy(from, to)?;
        std::fs::remove_file(from)
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Restores one item to its original path (a `(n)` suffix is added on a name
/// collision) and drops the `$I` record. Returns the final destination.
pub fn restore_item(id: &str) -> Result<PathBuf, String> {
    let info_path = validate_id(id)?;
    let data = read_info_capped(&info_path)
        .ok_or_else(|| format!("Corrupt or oversized recycle record: {id}"))?;
    let info = parse_recycle_info(&data).ok_or_else(|| format!("Corrupt recycle record: {id}"))?;
    let payload = payload_path(&info_path).ok_or_else(|| format!("Invalid record name: {id}"))?;
    if !payload.exists() {
        return Err(format!("Payload is missing for {id}"));
    }

    let original = PathBuf::from(&info.original_path);
    if !original.is_absolute() {
        return Err(format!("Invalid original path: {}", info.original_path));
    }
    let parent = original
        .parent()
        .ok_or_else(|| format!("Invalid original path: {}", info.original_path))?;
    std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    let file_name = original
        .file_name()
        .ok_or_else(|| format!("Invalid original path: {}", info.original_path))?;
    let target = unique_dest_path(parent, file_name);

    move_path(&payload, &target).map_err(|e| format!("{}: {e}", target.display()))?;
    // The payload is gone, so a leftover $I record would only be noise.
    let _ = std::fs::remove_file(&info_path);
    Ok(target)
}

/// Permanently deletes one item (payload and metadata).
pub fn purge_item(id: &str) -> Result<(), String> {
    let info_path = validate_id(id)?;
    let payload = payload_path(&info_path).ok_or_else(|| format!("Invalid record name: {id}"))?;
    let result = if payload.is_dir() {
        std::fs::remove_dir_all(&payload)
    } else if payload.exists() {
        std::fs::remove_file(&payload)
    } else {
        Ok(())
    };
    result.map_err(|e| format!("{}: {e}", payload.display()))?;
    match std::fs::remove_file(&info_path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{id}: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(name: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "rx_recycle_{name}_{}_{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn record_v1(path: &str, size: u64, filetime: u64) -> Vec<u8> {
        let mut data = Vec::new();
        data.extend_from_slice(&1u64.to_le_bytes());
        data.extend_from_slice(&size.to_le_bytes());
        data.extend_from_slice(&filetime.to_le_bytes());
        for unit in path.encode_utf16() {
            data.extend_from_slice(&unit.to_le_bytes());
        }
        data.extend_from_slice(&0u16.to_le_bytes());
        data
    }

    fn record_v2(path: &str, size: u64, filetime: u64) -> Vec<u8> {
        let units: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let mut data = Vec::new();
        data.extend_from_slice(&2u64.to_le_bytes());
        data.extend_from_slice(&size.to_le_bytes());
        data.extend_from_slice(&filetime.to_le_bytes());
        data.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for unit in units {
            data.extend_from_slice(&unit.to_le_bytes());
        }
        data
    }

    const FILETIME_2020: u64 = 116_444_736_000_000_000 + 1_600_000_000 * 10_000_000;

    #[test]
    fn test_parse_v1_and_v2() {
        let v1 = parse_recycle_info(&record_v1("C:\\Temp\\old.txt", 42, FILETIME_2020)).unwrap();
        assert_eq!(v1.original_path, "C:\\Temp\\old.txt");
        assert_eq!(v1.size, 42);
        assert_eq!(v1.deleted_ms, 1_600_000_000_000);

        let v2 =
            parse_recycle_info(&record_v2("D:\\Фото\\картинка.jpg", 7, FILETIME_2020)).unwrap();
        assert_eq!(v2.original_path, "D:\\Фото\\картинка.jpg");
        assert_eq!(v2.size, 7);
        assert_eq!(v2.deleted_ms, 1_600_000_000_000);
    }

    #[test]
    fn test_parse_rejects_garbage() {
        assert!(parse_recycle_info(&[]).is_none());
        assert!(parse_recycle_info(&[1, 2, 3]).is_none());
        assert!(parse_recycle_info(&record_v1("", 0, 0)).is_none());
        let mut bad = record_v1("C:\\x", 1, 0);
        bad[0] = 9; // unknown version
        assert!(parse_recycle_info(&bad).is_none());
    }

    #[test]
    fn test_filetime_epoch() {
        assert_eq!(filetime_to_unix_ms(116_444_736_000_000_000), 0);
        assert_eq!(filetime_to_unix_ms(FILETIME_2020), 1_600_000_000_000);
        assert_eq!(filetime_to_unix_ms(0), 0); // pre-1970 clamps to 0
    }

    #[test]
    fn test_scan_and_lifecycle() {
        let dir = TestDir::new("scan");
        let bin = dir.path().join("$Recycle.Bin");
        let sid = bin.join("S-1-5-21-100");
        std::fs::create_dir_all(&sid).unwrap();
        let original = dir.path().join("restored.txt");
        let info = sid.join("$IAAAA.txt");
        let payload = sid.join("$RAAAA.txt");
        std::fs::write(
            &info,
            record_v2(&original.to_string_lossy(), 123, FILETIME_2020),
        )
        .unwrap();
        std::fs::write(&payload, b"hello").unwrap();
        // Orphan $I without $R must be ignored.
        std::fs::write(sid.join("$IBBBB.txt"), record_v1("C:\\gone.txt", 1, 0)).unwrap();

        let mut items = Vec::new();
        scan_bin_root(&bin, &mut items);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "restored.txt");
        assert_eq!(items[0].size, 5); // actual payload size
        assert_eq!(items[0].deleted_ms, 1_600_000_000_000);
        assert!(!items[0].is_dir);

        let id = items[0].id.clone();
        let restored = restore_item(&id).unwrap();
        assert_eq!(restored, original);
        assert_eq!(std::fs::read_to_string(&restored).unwrap(), "hello");
        assert!(!info.exists());
        assert!(!payload.exists());

        // Restore again -> the record is gone.
        assert!(restore_item(&id).is_err());
    }

    #[test]
    fn test_restore_conflict_gets_suffix() {
        let dir = TestDir::new("conflict");
        let bin = dir.path().join("$Recycle.Bin").join("S");
        std::fs::create_dir_all(&bin).unwrap();
        let original = dir.path().join("same.txt");
        std::fs::write(&original, b"OLD").unwrap();
        let info = bin.join("$ICCCC.txt");
        std::fs::write(
            &info,
            record_v1(&original.to_string_lossy(), 3, FILETIME_2020),
        )
        .unwrap();
        std::fs::write(bin.join("$RCCCC.txt"), b"NEW").unwrap();

        let restored = restore_item(&info.to_string_lossy()).unwrap();
        assert_eq!(restored.file_name().unwrap(), "same (1).txt");
        assert_eq!(std::fs::read_to_string(&original).unwrap(), "OLD");
        assert_eq!(std::fs::read_to_string(&restored).unwrap(), "NEW");
    }

    #[test]
    fn test_purge_and_validation() {
        let dir = TestDir::new("purge");
        let bin = dir.path().join("$Recycle.Bin").join("S");
        std::fs::create_dir_all(&bin).unwrap();
        let info = bin.join("$IDDDD.txt");
        std::fs::write(&info, record_v1("C:\\x.txt", 1, 0)).unwrap();
        std::fs::write(bin.join("$RDDDD.txt"), b"x").unwrap();

        purge_item(&info.to_string_lossy()).unwrap();
        assert!(!info.exists());
        assert!(!bin.join("$RDDDD.txt").exists());

        // Paths outside $Recycle.Bin are rejected.
        let outside = dir.path().join("$IEEEE.txt");
        std::fs::write(&outside, b"x").unwrap();
        assert!(purge_item(&outside.to_string_lossy()).is_err());
        assert!(outside.exists());

        // A `..` traversal that merely *mentions* $Recycle.Bin is rejected
        // after canonicalization resolves it to the outside file.
        let tricky = bin.join("..").join("..").join("$IEEEE.txt");
        assert!(purge_item(&tricky.to_string_lossy()).is_err());
        assert!(outside.exists());
        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    fn test_purge_directory_payload() {
        let dir = TestDir::new("purge_dir");
        let bin = dir.path().join("$Recycle.Bin").join("S");
        std::fs::create_dir_all(bin.join("$RFFFF").join("sub")).unwrap();
        std::fs::write(bin.join("$RFFFF").join("sub/a.txt"), b"a").unwrap();
        let info = bin.join("$IFFFF");
        std::fs::write(&info, record_v1("C:\\folder", 0, 0)).unwrap();

        purge_item(&info.to_string_lossy()).unwrap();
        assert!(!bin.join("$RFFFF").exists());
        assert!(!info.exists());
    }
}
