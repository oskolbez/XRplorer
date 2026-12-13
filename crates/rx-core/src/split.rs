//! File splitting and joining (XYplorer's Split File / Concatenate).
//!
//! Parts are named `<file name>.001`, `.002`, ... so they can be joined back
//! by selecting them all.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// Splits `path` into numbered parts of at most `part_size` bytes. The last
/// part may be smaller; no empty trailing part is left when the size divides
/// evenly. Returns the created part paths in order.
pub fn split_file(path: &Path, part_size: u64) -> Result<Vec<PathBuf>, String> {
    if part_size == 0 {
        return Err("Размер части должен быть больше нуля".to_string());
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| "Некорректное имя файла".to_string())?;
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let mut input = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    // Refuse to clobber pre-existing parts (an earlier split's output or an
    // unrelated user file): check every expected part name up front and
    // create with create_new below.
    let total_len = input.metadata().map(|m| m.len()).unwrap_or(0);
    let expected = if total_len == 0 {
        1
    } else {
        total_len.div_ceil(part_size)
    };
    for idx in 1..=expected {
        let candidate = parent.join(format!("{name}.{idx:03}"));
        if std::fs::symlink_metadata(&candidate).is_ok() {
            return Err(format!(
                "{}: файл части уже существует",
                candidate.display()
            ));
        }
    }
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut parts = Vec::new();
    let mut current: Option<PathBuf> = None;
    let result = (|parts: &mut Vec<PathBuf>, current: &mut Option<PathBuf>| -> Result<(), String> {
        let mut index = 1usize;
        loop {
            let part_path = parent.join(format!("{name}.{index:03}"));
            let mut output = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&part_path)
                .map_err(|e| format!("{}: {e}", part_path.display()))?;
            *current = Some(part_path.clone());
            let mut written = 0u64;
            while written < part_size {
                let want = ((part_size - written) as usize).min(buffer.len());
                let read = input
                    .read(&mut buffer[..want])
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                if read == 0 {
                    break;
                }
                output
                    .write_all(&buffer[..read])
                    .map_err(|e| format!("{}: {e}", part_path.display()))?;
                written += read as u64;
            }
            output
                .flush()
                .map_err(|e| format!("{}: {e}", part_path.display()))?;
            drop(output);
            if written == 0 && !parts.is_empty() {
                // Exact multiple of part_size: no empty trailing part. (An
                // empty source still yields its single empty .001 part so
                // the split/join round-trip works.)
                let _ = std::fs::remove_file(&part_path);
                *current = None;
                break;
            }
            parts.push(part_path);
            *current = None;
            index += 1;
            if written < part_size {
                break; // end of input reached
            }
        }
        Ok(())
    })(&mut parts, &mut current);
    if let Err(e) = result {
        // Clean up parts created by this run; pre-existing files (checked
        // above, and protected by create_new) are never touched.
        for part in &parts {
            let _ = std::fs::remove_file(part);
        }
        if let Some(part) = &current {
            let _ = std::fs::remove_file(part);
        }
        return Err(e);
    }
    Ok(parts)
}

fn part_index(path: &Path) -> Option<u64> {
    let name = path.file_name()?.to_str()?;
    let (_, suffix) = name.rsplit_once('.')?;
    suffix.parse::<u64>().ok()
}

fn normalized_key(path: &Path) -> String {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    abs.to_string_lossy().to_lowercase()
}

