//! `rx-mcp` - a stdio MCP (Model Context Protocol) server for XRplorer.
//!
//! It forwards tool calls to the running XRplorer agent bridge on
//! `127.0.0.1:47321`, so MCP clients (Antigravity, Claude Desktop, ...) can
//! inspect the open panes and organize files.
//!
//! Protocol: JSON-RPC 2.0, one JSON object per line over stdin/stdout.

use serde_json::{json, Value};
use std::io::{BufRead, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const BRIDGE_ADDR: &str = "127.0.0.1:47321";
const PROTOCOL_VERSION: &str = "2024-11-05";
const SERVER_NAME: &str = "rustexplorer";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let mut input = stdin.lock();

    // Read raw lines with a hard cap and lossy UTF-8 decoding: one bad
    // byte (or one newline-free megabyte) from the client must not kill
    // the server or buffer unboundedly - the line is answered with a
    // parse error and the loop continues.
    while let Some((line, truncated)) = read_line_capped(&mut input, MAX_LINE_BYTES) {
        let line = line.trim();
        if line.is_empty() && !truncated {
            continue;
        }
        let response = if truncated {
            Some(
                json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": "Parse error: line too long" }
                })
                .to_string(),
            )
        } else {
            handle_message(line)
        };
        if let Some(resp) = response {
            if writeln!(out, "{resp}").is_err() {
                break;
            }
            let _ = out.flush();
        }
    }
}

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Reads one newline-terminated line (returned without the newline).
/// Returns `(lossy_text, truncated)`; `None` only at clean EOF with no
/// pending bytes. Overlong lines are drained to their newline and
/// flagged truncated so the caller answers and moves on.
fn read_line_capped<R: BufRead>(reader: &mut R, max: usize) -> Option<(String, bool)> {
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    loop {
        let mut chunk: Vec<u8> = Vec::new();
        match reader.read_until(b'\n', &mut chunk) {
            Ok(0) => {
                if buf.is_empty() && !truncated {
                    return None;
                }
                break;
            }
            Ok(_) => {
                let has_newline = chunk.last() == Some(&b'\n');
                if buf.len() + chunk.len() > max {
                    truncated = true;
                    let keep = max.saturating_sub(buf.len());
                    buf.extend_from_slice(&chunk[..keep]);
                    if !has_newline {
                        // Drain the remainder of this overlong line.
                        loop {
                            let mut junk: Vec<u8> = Vec::new();
                            match reader.read_until(b'\n', &mut junk) {
                                Ok(0) | Err(_) => break,
                                Ok(_) => {
                                    if junk.last() == Some(&b'\n') {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    break;
                }
                buf.extend_from_slice(&chunk);
                if has_newline {
                    break;
                }
            }
            Err(_) => {
                if buf.is_empty() && !truncated {
                    return None;
                }
                break;
            }
        }
    }
    let text = String::from_utf8_lossy(&buf).trim_end_matches(['\n', '\r']).to_string();
    Some((text, truncated))
}

fn handle_message(line: &str) -> Option<String> {
    let req: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => {
            return Some(
                json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                })
                .to_string(),
            )
        }
    };

    let id = req.get("id").cloned();
    let method = req["method"].as_str().unwrap_or("");

    // Notifications (no id) must not receive a response.
    let id = id?;

    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": { "tools": {} },
            "serverInfo": { "name": SERVER_NAME, "version": SERVER_VERSION }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools_list() })),
        "tools/call" => call_tool(&req["params"]),
        other => Err((-32601, format!("Method not found: {other}"))),
    };

    let response = match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err((code, message)) => {
            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
        }
    };
    Some(response.to_string())
}

