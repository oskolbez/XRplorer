//! Optional 7-Zip integration for archive formats the built-in ZIP code
//! cannot handle (7z, rar, tar, gz, xz, ...). The external `7z.exe` is used
//! when it can be found; everything degrades gracefully when it is missing.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Common installation locations plus `PATH`.
pub fn find_7zip() -> Option<PathBuf> {
    let candidates = [
        r"C:\Program Files\7-Zip\7z.exe",
        r"C:\Program Files (x86)\7-Zip\7z.exe",
        r"C:\Programs\Tools\7-Zip\7z.exe",
    ];
    for candidate in candidates {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        let path = dir.join("7z.exe");
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

#[cfg(windows)]
fn hide_console(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_console(_cmd: &mut Command) {}

/// Prefixes a bare `7z` argument with `./` when it starts with `-` or `/`:
/// 7z parses any dash-prefixed argv in any position as a switch, so an
/// archive entry or file literally named `-sdel`/`-oC:\...` must never be
/// passed through verbatim (argument injection).
fn safe_arg(value: &str) -> String {
    if value.starts_with('-') || value.starts_with('/') {
        format!("./{value}")
    } else {
        value.to_string()
    }
}

fn safe_path_arg(path: &Path) -> String {
    safe_arg(&path.to_string_lossy())
}

/// Runs a command with a wall-clock timeout (kill on expiry) and stdout
/// capped in memory. Returns `(success, stdout_text)`.
fn run_capped(
    cmd: &mut Command,
    timeout: std::time::Duration,
    max_out: usize,
) -> Result<(bool, String), String> {
    use std::io::Read;
    use std::process::Stdio;
    cmd.stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("7-Zip: {e}"))?;
    let mut stdout = child.stdout.take().expect("stdout was piped");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        {
            let mut limited = stdout.by_ref().take(max_out as u64 + 1);
            let _ = limited.read_to_end(&mut buf);
        }
        // Keep draining (discarding) past the cap: a child blocked on a
        // full pipe would otherwise hang until the overall timeout.
        let _ = stdout.read_to_end(&mut Vec::new());
        let _ = tx.send(buf);
    });
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() > timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "7-Zip: превышено время ожидания ({timeout:?})"
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(e) => return Err(format!("7-Zip: {e}")),
        }
    };
    let bytes = rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or_default();
    Ok((status.success(), String::from_utf8_lossy(&bytes).into_owned()))
}

fn status_error(success: bool, text: &str) -> Result<(), String> {
    if success {
        return Ok(());
    }
    let message: String = text.trim().chars().take(4096).collect();
    Err(if message.is_empty() {
        "7-Zip завершился с ошибкой".to_string()
    } else {
        message
    })
}

pub fn extract_args(
    archive: &Path,
    dest_dir: &Path,
    password: Option<&str>,
    names: Option<&[String]>,
) -> Vec<String> {
    let mut args = vec![
        "x".to_string(),
        "-y".to_string(),
        format!("-o{}", dest_dir.display()),
    ];
    if let Some(password) = password.filter(|p| !p.is_empty()) {
        args.push(format!("-p{password}"));
    }
    args.push(safe_path_arg(archive));
    if let Some(names) = names {
        for name in names {
            args.push(safe_arg(name));
        }
    }
    args
}

/// Moves a freshly extracted staging tree into `dest_dir`, merging
/// directories and never following reparse points: symlink/junction
/// entries are skipped (and reported), everything else is a regular
/// file/dir created by 7z inside the staging area.
fn move_staged_into(stage: &Path, dest: &Path, skipped: &mut Vec<String>) -> Result<(), String> {
    std::fs::create_dir_all(dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    for entry in std::fs::read_dir(stage).map_err(|e| format!("{}: {e}", stage.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let src = entry.path();
        let dst = dest.join(entry.file_name());
        let meta = std::fs::symlink_metadata(&src).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            skipped.push(src.to_string_lossy().into_owned());
            let _ = std::fs::remove_file(&src);
            continue;
        }
        if meta.is_dir() {
            move_staged_into(&src, &dst, skipped)?;
            let _ = std::fs::remove_dir(&src);
        } else {
            // Same-volume rename is the norm; replace any existing file.
            if std::fs::rename(&src, &dst).is_err() {
                let _ = std::fs::remove_file(&dst);
                std::fs::rename(&src, &dst)
                    .map_err(|e| format!("{}: {e}", dst.display()))?;
            }
        }
    }
    Ok(())
}

/// Extracts `archive` into a fresh staging directory (so entry paths are
/// never trusted to land directly in `dest_dir`), then merges regular
/// files/dirs into `dest_dir`, skipping any symlink/junction entries.
pub fn extract(
    archive: &Path,
    dest_dir: &Path,
    password: Option<&str>,
    names: Option<&[String]>,
) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let exe = find_7zip().ok_or("7-Zip не найден (7z.exe)")?;
    std::fs::create_dir_all(dest_dir).map_err(|e| format!("{}: {e}", dest_dir.display()))?;
    let parent = dest_dir
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let stage = parent.join(format!(
        ".rx-7z-stage-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&stage).map_err(|e| format!("{}: {e}", stage.display()))?;

    let result = (|| -> Result<Vec<String>, String> {
        let mut cmd = Command::new(&exe);
        cmd.args(extract_args(archive, &stage, password, names));
        hide_console(&mut cmd);
        let (success, text) =
            run_capped(&mut cmd, std::time::Duration::from_secs(3600), 1024 * 1024)?;
        status_error(success, &text)?;
        let mut skipped = Vec::new();
        move_staged_into(&stage, dest_dir, &mut skipped)?;
        Ok(skipped)
    })();
    let _ = std::fs::remove_dir_all(&stage);
    let skipped = result?;
    if skipped.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "Пропущены ссылки при распаковке: {}",
            skipped.join(", ")
        ))
    }
}

