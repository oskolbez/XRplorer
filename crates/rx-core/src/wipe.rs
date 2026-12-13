//! Secure deletion (XYplorer's Wipe): overwrite file contents, then remove.
//!
//! This is a best-effort overwrite - on SSDs with wear leveling or with
//! copy-on-write filesystems physical blocks may survive, so the UI labels it
//! as "без возможности восстановления" rather than a guaranteed shred.

use serde::Serialize;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WipeResult {
    pub files: u64,
    pub dirs: u64,
    pub errors: u64,
}

/// Overwrites every file under `paths` (recursing into directories) with
/// `passes` patterns, truncates it and deletes it; directories are removed
/// afterwards.
pub fn wipe_items(paths: &[PathBuf], passes: u32) -> WipeResult {
    let passes = passes.clamp(1, 7);
    let mut result = WipeResult::default();
    for path in paths {
        wipe_path(path, passes, &mut result);
    }
    result
}

fn wipe_path(path: &Path, passes: u32, result: &mut WipeResult) {
    // Iterative post-order traversal: deep trees must not overflow the stack.
    // `false` = first visit (expand), `true` = children done (remove the dir).
    let mut stack: Vec<(PathBuf, bool)> = vec![(path.to_path_buf(), false)];
    while let Some((current, expanded)) = stack.pop() {
        if expanded {
            match std::fs::remove_dir(&current) {
                Ok(()) => result.dirs += 1,
                Err(_) => result.errors += 1,
            }
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&current) else {
            result.errors += 1;
            continue;
        };
        if meta.file_type().is_symlink() {
            // Never follow a link: overwriting through it would destroy the
            // target's contents. Unlink the link itself: junctions to dirs
            // come off with remove_dir, plain file links with remove_file.
            let target_is_dir =
                std::fs::metadata(&current).map(|m| m.is_dir()).unwrap_or(false);
            match if target_is_dir {
                std::fs::remove_dir(&current)
            } else {
                std::fs::remove_file(&current)
            } {
                Ok(()) => result.files += 1,
                Err(_) => result.errors += 1,
            }
            continue;
        }
        if meta.is_dir() {
            match std::fs::read_dir(&current) {
                Ok(entries) => {
                    stack.push((current.clone(), true));
                    for entry in entries.flatten() {
                        stack.push((entry.path(), false));
                    }
                }
                Err(_) => result.errors += 1,
            }
            continue;
        }

        make_writable(&current);
        match wipe_file(&current, passes) {
            Ok(()) => result.files += 1,
            Err(_) => result.errors += 1,
        }
    }
}

#[cfg(windows)]
fn make_writable(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        SetFileAttributesW, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY,
        FILE_FLAGS_AND_ATTRIBUTES,
    };
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    let mut attrs = meta.file_attributes();
    if attrs & FILE_ATTRIBUTE_READONLY.0 == 0 {
        return;
    }
    attrs &= !FILE_ATTRIBUTE_READONLY.0;
    if attrs == 0 {
        attrs = FILE_ATTRIBUTE_NORMAL.0;
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ = SetFileAttributesW(PCWSTR(wide.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(attrs));
    }
}

#[cfg(not(windows))]
fn make_writable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        let mut permissions = meta.permissions();
        permissions.set_mode(permissions.mode() | 0o200);
        let _ = std::fs::set_permissions(path, permissions);
    }
}

fn wipe_file(path: &Path, passes: u32) -> std::io::Result<()> {
    let len = std::fs::metadata(path)?.len();
    if len > 0 {
        let mut file = std::fs::OpenOptions::new().write(true).open(path)?;
        let mut buffer = vec![0u8; 64 * 1024];
        for pass in 0..passes {
            file.seek(SeekFrom::Start(0))?;
            let mut remaining = len;
            while remaining > 0 {
                let chunk = remaining.min(buffer.len() as u64) as usize;
                if pass % 2 == 0 {
                    buffer[..chunk].fill(0);
                } else {
                    let seed = pass as u8;
                    for (index, byte) in buffer[..chunk].iter_mut().enumerate() {
                        *byte = (index as u8).wrapping_mul(31).wrapping_add(seed) ^ 0x5a;
                    }
                }
                file.write_all(&buffer[..chunk])?;
                remaining -= chunk as u64;
            }
            file.flush()?;
        }
        file.set_len(0)?;
        file.flush()?;
    }
    // Pick a neutral name that does not collide with an existing sibling:
    // `with_extension("rxwipe")` maps both `a.txt` and `a.bin` to `a.rxwipe`,
    // and renaming onto it would silently destroy a user's `a.rxwipe`.
    let mut neutral: Option<PathBuf> = None;
    for n in 0..1000u32 {
        let candidate = if n == 0 {
            path.with_extension("rxwipe")
        } else {
            path.with_extension(format!("rxwipe{n}"))
        };
        if std::fs::symlink_metadata(&candidate).is_err() {
            neutral = Some(candidate);
            break;
        }
    }
    let neutral = neutral.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "no free neutral name for wipe",
        )
    })?;
    std::fs::rename(path, &neutral)?;
    std::fs::remove_file(&neutral)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_wipe_files_and_dirs() {
        let dir = std::env::temp_dir().join(format!(
            "rx_wipe_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.bin"), vec![7u8; 4096]).unwrap();
        std::fs::write(dir.join("sub").join("b.bin"), b"secret").unwrap();

        let result = wipe_items(&[dir.join("a.bin"), dir.join("sub")], 2);
        assert_eq!(result.files, 2);
        assert_eq!(result.dirs, 1);
        assert_eq!(result.errors, 0);
        assert!(!dir.join("a.bin").exists());
        assert!(!dir.join("sub").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn test_wipe_does_not_follow_symlink() {
        #[cfg(windows)]
        {
            let base = std::env::temp_dir().join(format!(
                "rx_wipe_link_{}_{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            let victim = base.join("victim.txt");
            let tree = base.join("tree");
            std::fs::create_dir_all(&tree).unwrap();
            std::fs::write(&victim, b"do not touch").unwrap();
            let link = tree.join("link.txt");
            if std::os::windows::fs::symlink_file(&victim, &link).is_err() {
                // No symlink privilege in this environment; nothing to test.
                let _ = std::fs::remove_dir_all(&base);
                return;
            }
            std::fs::write(tree.join("real.bin"), b"secret").unwrap();
            let result = wipe_items(std::slice::from_ref(&tree), 1);
            assert_eq!(result.errors, 0, "result: {result:?}");
            assert_eq!(
                std::fs::read(&victim).unwrap(),
                b"do not touch",
                "symlink target must not be wiped through the link"
            );
            assert!(!tree.exists());
            let _ = std::fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn test_wipe_missing_path_counts_error() {
        let missing = std::env::temp_dir().join("rx_wipe_definitely_missing_file.bin");
        let _ = std::fs::remove_file(&missing);
        let result = wipe_items(&[missing], 1);
        assert_eq!(result.files, 0);
        assert_eq!(result.errors, 1);
    }
}
