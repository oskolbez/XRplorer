use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io::{Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;
use tiny_http::{Header, Method, Response, Server, StatusCode};

/// Paths issued via [`MediaServer::file_url`]. The token alone must not
/// become an arbitrary-file-read capability: only paths the app itself
/// handed out may be served, and the canonical path captured at issue
/// time is what gets served (a symlink swapped in afterwards at the
/// lexical path is never followed).
struct AllowedEntry {
    canon: PathBuf,
    last_used_ms: u64,
}

type AllowedPaths = Arc<Mutex<std::collections::HashMap<String, AllowedEntry>>>;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct MediaServer {
    pub addr: SocketAddr,
    pub token: String,
    allowed: AllowedPaths,
}

struct ConnGuard(Arc<std::sync::atomic::AtomicUsize>);
impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Purely lexical absolute form (`.`/`..` resolved without touching the
/// filesystem). This runs per thumbnail URL issued/served, so it must
/// not canonicalize: the issued string round-trips through the URL, so
/// both sides produce the same key without any syscall. (The serve path
/// still canonicalizes once before opening, for the swap check.)
fn absolute_lexical(path: &Path) -> PathBuf {
    let base = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut out = PathBuf::new();
    for component in base.components() {
        match component {
            std::path::Component::RootDir => out.push("\\"),
            std::path::Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn normalized_path_key(path: &Path) -> String {
    let abs = absolute_lexical(path);
    let mut s = abs.to_string_lossy().replace('/', "\\");
    // Strip verbatim prefixes so canonicalized and lexical forms match:
    // \\?\UNC\server\share -> \\server\share; \\?\C:\x -> C:\x.
    if let Some(rest) = s.strip_prefix("\\\\?\\UNC\\") {
        s = format!("\\\\{rest}");
    } else if let Some(rest) = s.strip_prefix("\\\\?\\") {
        s = rest.to_string();
    }
    s.to_lowercase()
}

impl MediaServer {
    pub fn start(token: String) -> Result<Self, String> {
        let server = Server::http("127.0.0.1:0").map_err(|e| e.to_string())?;
        let addr = server
            .server_addr()
            .to_ip()
            .ok_or_else(|| "Failed to get server IP".to_string())?;
        let token_arc = Arc::new(token.clone());
        let allowed: AllowedPaths = Arc::new(Mutex::new(std::collections::HashMap::new()));
        let server_arc = Arc::new(server);
        let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        const MAX_CONNECTIONS: usize = 16;
        let self_allowed = Arc::clone(&allowed);

        std::thread::spawn(move || {
            for request in server_arc.incoming_requests() {
                if active.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    >= MAX_CONNECTIONS
                {
                    active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    let _ = request.respond(Response::empty(503));
                    continue;
                }
                let guard = ConnGuard(Arc::clone(&active));
                let tok = Arc::clone(&token_arc);
                let allowed = Arc::clone(&allowed);
                // Builder::spawn: a thread-creation failure must not kill
                // the accept loop.
                let _ = std::thread::Builder::new().spawn(move || {
                    let _guard = guard;
                    handle_request(request, &tok, &allowed);
                });
            }
        });

        Ok(Self {
            addr,
            token,
            allowed: self_allowed,
        })
    }

    pub fn set_active_remux(&self, path: Option<&Path>) {
        set_active_remux(path);
    }

    pub fn file_url(&self, path: &str) -> String {
        {
            let mut map = self.allowed.lock().unwrap_or_else(|e| e.into_inner());
            let key = normalized_path_key(Path::new(path));
            if !map.contains_key(&key) {
                if map.len() > 65_536 {
                    // Evict the least-recently-used chunk instead of
                    // clearing everything (which would invalidate all
                    // live preview/thumb URLs).
                    let mut entries: Vec<(String, u64)> = map
                        .iter()
                        .map(|(k, v)| (k.clone(), v.last_used_ms))
                        .collect();
                    entries.sort_by_key(|(_, t)| *t);
                    for (k, _) in entries.into_iter().take(8192) {
                        map.remove(&k);
                    }
                }
                // Canonicalize ONCE per unique issued path (not per
                // request): the serve path opens exactly this target.
                let canon = std::fs::canonicalize(path)
                    .unwrap_or_else(|_| absolute_lexical(Path::new(path)));
                map.insert(
                    key,
                    AllowedEntry {
                        canon,
                        last_used_ms: now_ms(),
                    },
                );
            }
        }
        let encoded = percent_encode(path);
        format!(
            "http://127.0.0.1:{}/file?token={}&path={}",
            self.addr.port(),
            percent_encode(&self.token),
            encoded
        )
    }
}

/// CORS header echoed only for the app's own WebView origins; other
/// origins get no `Access-Control-Allow-Origin` (no wildcard).
fn cors_header(request: &tiny_http::Request) -> Option<Header> {
    let origin = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Origin"))
        .map(|h| h.value.as_str().to_string())?;
    let host = origin
        .split("://")
        .nth(1)
        .unwrap_or("")
        .split(['/', ':'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(host.as_str(), "rx.localhost" | "tauri.localhost" | "localhost" | "127.0.0.1") {
        Header::from_bytes(&b"Access-Control-Allow-Origin"[..], origin.as_bytes()).ok()
    } else {
        None
    }
}

fn handle_request(
    request: tiny_http::Request,
    expected_token: &str,
    allowed: &AllowedPaths,
) {
    if *request.method() == Method::Options {
        let mut headers = vec![Header::from_bytes(
            &b"Access-Control-Allow-Methods"[..],
            &b"GET, HEAD"[..],
        )
        .unwrap()];
        if let Some(h) = cors_header(&request) {
            headers.push(h);
        }
        let _ = request.respond(Response::new(
            StatusCode(204),
            headers,
            std::io::empty(),
            Some(0),
            None,
        ));
        return;
    }
    if *request.method() != Method::Get && *request.method() != Method::Head {
        let _ = request.respond(Response::empty(405));
        return;
    }

    let url = request.url().to_string();
    let Some(query) = url.split('?').nth(1) else {
        let _ = request.respond(Response::empty(400));
        return;
    };

    let mut token_val = None;
    let mut path_val = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            match k {
                "token" => token_val = Some(percent_decode(v)),
                "path" => path_val = Some(percent_decode(v)),
                _ => {}
            }
        }
    }

    if token_val.as_deref() != Some(expected_token) {
        let _ = request.respond(Response::empty(403));
        return;
    }
    let cors = cors_header(&request);

    let Some(path_str) = path_val else {
        let _ = request.respond(Response::empty(400));
        return;
    };

    // Path binding: only paths previously issued via file_url may be read,
    // even with a valid token. Serve the canonical path captured at issue
    // time so a symlink swapped in afterwards is never followed.
    let original = {
        let mut map = allowed.lock().unwrap_or_else(|e| e.into_inner());
        let key = normalized_path_key(Path::new(&path_str));
        match map.get_mut(&key) {
            Some(entry) => {
                entry.last_used_ms = now_ms();
                entry.canon.clone()
            }
            None => {
                let _ = request.respond(Response::empty(403));
                return;
            }
        }
    };
    let serve_path = if needs_ffmpeg_remux(&original) {
        ensure_remuxed(&original).unwrap_or(original)
    } else {
        original
    };
    let path = serve_path.as_path();

    let Ok(mut file) = File::open(path) else {
        let _ = request.respond(Response::empty(404));
        return;
    };
    let Ok(meta) = file.metadata() else {
        let _ = request.respond(Response::empty(404));
        return;
    };
    let total_len = meta.len();
    let mime = guess_mime(path);
    let is_head = *request.method() == Method::Head;

    // Multi-range requests are ignored (full 200 body) rather than
    // rejected with 416, per RFC 9110: servers MAY ignore Range.
    let range_header = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.as_str().to_string())
        .filter(|v| !v.contains(','));

    if let Some(range_str) = range_header {
        match parse_range(&range_str, total_len) {
            Some((start, end)) => {
                let chunk_len = end - start + 1;
                if file.seek(SeekFrom::Start(start)).is_err() {
                    let _ = request.respond(Response::empty(500));
                    return;
                }
                let mut headers = vec![
                    Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()).unwrap(),
                    Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap(),
                    Header::from_bytes(
                        &b"Content-Range"[..],
                        format!("bytes {start}-{end}/{total_len}").as_bytes(),
                    )
                    .unwrap(),
                ];
                if let Some(h) = cors {
                    headers.push(h);
                }
                if is_head {
                    // HEAD must advertise the would-be GET length.
                    headers.push(
                        Header::from_bytes(
                            &b"Content-Length"[..],
                            chunk_len.to_string().as_bytes(),
                        )
                        .unwrap(),
                    );
                }
                let resp: Response<Box<dyn Read + Send>> = if is_head {
                    Response::new(
                        StatusCode(206),
                        headers,
                        Box::new(std::io::empty()),
                        Some(chunk_len as usize),
                        None,
                    )
                } else {
                    let limited = file.take(chunk_len);
                    Response::new(
                        StatusCode(206),
                        headers,
                        Box::new(limited),
                        Some(chunk_len as usize),
                        None,
                    )
                };
                let _ = request.respond(resp);
                return;
            }
            None => {
                let headers = vec![Header::from_bytes(
                    &b"Content-Range"[..],
                    format!("bytes */{total_len}").as_bytes(),
                )
                .unwrap()];
                let _ = request.respond(Response::new(
                    StatusCode(416),
                    headers,
                    std::io::empty(),
                    Some(0),
                    None,
                ));
                return;
            }
        }
    }

    let mut headers = vec![
        Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()).unwrap(),
        Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap(),
    ];
    if let Some(h) = cors {
        headers.push(h);
    }
    if is_head {
        headers.push(
            Header::from_bytes(
                &b"Content-Length"[..],
                total_len.to_string().as_bytes(),
            )
            .unwrap(),
        );
    }
    let resp: Response<Box<dyn Read + Send>> = if is_head {
        Response::new(
            StatusCode(200),
            headers,
            Box::new(std::io::empty()),
            Some(total_len as usize),
            None,
        )
    } else {
        Response::new(
            StatusCode(200),
            headers,
            Box::new(file),
            Some(total_len as usize),
            None,
        )
    };
    let _ = request.respond(resp);
}

fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.strip_prefix("bytes=")?;
    let (s, e) = spec.split_once('-')?;
    let start: u64 = if s.is_empty() {
        let suffix: u64 = e.parse().ok()?;
        total.saturating_sub(suffix)
    } else {
        s.parse().ok()?
    };
    let end: u64 = if e.is_empty() || s.is_empty() {
        total - 1
    } else {
        e.parse::<u64>().ok()?.min(total - 1)
    };
    if start <= end && start < total {
        Some((start, end))
    } else {
        None
    }
}

fn guess_mime(path: &Path) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4".to_string(),
        "webm" => "video/webm".to_string(),
        "mkv" => "video/x-matroska".to_string(),
        "mov" => "video/quicktime".to_string(),
        "avi" => "video/x-msvideo".to_string(),
        "gif" => "image/gif".to_string(),
        "webp" => "image/webp".to_string(),
        "png" => "image/png".to_string(),
        "jpg" | "jpeg" | "jfif" => "image/jpeg".to_string(),
        _ => mime_guess::from_path(path)
            .first_or_octet_stream()
            .to_string(),
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let mut bytes = Vec::with_capacity(input.len());
    let raw = input.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            if let Ok(hex) = std::str::from_utf8(&raw[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    bytes.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if raw[i] == b'+' {
            bytes.push(b' ');
            i += 1;
            continue;
        }
        bytes.push(raw[i]);
        i += 1;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn needs_ffmpeg_remux(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "ts" | "mts" | "m2ts" | "avi" | "wmv" | "flv" | "mkv"
    )
}

enum ActiveRemux {
    Unrestricted,
    Cancelled,
    Path(String),
}

fn remux_gen_counter() -> &'static AtomicU64 {
    static GEN: OnceLock<AtomicU64> = OnceLock::new();
    GEN.get_or_init(|| AtomicU64::new(0))
}

fn remux_gen() -> u64 {
    remux_gen_counter().load(Ordering::SeqCst)
}

fn active_remux_state() -> &'static Mutex<ActiveRemux> {
    static STATE: OnceLock<Mutex<ActiveRemux>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(ActiveRemux::Unrestricted))
}