/// Concatenates `parts` (ordered by their numeric suffix) into `dest` and
/// returns the number of bytes written. All inputs are validated before
/// anything is written, and the result is staged to a temp file and renamed
/// over `dest` only on complete success, so a missing/corrupt part never
/// truncates an existing destination.
pub fn join_files(parts: &[PathBuf], dest: &Path) -> Result<u64, String> {
    if parts.is_empty() {
        return Err("Не выбраны части для объединения".to_string());
    }
    // Transitive order: indexed parts first (by index), then the rest by
    // name. (Mixed numeric/lexicographic pairwise comparison is not a
    // total order and joins in unpredictable order.)
    let key = |p: &PathBuf| p.to_string_lossy().to_lowercase();
    let (mut indexed, mut unindexed): (Vec<(u64, &PathBuf)>, Vec<&PathBuf>) = (Vec::new(), Vec::new());
    for part in parts {
        match part_index(part) {
            Some(idx) => indexed.push((idx, part)),
            None => unindexed.push(part),
        }
    }
    indexed.sort_by_key(|item| (item.0, key(item.1)));
    unindexed.sort_by_key(|p| key(p));
    if unindexed.is_empty() && indexed.len() > 1 {
        // A pure part set must be contiguous from its minimum index:
        // detect a missing (or duplicated) .00N instead of silently
        // producing a corrupt file.
        let min = indexed[0].0;
        for (offset, (idx, _)) in indexed.iter().enumerate() {
            if *idx != min + offset as u64 {
                return Err(format!(
                    "Пропущена часть с номером {}",
                    min + offset as u64
                ));
            }
        }
    }
    let ordered: Vec<&PathBuf> = indexed
        .iter()
        .map(|(_, p)| *p)
        .chain(unindexed.iter().copied())
        .collect();

    let dest_key = normalized_key(dest);
    for part in &ordered {
        if normalized_key(part) == dest_key {
            return Err(format!(
                "{}: файл назначения совпадает с частью",
                dest.display()
            ));
        }
        let meta = std::fs::metadata(part)
            .map_err(|e| format!("{}: {e}", part.display()))?;
        if !meta.is_file() {
            return Err(format!("{}: не является файлом", part.display()));
        }
    }

    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let mut staging = parent.join(format!(".rx-join-{}.tmp", std::process::id()));
    let mut output = {
        let mut attempt = 0u32;
        loop {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&staging)
            {
                Ok(file) => break file,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && attempt < 100 => {
                    attempt += 1;
                    staging = parent.join(format!(
                        ".rx-join-{}-{attempt}.tmp",
                        std::process::id()
                    ));
                }
                Err(e) => return Err(format!("{}: {e}", staging.display())),
            }
        }
    };
    let mut total = 0u64;
    let mut write_result: Result<(), String> = Ok(());
    for part in &ordered {
        let mut input = match std::fs::File::open(part) {
            Ok(f) => f,
            Err(e) => {
                write_result = Err(format!("{}: {e}", part.display()));
                break;
            }
        };
        match std::io::copy(&mut input, &mut output) {
            Ok(n) => total += n,
            Err(e) => {
                write_result = Err(format!("{}: {e}", part.display()));
                break;
            }
        }
    }
    if write_result.is_ok() {
        write_result = output
            .flush()
            .map_err(|e| format!("{}: {e}", dest.display()));
    }
    drop(output);
    if let Err(e) = write_result {
        let _ = std::fs::remove_file(&staging);
        return Err(e);
    }
    std::fs::rename(&staging, dest).map_err(|e| {
        let _ = std::fs::remove_file(&staging);
        format!("{}: {e}", dest.display())
    })?;
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rx_split_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_split_and_join_roundtrip() {
        let dir = temp_dir();
        let source = dir.join("data.bin");
        let content: Vec<u8> = (0..40u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&source, &content).unwrap();

        let parts = split_file(&source, 16).unwrap();
        assert_eq!(parts.len(), 3);
        assert!(parts[0].to_string_lossy().ends_with("data.bin.001"));
        assert_eq!(std::fs::metadata(&parts[0]).unwrap().len(), 16);
        assert_eq!(std::fs::metadata(&parts[2]).unwrap().len(), 8);

        let joined = dir.join("joined.bin");
        let total = join_files(&parts, &joined).unwrap();
        assert_eq!(total, 40);
        assert_eq!(std::fs::read(&joined).unwrap(), content);

        // Exact multiple: no empty trailing part.
        let exact = dir.join("exact.bin");
        std::fs::write(&exact, vec![7u8; 32]).unwrap();
        let parts = split_file(&exact, 16).unwrap();
        assert_eq!(parts.len(), 2);

        // Zero part size is rejected.
        assert!(split_file(&source, 0).is_err());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn test_split_refuses_to_clobber_existing_part() {
        let dir = temp_dir();
        let source = dir.join("data.bin");
        std::fs::write(&source, vec![1u8; 32]).unwrap();
        let sentinel = dir.join("data.bin.001");
        std::fs::write(&sentinel, b"SENTINEL").unwrap();
        assert!(split_file(&source, 16).is_err());
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"SENTINEL");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn test_join_missing_part_keeps_existing_dest() {
        let dir = temp_dir();
        let p1 = dir.join("f.bin.001");
        let p3 = dir.join("f.bin.003");
        std::fs::write(&p1, b"a").unwrap();
        std::fs::write(&p3, b"c").unwrap();
        let dest = dir.join("joined.bin");
        std::fs::write(&dest, b"ORIGINAL").unwrap();
        assert!(join_files(&[p1.clone(), p3], &dest).is_err());
        assert_eq!(std::fs::read(&dest).unwrap(), b"ORIGINAL");
        // Dest equal to a part is rejected before writing.
        assert!(join_files(std::slice::from_ref(&p1), &p1).is_err());
        assert_eq!(std::fs::read(&p1).unwrap(), b"a");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn test_empty_file_roundtrip() {
        let dir = temp_dir();
        let source = dir.join("empty.bin");
        std::fs::write(&source, b"").unwrap();
        let parts = split_file(&source, 16).unwrap();
        assert_eq!(parts.len(), 1);
        let joined = dir.join("joined.bin");
        assert_eq!(join_files(&parts, &joined).unwrap(), 0);
        assert_eq!(std::fs::read(&joined).unwrap(), b"");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
