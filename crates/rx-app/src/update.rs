//! Update check against a JSON manifest: `{ "version": "1.2.3", "url": ...,
//! "notes": ... }`. The manifest may be served over plain HTTP or read from a
//! local file (handy for testing and offline deployments).

use serde_json::{json, Value};

fn parse_version(text: &str) -> Vec<u64> {
    text.trim()
        .trim_start_matches(['v', 'V'])
        .split('.')
        .map(|part| {
            let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
            // An oversized numeric component saturates instead of wrapping
            // to 0 (which would silently mis-order the comparison).
            digits.parse().unwrap_or(if digits.is_empty() {
                0
            } else {
                u64::MAX
            })
        })
        .collect()
}

/// True when `candidate` is a higher version than `current`.
pub fn version_newer(candidate: &str, current: &str) -> bool {
    let a = parse_version(candidate);
    let b = parse_version(current);
    for index in 0..a.len().max(b.len()) {
        let x = *a.get(index).unwrap_or(&0);
        let y = *b.get(index).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

fn read_manifest(source: &str) -> Result<Value, String> {
    let source = source.trim();
    if source.is_empty() {
        return Err("Не задан источник манифеста обновлений".to_string());
    }
    if source.starts_with("http://") {
        let (addr, path) =
            crate::http_client::parse_http_endpoint(source).ok_or("Некорректный URL")?;
        crate::http_client::get_json(&addr, &path)
    } else if source.contains("://") {
        // e.g. https:// - the built-in client is plain TCP without TLS;
        // say so explicitly instead of reporting a missing local file.
        Err("Источник обновлений по HTTPS не поддерживается встроенным клиентом".to_string())
    } else {
        use std::io::Read;
        const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
        let mut text = String::new();
        std::fs::File::open(source)
            .map_err(|e| format!("{source}: {e}"))?
            .take(MAX_MANIFEST_BYTES + 1)
            .read_to_string(&mut text)
            .map_err(|e| format!("{source}: {e}"))?;
        if text.len() as u64 > MAX_MANIFEST_BYTES {
            return Err("Манифест обновлений слишком большой".to_string());
        }
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }
}

/// Fetches the manifest and compares it with `current`.
pub fn check_update(source: &str, current: &str) -> Result<Value, String> {
    let manifest = read_manifest(source)?;
    let latest = manifest["version"].as_str().unwrap_or("");
    if latest.is_empty() {
        return Err("В манифесте нет поля version".to_string());
    }
    Ok(json!({
        "latest": latest,
        "current": current,
        "updateAvailable": version_newer(latest, current),
        "url": manifest["url"].as_str(),
        "notes": manifest["notes"].as_str(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_version_compare() {
        assert!(version_newer("0.1.1", "0.1.0"));
        assert!(version_newer("0.2.0", "0.1.9"));
        assert!(version_newer("1.0.0", "0.9.9"));
        assert!(version_newer("v0.1.10", "0.1.9"));
        assert!(!version_newer("0.1.0", "0.1.0"));
        assert!(!version_newer("0.1.0", "0.2.0"));
    }

    #[test]
    fn test_check_update_from_file() {
        let path = std::env::temp_dir().join(format!(
            "rx_update_{}_{}.json",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(
            &path,
            r#"{"version":"9.9.9","url":"http://example.com/setup.exe","notes":"new stuff"}"#,
        )
        .unwrap();
        let info = check_update(path.to_str().unwrap(), "0.1.0").unwrap();
        assert_eq!(info["latest"], "9.9.9");
        assert_eq!(info["current"], "0.1.0");
        assert_eq!(info["updateAvailable"], true);
        assert_eq!(info["notes"], "new stuff");

        let same = check_update(path.to_str().unwrap(), "9.9.9").unwrap();
        assert_eq!(same["updateAvailable"], false);

        std::fs::write(&path, r#"{"notes":"no version"}"#).unwrap();
        assert!(check_update(path.to_str().unwrap(), "0.1.0").is_err());
        let _ = std::fs::remove_file(&path);
    }
}
