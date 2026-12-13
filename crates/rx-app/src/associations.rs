//! Registry-based "Open with" application list for a file extension.
//!
//! Collects candidates from HKCU `FileExts\<ext>\OpenWithList` /
//! `OpenWithProgids` and the HKCR association for the extension, resolves each
//! to an executable command and dedupes by executable path.

use std::path::Path;

#[cfg(windows)]
mod imp {
    use super::super::expand_env;
    use super::Path;
    use std::collections::HashSet;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumValueW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CLASSES_ROOT,
        HKEY_CURRENT_USER, KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct Key(HKEY);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    fn open(root: HKEY, subkey: &str) -> Option<Key> {
        let subkey = wide(subkey);
        let mut key = HKEY::default();
        let err = unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut key) };
        (err == ERROR_SUCCESS).then_some(Key(key))
    }

    fn query_string(key: &Key, value: Option<&str>) -> Option<String> {
        let name = value.map(wide);
        let name_ptr = name.as_ref().map_or(PCWSTR::null(), |n| PCWSTR(n.as_ptr()));
        let mut kind = REG_VALUE_TYPE::default();
        let mut size = 0u32;
        let err = unsafe {
            RegQueryValueExW(
                key.0,
                name_ptr,
                None,
                Some(&mut kind),
                None,
                Some(&mut size),
            )
        };
        if err != ERROR_SUCCESS || size == 0 || (kind != REG_SZ && kind != REG_EXPAND_SZ) {
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        let err = unsafe {
            RegQueryValueExW(
                key.0,
                name_ptr,
                None,
                Some(&mut kind),
                Some(buf.as_mut_ptr()),
                Some(&mut size),
            )
        };
        if err != ERROR_SUCCESS {
            return None;
        }
        let utf16: Vec<u16> = buf
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        Some(
            String::from_utf16_lossy(&utf16)
                .trim_end_matches('\0')
                .to_string(),
        )
    }

    fn value_names(key: &Key) -> Vec<String> {
        use windows::Win32::Foundation::ERROR_MORE_DATA;
        let mut out = Vec::new();
        for index in 0.. {
            // Grow the buffer on ERROR_MORE_DATA instead of silently
            // stopping enumeration at the first long value name.
            let mut capacity = 512usize;
            let name_entry = loop {
                let mut name = vec![0u16; capacity];
                let mut len = name.len() as u32;
                let err = unsafe {
                    RegEnumValueW(
                        key.0,
                        index,
                        PWSTR(name.as_mut_ptr()),
                        &mut len,
                        None,
                        None,
                        None,
                        None,
                    )
                };
                if err == ERROR_MORE_DATA {
                    capacity = (len as usize + 1).max(capacity * 2);
                    if capacity > 32_768 {
                        break None;
                    }
                    continue;
                }
                if err != ERROR_SUCCESS {
                    break None;
                }
                break Some(String::from_utf16_lossy(&name[..len as usize]));
            };
            let Some(name_entry) = name_entry else {
                break;
            };
            out.push(name_entry);
        }
        out
    }

    /// Extracts the executable path from a shell command line.
    fn parse_exe(command: &str) -> Option<String> {
        let command = command.trim();
        if command.is_empty() {
            return None;
        }
        let raw = if let Some(rest) = command.strip_prefix('"') {
            let end = rest.find('"')?;
            &rest[..end]
        } else if let Some(pos) = command.to_ascii_lowercase().find(".exe") {
            // Unquoted path containing spaces (e.g.
            // `C:\Program Files\App\app.exe %1`): the exe ends at the
            // first `.exe`, not at the first space.
            &command[..pos + 4]
        } else {
            command.split_whitespace().next()?
        };
        Some(expand_env(raw))
    }

    /// Registry value names interpolated into subkey paths must be a
    /// single component: a stray `\`/`..` would retarget the lookup.
    fn valid_registry_component(name: &str) -> bool {
        !name.is_empty()
            && name != ".."
            && !name.contains(['\\', '/'])
    }

    fn command_of(progid: &str) -> Option<String> {
        if !valid_registry_component(progid) {
            return None;
        }
        let key = open(
            HKEY_CLASSES_ROOT,
            &format!("{progid}\\shell\\open\\command"),
        )?;
        query_string(&key, None)
    }

    fn exe_command(exe_name: &str) -> Option<String> {
        if !valid_registry_component(exe_name) {
            return None;
        }
        let key = open(
            HKEY_CLASSES_ROOT,
            &format!("Applications\\{exe_name}\\shell\\open\\command"),
        )?;
        query_string(&key, None)
    }

    fn app_label(exe: &str) -> String {
        let file_name = Path::new(exe)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(exe);
        if let Some(key) = open(HKEY_CLASSES_ROOT, &format!("Applications\\{file_name}")) {
            if let Some(name) = query_string(&key, Some("FriendlyAppName")) {
                if !name.trim().is_empty() {
                    return name.trim().to_string();
                }
            }
        }
        Path::new(exe)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(file_name)
            .to_string()
    }

    pub fn open_with_apps(path: &Path) -> Vec<(String, String)> {
        let extension = match path.extension().and_then(|e| e.to_str()) {
            Some(ext) if !ext.is_empty() => format!(".{}", ext.to_ascii_lowercase()),
            _ => return Vec::new(),
        };

        let mut commands: Vec<String> = Vec::new();
        let mut progids: Vec<String> = Vec::new();

        let file_exts = format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{extension}"
        );
        if let Some(list) = open(HKEY_CURRENT_USER, &format!("{file_exts}\\OpenWithList")) {
            for name in value_names(&list) {
                if name.eq_ignore_ascii_case("MRUList") || name.is_empty() {
                    continue;
                }
                if name.contains('.') {
                    if let Some(command) = exe_command(&name) {
                        commands.push(command);
                    }
                } else {
                    progids.push(name);
                }
            }
        }
        if let Some(list) = open(HKEY_CURRENT_USER, &format!("{file_exts}\\OpenWithProgids")) {
            progids.extend(value_names(&list));
        }
        if let Some(key) = open(HKEY_CLASSES_ROOT, &extension) {
            if let Some(default) = query_string(&key, None) {
                progids.push(default);
            }
        }
        if let Some(list) = open(HKEY_CLASSES_ROOT, &format!("{extension}\\OpenWithProgids")) {
            progids.extend(value_names(&list));
        }
        for progid in progids {
            if progid.is_empty() {
                continue;
            }
            if let Some(command) = command_of(&progid) {
                commands.push(command);
            }
        }

        let mut out: Vec<(String, String)> = Vec::new();
        let mut seen = HashSet::new();
        for command in commands {
            let Some(exe) = parse_exe(&command) else {
                continue;
            };
            if !Path::new(&exe).is_file() || !seen.insert(exe.to_lowercase()) {
                continue;
            }
            out.push((app_label(&exe), exe));
            if out.len() >= 8 {
                break;
            }
        }
        out
    }
}

#[cfg(windows)]
pub use imp::open_with_apps;

#[cfg(not(windows))]
pub fn open_with_apps(_path: &Path) -> Vec<(String, String)> {
    Vec::new()
}
