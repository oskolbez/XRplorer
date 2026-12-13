//! Windows shell integration toggles: the "Open in XRplorer" folder
//! context menu entry under HKCU (no elevation required).

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
#[cfg(windows)]
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
    HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_WRITE,
    REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE,
};

#[cfg(windows)]
fn to_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn open_key(
    root: HKEY,
    subkey: &str,
    access: windows::Win32::System::Registry::REG_SAM_FLAGS,
) -> Option<HKEY> {
    let wide = to_wide(subkey);
    let mut key = HKEY::default();
    let status = unsafe { RegOpenKeyExW(root, PCWSTR(wide.as_ptr()), 0, access, &mut key) };
    (status == ERROR_SUCCESS).then_some(key)
}

#[cfg(windows)]
fn set_string(root: HKEY, subkey: &str, value_name: Option<&str>, data: &str) -> Result<(), String> {
    let subkey_w = to_wide(subkey);
    let mut key = HKEY::default();
    let status = unsafe {
        RegCreateKeyExW(
            root,
            PCWSTR(subkey_w.as_ptr()),
            0,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut key,
            None,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!("{subkey}: {status:?}"));
    }
    let name_w = value_name.map(to_wide);
    let data_w = to_wide(data);
    let bytes = unsafe {
        std::slice::from_raw_parts(data_w.as_ptr() as *const u8, std::mem::size_of_val(&data_w[..]))
    };
    let status = unsafe {
        RegSetValueExW(
            key,
            name_w
                .as_ref()
                .map(|n| PCWSTR(n.as_ptr()))
                .unwrap_or(PCWSTR::null()),
            0,
            REG_SZ,
            Some(bytes),
        )
    };
    let _ = unsafe { RegCloseKey(key) };
    if status != ERROR_SUCCESS {
        return Err(format!("{subkey}: {status:?}"));
    }
    Ok(())
}

#[cfg(windows)]
fn delete_tree(root: HKEY, subkey: &str) -> Result<(), String> {
    let wide = to_wide(subkey);
    let status = unsafe { RegDeleteTreeW(root, PCWSTR(wide.as_ptr())) };
    if status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND {
        Ok(())
    } else {
        Err(format!("{subkey}: {status:?}"))
    }
}

#[cfg(windows)]
fn get_string(root: HKEY, subkey: &str, value_name: Option<&str>) -> Option<String> {
    let key = open_key(root, subkey, KEY_QUERY_VALUE)?;
    let name_w = value_name.map(to_wide);
    let name_ptr = name_w
        .as_ref()
        .map(|n| PCWSTR(n.as_ptr()))
        .unwrap_or(PCWSTR::null());
    let mut kind = REG_VALUE_TYPE::default();
    let mut size = 0u32;
    let status = unsafe { RegQueryValueExW(key, name_ptr, None, Some(&mut kind), None, Some(&mut size)) };
    if status != ERROR_SUCCESS || size == 0 {
        let _ = unsafe { RegCloseKey(key) };
        return None;
    }
    let mut buf = vec![0u8; size as usize];
    let status = unsafe {
        RegQueryValueExW(
            key,
            name_ptr,
            None,
            Some(&mut kind),
            Some(buf.as_mut_ptr()),
            Some(&mut size),
        )
    };
    let _ = unsafe { RegCloseKey(key) };
    if status != ERROR_SUCCESS {
        return None;
    }
    let units: Vec<u16> = buf
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes(*c))
        .collect();
    Some(
        String::from_utf16_lossy(&units)
            .trim_end_matches('\0')
            .to_string(),
    )
}

/// The two shell verbs: folder itself ("%1") and folder background ("%V").
#[cfg(windows)]
const CONTEXT_KEYS: [(&str, &str); 2] = [
    (r"Directory\shell\XRplorer", "%1"),
    (r"Directory\Background\shell\XRplorer", "%V"),
];

/// Pre-rebrand verb names, deleted whenever the toggle is applied so an
/// old "Открыть в RustExplorer" entry cannot linger next to the new one.
#[cfg(windows)]
const LEGACY_CONTEXT_KEYS: [&str; 2] = [
    r"Directory\shell\RustExplorer",
    r"Directory\Background\shell\RustExplorer",
];

