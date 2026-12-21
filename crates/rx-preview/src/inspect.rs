use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use zip::ZipArchive;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipItem {
    pub name: String,
    pub size: u64,
    pub compressed_size: u64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PreviewData {
    Image {
        url: String,
    },
    Video {
        url: String,
    },
    Audio {
        url: String,
    },
    Pdf {
        url: String,
    },
    Text {
        content: String,
        truncated: bool,
        #[serde(rename = "isHtml")]
        is_html: bool,
    },
    Zip {
        entries: Vec<ZipItem>,
        total: usize,
    },
    Hex {
        content: String,
        truncated: bool,
    },
    Unsupported {
        reason: String,
    },
}

pub fn inspect_file(path: &Path, media_url: &str) -> PreviewData {
    inspect_file_opts(path, media_url, true)
}

pub fn inspect_file_opts(path: &Path, media_url: &str, utf8_detect: bool) -> PreviewData {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "jfif" | "webp" | "bmp" | "gif" | "svg" | "ico" => PreviewData::Image {
            url: media_url.to_string(),
        },
        "mp4" | "webm" | "mov" | "m4v" | "mkv" | "avi" | "ts" | "mts" | "m2ts" | "wmv" | "flv" => {
            PreviewData::Video {
                url: media_url.to_string(),
            }
        }
        "mp3" | "wav" | "ogg" | "flac" | "m4a" => PreviewData::Audio {
            url: media_url.to_string(),
        },
        // WebView2 ships the Edge PDF viewer, so the range-capable media
        // server URL can be embedded directly in the preview pane.
        "pdf" => PreviewData::Pdf {
            url: media_url.to_string(),
        },
        "zip" => inspect_zip(path),
        "epub" => inspect_epub(path),
        "docx" => match docx_html(path) {
            Ok(html) => office_html_preview(html),
            Err(reason) => PreviewData::Unsupported { reason },
        },
        "xlsx" => match xlsx_table(path) {
            Ok(html) => office_html_preview(html),
            Err(reason) => PreviewData::Unsupported { reason },
        },
        "pptx" => match pptx_html(path) {
            Ok(html) => office_html_preview(html),
            Err(reason) => PreviewData::Unsupported { reason },
        },
        "txt" | "md" | "json" | "rs" | "tsx" | "js" | "jsx" | "py" | "html" | "htm" | "xml"
        | "css" | "ini" | "toml" | "yaml" | "yml" | "log" | "bat" | "ps1" | "cmd" | "csv" => {
            inspect_text(path, matches!(ext.as_str(), "html" | "htm"), utf8_detect)
        }
        _ => inspect_unknown(path, utf8_detect),
    }
}

/// Bytes shown by the hex viewer; bounded so previewing a huge binary is cheap.
const HEX_BYTES: usize = 4096;

fn hex_dump(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 4);
    for (line, chunk) in bytes.chunks(16).enumerate() {
        let mut hex = String::new();
        let mut ascii = String::new();
        for (index, byte) in chunk.iter().enumerate() {
            if index == 8 {
                hex.push(' ');
            }
            hex.push_str(&format!("{byte:02x} "));
            ascii.push(if byte.is_ascii_graphic() || *byte == b' ' {
                *byte as char
            } else {
                '.'
            });
        }
        out.push_str(&format!("{:08x}  {hex:<50}{ascii}\n", line * 16));
    }
    out
}

/// Reads up to `cap + 1` bytes (looping over short reads), so callers can
/// detect truncation without a single `read` silently under-filling.
fn read_capped(file: File, cap: usize) -> Vec<u8> {
    let mut buf = Vec::new();
    let _ = file.take(cap as u64 + 1).read_to_end(&mut buf);
    buf
}

/// Unknown extension: show text when it looks textual, otherwise a hex dump.
fn inspect_unknown(path: &Path, utf8_detect: bool) -> PreviewData {
    const MAX_BYTES: usize = 128 * 1024;
    let Ok(file) = File::open(path) else {
        return PreviewData::Unsupported {
            reason: "Cannot open file".to_string(),
        };
    };
    let buf = read_capped(file, MAX_BYTES);
    let n = buf.len();
    let truncated = n > MAX_BYTES;
    let slice = &buf[..n.min(MAX_BYTES)];
    if slice.is_empty()
        || slice.contains(&0)
        || (!utf8_detect && std::str::from_utf8(slice).is_err())
    {
        return PreviewData::Hex {
            content: hex_dump(&slice[..slice.len().min(HEX_BYTES)]),
            truncated: truncated || slice.len() > HEX_BYTES,
        };
    }
    PreviewData::Text {
        content: String::from_utf8_lossy(slice).into_owned(),
        truncated,
        is_html: false,
    }
}

