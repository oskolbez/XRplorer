//! Minimal blocking HTTP/1.1 JSON client for localhost services
//! (Ollama / LM Studio). Avoids pulling a TLS stack into the app.

use serde_json::Value;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

const MAX_HEAD_BYTES: usize = 256 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

fn connect(addr: &str) -> Result<TcpStream, String> {
    let addrs: Vec<std::net::SocketAddr> = addr
        .to_socket_addrs()
        .map_err(|e| format!("Cannot resolve {addr}: {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("Cannot resolve {addr}"));
    }
    // Try every resolved address: "localhost" may resolve to ::1 first
    // while the service binds only 127.0.0.1 (common for local LLMs).
    let mut last_err: Option<std::io::Error> = None;
    for sockaddr in &addrs {
        match TcpStream::connect_timeout(sockaddr, Duration::from_secs(5)) {
            Ok(stream) => return Ok(stream),
            Err(e) => last_err = Some(e),
        }
    }
    Err(format!(
        "Cannot connect to {addr}: {} (is the server running?)",
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

/// Validates request-line/header inputs against CR/LF/space injection and
/// normalizes an empty path to `/`.
fn validate_request(
    addr: &str,
    path: &str,
    headers: &[(&str, &str)],
) -> Result<String, String> {
    if addr.is_empty() || addr.chars().any(|c| c.is_control() || c == ' ') {
        return Err(format!("Invalid address: {addr}"));
    }
    if path.chars().any(|c| c.is_control() || c == ' ') {
        return Err("Invalid request path".to_string());
    }
    for (name, value) in headers {
        if name.is_empty()
            || name
                .chars()
                .any(|c| c.is_control() || c == ' ' || c == ':')
        {
            return Err(format!("Invalid header name: {name}"));
        }
        if value.chars().any(|c| c == '\r' || c == '\n' || c == '\0') {
            return Err(format!("Invalid header value for {name}"));
        }
    }
    Ok(if path.is_empty() { "/".to_string() } else { path.to_string() })
}

fn excerpt(payload: &[u8]) -> String {
    let slice = payload.get(..512).unwrap_or(payload);
    String::from_utf8_lossy(slice)
        .chars()
        .take(512)
        .collect::<String>()
        .replace(['\r', '\n'], " ")
}

/// Sends one request and reads a bounded response: the header block is
/// capped, and the body stops at Content-Length / the terminal chunk /
/// connection close instead of always reading to EOF (so keep-alive
/// servers do not stall until the idle timeout and then lose the body).
fn exchange(
    addr: &str,
    request_head: &str,
    body: &[u8],
    read_timeout: Duration,
) -> Result<(u16, Vec<u8>), String> {
    let mut stream = connect(addr)?;
    let _ = stream.set_read_timeout(Some(read_timeout));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    stream
        .write_all(request_head.as_bytes())
        .map_err(|e| e.to_string())?;
    if !body.is_empty() {
        stream.write_all(body).map_err(|e| e.to_string())?;
    }

    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    let split = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return Err("HTTP response headers too large".to_string());
        }
        let n = stream.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("Malformed HTTP response: connection closed in headers".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..split]).into_owned();
    let status_line = head.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "Malformed HTTP response: bad status line".to_string())?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    for line in head.lines().skip(1) {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim();
        if name == "content-length" {
            content_length = value.parse().ok();
        } else if name == "transfer-encoding" {
            chunked = value
                .to_ascii_lowercase()
                .split(',')
                .any(|t| t.trim() == "chunked");
        }
    }

    let mut payload: Vec<u8> = buf.split_off(split + 4);
    if chunked {
        // Incremental scan: resume at the last incomplete chunk boundary
        // instead of rescanning the whole payload after every read.
        let mut scan_from = 0usize;
        loop {
            match chunked_progress(&payload, scan_from) {
                Ok((true, _)) => break,
                Ok((false, next)) => scan_from = next,
                Err(e) => return Err(e),
            }
            if payload.len() > MAX_BODY_BYTES + MAX_HEAD_BYTES {
                return Err("HTTP response body too large".to_string());
            }
            let n = stream.read(&mut chunk).map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("Truncated HTTP response: chunked body incomplete".to_string());
            }
            payload.extend_from_slice(&chunk[..n]);
        }
        let decoded = decode_chunked(&payload);
        if decoded.len() > MAX_BODY_BYTES {
            return Err("HTTP response body too large".to_string());
        }
        return Ok((status, decoded));
    }
    if let Some(expected) = content_length {
        if expected > MAX_BODY_BYTES {
            return Err("HTTP response body too large".to_string());
        }
        while payload.len() < expected {
            let want = (expected - payload.len()).min(chunk.len());
            let n = stream
                .read(&mut chunk[..want])
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("Truncated HTTP response: body shorter than Content-Length".to_string());
            }
            payload.extend_from_slice(&chunk[..n]);
        }
        payload.truncate(expected);
        return Ok((status, payload));
    }
    // No length and not chunked: body ends at connection close (capped).
    loop {
        if payload.len() > MAX_BODY_BYTES {
            return Err("HTTP response body too large".to_string());
        }
        let n = stream.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        payload.extend_from_slice(&chunk[..n]);
    }
    Ok((status, payload))
}

