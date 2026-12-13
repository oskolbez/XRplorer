use rx_core::{
    batch_rename, copy_items, copy_items_with, create_dir, create_file, delete_to_trash,
    filter_entries, list_directory, list_drives, move_items, move_items_with, rename_item,
    search_file_contents, sort_entries, unique_dest_path, ConflictAction, ContentSearchOptions,
    SortField, SortOrder, TagStore, UndoAction, UndoStack,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSnapshot {
    pub active_pane: String,
    pub left_path: String,
    pub right_path: String,
    pub left_tabs: Vec<String>,
    pub right_tabs: Vec<String>,
    pub selected_paths: Vec<String>,
    pub filter_query: String,
}

/// Decrements the active-connection counter when a handler thread ends.
struct ActiveGuard(Arc<std::sync::atomic::AtomicUsize>);

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

pub fn start_agent_bridge<F>(
    snapshot: Arc<Mutex<UiSnapshot>>,
    undo: Arc<Mutex<UndoStack>>,
    tags: Arc<Mutex<TagStore>>,
    tags_path: PathBuf,
    on_ui_event: F,
) -> Option<u16>
where
    F: Fn(&str, Value) + Send + Sync + 'static,
{
    // Hand-rolled TcpListener transport (instead of tiny_http) so every
    // socket gets read/write timeouts BEFORE any parsing: with tiny_http,
    // header parsing happens on library threads before a Request is
    // yielded, so stalled/half-sent connections spawned unbounded
    // threads that no application-level counter could bound.
    let listener = match TcpListener::bind("127.0.0.1:47321") {
        Ok(l) => l,
        Err(e) => {
            eprintln!("agent bridge: failed to bind 127.0.0.1:47321: {e}");
            return None;
        }
    };
    let port = listener
        .local_addr()
        .map(|addr| addr.port())
        .unwrap_or(47321);
    let on_ui = Arc::new(on_ui_event);
    let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    const MAX_CONNECTIONS: usize = 32;

    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else {
                continue;
            };
            if active.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                >= MAX_CONNECTIONS
            {
                active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                respond_empty(&mut stream, 503);
                continue;
            }
            let guard = ActiveGuard(Arc::clone(&active));
            let snap = Arc::clone(&snapshot);
            let undo = Arc::clone(&undo);
            let tags = Arc::clone(&tags);
            let tags_path = tags_path.clone();
            let ui_cb = Arc::clone(&on_ui);
            // Builder::spawn (not thread::spawn) so an OS thread-creation
            // failure cannot panic and kill the accept loop.
            let _ = std::thread::Builder::new().spawn(move || {
                let _guard = guard;
                handle_connection(stream, &snap, &undo, &tags, &tags_path, &*ui_cb);
            });
        }
    });

    Some(port)
}

fn reason_phrase(code: u16) -> &'static str {
    match code {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Unknown",
    }
}

fn respond_empty(stream: &mut TcpStream, code: u16) {
    let text = format!(
        "HTTP/1.1 {code} {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        reason_phrase(code)
    );
    let _ = stream.write_all(text.as_bytes());
    let _ = stream.flush();
}

fn respond_json(stream: &mut TcpStream, code: u16, payload: &Value) {
    let bytes = serde_json::to_vec(payload).unwrap_or_default();
    let head = format!(
        "HTTP/1.1 {code} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        reason_phrase(code),
        bytes.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&bytes);
    let _ = stream.flush();
}