fn inspect_text(path: &Path, is_html: bool, utf8_detect: bool) -> PreviewData {
    const MAX_BYTES: usize = 128 * 1024;
    let Ok(file) = File::open(path) else {
        return PreviewData::Unsupported {
            reason: "Cannot open file".to_string(),
        };
    };
    let buf = read_capped(file, MAX_BYTES);
    let n = buf.len();
    let truncated = n > MAX_BYTES;
    let slice = &buf[..n.min(MAX_BYTES)];
    if slice.iter().take(8192).any(|b| *b == 0)
        || (!utf8_detect && std::str::from_utf8(slice).is_err())
    {
        return PreviewData::Hex {
            content: hex_dump(&slice[..slice.len().min(HEX_BYTES)]),
            truncated: truncated || slice.len() > HEX_BYTES,
        };
    }
    let content = String::from_utf8_lossy(slice).into_owned();
    PreviewData::Text {
        content,
        truncated,
        is_html,
    }
}

pub fn list_zip(path: &Path) -> Result<Vec<ZipItem>, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    for index in 0..archive.len().min(50_000) {
        if let Ok(item) = archive.by_index(index) {
            entries.push(ZipItem {
                name: item.name().replace('\\', "/"),
                size: item.size(),
                compressed_size: item.compressed_size(),
                is_dir: item.is_dir(),
            });
        }
    }
    Ok(entries)
}

pub fn create_zip(sources: &[PathBuf], zip_path: &Path) -> Result<usize, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    let mut files = Vec::new();
    for source in sources {
        let base = source.parent().unwrap_or_else(|| Path::new(""));
        collect_zip_files(source, base, &mut files)?;
    }
    files.sort_by(|a, b| a.1.cmp(&b.1));

    // Write to a temp sibling first and rename over the destination only
    // on complete success: a failure must not leave a corrupt partial
    // archive at zip_path (truncating it up front used to do exactly that).
    let parent = zip_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let mut tmp_path = parent.join(format!(
        ".rx-zip-{}.tmp",
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let file = loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(f) => break f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                tmp_path = parent.join(format!(
                    ".rx-zip-{}.tmp",
                    SEQ.fetch_add(1, Ordering::Relaxed)
                ));
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    let result = (|file: File, tmp_path: &Path| -> Result<usize, String> {
        let mut writer = zip::ZipWriter::new(file);
        let mut count = 0usize;
        for (path, name) in &files {
            writer
                .start_file(name.replace('\\', "/"), options)
                .map_err(|e| e.to_string())?;
            let mut input = File::open(path).map_err(|e| e.to_string())?;
            std::io::copy(&mut input, &mut writer).map_err(|e| e.to_string())?;
            count += 1;
        }
        writer.finish().map_err(|e| e.to_string())?;
        std::fs::rename(tmp_path, zip_path).map_err(|e| e.to_string())?;
        Ok(count)
    })(file, &tmp_path);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    result
}

/// Iterative collection with symlink metadata: nested symlinks/junctions
/// are skipped (never followed into a cycle or out of the tree), while an
/// explicitly selected top-level symlink to a file is added as that file.
fn collect_zip_files(
    path: &Path,
    base: &Path,
    out: &mut Vec<(PathBuf, String)>,
) -> Result<(), String> {
    const MAX_FILES: usize = 1_000_000;
    let mut stack: Vec<(PathBuf, bool)> = vec![(path.to_path_buf(), true)];
    while let Some((current, is_top)) = stack.pop() {
        if out.len() >= MAX_FILES {
            return Err("Слишком много файлов для архива".to_string());
        }
        let meta = std::fs::symlink_metadata(&current).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            if is_top {
                // Explicitly selected link to a regular file: archive its
                // content under the link's name.
                let followed = std::fs::metadata(&current).map_err(|e| e.to_string())?;
                if followed.is_file() {
                    if let Ok(relative) = current.strip_prefix(base) {
                        out.push((
                            current.clone(),
                            relative.to_string_lossy().into_owned(),
                        ));
                    }
                }
            }
            continue;
        }
        if meta.is_dir() {
            for entry in std::fs::read_dir(&current)
                .map_err(|e| e.to_string())?
                .flatten()
            {
                stack.push((entry.path(), false));
            }
        } else if let Ok(relative) = current.strip_prefix(base) {
            out.push((
                current.clone(),
                relative.to_string_lossy().into_owned(),
            ));
        }
    }
    Ok(())
}

