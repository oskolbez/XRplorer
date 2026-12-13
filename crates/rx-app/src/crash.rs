//! Crash reporting: a panic hook writes a report next to the session file so
//! a crash can be diagnosed later, and tells the user where it went.

use std::path::{Path, PathBuf};

/// Writes `payload` into a timestamped crash log inside `dir`. The file
/// name includes sub-second time, pid and a sequence counter so panics in
/// the same second cannot overwrite each other's reports.
pub fn write_crash_log(dir: &Path, payload: &str) -> Option<PathBuf> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    std::fs::create_dir_all(dir).ok()?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!(
        "crash-{stamp}-{}-{seq}.log",
        std::process::id()
    ));
    std::fs::write(&path, payload).ok()?;
    Some(path)
}

fn report_payload(info: &std::panic::PanicHookInfo<'_>) -> String {
    let location = info
        .location()
        .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
        .unwrap_or_else(|| "unknown".to_string());
    let message = if let Some(text) = info.payload().downcast_ref::<&str>() {
        (*text).to_string()
    } else if let Some(text) = info.payload().downcast_ref::<String>() {
        text.clone()
    } else {
        "non-string panic payload".to_string()
    };
    format!(
        "XRplorer crash report\nversion: {}\nmessage: {message}\nlocation: {location}\nthread: {}\n",
        env!("CARGO_PKG_VERSION"),
        std::thread::current().name().unwrap_or("<unnamed>")
    )
}

/// Installs the global panic hook, storing reports in `crash_dir`.
pub fn install(crash_dir: PathBuf, show_dialog: bool) {
    std::panic::set_hook(Box::new(move |info| {
        let payload = report_payload(info);
        eprintln!("{payload}");
        let path = write_crash_log(&crash_dir, &payload);
        if !show_dialog {
            return;
        }
        // Only the main (UI) thread may show the blocking dialog: on a
        // background thread it can hide behind a tray-hidden window and
        // freeze that subsystem (e.g. the file queue) indefinitely.
        // Background panics are logged above and unwind normally.
        if std::thread::current().name() != Some("main") {
            return;
        }
        #[cfg(windows)]
        unsafe {
            use windows::core::PCWSTR;
            use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
            let where_text = match &path {
                Some(p) => format!("\n\nОтчёт сохранён:\n{}", p.display()),
                None => String::new(),
            };
            let text: Vec<u16> = format!(
                "XRplorer столкнулся с ошибкой.{where_text}"
            )
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
            let title: Vec<u16> = "XRplorer"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            MessageBoxW(
                None,
                PCWSTR(text.as_ptr()),
                PCWSTR(title.as_ptr()),
                MB_OK | MB_ICONERROR,
            );
        }
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_write_crash_log() {
        let dir = std::env::temp_dir().join(format!(
            "rx_crash_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = write_crash_log(&dir, "panic: boom\n").unwrap();
        assert!(path.exists());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "panic: boom\n");
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("crash-"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn test_panic_hook_writes_report() {
        let dir = std::env::temp_dir().join(format!(
            "rx_crash_hook_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        install(dir.clone(), false);
        let result = std::panic::catch_unwind(|| panic!("boom for crash test"));
        assert!(result.is_err());
        let report = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .find(|entry| entry.file_name().to_string_lossy().starts_with("crash-"))
            .expect("crash report file");
        let text = std::fs::read_to_string(report.path()).unwrap();
        assert!(text.contains("boom for crash test"), "{text}");
        assert!(text.contains("location:"), "{text}");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