fn handle_connection<F>(
    mut stream: TcpStream,
    snap: &Arc<Mutex<UiSnapshot>>,
    undo: &Arc<Mutex<UndoStack>>,
    tags: &Arc<Mutex<TagStore>>,
    tags_path: &Path,
    ui_cb: &F,
) where
    F: Fn(&str, Value),
{
    const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
    const MAX_HEAD_BYTES: usize = 64 * 1024;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let deadline = Instant::now() + Duration::from_secs(15);

    // --- read header block (bounded, deadline-checked) ---
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            respond_empty(&mut stream, 431);
            return;
        }
        if Instant::now() > deadline {
            return;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => return,
        }
    };
    let head_text = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head_text.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_ascii_uppercase();
    let target = parts.next().unwrap_or("/").to_string();
    let mut headers: Vec<(String, String)> = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((
                name.trim().to_ascii_lowercase(),
                value.trim().to_string(),
            ));
        }
    }
    let header = |name: &str| -> Option<String> {
        headers
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.clone())
    };

    // CSRF/DNS-rebinding guard: browsers attach an Origin header to
    // cross-site requests, and a rebound Host is not exactly localhost.
    // The host part must match exactly (a prefix check would accept
    // "127.0.0.1.evil.example").
    let host_ok = header("host")
        .map(|v| {
            let v = v.to_ascii_lowercase();
            let host = v.split(':').next().unwrap_or("");
            host == "127.0.0.1" || host == "localhost"
        })
        .unwrap_or(false);
    let has_origin = header("origin").is_some();
    if !host_ok || has_origin {
        respond_empty(&mut stream, 403);
        return;
    }
    // POSTs must be JSON: a browser "simple request" cannot set this
    // Content-Type without a CORS preflight (which we never grant).
    if method == "POST" {
        let ct_ok = header("content-type")
            .map(|v| v.to_ascii_lowercase().starts_with("application/json"))
            .unwrap_or(false);
        if !ct_ok {
            respond_empty(&mut stream, 415);
            return;
        }
    }
    if header("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false)
    {
        respond_empty(&mut stream, 411);
        return;
    }
    let content_length: usize = header("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if content_length > MAX_BODY_BYTES {
        respond_empty(&mut stream, 413);
        return;
    }
    if header("expect")
        .map(|v| v.to_ascii_lowercase().contains("100-continue"))
        .unwrap_or(false)
    {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        let _ = stream.flush();
    }

    // --- read body (exactly Content-Length, deadline-checked) ---
    let mut body_bytes: Vec<u8> = buf.split_off(head_end + 4);
    while body_bytes.len() < content_length {
        if Instant::now() > deadline {
            return;
        }
        let want = (content_length - body_bytes.len()).min(chunk.len());
        match stream.read(&mut chunk[..want]) {
            Ok(0) => {
                respond_empty(&mut stream, 400);
                return;
            }
            Ok(n) => body_bytes.extend_from_slice(&chunk[..n]),
            Err(_) => return,
        }
    }
    body_bytes.truncate(content_length);
    let body = match String::from_utf8(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            respond_empty(&mut stream, 400);
            return;
        }
    };
    let args: Value = if body.trim().is_empty() {
        Value::Null
    } else {
        match serde_json::from_str(&body) {
            Ok(v) => v,
            Err(_) => {
                respond_empty(&mut stream, 400);
                return;
            }
        }
    };
    let url_owned = target.to_string();
    let url = {
        let no_query = url_owned.split('?').next().unwrap_or("/");
        match no_query.split_once("://") {
            Some((_, rest)) => match rest.find('/') {
                Some(i) => &no_query[no_query.len() - rest.len() + i..],
                None => "/",
            },
            None => no_query,
        }
    }
    .to_string();

    let (code, payload) =
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            dispatch(&method, &url, &args, snap, undo, tags, tags_path, ui_cb)
        })) {
            Ok(pair) => pair,
            Err(_) => (
                500,
                json!({ "error": "Internal error while handling request" }),
            ),
        };
    respond_json(&mut stream, code, &payload);
}

#[allow(clippy::too_many_arguments)]
fn dispatch<F>(
    method: &str,
    url: &str,
    args: &Value,
    snap: &Arc<Mutex<UiSnapshot>>,
    undo: &Arc<Mutex<UndoStack>>,
    tags: &Arc<Mutex<TagStore>>,
    tags_path: &Path,
    ui_cb: &F,
) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    match (method, url) {
        ("GET", "/health") => (200, json!({ "ok": true, "app": "XRplorer" })),
        ("GET", "/drives") => (200, json!({ "drives": list_drives() })),
        ("GET", "/state") => {
            let s = snap.lock().unwrap_or_else(|e| e.into_inner()).clone();
            (200, serde_json::to_value(s).unwrap_or(Value::Null))
        }
        ("POST", "/list") => handle_list(args),
        ("POST", "/search") => handle_search(args),
        ("POST", "/search-content") => handle_search_content(args),
        ("POST", "/plan") => handle_plan(args),
        ("POST", "/execute") => handle_execute(args, undo, tags, tags_path, ui_cb),
        ("POST", "/move") => handle_move(args, undo, tags, tags_path, ui_cb),
        ("POST", "/copy") => handle_copy(args, ui_cb),
        ("POST", "/mkdir") => handle_mkdir(args, undo, ui_cb),
        ("POST", "/rename") => handle_rename(args, undo, ui_cb),
        ("POST", "/trash") => handle_trash(args, ui_cb),
        ("POST", "/undo") => handle_history(undo, ui_cb, false),
        ("POST", "/redo") => handle_history(undo, ui_cb, true),
        ("POST", "/navigate") => {
            let pane = args["pane"].as_str().unwrap_or("left").to_string();
            let path = args["path"].as_str().unwrap_or("").to_string();
            ui_cb("agent-navigate", json!({ "pane": pane, "path": path }));
            (200, json!({ "ok": true }))
        }
        _ => (404, json!({ "error": "Not found" })),
    }
}