/// Builds the `7z a` argument list. When all sources share a parent folder the
/// command runs there with bare file names so the archive has no absolute
/// paths inside it.
pub fn create_args(
    sources: &[PathBuf],
    archive: &Path,
    password: Option<&str>,
    volume: Option<&str>,
) -> (Option<PathBuf>, Vec<String>) {
    let parent = sources
        .first()
        .and_then(|s| s.parent())
        .map(|p| p.to_path_buf());
    let shared = parent
        .as_ref()
        .filter(|p| sources.iter().all(|s| s.parent() == Some(p.as_path())));
    let mut args = vec![
        "a".to_string(),
        "-y".to_string(),
        safe_path_arg(archive),
    ];
    if let Some(volume) = volume.filter(|v| !v.is_empty()) {
        args.push(format!("-v{volume}"));
    }
    if let Some(password) = password.filter(|p| !p.is_empty()) {
        args.push(format!("-p{password}"));
    }
    match shared {
        Some(dir) => {
            for source in sources {
                if let Some(name) = source.file_name() {
                    args.push(safe_arg(&name.to_string_lossy()));
                }
            }
            (Some(dir.clone()), args)
        }
        None => {
            for source in sources {
                args.push(safe_path_arg(source));
            }
            (None, args)
        }
    }
}

/// Creates/updates `archive` from `sources` with `7z a -y`.
pub fn create(
    sources: &[PathBuf],
    archive: &Path,
    password: Option<&str>,
    volume: Option<&str>,
) -> Result<(), String> {
    let exe = find_7zip().ok_or("7-Zip не найден (7z.exe)")?;
    if sources.is_empty() {
        return Err("Нечего архивировать".to_string());
    }
    let (workdir, args) = create_args(sources, archive, password, volume);
    let mut cmd = Command::new(exe);
    cmd.args(&args);
    if let Some(dir) = workdir {
        cmd.current_dir(dir);
    }
    hide_console(&mut cmd);
    let (success, text) =
        run_capped(&mut cmd, std::time::Duration::from_secs(3600), 1024 * 1024)?;
    status_error(success, &text)?;
    Ok(())
}

/// Lists archive entries through `7z l -slt -ba` so non-ZIP archives can be
/// shown in the preview pane.
pub fn list(archive: &Path) -> Result<Vec<rx_preview::ZipItem>, String> {
    let exe = find_7zip().ok_or("7-Zip не найден (7z.exe)")?;
    let mut cmd = Command::new(exe);
    cmd.arg("l")
        .arg("-slt")
        .arg("-ba")
        .arg(safe_path_arg(archive));
    hide_console(&mut cmd);
    // Cap the captured listing: a crafted archive with millions of
    // entries must not blow up memory before the 5000-entry parse cap.
    let (success, text) = run_capped(
        &mut cmd,
        std::time::Duration::from_secs(120),
        32 * 1024 * 1024,
    )?;
    if !success {
        return Err(text.trim().to_string());
    }
    let text_owned = text;
    let text = text_owned.as_str();
    let archive_norm = archive.to_string_lossy().replace('\\', "/");
    let mut entries: Vec<rx_preview::ZipItem> = Vec::new();
    let mut current: Option<rx_preview::ZipItem> = None;
    let mut first_block = true;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("Path = ") {
            if let Some(item) = current.take() {
                entries.push(item);
            }
            // With some 7z versions the archive's own header block
            // (`Path = <archive path>`) precedes the entries: that is not
            // a contained file, so skip the first matching block.
            if first_block && value.replace('\\', "/") == archive_norm {
                first_block = false;
                continue;
            }
            first_block = false;
            current = Some(rx_preview::ZipItem {
                name: value.replace('\\', "/"),
                size: 0,
                compressed_size: 0,
                is_dir: false,
            });
        } else if let Some(value) = line.strip_prefix("Size = ") {
            if let Some(item) = current.as_mut() {
                item.size = value.trim().parse().unwrap_or(0);
            }
        } else if let Some(value) = line.strip_prefix("Packed Size = ") {
            if let Some(item) = current.as_mut() {
                item.compressed_size = value.trim().parse().unwrap_or(0);
            }
        } else if line.trim() == "Folder = +" {
            if let Some(item) = current.as_mut() {
                item.is_dir = true;
            }
        }
        if entries.len() >= 5000 {
            break;
        }
    }
    if let Some(item) = current.take() {
        entries.push(item);
    }
    Ok(entries)
}