/// Sets the file currently allowed to run an ffmpeg remux/re-encode.
/// Switching to another path (or `None`) cancels any in-flight ffmpeg
/// process so stale previews do not waste CPU or block the remux queue.
pub fn set_active_remux(path: Option<&Path>) {
    let next = match path {
        Some(p) => ActiveRemux::Path(normalized_path_key(p)),
        None => ActiveRemux::Cancelled,
    };
    let mut guard = active_remux_state().lock().unwrap_or_else(|e| e.into_inner());
    let changed = match (&*guard, &next) {
        (ActiveRemux::Path(a), ActiveRemux::Path(b)) => a != b,
        (ActiveRemux::Cancelled, ActiveRemux::Cancelled) => false,
        _ => true,
    };
    if changed {
        *guard = next;
        remux_gen_counter().fetch_add(1, Ordering::SeqCst);
    }
}

fn is_remux_allowed(key: &str) -> bool {
    let guard = active_remux_state().lock().unwrap_or_else(|e| e.into_inner());
    match &*guard {
        ActiveRemux::Unrestricted => true,
        ActiveRemux::Cancelled => false,
        ActiveRemux::Path(active) => active == key,
    }
}

/// Remuxes containers WebView2 cannot seek in (mkv/avi/ts/...) into a cached
/// MP4 next to the temp dir, so the HTTP range server can serve it with
/// instant scrubbing. Returns `None` when ffmpeg is unavailable, fails, or
/// is cancelled because the user moved on to another preview.
fn ensure_remuxed(path: &Path) -> Option<PathBuf> {
    let out = remux_cache_path(path)?;
    if is_valid_mp4(&out) {
        return Some(out);
    }
    let key = normalized_path_key(path);
    if !is_remux_allowed(&key) {
        return None;
    }

    // Serialize remuxes: they are rare, and this prevents two requests for the
    // same video from running ffmpeg concurrently.
    let _guard = remux_guard().lock().unwrap_or_else(|e| e.into_inner());
    if is_valid_mp4(&out) {
        return Some(out);
    }
    if !is_remux_allowed(&key) {
        return None;
    }
    let gen = remux_gen();
    remux_to_mp4(path, &out, gen)
}