#[cfg(windows)]
fn apply_folder_context_menu_under(base: &str, enabled: bool) -> Result<(), String> {
    let mut written: Vec<String> = Vec::new();
    let result = (|| {
        for (key, arg) in CONTEXT_KEYS {
            let full = format!("{base}\\{key}");
            if enabled {
                let exe = std::env::current_exe()
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .into_owned();
                written.push(full.clone());
                set_string(HKEY_CURRENT_USER, &full, None, "Открыть в XRplorer")?;
                set_string(HKEY_CURRENT_USER, &full, Some("Icon"), &exe)?;
                set_string(
                    HKEY_CURRENT_USER,
                    &format!("{full}\\command"),
                    None,
                    // Quote the argument too: folder paths contain spaces.
                    &format!("\"{exe}\" \"{arg}\""),
                )?;
            } else {
                delete_tree(HKEY_CURRENT_USER, &full)?;
            }
        }
        for legacy in LEGACY_CONTEXT_KEYS {
            let _ = delete_tree(HKEY_CURRENT_USER, &format!("{base}\\{legacy}"));
        }
        Ok(())
    })();
    if result.is_err() {
        // Roll back a half-installed menu (first verb written, second
        // failed) so the toggle never reports a phantom state.
        for full in &written {
            let _ = delete_tree(HKEY_CURRENT_USER, full);
        }
    }
    result
}

#[cfg(windows)]
fn context_menu_enabled_under(base: &str) -> bool {
    CONTEXT_KEYS.iter().all(|(key, _)| {
        get_string(HKEY_CURRENT_USER, &format!("{base}\\{key}\\command"), None).is_some()
    })
}

pub fn set_folder_context_menu(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        apply_folder_context_menu_under(r"Software\Classes", enabled)
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("not supported".into())
    }
}

#[cfg(windows)]
const DEFAULT_MANAGER_KEYS: [&str; 3] = ["Directory", "Drive", "Folder"];