fn handle_list(args: &Value) -> (u16, Value) {
    let path_str = args["path"].as_str().unwrap_or("");
    let filter = args["filter"].as_str().unwrap_or("");
    match list_directory(Path::new(path_str), false) {
        Ok(mut entries) => {
            sort_entries(&mut entries, SortField::Name, SortOrder::Asc);
            let filtered = filter_entries(&entries, filter);
            (200, json!({ "entries": filtered }))
        }
        Err(e) => (400, json!({ "error": e.to_string() })),
    }
}

fn handle_search(args: &Value) -> (u16, Value) {
    let root = Path::new(args["root"].as_str().unwrap_or(""));
    let pattern = args["pattern"].as_str().unwrap_or("").to_ascii_lowercase();
    let exts: Vec<String> = args["extensions"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| {
                    v.as_str()
                        .map(|s| s.trim_start_matches('.').to_ascii_lowercase())
                })
                .collect()
        })
        .unwrap_or_default();

    let mut results = Vec::new();
    let started = std::time::Instant::now();
    collect_recursive(root, &pattern, &exts, &mut results, 2000, 0, started);
    (200, json!({ "matches": results }))
}

fn handle_search_content(args: &Value) -> (u16, Value) {
    let root = Path::new(args["root"].as_str().unwrap_or(""));
    let opts = ContentSearchOptions {
        pattern: args["pattern"].as_str().unwrap_or("").to_string(),
        extensions: serde_json::from_value(args["extensions"].clone()).unwrap_or_default(),
        max_file_bytes: args["maxFileBytes"]
            .as_u64()
            .unwrap_or(8 * 1024 * 1024)
            .min(64 * 1024 * 1024),
        max_results: args["maxResults"].as_u64().unwrap_or(200).min(10_000) as usize,
        max_files: args["maxFiles"].as_u64().unwrap_or(50_000).min(1_000_000) as usize,
        max_depth: args["maxDepth"].as_u64().unwrap_or(64).min(256) as usize,
        max_duration_ms: args["maxDurationMs"].as_u64().unwrap_or(3000).min(120_000),
        show_hidden: args["showHidden"].as_bool().unwrap_or(false),
        match_case: args["matchCase"].as_bool().unwrap_or(false),
    };
    let matches = search_file_contents(root, &opts);
    (200, json!({ "matches": matches }))
}

fn collect_recursive(
    dir: &Path,
    pattern: &str,
    exts: &[String],
    out: &mut Vec<Value>,
    limit: usize,
    depth: usize,
    started: std::time::Instant,
) {
    // Depth-capped, symlink-skipping, time-bounded: a junction cycle in
    // the searched tree must not recurse until the process aborts.
    if out.len() >= limit || depth > 64 || started.elapsed() > std::time::Duration::from_secs(30) {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= limit {
            break;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let file_type = entry.file_type();
        if file_type.as_ref().map(|t| t.is_symlink()).unwrap_or(false) {
            continue;
        }
        let is_dir = file_type.map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            collect_recursive(&path, pattern, exts, out, limit, depth + 1, started);
        } else {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            let name_ok = pattern.is_empty() || name.to_ascii_lowercase().contains(pattern);
            let ext_ok = exts.is_empty() || exts.iter().any(|e| e == &ext);
            if name_ok && ext_ok {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                out.push(json!({
                    "name": name,
                    "path": path.to_string_lossy(),
                    "size": size,
                    "extension": ext,
                }));
            }
        }
    }
}