fn remux_guard() -> &'static Mutex<()> {
    static GUARD: OnceLock<Mutex<()>> = OnceLock::new();
    GUARD.get_or_init(|| Mutex::new(()))
}

fn remux_cache_path(path: &Path) -> Option<PathBuf> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.to_string_lossy().to_lowercase().hash(&mut hasher);
    mtime.hash(&mut hasher);
    meta.len().hash(&mut hasher);
    let dir = std::env::temp_dir().join("XRplorer").join("remux");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join(format!("{:016x}.mp4", hasher.finish())))
}

fn is_valid_mp4(path: &Path) -> bool {
    // Structural check, not just size: a torn cross-process write that
    // leaves >1 KiB of garbage must not be cached forever as a "valid"
    // remux. A real MP4 starts with a box header whose type is `ftyp`.
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    if meta.len() <= 1024 {
        return false;
    }
    let mut head = [0u8; 8];
    use std::io::Read as _;
    file.read_exact(&mut head).is_ok() && &head[4..8] == b"ftyp"
}

fn remux_to_mp4(src: &Path, out: &Path, gen: u64) -> Option<PathBuf> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    // Per-process unique temp name: two app instances must not race on
    // the same deterministic `.part.mp4` file.
    let stem = out
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "remux".to_string());
    let tmp = out.with_file_name(format!(
        "{stem}.part{}-{}.mp4",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_file(&tmp);

    // Fast path: stream copy (works for the vast majority of mkv/ts files).
    if run_ffmpeg(src, &tmp, false, gen) && is_valid_mp4(&tmp) {
        return finalize_remux(&tmp, out);
    }
    let _ = std::fs::remove_file(&tmp);

    // Do not start the slow re-encode if the user already switched away.
    if gen != remux_gen() {
        return None;
    }

    // Slow path: re-encode codecs WebView2 cannot decode (e.g. old AVI/WMV files).
    if run_ffmpeg(src, &tmp, true, gen) && is_valid_mp4(&tmp) {
        return finalize_remux(&tmp, out);
    }
    let _ = std::fs::remove_file(&tmp);
    None
}

fn finalize_remux(tmp: &Path, out: &Path) -> Option<PathBuf> {
    std::fs::rename(tmp, out).ok()?;
    sweep_remux_cache(out);
    Some(out.to_path_buf())
}

/// Bounds the remux cache (unbounded growth as source files change) and
/// drops stale `.part` files from crashed/killed runs. The just-created
/// file is always kept.
fn sweep_remux_cache(keep: &Path) {
    let Some(dir) = keep.parent() else {
        return;
    };
    const MAX_CACHE: u64 = 2 * 1024 * 1024 * 1024;
    const TARGET: u64 = MAX_CACHE * 4 / 5;
    let now = std::time::SystemTime::now();
    let mut entries: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let modified = meta.modified().unwrap_or(now);
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.contains(".part") {
            // Stale partial from a killed run (older than a day).
            if now.duration_since(modified).map(|d| d.as_secs()).unwrap_or(0) > 86_400 {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }
        if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("mp4")) {
            entries.push((path, meta.len(), modified));
        }
    }
    let mut total: u64 = entries.iter().map(|e| e.1).sum();
    if total <= MAX_CACHE {
        return;
    }
    entries.sort_by_key(|e| e.2);
    for (path, size, _) in entries {
        if total <= TARGET {
            break;
        }
        if path == keep {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

/// ffmpeg lookup: a copy shipped next to the executable (the installer
/// can download one there) wins over PATH, so a portable install works
/// without touching the system PATH.
fn resolve_ffmpeg() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for cand in [dir.join("ffmpeg.exe"), dir.join("tools").join("ffmpeg.exe")] {
                if cand.is_file() {
                    return cand;
                }
            }
        }
    }
    PathBuf::from("ffmpeg")
}

fn run_ffmpeg(src: &Path, dst: &Path, reencode: bool, gen: u64) -> bool {
    use std::process::{Command, Stdio};
    if gen != remux_gen() {
        return false;
    }
    let mut cmd = Command::new(resolve_ffmpeg());
    cmd.args(["-v", "error", "-y", "-i"]).arg(src);
    if reencode {
        cmd.args([
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-sn",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "26",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
        ]);
    } else {
        cmd.args(["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-c", "copy"]);
    }
    cmd.args(["-movflags", "+faststart", "-f", "mp4"])
        .arg(dst)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    // Bounded wait: a hung ffmpeg (while holding the global remux mutex)
    // must not block every other preview forever.
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return false,
    };
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if gen != remux_gen() || started.elapsed() > std::time::Duration::from_secs(600) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => return false,
        }
    }
}
