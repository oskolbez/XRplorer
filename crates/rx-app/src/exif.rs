//! Minimal EXIF reader for JPEG/TIFF DateTimeOriginal.

use std::path::Path;

pub fn exif_date(path: &Path) -> Option<String> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(extension.as_str(), "jpg" | "jpeg" | "jfif" | "tif" | "tiff") {
        return None;
    }
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?;
    let mut buffer = vec![0u8; 256 * 1024];
    // Loop: a single read can return short on network filesystems.
    let mut read = 0usize;
    while read < buffer.len() {
        match file.read(&mut buffer[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(_) => break,
        }
    }
    buffer.truncate(read);
    parse(&buffer)
}

fn parse(data: &[u8]) -> Option<String> {
    if data.len() < 4 {
        return None;
    }
    if &data[0..2] == b"II" || &data[0..2] == b"MM" {
        return parse_tiff(data);
    }
    if data[0] != 0xFF || data[1] != 0xD8 {
        return None;
    }
    let mut offset = 2usize;
    while offset + 4 <= data.len() {
        if data[offset] != 0xFF {
            break;
        }
        let marker = data[offset + 1];
        if marker == 0xDA {
            break;
        }
        let length = u16::from_be_bytes([data[offset + 2], data[offset + 3]]) as usize;
        if length < 2 || offset + 2 + length > data.len() {
            break;
        }
        if marker == 0xE1 {
            let segment = &data[offset + 4..offset + 2 + length];
            if segment.len() > 6 && &segment[..6] == b"Exif\0\0" {
                return parse_tiff(&segment[6..]);
            }
        }
        offset += 2 + length;
    }
    None
}

fn parse_tiff(tiff: &[u8]) -> Option<String> {
    if tiff.len() < 8 {
        return None;
    }
    let little = match &tiff[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let rd16 = |offset: usize| -> Option<u16> {
        let bytes = tiff.get(offset..offset + 2)?;
        Some(if little {
            u16::from_le_bytes([bytes[0], bytes[1]])
        } else {
            u16::from_be_bytes([bytes[0], bytes[1]])
        })
    };
    let rd32 = |offset: usize| -> Option<u32> {
        let bytes = tiff.get(offset..offset + 4)?;
        Some(if little {
            u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        } else {
            u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        })
    };
    if rd16(2)? != 42 {
        return None;
    }
    let ifd0 = rd32(4)? as usize;
    let mut exif_ifd = 0usize;
    let mut fallback = None;
    let count = rd16(ifd0)? as usize;
    for index in 0..count {
        let entry = ifd0 + 2 + index * 12;
        let tag = rd16(entry)?;
        let value_count = rd32(entry + 4)? as usize;
        let value = rd32(entry + 8)? as usize;
        if tag == 0x8769 {
            exif_ifd = value;
        } else if tag == 0x0132 {
            fallback = read_ascii(
                tiff,
                if value_count > 4 { value } else { entry + 8 },
                value_count,
            );
        }
    }
    if exif_ifd > 0 {
        let count = rd16(exif_ifd)? as usize;
        for index in 0..count {
            let entry = exif_ifd + 2 + index * 12;
            let tag = rd16(entry)?;
            let value_count = rd32(entry + 4)? as usize;
            let value = rd32(entry + 8)? as usize;
            if tag == 0x9003 || tag == 0x9004 {
                if let Some(date) = read_ascii(
                    tiff,
                    if value_count > 4 { value } else { entry + 8 },
                    value_count,
                ) {
                    return Some(date);
                }
            }
        }
    }
    fallback
}

fn read_ascii(tiff: &[u8], offset: usize, count: usize) -> Option<String> {
    if offset >= tiff.len() {
        return None;
    }
    let end = (offset + count).min(tiff.len());
    let text = String::from_utf8_lossy(&tiff[offset..end]);
    let cleaned = text.trim_matches('\0').trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exif_jpeg(date: &str) -> Vec<u8> {
        let date_bytes = format!("{date}\0").into_bytes();
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        // IFD0 at 8: one entry (ExifIFD pointer) + next offset.
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x8769u16.to_le_bytes());
        tiff.extend_from_slice(&4u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&26u32.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        // Exif IFD at 26: one entry (DateTimeOriginal) + next offset.
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x9003u16.to_le_bytes());
        tiff.extend_from_slice(&2u16.to_le_bytes());
        tiff.extend_from_slice(&(date_bytes.len() as u32).to_le_bytes());
        tiff.extend_from_slice(&44u32.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        while tiff.len() < 44 {
            tiff.push(0);
        }
        tiff.extend_from_slice(&date_bytes);

        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        let payload_len = 2 + 6 + tiff.len();
        jpeg.extend_from_slice(&(payload_len as u16).to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&tiff);
        jpeg
    }

    #[test]
    fn parses_datetime_original() {
        let data = exif_jpeg("2023:05:01 12:34:56");
        assert_eq!(parse(&data).as_deref(), Some("2023:05:01 12:34:56"));
    }

    #[test]
    fn rejects_non_exif() {
        assert!(parse(&[0xFF, 0xD8, 0xFF, 0xDA]).is_none());
        assert!(parse(b"plain text").is_none());
    }
}