fn json_from_response(status: u16, payload: &[u8]) -> Result<Value, String> {
    if (200..300).contains(&status) {
        serde_json::from_slice(payload)
            .map_err(|e| format!("Non-JSON response (HTTP {status}): {} ({e})", excerpt(payload)))
    } else {
        Err(format!("HTTP error: {status}: {}", excerpt(payload)))
    }
}

pub fn post_json_with_headers(
    addr: &str,
    path: &str,
    body: &Value,
    headers: &[(&str, &str)],
) -> Result<Value, String> {
    let path = validate_request(addr, path, headers)?;
    let body = body.to_string();
    let mut request = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    let (status, payload) = exchange(addr, &request, body.as_bytes(), Duration::from_secs(300))?;
    json_from_response(status, &payload)
}

/// Minimal blocking GET for a JSON resource (localhost services only).
pub fn get_json(addr: &str, path: &str) -> Result<Value, String> {
    let path = validate_request(addr, path, &[])?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    let (status, payload) = exchange(addr, &request, &[], Duration::from_secs(30))?;
    json_from_response(status, &payload)
}

/// Splits `http://host:port/base/path` into (`host:port`, `/base/path` or
/// empty for a root URL). Returns `None` for unsupported schemes (the
/// client is plain TCP, no TLS). Empty base paths are normalized to `/`
/// at request time by [`get_json`]/[`post_json_with_headers`].
pub fn parse_http_endpoint(url: &str) -> Option<(String, String)> {
    let rest = url.trim().trim_end_matches('/');
    let rest = rest.strip_prefix("http://")?;
    if rest.is_empty() {
        return None;
    }
    let (addr, path) = match rest.split_once('/') {
        Some((addr, path)) => (addr, format!("/{path}")),
        None => (rest, String::new()),
    };
    if addr.is_empty() {
        return None;
    }
    let addr = if addr.contains(':') {
        addr.to_string()
    } else {
        format!("{addr}:80")
    };
    Some((addr, path))
}

fn chunk_size_at(rest: &[u8]) -> Option<(usize, usize)> {
    let pos = rest.windows(2).position(|w| w == b"\r\n")?;
    let size_line = String::from_utf8_lossy(&rest[..pos]);
    let size = usize::from_str_radix(size_line.trim().split(';').next().unwrap_or("").trim(), 16).ok()?;
    Some((size, pos + 2))
}

/// Scans chunked framing starting at `from` (a chunk boundary). Returns
/// `(complete, next_scan_offset)` where the offset is the start of the
/// first incomplete chunk, so callers can resume instead of rescanning.
/// A chunk-size line that overflows or exceeds the body cap is an error,
/// never a wrapping `size + 2` panic.
fn chunked_progress(body: &[u8], from: usize) -> Result<(bool, usize), String> {
    let mut offset = from;
    loop {
        let rest = &body[offset..];
        let Some((size, size_line_len)) = chunk_size_at(rest) else {
            return Ok((false, offset));
        };
        if size > MAX_BODY_BYTES {
            return Err("HTTP response body too large".to_string());
        }
        let data_start = offset + size_line_len;
        if size == 0 {
            // Terminal chunk line is consumed; trailers end at an empty
            // line, but the payload is complete either way.
            return Ok((true, data_start));
        }
        let Some(data_end) = data_start.checked_add(size) else {
            return Err("HTTP response body too large".to_string());
        };
        if body.len() < data_end + 2 {
            return Ok((false, offset));
        }
        offset = data_end;
        if body[offset..].starts_with(b"\r\n") {
            offset += 2;
        }
    }
}

/// True once the terminal zero-size chunk has been fully received.
#[allow(dead_code)]
fn chunked_complete(body: &[u8]) -> bool {
    chunked_progress(body, 0).map(|(done, _)| done).unwrap_or(false)
}