/// Refuses to write through any pre-existing symlink/junction component
/// between `dest` (canonical) and the entry's parent directory.
fn ensure_no_symlink_parents(dest: &Path, relative_parent: &Path) -> Result<(), String> {
    let mut current = dest.to_path_buf();
    for component in relative_parent.components() {
        let std::path::Component::Normal(part) = component else {
            continue;
        };
        current.push(part);
        if let Ok(meta) = std::fs::symlink_metadata(&current) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Отказ распаковки через символическую ссылку: {}",
                    current.display()
                ));
            }
        }
    }
    Ok(())
}

pub fn extract_zip(
    zip_path: &Path,
    dest_dir: &Path,
    names: Option<&[String]>,
) -> Result<usize, String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    // Zip-bomb quotas: entry count, per-file and total decompressed size.
    const MAX_ENTRIES: usize = 100_000;
    const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
    const MAX_TOTAL_BYTES: u64 = 4 * 1024 * 1024 * 1024;

    let file = File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;
    if archive.len() > MAX_ENTRIES {
        return Err("Архив содержит слишком много записей".to_string());
    }
    std::fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    let dest_canon = std::fs::canonicalize(dest_dir).map_err(|e| e.to_string())?;

    let mut extracted = 0usize;
    let mut total_written: u64 = 0;
    let mut result: Result<(), String> = Ok(());

    for index in 0..archive.len() {
        let mut item = match archive.by_index(index) {
            Ok(i) => i,
            Err(e) => {
                result = Err(e.to_string());
                break;
            }
        };
        let Some(relative) = item.enclosed_name() else {
            continue;
        };
        let entry_name = item.name().replace('\\', "/");
        if let Some(filter) = names {
            let wanted = filter
                .iter()
                .any(|name| entry_name == *name || entry_name.starts_with(&(name.clone() + "/")));
            if !wanted {
                continue;
            }
        }
        let relative_parent = relative.parent().map(|p| p.to_path_buf());
        if let Some(parent) = &relative_parent {
            if let Err(e) = ensure_no_symlink_parents(&dest_canon, parent) {
                result = Err(e);
                break;
            }
        }
        let out_path = dest_dir.join(&relative);
        if item.is_dir() {
            if let Err(e) = std::fs::create_dir_all(&out_path) {
                result = Err(e.to_string());
                break;
            }
            continue;
        }
        if item.size() > MAX_FILE_BYTES {
            result = Err(format!("Запись слишком большая: {entry_name}"));
            break;
        }
        let parent_dir = out_path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| dest_dir.to_path_buf());
        if let Err(e) = std::fs::create_dir_all(&parent_dir) {
            result = Err(e.to_string());
            break;
        }
        // Stage in the same directory, then rename into place: an aborted
        // or over-quota entry never truncates an existing file in place.
        let tmp_path = parent_dir.join(format!(
            ".rx-extract-{}.tmp",
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let write_result = (|| -> Result<u64, String> {
            let mut target = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)
                .map_err(|e| e.to_string())?;
            let remaining_total = MAX_TOTAL_BYTES.saturating_sub(total_written);
            let limit = MAX_FILE_BYTES.min(remaining_total).saturating_add(1);
            let written = std::io::copy(&mut item.by_ref().take(limit), &mut target)
                .map_err(|e| e.to_string())?;
            if written > MAX_FILE_BYTES || written > remaining_total {
                return Err(format!("Превышен лимит распаковки: {entry_name}"));
            }
            target.flush().map_err(|e| e.to_string())?;
            drop(target);
            Ok(written)
        })();
        match write_result {
            Ok(written) => {
                if let Err(e) = std::fs::rename(&tmp_path, &out_path) {
                    let _ = std::fs::remove_file(&tmp_path);
                    result = Err(e.to_string());
                    break;
                }
                total_written += written;
                extracted += 1;
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp_path);
                result = Err(e);
                break;
            }
        }
    }

    // On error, fully-written files stay (like a normal unzip aborting
    // midway); only the in-flight staged temp file was removed above.
    result?;
    Ok(extracted)
}