fn handle_move<F>(
    args: &Value,
    undo: &Arc<Mutex<UndoStack>>,
    tags: &Arc<Mutex<TagStore>>,
    tags_path: &Path,
    ui_cb: &F,
) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    let sources: Vec<PathBuf> = args["sources"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect()
        })
        .unwrap_or_default();
    let dest = PathBuf::from(args["destDir"].as_str().unwrap_or(""));
    // Record into a scratch stack, then merge under the real lock:
    // never hold the shared undo lock across the transfer or ui_cb.
    let mut local_stack = UndoStack::default();
    let result = move_items(&sources, &dest, Some(&mut local_stack));
    let actions = local_stack.take_undo_actions();
    let mut moved_pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
    for action in &actions {
        if let UndoAction::Move { pairs } = action {
            moved_pairs.extend(pairs.iter().cloned());
        }
    }
    if !actions.is_empty() {
        let mut real = undo.lock().unwrap_or_else(|e| e.into_inner());
        for action in actions {
            real.push(action);
        }
    }
    crate::migrate_tags_for_pairs(tags, tags_path, &moved_pairs);
    match result {
        Ok(res) => {
            ui_cb("refresh-all", json!({}));
            (200, serde_json::to_value(res).unwrap_or(Value::Null))
        }
        Err(e) => (400, json!({ "error": e.to_string() })),
    }
}

fn handle_copy<F>(args: &Value, ui_cb: &F) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    let sources: Vec<PathBuf> = args["sources"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect()
        })
        .unwrap_or_default();
    let dest = PathBuf::from(args["destDir"].as_str().unwrap_or(""));
    match copy_items(&sources, &dest) {
        Ok(res) => {
            ui_cb("refresh-all", json!({}));
            (200, serde_json::to_value(res).unwrap_or(Value::Null))
        }
        Err(e) => (400, json!({ "error": e.to_string() })),
    }
}

fn handle_mkdir<F>(args: &Value, undo: &Arc<Mutex<UndoStack>>, ui_cb: &F) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    let parent = Path::new(args["parent"].as_str().unwrap_or(""));
    let name = args["name"].as_str().unwrap_or("New Folder");
    let result = {
        let mut stack = undo.lock().unwrap_or_else(|e| e.into_inner());
        create_dir(parent, name, Some(&mut stack))
    };
    match result {
        Ok(p) => {
            ui_cb("refresh-all", json!({}));
            (200, json!({ "created": p }))
        }
        Err(e) => (400, json!({ "error": e.to_string() })),
    }
}

fn handle_rename<F>(args: &Value, undo: &Arc<Mutex<UndoStack>>, ui_cb: &F) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    let path = PathBuf::from(args["path"].as_str().unwrap_or(""));
    let new_name = args["newName"].as_str().unwrap_or("");
    let result = {
        let mut stack = undo.lock().unwrap_or_else(|e| e.into_inner());
        rename_item(&path, new_name, Some(&mut stack))
    };
    match result {
        Ok(p) => {
            ui_cb("refresh-all", json!({}));
            (200, json!({ "newPath": p }))
        }
        Err(e) => (400, json!({ "error": e.to_string() })),
    }
}

fn handle_trash<F>(args: &Value, ui_cb: &F) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    let paths = paths_from(&args["paths"]);
    match delete_to_trash(&paths) {
        Ok(res) => {
            ui_cb("refresh-all", json!({}));
            (200, serde_json::to_value(res).unwrap_or(Value::Null))
        }
        Err(e) => (400, json!({ "error": e.to_string() })),
    }
}

fn handle_history<F>(undo: &Arc<Mutex<UndoStack>>, ui_cb: &F, redo: bool) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    let result = {
        let mut stack = undo.lock().unwrap_or_else(|e| e.into_inner());
        if redo {
            stack.redo()
        } else {
            stack.undo()
        }
    };
    match result {
        Ok(message) => {
            ui_cb("refresh-all", json!({}));
            (200, json!({ "message": message }))
        }
        Err(e) => (400, json!({ "error": e.to_string() })),
    }
}

fn conflict_from(value: &Value) -> ConflictAction {
    match value.as_str() {
        Some("replace") => ConflictAction::Replace,
        Some("skip") => ConflictAction::Skip,
        Some("keepNewer") => ConflictAction::KeepNewer,
        _ => ConflictAction::KeepBoth,
    }
}

fn paths_from(value: &Value) -> Vec<PathBuf> {
    value
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect()
        })
        .unwrap_or_default()
}