fn decode_chunked(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = body;
    while let Some((size, offset)) = chunk_size_at(rest) {
        rest = &rest[offset..];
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
    use std::io::{Read, Write};
    use std::net::TcpListener;

    // Read one full HTTP request (headers + Content-Length body). A single
    // read() can return a partial request; closing the socket with unread
    // bytes makes Windows send RST and the client loses the response.
    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
        let mut data = Vec::new();
        let mut chunk = [0u8; 2048];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    data.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&data).into_owned();
                    if let Some(hdr_end) = text.find("\r\n\r\n") {
                        let clen: usize = text[..hdr_end]
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    v.trim().parse().ok()
                                } else {
                                    None
                                }
                            })
                            .unwrap_or(0);
                        if data.len() >= hdr_end + 4 + clen {
                            break;
                        }
                    }
                }
            }
        }
        String::from_utf8_lossy(&data).into_owned()
    }

    #[test]
    fn get_json_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_http_request(&mut stream);
            assert!(
                request.starts_with("GET /update.json HTTP/1.1"),
                "{request}"
            );
            let body = br#"{"version":"9.9.9"}"#;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(body).unwrap();
        });

        let value = get_json(&addr.to_string(), "/update.json").unwrap();
        assert_eq!(value["version"], "9.9.9");
    }

    #[test]
    fn get_json_empty_path_becomes_root() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_http_request(&mut stream);
            assert!(request.starts_with("GET / HTTP/1.1"), "{request}");
            let body = br#"{"ok":true}"#;
            let head = format!(
                "HTTP/1.1 200\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(body).unwrap();
        });

        let value = get_json(&addr.to_string(), "").unwrap();
        assert_eq!(value["ok"], true);
    }

    #[test]
    fn post_json_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _request = read_http_request(&mut stream);
            let body = br#"{"message":{"content":"hello"}}"#;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(body).unwrap();
        });

        let value = post_json_with_headers(
            &addr.to_string(),
            "/api/chat",
            &serde_json::json!({ "model": "test" }),
            &[],
        )
        .unwrap();
        assert_eq!(value["message"]["content"], "hello");
    }

    #[test]
    fn post_json_error_status() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _request = read_http_request(&mut stream);
            let body = br#"{"error":"nope"}"#;
            let head = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(body).unwrap();
        });

        let err = post_json_with_headers(&addr.to_string(), "/x", &serde_json::json!({}), &[])
            .unwrap_err();
        assert!(err.contains("500"));
        assert!(err.contains("nope"));
    }

    #[test]
    fn chunked_decoding() {
        let raw = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(raw), b"hello world");
        assert!(chunked_complete(raw));
        assert!(!chunked_complete(b"5\r\nhel"));
        // A crafted overflow chunk size must error, not wrap/panic.
        assert!(chunked_progress(b"ffffffffffffffff\r\nxxxx", 0).is_err());
        assert!(!chunked_complete(b"ffffffffffffffff\r\nxxxx"));
    }

    #[test]
    fn endpoint_parsing() {
        assert_eq!(
            parse_http_endpoint("http://127.0.0.1:11434"),
            Some(("127.0.0.1:11434".into(), String::new()))
        );
        assert_eq!(
            parse_http_endpoint("http://127.0.0.1:1234/v1/"),
            Some(("127.0.0.1:1234".into(), "/v1".into()))
        );
        assert_eq!(
            parse_http_endpoint("http://localhost"),
            Some(("localhost:80".into(), String::new()))
        );
        assert_eq!(parse_http_endpoint("https://api.example.com"), None);
        assert_eq!(parse_http_endpoint("http://"), None);
        assert_eq!(parse_http_endpoint("127.0.0.1:11434"), None);
    }

    #[test]
    fn post_json_sends_extra_headers() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let seen_in_server = seen.clone();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            *seen_in_server.lock().unwrap() = read_http_request(&mut stream);
            let body = br#"{"ok":true}"#;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(body).unwrap();
        });

        post_json_with_headers(
            &addr.to_string(),
            "/v1/chat/completions",
            &serde_json::json!({ "model": "test" }),
            &[("Authorization", "Bearer secret")],
        )
        .unwrap();
        let request = seen.lock().unwrap().clone();
        assert!(request.contains("POST /v1/chat/completions HTTP/1.1"));
        assert!(request.contains("Authorization: Bearer secret"));
    }

    #[test]
    fn rejects_header_injection() {
        assert!(post_json_with_headers(
            "127.0.0.1:9",
            "/x",
            &serde_json::json!({}),
            &[("X-Test", "a\r\nInjected: 1")],
        )
        .is_err());
        assert!(get_json("127.0.0.1:9", "/x y").is_err());
    }
}