/// Opens the archive in the 7-Zip File Manager GUI (7zFM.exe next to 7z.exe).
pub fn open_gui(archive: &Path) -> Result<(), String> {
    let exe = find_7zip().ok_or("7-Zip не найден (7z.exe)")?;
    let gui = exe.with_file_name("7zFM.exe");
    let program = if gui.is_file() { gui } else { exe };
    std::process::Command::new(program)
        .arg(safe_path_arg(archive))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("7-Zip: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_args() {
        let args = extract_args(Path::new(r"C:\a\b.7z"), Path::new(r"C:\out"), None, None);
        assert_eq!(args[0], "x");
        assert_eq!(args[1], "-y");
        assert_eq!(args[2], r"-oC:\out");
        assert_eq!(args[3], r"C:\a\b.7z");

        let with_password = extract_args(
            Path::new(r"C:\a\b.7z"),
            Path::new(r"C:\out"),
            Some("pw"),
            None,
        );
        assert_eq!(with_password[3], "-ppw");
        assert_eq!(with_password[4], r"C:\a\b.7z");

        let names = vec!["dir/file.txt".to_string()];
        let with_names = extract_args(
            Path::new(r"C:\a\b.7z"),
            Path::new(r"C:\out"),
            None,
            Some(&names),
        );
        assert_eq!(with_names.last().unwrap(), "dir/file.txt");

        // Dash-prefixed entry names must never reach 7z as switches.
        let evil = vec!["-oC:\\evil".to_string(), "-sdel".to_string()];
        let args = extract_args(
            Path::new(r"C:\a\b.7z"),
            Path::new(r"C:\out"),
            None,
            Some(&evil),
        );
        assert_eq!(args[args.len() - 2], r"./-oC:\evil");
        assert_eq!(args[args.len() - 1], "./-sdel");
    }

    #[test]
    fn test_create_args_shared_parent() {
        let sources = vec![
            PathBuf::from(r"C:\dir\one.txt"),
            PathBuf::from(r"C:\dir\two.txt"),
        ];
        let (workdir, args) = create_args(&sources, Path::new(r"C:\dir\pack.7z"), None, None);
        assert_eq!(workdir, Some(PathBuf::from(r"C:\dir")));
        assert_eq!(args[0], "a");
        assert_eq!(args[2], r"C:\dir\pack.7z");
        assert_eq!(&args[3..], &["one.txt".to_string(), "two.txt".to_string()]);

        // A password adds `-p<password>` and a volume size `-v<size>`.
        let (_, with_password) =
            create_args(&sources, Path::new(r"C:\dir\pack.7z"), Some("secret"), None);
        assert!(with_password.contains(&"-psecret".to_string()));
        let (_, with_volume) =
            create_args(&sources, Path::new(r"C:\dir\pack.7z"), None, Some("10m"));
        assert!(with_volume.contains(&"-v10m".to_string()));

        // Mixed parents fall back to absolute paths without a working dir.
        let mixed = vec![
            PathBuf::from(r"C:\x\one.txt"),
            PathBuf::from(r"D:\y\two.txt"),
        ];
        let (workdir, args) = create_args(&mixed, Path::new(r"C:\pack.7z"), None, None);
        assert_eq!(workdir, None);
        assert!(args.contains(&r"C:\x\one.txt".to_string()));
        assert!(args.contains(&r"D:\y\two.txt".to_string()));

        // A source file literally named "-sdel" must be passed as ./-sdel.
        let dash = vec![PathBuf::from(r"C:\dir\-sdel")];
        let (_, args) = create_args(&dash, Path::new(r"C:\dir\pack.7z"), None, None);
        assert!(args.contains(&"./-sdel".to_string()), "args: {args:?}");
        assert!(!args.contains(&"-sdel".to_string()));
    }
}