fn tools_list() -> Vec<Value> {
    vec![
        json!({
            "name": "get_ui_state",
            "description": "Get XRplorer's live UI state: active pane, both pane paths, open tabs, selected paths and filter query.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "list_directory",
            "description": "List a directory. The optional filter supports substrings, globs (*.mp4) and regex (re:^IMG_).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute directory path" },
                    "filter": { "type": "string", "description": "Optional name filter" }
                },
                "required": ["path"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "search_files",
            "description": "Recursively search files under a root directory by name pattern and/or extensions.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string", "description": "Directory to search" },
                    "pattern": { "type": "string", "description": "Case-insensitive name substring" },
                    "extensions": { "type": "array", "items": { "type": "string" }, "description": "e.g. [\"mp4\",\"mkv\"]" }
                },
                "required": ["root"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "search_file_contents",
            "description": "Search inside text files under a root directory (bounded reader, binary files skipped). Returns the first matching line of each file with line number and preview.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string", "description": "Directory to search" },
                    "pattern": { "type": "string", "description": "Substring or re:<regex>" },
                    "extensions": { "type": "array", "items": { "type": "string" }, "description": "Optional extension filter, e.g. [\"txt\",\"md\"]" },
                    "maxResults": { "type": "integer", "minimum": 1 },
                    "matchCase": { "type": "boolean" }
                },
                "required": ["root", "pattern"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "plan_file_operations",
            "description": "Dry-run file operations (move, copy, mkdir, rename, trash) and return the exact source/destination pairs plus validation errors. Always call this before execute_file_operations.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "operations": {
                        "type": "array",
                        "items": { "type": "object" },
                        "description": "e.g. [{\"op\":\"move\",\"sources\":[\"C:\\\\a.mp4\"],\"destDir\":\"D:\\\\videos\"}]"
                    }
                },
                "required": ["operations"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "execute_file_operations",
            "description": "Execute file operations (move, copy, mkdir, newfile, rename, batchrename, trash). copy/move accept optional conflict: replace | skip | keepBoth and renameTo. Moves/renames/creates are recorded in the undo stack. Pass the same operations array that was planned.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "operations": { "type": "array", "items": { "type": "object" } }
                },
                "required": ["operations"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "open_tab",
            "description": "Open a path in a pane of XRplorer (navigates that pane).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane": { "type": "string", "enum": ["left", "right"] },
                    "path": { "type": "string" }
                },
                "required": ["pane", "path"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "list_drives",
            "description": "List available drives with free and total space.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "undo_last_operation",
            "description": "Undo the last move/rename/create-folder operation performed by XRplorer.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "redo_last_operation",
            "description": "Redo the last undone operation.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
    ]
}

fn call_tool(params: &Value) -> Result<Value, (i64, String)> {
    let name = params["name"].as_str().unwrap_or("");
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));

    let result = match name {
        "get_ui_state" => bridge("GET", "/state", None),
        "list_directory" => bridge("POST", "/list", Some(args)),
        "search_files" => bridge("POST", "/search", Some(args)),
        "search_file_contents" => bridge("POST", "/search-content", Some(args)),
        "plan_file_operations" => bridge("POST", "/plan", Some(args)),
        "execute_file_operations" => bridge("POST", "/execute", Some(args)),
        "open_tab" => bridge("POST", "/navigate", Some(args)),
        "list_drives" => bridge("GET", "/drives", None),
        "undo_last_operation" => bridge("POST", "/undo", Some(json!({}))),
        "redo_last_operation" => bridge("POST", "/redo", Some(json!({}))),
        other => return Err((-32602, format!("Unknown tool: {other}"))),
    };

    match result {
        Ok(value) => Ok(json!({
            "content": [{ "type": "text", "text": serde_json::to_string_pretty(&value).unwrap_or_default() }],
            "isError": false
        })),
        Err(e) => Ok(json!({
            "content": [{ "type": "text", "text": e }],
            "isError": true
        })),
    }
}