fn inspect_zip(path: &Path) -> PreviewData {
    let Ok(file) = File::open(path) else {
        return PreviewData::Unsupported {
            reason: "Cannot open zip".to_string(),
        };
    };
    let Ok(mut archive) = ZipArchive::new(file) else {
        return PreviewData::Unsupported {
            reason: "Invalid zip archive".to_string(),
        };
    };
    let total = archive.len();
    let mut entries = Vec::with_capacity(total.min(500));
    for i in 0..total.min(500) {
        if let Ok(item) = archive.by_index(i) {
            entries.push(ZipItem {
                name: item.name().replace('\\', "/"),
                size: item.size(),
                compressed_size: item.compressed_size(),
                is_dir: item.is_dir(),
            });
        }
    }
    PreviewData::Zip { entries, total }
}

// ---------------------------------------------------------------- Office

/// Reads a zip entry by name, tolerating backslash separators and case.
fn read_zip_text(archive: &mut ZipArchive<File>, name: &str) -> Option<String> {
    let wanted = name.replace('\\', "/").to_lowercase();
    let index = archive
        .file_names()
        .position(|n| n.replace('\\', "/").to_lowercase() == wanted)?;
    let item = archive.by_index(index).ok()?;
    let mut data = Vec::new();
    item.take(8 * 1024 * 1024).read_to_end(&mut data).ok()?;
    Some(String::from_utf8_lossy(&data).into_owned())
}

fn decode_xml_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let Some(end) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let entity = &tail[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => {
                entity[1..].parse::<u32>().ok().and_then(char::from_u32)
            }
            _ => None,
        };
        match decoded {
            Some(ch) => out.push(ch),
            None => out.push_str(&tail[..=end]),
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    out
}

fn strip_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

/// (open tag, inner contents) of every `<tag ...>...</tag>` element.
fn extract_elements(xml: &str, tag: &str) -> Vec<(String, String)> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let Some(open_end) = rest[start..].find('>') else {
            break;
        };
        let open_tag = rest[start..start + open_end].to_string();
        let content_start = start + open_end + 1;
        let Some(close_rel) = rest[content_start..].find(&close) else {
            break;
        };
        out.push((
            open_tag,
            rest[content_start..content_start + close_rel].to_string(),
        ));
        rest = &rest[content_start + close_rel + close.len()..];
    }
    out
}