#[cfg(windows)]
fn refuse_foreign_default(root: HKEY, cmd_key: &str, enabled: bool) -> Result<(), String> {
    if enabled {
        if let Some(cur) = get_string(root, cmd_key, None) {
            if !cur.is_empty() && !cur.to_lowercase().contains("rx-app.exe") {
                return Err(format!(
                    "Проводник уже открывает папки через другой обработчик: {cur}"
                ));
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
pub fn set_default_file_manager(enabled: bool) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned();
    for key in DEFAULT_MANAGER_KEYS {
        let open_key = format!(r"Software\Classes\{key}\shell\open");
        let cmd_key = format!(r"{open_key}\command");
        if enabled {
            refuse_foreign_default(HKEY_CURRENT_USER, &cmd_key, true)?;
            set_string(
                HKEY_CURRENT_USER,
                &open_key,
                None,
                "Открыть в XRplorer",
            )?;
            set_string(
                HKEY_CURRENT_USER,
                &cmd_key,
                None,
                &format!("\"{exe}\" \"%1\""),
            )?;
        } else if let Some(cur) = get_string(HKEY_CURRENT_USER, &cmd_key, None) {
            if cur.to_lowercase().contains("rx-app.exe") {
                let _ = delete_tree(HKEY_CURRENT_USER, &cmd_key);
                if get_string(HKEY_CURRENT_USER, &open_key, None)
                    .map(|v| v.contains("XRplorer") || v.contains("RustExplorer"))
                    .unwrap_or(false)
                {
                    let _ = delete_tree(HKEY_CURRENT_USER, &open_key);
                }
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
pub fn default_file_manager_enabled() -> bool {
    get_string(
        HKEY_CURRENT_USER,
        r"Software\Classes\Directory\shell\open\command",
        None,
    )
    .map(|v| v.to_lowercase().contains("rx-app.exe"))
    .unwrap_or(false)
}

#[cfg(windows)]
pub fn set_default_file_manager_machine(enabled: bool) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned();
    for key in DEFAULT_MANAGER_KEYS {
        let open_key = format!(r"Software\Classes\{key}\shell\open");
        let cmd_key = format!(r"{open_key}\command");
        if enabled {
            refuse_foreign_default(HKEY_LOCAL_MACHINE, &cmd_key, true)?;
            set_string(
                HKEY_LOCAL_MACHINE,
                &open_key,
                None,
                "Открыть в XRplorer",
            )?;
            set_string(
                HKEY_LOCAL_MACHINE,
                &cmd_key,
                None,
                &format!("\"{exe}\" \"%1\""),
            )?;
        } else if let Some(cur) = get_string(HKEY_LOCAL_MACHINE, &cmd_key, None) {
            if cur.to_lowercase().contains("rx-app.exe") {
                let _ = delete_tree(HKEY_LOCAL_MACHINE, &cmd_key);
                if get_string(HKEY_LOCAL_MACHINE, &open_key, None)
                    .map(|v| v.contains("XRplorer") || v.contains("RustExplorer"))
                    .unwrap_or(false)
                {
                    let _ = delete_tree(HKEY_LOCAL_MACHINE, &open_key);
                }
            }
        }
    }
    if enabled {
        // HKCU wins over HKLM in the merged HKCR view: drop our per-user
        // verb so the machine-wide registration actually takes effect.
        for key in DEFAULT_MANAGER_KEYS {
            let open_key = format!(r"Software\Classes\{key}\shell\open");
            let cmd_key = format!(r"{open_key}\command");
            if let Some(cur) = get_string(HKEY_CURRENT_USER, &cmd_key, None) {
                if cur.to_lowercase().contains("rx-app.exe") {
                    let _ = delete_tree(HKEY_CURRENT_USER, &cmd_key);
                    let _ = delete_tree(HKEY_CURRENT_USER, &open_key);
                }
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
pub fn default_file_manager_enabled_machine() -> bool {
    get_string(
        HKEY_LOCAL_MACHINE,
        r"Software\Classes\Directory\shell\open\command",
        None,
    )
    .map(|v| v.to_lowercase().contains("rx-app.exe"))
    .unwrap_or(false)
}

#[cfg(windows)]
pub fn spawn_elevated_register(enabled: bool) -> Result<(), String> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
    let exe = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned();
    let arg = if enabled {
        "--rx-register-default-manager"
    } else {
        "--rx-unregister-default-manager"
    };
    let wide = |text: &str| -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    };
    let op = wide("runas");
    let file = wide(&exe);
    let params = wide(arg);
    let result = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(op.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR(params.as_ptr()),
            PCWSTR::null(),
            SW_HIDE,
        )
    };
    if result.0 as isize <= 32 {
        Err(format!(
            "Не удалось запустить регистрацию с правами администратора (код {})",
            result.0 as isize
        ))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
pub fn set_default_file_manager(_enabled: bool) -> Result<(), String> {
    Err("not supported".into())
}

#[cfg(not(windows))]
pub fn set_default_file_manager_machine(_enabled: bool) -> Result<(), String> {
    Err("not supported".into())
}

#[cfg(not(windows))]
pub fn default_file_manager_enabled_machine() -> bool {
    false
}

#[cfg(not(windows))]
pub fn spawn_elevated_register(_enabled: bool) -> Result<(), String> {
    Err("not supported".into())
}

#[cfg(not(windows))]
pub fn default_file_manager_enabled() -> bool {
    false
}

pub fn folder_context_menu_enabled() -> bool {
    #[cfg(windows)]
    {
        context_menu_enabled_under(r"Software\Classes")
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn test_registry_string_roundtrip() {
        let key = r"Software\XRplorer\Tests\reg";
        let _ = delete_tree(HKEY_CURRENT_USER, key);
        set_string(HKEY_CURRENT_USER, key, None, "значение").unwrap();
        set_string(HKEY_CURRENT_USER, key, Some("Name"), "x").unwrap();
        assert_eq!(
            get_string(HKEY_CURRENT_USER, key, None).as_deref(),
            Some("значение")
        );
        assert_eq!(get_string(HKEY_CURRENT_USER, key, Some("Name")).as_deref(), Some("x"));
        delete_tree(HKEY_CURRENT_USER, key).unwrap();
        assert_eq!(get_string(HKEY_CURRENT_USER, key, None), None);
        // Deleting twice is fine.
        delete_tree(HKEY_CURRENT_USER, key).unwrap();
    }

    #[test]
    fn test_context_menu_toggle_in_test_hive() {
        let base = r"Software\XRplorer\Tests\Classes";
        let _ = delete_tree(HKEY_CURRENT_USER, base);
        assert!(!context_menu_enabled_under(base));
        apply_folder_context_menu_under(base, true).unwrap();
        assert!(context_menu_enabled_under(base));
        let cmd = get_string(
            HKEY_CURRENT_USER,
            &format!(r"{base}\Directory\shell\XRplorer\command"),
            None,
        )
        .unwrap();
        assert!(cmd.ends_with(" \"%1\""), "command: {cmd}");
        apply_folder_context_menu_under(base, false).unwrap();
        assert!(!context_menu_enabled_under(base));
    }
}