/// Dry-run: validates operations and reports the exact source/destination pairs.
fn handle_plan(args: &Value) -> (u16, Value) {
    let ops = args["operations"]
        .as_array()
        .or_else(|| args["ops"].as_array())
        .cloned()
        .unwrap_or_default();

    let mut plan = Vec::with_capacity(ops.len());
    for op in ops {
        let kind = op["op"].as_str().unwrap_or("");
        match kind {
            "move" | "copy" => {
                let sources = paths_from(&op["sources"]);
                let dest = PathBuf::from(op["destDir"].as_str().unwrap_or(""));
                let mut errors = Vec::new();
                if !dest.is_dir() {
                    errors.push(format!(
                        "Destination is not a directory: {}",
                        dest.display()
                    ));
                }
                let mut items = Vec::new();
                for src in &sources {
                    if !src.exists() {
                        errors.push(format!("Source does not exist: {}", src.display()));
                        continue;
                    }
                    let target = match src.file_name() {
                        Some(name) if dest.is_dir() => unique_dest_path(&dest, name),
                        _ => PathBuf::new(),
                    };
                    items.push(json!({
                        "from": src,
                        "to": target,
                        "exists": target.exists(),
                    }));
                }
                plan.push(json!({ "op": kind, "destDir": dest, "items": items, "errors": errors }));
            }
            "mkdir" => {
                let parent = PathBuf::from(op["parent"].as_str().unwrap_or(""));
                let name = op["name"].as_str().unwrap_or("New Folder");
                let target = if parent.is_dir() {
                    unique_dest_path(&parent, std::ffi::OsStr::new(name))
                } else {
                    PathBuf::new()
                };
                let errors: Vec<String> = if parent.is_dir() {
                    Vec::new()
                } else {
                    vec![format!("Parent is not a directory: {}", parent.display())]
                };
                plan.push(json!({ "op": kind, "target": target, "errors": errors }));
            }
            "newfile" => {
                let parent = PathBuf::from(op["parent"].as_str().unwrap_or(""));
                let name = op["name"].as_str().unwrap_or("New File.txt");
                let target = if parent.is_dir() {
                    unique_dest_path(&parent, std::ffi::OsStr::new(name))
                } else {
                    PathBuf::new()
                };
                let errors: Vec<String> = if parent.is_dir() {
                    Vec::new()
                } else {
                    vec![format!("Parent is not a directory: {}", parent.display())]
                };
                plan.push(json!({ "op": kind, "target": target, "errors": errors }));
            }
            "rename" => {
                let path = PathBuf::from(op["path"].as_str().unwrap_or(""));
                let new_name = op["newName"].as_str().unwrap_or("");
                let target = path.parent().map(|p| p.join(new_name)).unwrap_or_default();
                let mut errors = Vec::new();
                if !path.exists() {
                    errors.push(format!("Source does not exist: {}", path.display()));
                }
                if target.exists() {
                    errors.push(format!("Target already exists: {}", target.display()));
                }
                plan.push(json!({ "op": kind, "from": path, "to": target, "errors": errors }));
            }
            "batchrename" => {
                let items = op["items"].as_array().cloned().unwrap_or_default();
                let mut planned = Vec::new();
                let mut errors = Vec::new();
                let mut seen = std::collections::HashSet::new();
                for item in items {
                    let path = PathBuf::from(item["path"].as_str().unwrap_or(""));
                    let new_name = item["newName"].as_str().unwrap_or("");
                    let target = path.parent().map(|p| p.join(new_name)).unwrap_or_default();
                    if !path.exists() {
                        errors.push(format!("Source does not exist: {}", path.display()));
                    }
                    if !seen.insert(target.to_string_lossy().to_lowercase()) {
                        errors.push(format!("Duplicate target name: {}", target.display()));
                    }
                    planned.push(json!({ "from": path, "to": target }));
                }
                plan.push(json!({ "op": kind, "items": planned, "errors": errors }));
            }
            "trash" => {
                let paths = paths_from(&op["paths"]);
                let missing: Vec<String> = paths
                    .iter()
                    .filter(|p| !p.exists())
                    .map(|p| format!("Source does not exist: {}", p.display()))
                    .collect();
                plan.push(json!({ "op": kind, "paths": paths, "errors": missing }));
            }
            other => plan.push(json!({ "op": other, "errors": ["Unknown operation"] })),
        }
    }
    (200, json!({ "plan": plan }))
}