fn bridge(method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let body = body.map(|b| b.to_string()).unwrap_or_default();
    let addr = BRIDGE_ADDR
        .parse()
        .map_err(|_| "Invalid bridge address".to_string())?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|e| {
        format!(
            "XRplorer agent bridge is not reachable on {BRIDGE_ADDR}: {e}. Is the app running?"
        )
    })?;
    // Short per-read timeout + a total deadline: a bridge (or anything
    // impersonating it) dripping one byte every <30 s must not hold this
    // single-threaded loop forever - ping/EOF behind it would never run.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {BRIDGE_ADDR}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;

    const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
    let deadline_secs = if path.starts_with("/copy") || path.starts_with("/move") {
        900
    } else {
        120
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(deadline_secs);
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        if std::time::Instant::now() > deadline {
            return Err(format!(
                "Bridge {path} timed out after {deadline_secs}s (operation may still be running server-side)"
            ));
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                if raw.len() > MAX_RESPONSE_BYTES {
                    return Err("Bridge response too large".to_string());
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Malformed HTTP response from bridge".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
    let mut body = raw[split + 4..].to_vec();
    if head.contains("transfer-encoding: chunked") {
        body = decode_chunked(&body);
    }
    let status = head.lines().next().unwrap_or("");
    let status_code: u32 = status.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if status_code == 200 {
        Ok(value)
    } else {
        Err(value
            .get("error")
            .and_then(|e| e.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                format!("Bridge error: {status} {}", String::from_utf8_lossy(&body))
            }))
    }
}

fn decode_chunked(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = body;
    while let Some(pos) = rest.windows(2).position(|w| w == b"\r\n") {
        let size_line = String::from_utf8_lossy(&rest[..pos]);
        let size =
            usize::from_str_radix(size_line.trim().split(';').next().unwrap_or("").trim(), 16)
                .unwrap_or(0);
        rest = &rest[pos + 2..];
        if size == 0 || rest.len() < size {
            break;
        }
        out.extend_from_slice(&rest[..size]);
        rest = &rest[size..];
        if rest.starts_with(b"\r\n") {
            rest = &rest[2..];
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialize_is_valid_mcp() {
        let resp =
            handle_message(r#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#).expect("response");
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["result"]["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(v["result"]["serverInfo"]["name"], SERVER_NAME);
        assert!(v["result"]["capabilities"]["tools"].is_object());
    }

    #[test]
    fn tools_list_has_all_tools() {
        let resp =
            handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#).expect("response");
        let v: Value = serde_json::from_str(&resp).unwrap();
        let tools = v["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 10);
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&"plan_file_operations"));
        assert!(names.contains(&"execute_file_operations"));
    }

    #[test]
    fn notifications_get_no_response() {
        assert!(
            handle_message(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).is_none()
        );
    }

    #[test]
    fn read_line_survives_bad_utf8_and_overlong_lines() {
        use std::io::Cursor;
        // Invalid UTF-8 becomes lossy text instead of killing the loop.
        let mut input = Cursor::new(vec![0xff, 0xfe, b'\n', b'o', b'k', b'\n']);
        let (line, truncated) = read_line_capped(&mut input, 1024).unwrap();
        assert!(!truncated);
        assert!(handle_message(&line).is_some(), "parse error response expected");
        let (line2, _) = read_line_capped(&mut input, 1024).unwrap();
        assert_eq!(line2, "ok");
        assert!(read_line_capped(&mut input, 1024).is_none());

        // Overlong line: drained, flagged, following line still readable.
        let mut input = Cursor::new(b"0123456789ABCDEF\nnext\n".to_vec());
        let (line, truncated) = read_line_capped(&mut input, 4).unwrap();
        assert!(truncated);
        assert_eq!(line, "0123");
        let (line2, _) = read_line_capped(&mut input, 1024).unwrap();
        assert_eq!(line2, "next");
    }

    #[test]
    fn unknown_method_returns_error() {
        let resp = handle_message(r#"{"jsonrpc":"2.0","id":3,"method":"nope"}"#).expect("response");
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["error"]["code"], -32601);
    }
}
