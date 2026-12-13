pub mod inspect;
pub mod media_server;

pub use inspect::{
    create_zip, extract_zip, inspect_file, inspect_file_opts, list_zip, PreviewData, ZipItem,
};
pub use media_server::MediaServer;

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rx_preview_{tag}_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn http_request(port: u16, target: &str, range: Option<&str>) -> String {
        use std::io::Write as _;
        use std::net::TcpStream;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut req = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n");
        if let Some(r) = range {
            req.push_str(&format!("Range: {r}\r\n"));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        stream.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn test_media_server_range_and_text_preview() {
        let dir = temp_dir("range");
        let txt = dir.join("hello.txt");
        let mut f = std::fs::File::create(&txt).unwrap();
        f.write_all(b"0123456789abcdef").unwrap();

        let server = MediaServer::start("secret123".into()).unwrap();
        let url = server.file_url(txt.to_str().unwrap());
        assert!(url.contains("token=secret123"));

        let target = &url[url.find("/file").unwrap()..];
        let full = http_request(server.addr.port(), target, None);
        assert!(full.starts_with("HTTP/1.1 200"), "got: {full}");
        assert!(full.ends_with("0123456789abcdef"));

        let partial = http_request(server.addr.port(), target, Some("bytes=4-7"));
        assert!(partial.starts_with("HTTP/1.1 206"), "got: {partial}");
        assert!(partial.contains("Content-Range: bytes 4-7/16"));
        assert!(partial.ends_with("4567"));

        let bad = http_request(server.addr.port(), target, Some("bytes=99-100"));
        assert!(bad.starts_with("HTTP/1.1 416"), "got: {bad}");

        let data = inspect_file(&txt, &url);
        match data {
            PreviewData::Text {
                content,
                truncated,
                is_html,
            } => {
                assert_eq!(content, "0123456789abcdef");
                assert!(!truncated);
                assert!(!is_html);
            }
            _ => panic!("Expected text preview"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_media_server_unicode_path() {
        let dir = temp_dir("unicode");
        let file = dir.join("Тест картинка +18.jpg");
        std::fs::write(&file, b"0123456789").unwrap();

        let server = MediaServer::start("tok+en".into()).unwrap();
        let url = server.file_url(file.to_str().unwrap());
        let target = &url[url.find("/file").unwrap()..];
        let resp = http_request(server.addr.port(), target, Some("bytes=2-5"));
        assert!(resp.starts_with("HTTP/1.1 206"), "got: {resp}");
        assert!(resp.ends_with("2345"), "got: {resp}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_pdf_preview_uses_media_url() {
        let dir = temp_dir("pdf");
        let pdf = dir.join("document.pdf");
        std::fs::write(&pdf, b"%PDF-1.4\n%%EOF\n").unwrap();

        let data = inspect_file(&pdf, "http://127.0.0.1:9/file?token=t");
        match data {
            PreviewData::Pdf { url } => {
                assert_eq!(url, "http://127.0.0.1:9/file?token=t");
            }
            _ => panic!("Expected pdf preview"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_zip_listing() {
        let dir = temp_dir("zip");
        let zip_path = dir.join("sample.zip");
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        writer.start_file("a.txt", opts).unwrap();
        writer.write_all(b"hello").unwrap();
        writer.start_file("b/c.bin", opts).unwrap();
        writer.write_all(&[0u8; 10]).unwrap();
        writer.finish().unwrap();

        let data = inspect_file(&zip_path, "http://127.0.0.1/x");
        match data {
            PreviewData::Zip { entries, total } => {
                assert_eq!(total, 2);
                assert_eq!(entries.len(), 2);
                assert_eq!(entries[0].name, "a.txt");
                assert_eq!(entries[0].size, 5);
            }
            _ => panic!("Expected zip preview"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn http_head(port: u16, target: &str, range: Option<&str>) -> String {
        use std::io::Write as _;
        use std::net::TcpStream;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut req = format!("HEAD {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n");
        if let Some(r) = range {
            req.push_str(&format!("Range: {r}\r\n"));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        stream.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn test_media_server_head_advertises_get_length() {
        let dir = temp_dir("head");
        let txt = dir.join("hello.txt");
        std::fs::write(&txt, b"0123456789abcdef").unwrap();
        let server = MediaServer::start("tok".into()).unwrap();
        let url = server.file_url(txt.to_str().unwrap());
        let target = &url[url.find("/file").unwrap()..];

        let full_head = http_head(server.addr.port(), target, None);
        assert!(full_head.starts_with("HTTP/1.1 200"), "got: {full_head}");
        assert_eq!(
            full_head.to_ascii_lowercase().matches("content-length: 16").count(),
            1,
            "got: {full_head}"
        );
        assert!(!full_head.contains("0123456789"), "HEAD must have no body: {full_head}");

        let range_head = http_head(server.addr.port(), target, Some("bytes=4-7"));
        assert!(range_head.starts_with("HTTP/1.1 206"), "got: {range_head}");
        assert!(
            range_head.to_ascii_lowercase().contains("content-length: 4"),
            "got: {range_head}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_media_server_rejects_unissued_path() {
        let dir = temp_dir("allowlist");
        let secret = dir.join("secret.txt");
        std::fs::write(&secret, b"topsecret").unwrap();
        let server = MediaServer::start("tok".into()).unwrap();
        // Valid token, but this path was never issued via file_url.
        let target = format!(
            "/file?token=tok&path={}",
            secret.to_string_lossy().replace('\\', "%5C")
        );
        let resp = http_request(server.addr.port(), &target, None);
        assert!(resp.starts_with("HTTP/1.1 403"), "got: {resp}");
        assert!(!resp.contains("topsecret"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