fn handle_execute<F>(
    args: &Value,
    undo: &Arc<Mutex<UndoStack>>,
    tags: &Arc<Mutex<TagStore>>,
    tags_path: &Path,
    ui_cb: &F,
) -> (u16, Value)
where
    F: Fn(&str, Value),
{
    let ops = args["operations"]
        .as_array()
        .or_else(|| args["ops"].as_array())
        .cloned()
        .unwrap_or_default();

    let mut results = Vec::with_capacity(ops.len());
    // Record into a scratch stack during the batch and merge under the
    // real lock afterwards, so a long copy/move does not freeze every
    // other undo-dependent operation in the app for the whole batch.
    let mut stack = UndoStack::default();
    for op in ops {
        let kind = op["op"].as_str().unwrap_or("").to_string();
        let result: Result<Value, String> = match kind.as_str() {
            "move" => {
                let sources = paths_from(&op["sources"]);
                let dest = PathBuf::from(op["destDir"].as_str().unwrap_or(""));
                let conflict = conflict_from(&op["conflict"]);
                let rename_to = op["renameTo"].as_str().map(|s| s.to_string());
                match move_items_with(
                    &sources,
                    &dest,
                    conflict,
                    rename_to.as_deref(),
                    Some(&mut stack),
                ) {
                    Ok(r) => Ok(serde_json::to_value(r).unwrap_or(Value::Null)),
                    Err(e) => Err(e.to_string()),
                }
            }
            "copy" => {
                let sources = paths_from(&op["sources"]);
                let dest = PathBuf::from(op["destDir"].as_str().unwrap_or(""));
                let conflict = conflict_from(&op["conflict"]);
                let rename_to = op["renameTo"].as_str().map(|s| s.to_string());
                match copy_items_with(&sources, &dest, conflict, rename_to.as_deref()) {
                    Ok(r) => Ok(serde_json::to_value(r).unwrap_or(Value::Null)),
                    Err(e) => Err(e.to_string()),
                }
            }
            "mkdir" => {
                let parent = PathBuf::from(op["parent"].as_str().unwrap_or(""));
                let name = op["name"].as_str().unwrap_or("New Folder");
                match create_dir(&parent, name, Some(&mut stack)) {
                    Ok(p) => Ok(json!({ "created": p })),
                    Err(e) => Err(e.to_string()),
                }
            }
            "newfile" => {
                let parent = PathBuf::from(op["parent"].as_str().unwrap_or(""));
                let name = op["name"].as_str().unwrap_or("New File.txt");
                match create_file(&parent, name, Some(&mut stack)) {
                    Ok(p) => Ok(json!({ "created": p })),
                    Err(e) => Err(e.to_string()),
                }
            }
            "rename" => {
                let path = PathBuf::from(op["path"].as_str().unwrap_or(""));
                let new_name = op["newName"].as_str().unwrap_or("");
                match rename_item(&path, new_name, Some(&mut stack)) {
                    Ok(p) => Ok(json!({ "newPath": p })),
                    Err(e) => Err(e.to_string()),
                }
            }
            "batchrename" => {
                let items: Vec<(PathBuf, String)> = op["items"]
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| {
                                Some((
                                    PathBuf::from(v["path"].as_str()?),
                                    v["newName"].as_str()?.to_string(),
                                ))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                match batch_rename(&items, Some(&mut stack)) {
                    Ok(r) => Ok(serde_json::to_value(r).unwrap_or(Value::Null)),
                    Err(e) => Err(e.to_string()),
                }
            }
            "trash" => {
                let paths = paths_from(&op["paths"]);
                match delete_to_trash(&paths) {
                    Ok(r) => Ok(serde_json::to_value(r).unwrap_or(Value::Null)),
                    Err(e) => Err(e.to_string()),
                }
            }
            other => Err(format!("Unknown operation: {other}")),
        };

        match result {
            Ok(value) => results.push(json!({ "op": kind, "ok": true, "result": value })),
            Err(err) => results.push(json!({ "op": kind, "ok": false, "error": err })),
        }
    }
    let actions = stack.take_undo_actions();
    let mut moved_pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
    for action in &actions {
        match action {
            UndoAction::Move { pairs } | UndoAction::BatchRename { pairs } => {
                moved_pairs.extend(pairs.iter().cloned());
            }
            _ => {}
        }
    }
    if !actions.is_empty() {
        let mut real = undo.lock().unwrap_or_else(|e| e.into_inner());
        for action in actions {
            real.push(action);
        }
    }
    crate::migrate_tags_for_pairs(tags, tags_path, &moved_pairs);
    ui_cb("refresh-all", json!({}));
    (200, json!({ "results": results }))
}