/// Raw inner contents of every `<tag ...>...</tag>` element.
fn extract_tag_texts(xml: &str, tag: &str) -> Vec<String> {
    extract_elements(xml, tag)
        .into_iter()
        .map(|(_, inner)| inner)
        .collect()
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn office_document(body: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><style>\
         body {{ font-family: 'Segoe UI', sans-serif; font-size: 13px; color: #ddd; background: #1b1b1b; padding: 10px 14px; line-height: 1.5; }}\
         h1, h2, h3 {{ color: #fff; }}\
         table {{ border-collapse: collapse; font-size: 12px; }}\
         td, th {{ border: 1px solid #444; padding: 2px 8px; white-space: nowrap; }}\
         tr:nth-child(even) td {{ background: rgba(255, 255, 255, 0.03); }}\
         </style></head><body>{body}</body></html>"
    )
}

fn docx_html(path: &Path) -> Result<String, String> {
    let mut archive = open_office(path)?;
    let xml =
        read_zip_text(&mut archive, "word/document.xml").ok_or("DOCX: нет word/document.xml")?;
    let mut out = String::new();
    for paragraph in extract_tag_texts(&xml, "w:p") {
        let style = paragraph
            .find("<w:pStyle")
            .and_then(|pos| attribute_value(&paragraph[pos..], "w:val"))
            .unwrap_or_default()
            .to_lowercase();
        let mut runs = String::new();
        for run in extract_tag_texts(&paragraph, "w:r") {
            let props = extract_tag_texts(&run, "w:rPr").join(" ");
            let mut text = String::new();
            for t in extract_tag_texts(&run, "w:t") {
                text.push_str(&decode_xml_entities(&strip_tags(&t)));
            }
            if text.is_empty() {
                continue;
            }
            let mut escaped = escape_html(&text);
            if props.contains("<w:b") {
                escaped = format!("<strong>{escaped}</strong>");
            }
            if props.contains("<w:i") {
                escaped = format!("<em>{escaped}</em>");
            }
            if props.contains("<w:u") {
                escaped = format!("<u>{escaped}</u>");
            }
            runs.push_str(&escaped);
        }
        if runs.trim().is_empty() {
            continue;
        }
        let tag = if style.starts_with("heading1") {
            "h1"
        } else if style.starts_with("heading2") {
            "h2"
        } else if style.starts_with("heading3") {
            "h3"
        } else {
            "p"
        };
        out.push_str(&format!("<{tag}>{runs}</{tag}>\n"));
    }
    Ok(office_document(&out))
}

fn office_html_preview(html: String) -> PreviewData {
    if html.trim().is_empty() {
        return PreviewData::Unsupported {
            reason: "Документ не содержит текста".to_string(),
        };
    }
    PreviewData::Text {
        content: html,
        truncated: false,
        is_html: true,
    }
}

fn open_office(path: &Path) -> Result<ZipArchive<File>, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    ZipArchive::new(file).map_err(|e| e.to_string())
}

fn column_index(reference: &str) -> usize {
    let mut index = 0usize;
    for ch in reference.chars().take_while(|c| c.is_ascii_alphabetic()) {
        // Saturating: a crafted ref like AAAAAAAAAAAAAA1 must not overflow.
        index = index
            .saturating_mul(26)
            .saturating_add(ch.to_ascii_uppercase() as usize - 'A' as usize + 1);
    }
    index.saturating_sub(1)
}

fn xlsx_table(path: &Path) -> Result<String, String> {
    let mut archive = open_office(path)?;
    // Per-cell and cumulative output budgets: a single shared string can
    // be referenced by every cell (300x40), amplifying a small crafted
    // file into gigabytes of HTML if output is left uncapped.
    const MAX_CELL_CHARS: usize = 4096;
    const MAX_HTML_BYTES: usize = 4 * 1024 * 1024;
    let shared: Vec<String> = read_zip_text(&mut archive, "xl/sharedStrings.xml")
        .map(|xml| {
            extract_tag_texts(&xml, "t")
                .iter()
                .map(|t| {
                    decode_xml_entities(&strip_tags(t))
                        .chars()
                        .take(MAX_CELL_CHARS)
                        .collect()
                })
                .collect()
        })
        .unwrap_or_default();
    let sheet = read_zip_text(&mut archive, "xl/worksheets/sheet1.xml")
        .ok_or("XLSX: нет xl/worksheets/sheet1.xml")?;

    const MAX_ROWS: usize = 300;
    const MAX_COLS: usize = 40;
    let mut html = String::from("<table>");
    for (_, row_xml) in extract_elements(&sheet, "row").iter().take(MAX_ROWS) {
        let mut cells: Vec<String> = Vec::new();
        for (cell_tag, cell_inner) in extract_elements(row_xml, "c") {
            let reference = attribute_value(&cell_tag, "r").unwrap_or_default();
            let column = column_index(&reference).min(MAX_COLS - 1);
            let kind = attribute_value(&cell_tag, "t").unwrap_or_default();
            let value = extract_tag_texts(&cell_inner, "v")
                .first()
                .cloned()
                .unwrap_or_default();
            let text = if kind == "s" {
                value
                    .parse::<usize>()
                    .ok()
                    .and_then(|index| shared.get(index).cloned())
                    .unwrap_or_default()
            } else if kind == "inlineStr" {
                extract_tag_texts(&cell_inner, "t")
                    .iter()
                    .map(|t| decode_xml_entities(&strip_tags(t)))
                    .collect::<String>()
                    .chars()
                    .take(MAX_CELL_CHARS)
                    .collect()
            } else {
                decode_xml_entities(&value)
                    .chars()
                    .take(MAX_CELL_CHARS)
                    .collect()
            };
            while cells.len() <= column {
                cells.push(String::new());
            }
            cells[column] = text;
        }
        if cells.iter().all(|c| c.trim().is_empty()) {
            continue;
        }
        html.push_str("<tr>");
        for cell in cells.iter().take(MAX_COLS) {
            html.push_str(&format!("<td>{}</td>", escape_html(cell)));
        }
        html.push_str("</tr>");
        if html.len() > MAX_HTML_BYTES {
            html.push_str("<tr><td>… (обрезано)</td></tr>");
            break;
        }
    }
    html.push_str("</table>");
    Ok(office_document(&html))
}

fn pptx_html(path: &Path) -> Result<String, String> {
    let mut archive = open_office(path)?;
    let prefix = "ppt/slides/slide";
    let mut slides: Vec<(u32, String)> = archive
        .file_names()
        .filter_map(|n| {
            let lower = n.replace('\\', "/").to_lowercase();
            if !lower.starts_with(prefix) || !lower.ends_with(".xml") {
                return None;
            }
            let number = lower[prefix.len()..lower.len() - 4].parse::<u32>().ok()?;
            Some((number, n.to_string()))
        })
        .collect();
    slides.sort_by_key(|(number, _)| *number);
    // Cumulative budgets: slide count and total text are unbounded in the
    // file, but preview output must stay bounded regardless of how
    // compressible the crafted archive is.
    const MAX_SLIDES: usize = 500;
    const MAX_HTML_BYTES: usize = 4 * 1024 * 1024;
    let mut html = String::new();
    let mut truncated = false;
    for (number, slide) in slides.iter().take(MAX_SLIDES) {
        if html.len() > MAX_HTML_BYTES {
            html.push_str("<p>… (обрезано)</p>");
            truncated = true;
            break;
        }
        let Some(xml) = read_zip_text(&mut archive, slide) else {
            continue;
        };
        let texts: Vec<String> = extract_tag_texts(&xml, "a:t")
            .iter()
            .map(|t| {
                decode_xml_entities(&strip_tags(t))
                    .trim()
                    .chars()
                    .take(4096)
                    .collect::<String>()
            })
            .filter(|t| !t.is_empty())
            .collect();
        if texts.is_empty() {
            continue;
        }
        html.push_str(&format!("<h3>Слайд {number}</h3>"));
        for text in texts {
            html.push_str(&format!("<p>{}</p>", escape_html(&text)));
        }
    }
    if !truncated && slides.len() > MAX_SLIDES {
        html.push_str("<p>… (обрезано)</p>");
    }
    if html.is_empty() {
        return Err("PPTX: нет текста".to_string());
    }
    Ok(office_document(&html))
}

fn attribute_value(text: &str, name: &str) -> Option<String> {
    let key = format!("{name}=\"");
    let start = text.find(&key)? + key.len();
    let end = text[start..].find('"')? + start;
    Some(text[start..end].to_string())
}

fn first_xhtml_href(opf: &str) -> Option<String> {
    let mut rest = opf;
    while let Some(pos) = rest.find("<item ") {
        let tag_end = rest[pos..].find('>')? + pos + 1;
        let tag = &rest[pos..tag_end];
        if tag.contains("application/xhtml+xml") {
            if let Some(href) = attribute_value(tag, "href") {
                return Some(href);
            }
        }
        rest = &rest[tag_end..];
    }
    None
}

fn percent_decode_str(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn resolve_zip_path(base: &str, href: &str) -> String {
    let mut parts: Vec<&str> = if base.is_empty() {
        Vec::new()
    } else {
        base.split('/').collect()
    };
    for segment in href.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

/// Very small HTML → text conversion: drops tags (and script/style bodies),
/// turns block ends into line breaks, decodes common entities.
fn find_ascii_ci(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle))
}

fn html_to_text(html: &str) -> String {
    let mut cleaned = html.to_string();
    for tag in ["script", "style"] {
        let open = format!("<{tag}");
        let close = format!("</{tag}>");
        // ASCII-case-insensitive search directly on the original bytes:
        // a full-string lowercase copy shifts byte indices for characters
        // whose lowercase form differs in length (e.g. U+0130), which
        // made replace_range slice mid-character and panic. It also
        // re-lowercased the whole text per tag (quadratic).
        while let Some(start) = find_ascii_ci(cleaned.as_bytes(), open.as_bytes()) {
            let Some(close_rel) =
                find_ascii_ci(&cleaned.as_bytes()[start..], close.as_bytes())
            else {
                break;
            };
            let end = start + close_rel + close.len();
            cleaned.replace_range(start..end, " ");
        }
    }
    let mut out = String::with_capacity(cleaned.len());
    let mut in_tag = false;
    let mut tag = String::new();
    for ch in cleaned.chars() {
        if in_tag {
            if ch == '>' {
                let t = tag.trim().to_lowercase();
                if t.starts_with("br")
                    || t.starts_with("/p")
                    || t.starts_with("/div")
                    || t.starts_with("/h")
                    || t.starts_with("/li")
                    || t.starts_with("/tr")
                {
                    out.push('\n');
                }
                tag.clear();
                in_tag = false;
            } else {
                tag.push(ch);
            }
            continue;
        }
        if ch == '<' {
            in_tag = true;
            continue;
        }
        out.push(ch);
    }
    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    let mut result = String::new();
    let mut blank = 0;
    for line in decoded.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        result.push_str(line);
        result.push('\n');
    }
    result.trim().to_string()
}

fn inspect_epub(path: &Path) -> PreviewData {
    let Ok(file) = File::open(path) else {
        return PreviewData::Unsupported {
            reason: "Cannot open EPUB".to_string(),
        };
    };
    let Ok(mut archive) = ZipArchive::new(file) else {
        return PreviewData::Unsupported {
            reason: "Invalid EPUB".to_string(),
        };
    };
    let read_text = |archive: &mut ZipArchive<File>, name: &str| -> Option<String> {
        read_zip_text(archive, name)
    };

    let container = read_text(&mut archive, "META-INF/container.xml").unwrap_or_default();
    let opf_path = attribute_value(&container, "full-path").unwrap_or_default();
    let opf = if opf_path.is_empty() {
        String::new()
    } else {
        read_text(&mut archive, &opf_path).unwrap_or_default()
    };
    // ASCII-case-insensitive search on the original bytes: offsets taken
    // from a lowercased copy shift for characters like U+0130 whose
    // lowercase form is longer, slicing the original mid-character.
    let title = find_ascii_ci(opf.as_bytes(), b"<dc:title")
        .and_then(|start| {
            let open_end = opf[start..].find('>')? + start + 1;
            let close =
                find_ascii_ci(&opf.as_bytes()[open_end..], b"</dc:title>")? + open_end;
            Some(opf[open_end..close].trim().to_string())
        })
        .unwrap_or_default();

    let base = opf_path
        .rsplit_once('/')
        .map(|(dir, _)| dir.to_string())
        .unwrap_or_default();
    let chapter_path = first_xhtml_href(&opf)
        .map(|href| {
            let href = href.split('#').next().unwrap_or(&href).to_string();
            resolve_zip_path(&base, &percent_decode_str(&href))
        })
        .or_else(|| {
            let mut names: Vec<String> = (0..archive.len())
                .filter_map(|i| archive.by_index(i).ok().map(|f| f.name().to_string()))
                .filter(|n| {
                    let lower = n.to_lowercase();
                    lower.ends_with(".xhtml") || lower.ends_with(".html")
                })
                .collect();
            names.sort();
            names.into_iter().next()
        });
    let Some(chapter_path) = chapter_path else {
        return PreviewData::Unsupported {
            reason: "EPUB: текст не найден".to_string(),
        };
    };
    let Some(chapter) = read_text(&mut archive, &chapter_path) else {
        return PreviewData::Unsupported {
            reason: "EPUB: не удалось прочитать главу".to_string(),
        };
    };
    let text = html_to_text(&chapter);
    const MAX_CHARS: usize = 60_000;
    let truncated = text.chars().count() > MAX_CHARS;
    let body: String = text.chars().take(MAX_CHARS).collect();
    let content = if title.is_empty() {
        body
    } else {
        format!("{title}\n\n{body}")
    };
    PreviewData::Text {
        content,
        truncated,
        is_html: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_file(name: &str, suffix: &str, bytes: &[u8]) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "rx_inspect_{name}_{}_{}.{suffix}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn test_hex_dump_layout() {
        let dump = hex_dump(b"hello\x00world");
        assert!(
            dump.starts_with("00000000  68 65 6c 6c 6f 00 77 6f  72 6c 64"),
            "{dump}"
        );
        assert!(dump.contains("hello.world"), "{dump}");
    }

    #[test]
    fn test_binary_unknown_extension_gets_hex() {
        let path = temp_file("binary", "bin", &[0u8, 1, 2, 3, 0xff, 0xfe]);
        match inspect_file(&path, "http://media") {
            PreviewData::Hex { content, .. } => {
                assert!(
                    content.starts_with("00000000  00 01 02 03 ff fe"),
                    "{content}"
                );
            }
            other => panic!("expected hex, got {other:?}"),
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn test_text_unknown_extension_stays_text() {
        let path = temp_file("text", "conf", b"plain words\nsecond line");
        match inspect_file(&path, "http://media") {
            PreviewData::Text { content, .. } => assert!(content.contains("second line")),
            other => panic!("expected text, got {other:?}"),
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn test_known_text_extension_with_binary_content_gets_hex() {
        let path = temp_file("binary_txt", "txt", &[0u8, 0, 0, 7]);
        match inspect_file(&path, "http://media") {
            PreviewData::Hex { content, .. } => {
                assert!(content.starts_with("00000000  00 00 00 07"), "{content}");
            }
            other => panic!("expected hex, got {other:?}"),
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn test_office_previews() {
        use std::io::Write;

        let write_zip = |name: &str, files: &[(&str, &str)]| -> PathBuf {
            let path = temp_file(name, name, b"");
            let file = File::create(&path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            for (entry, content) in files {
                writer.start_file(*entry, options).unwrap();
                writer.write_all(content.as_bytes()).unwrap();
            }
            writer.finish().unwrap();
            path
        };

        let docx = write_zip(
            "docx",
            &[(
                "word/document.xml",
                r#"<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold &amp; text</w:t></w:r></w:p></w:body></w:document>"#,
            )],
        );
        match inspect_file(&docx, "http://media") {
            PreviewData::Text {
                content, is_html, ..
            } => {
                assert!(is_html, "docx should render as HTML");
                assert!(content.contains("<h1>Title</h1>"), "{content}");
                assert!(
                    content.contains("<strong>Bold &amp; text</strong>"),
                    "{content}"
                );
            }
            other => panic!("expected docx html, got {other:?}"),
        }
        let _ = std::fs::remove_file(&docx);

        let xlsx = write_zip(
            "xlsx",
            &[
                (
                    "xl/sharedStrings.xml",
                    r#"<sst><si><t>Header</t></si><si><t>Value &lt;1&gt;</t></si></sst>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    r#"<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row><row r="2"><c r="B2" t="s"><v>1</v></c></row></sheetData></worksheet>"#,
                ),
            ],
        );
        match inspect_file(&xlsx, "http://media") {
            PreviewData::Text {
                content, is_html, ..
            } => {
                assert!(is_html, "xlsx should render as HTML");
                assert!(content.contains("<td>Header</td>"), "{content}");
                assert!(content.contains("<td>42</td>"), "{content}");
                assert!(content.contains("<td>Value &lt;1&gt;</td>"), "{content}");
            }
            other => panic!("expected xlsx html, got {other:?}"),
        }
        let _ = std::fs::remove_file(&xlsx);

        let pptx = write_zip(
            "pptx",
            &[
                (
                    "ppt/slides/slide1.xml",
                    r#"<p:sld><a:t>Slide one</a:t></p:sld>"#,
                ),
                (
                    "ppt/slides/slide2.xml",
                    r#"<p:sld><a:t>Slide two</a:t></p:sld>"#,
                ),
            ],
        );
        match inspect_file(&pptx, "http://media") {
            PreviewData::Text {
                content, is_html, ..
            } => {
                assert!(is_html, "pptx should render as HTML");
                assert!(
                    content.contains("<h3>Слайд 1</h3><p>Slide one</p>"),
                    "{content}"
                );
                assert!(
                    content.contains("<h3>Слайд 2</h3><p>Slide two</p>"),
                    "{content}"
                );
            }
            other => panic!("expected pptx html, got {other:?}"),
        }
        let _ = std::fs::remove_file(&pptx);
    }

    #[test]
    fn test_epub_preview() {
        use std::io::Write;
        let path = temp_file("epub", "epub", b"");
        let file = File::create(&path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        writer
            .start_file("META-INF/container.xml", options)
            .unwrap();
        writer
            .write_all(
                br#"<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            )
            .unwrap();
        writer.start_file("OEBPS/content.opf", options).unwrap();
        writer
            .write_all(
                br#"<package><metadata><dc:title>My Book</dc:title></metadata><manifest><item id="c1" href="Text/chapter1.xhtml" media-type="application/xhtml+xml"/></manifest></package>"#,
            )
            .unwrap();
        writer
            .start_file("OEBPS/Text/chapter1.xhtml", options)
            .unwrap();
        writer
            .write_all(
                br#"<html><body><h1>Chapter One</h1><p>Hello <b>EPUB</b> &amp; world.</p><script>bad()</script></body></html>"#,
            )
            .unwrap();
        writer.finish().unwrap();

        match inspect_file(&path, "http://media") {
            PreviewData::Text { content, .. } => {
                assert!(content.contains("My Book"), "{content}");
                assert!(content.contains("Chapter One"), "{content}");
                assert!(content.contains("Hello EPUB & world."), "{content}");
                assert!(!content.contains("bad()"), "{content}");
            }
            other => panic!("expected text, got {other:?}"),
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn test_html_to_text_unicode_before_script() {
        // U+0130 lowercases to 3 bytes (from 2): indices taken from a
        // lowercased copy used to slice mid-character and panic here.
        let text = html_to_text("\u{0130} <script>bad()</script> visible");
        assert!(text.contains("visible"), "{text:?}");
        assert!(!text.contains("bad()"), "{text:?}");
        assert!(text.contains('\u{0130}'), "{text:?}");
    }
}
