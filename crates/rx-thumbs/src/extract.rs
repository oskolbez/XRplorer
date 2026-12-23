use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, RgbaImage};
use std::io::Cursor;
use std::path::Path;

pub fn is_raster_image(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "jfif" | "webp" | "bmp" | "gif" | "ico")
}

/// Reads only the image header to get its dimensions.
pub fn image_dimensions(path: &Path) -> Option<(u32, u32)> {
    let reader = image::ImageReader::open(path)
        .ok()?
        .with_guessed_format()
        .ok()?;
    reader.into_dimensions().ok()
}

pub fn is_video(ext: &str) -> bool {
    matches!(
        ext,
        "mp4" | "mkv" | "webm" | "avi" | "mov" | "wmv" | "m4v" | "ts" | "mts" | "m2ts" | "flv"
    )
}

/// True when the file has no real thumbnail provider and should fall back to
/// its shell file-type icon (cached per extension).
pub fn is_icon_only(ext: &str) -> bool {
    !is_raster_image(ext) && !is_video(ext)
}

pub fn extract_thumbnail_png(
    path: &Path,
    ext: &str,
    px: u32,
    high_quality: bool,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<u8>, String> {
    if is_raster_image(ext) {
        if let Ok(bytes) = extract_with_image_crate(path, px, high_quality) {
            return Ok(bytes);
        }
    }
    if is_video(ext) {
        if let Ok(bytes) = extract_with_windows_shell(path, px, false, cancelled) {
            return Ok(bytes);
        }
    }
    // File-type icon for documents, archives, executables, and as a fallback
    // when a video has no thumbnail provider.
    extract_with_windows_shell(path, px, true, cancelled)
}

fn extract_with_image_crate(path: &Path, px: u32, high_quality: bool) -> Result<Vec<u8>, String> {
    // Dimension pre-check (header only): a crafted 100MP+ image must not
    // force a huge allocation just to produce a thumbnail.
    if let Some((w, h)) = image_dimensions(path) {
        let pixels = (w as u64).saturating_mul(h as u64);
        if pixels > 100_000_000 || w > 65_536 || h > 65_536 {
            return Err(format!("image too large: {w}x{h}"));
        }
    }
    let mut reader = image::ImageReader::open(path)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(65_536);
    limits.max_image_height = Some(65_536);
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().map_err(|e| e.to_string())?;
    // For ultra-tall strips (webtoons/manhwa), crop the top section instead
    // of squashing the whole strip down to a thin unreadable sliver.
    let source = if img.height() > img.width().saturating_mul(3) && img.width() > 0 {
        let crop_h = img.width().saturating_mul(3).saturating_div(2).min(img.height());
        img.crop_imm(0, 0, img.width(), crop_h)
    } else {
        img
    };
    let thumb = if high_quality {
        source.resize(px, px, FilterType::Lanczos3)
    } else {
        source.thumbnail(px, px)
    };
    let mut out = Cursor::new(Vec::new());
    let has_alpha = matches!(
        thumb.color(),
        image::ColorType::Rgba8
            | image::ColorType::Rgba16
            | image::ColorType::La8
            | image::ColorType::La16
    );
    if has_alpha {
        thumb
            .write_to(&mut out, ImageFormat::Png)
            .map_err(|e| e.to_string())?;
    } else {
        thumb
            .to_rgb8()
            .write_to(&mut out, ImageFormat::Jpeg)
            .map_err(|e| e.to_string())?;
    }
    Ok(out.into_inner())
}

#[cfg(windows)]
fn shell_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

#[cfg(windows)]
fn extract_with_windows_shell(
    path: &Path,
    px: u32,
    icon_only: bool,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<u8>, String> {
    let _shell_guard = shell_lock().lock().unwrap_or_else(|e| e.into_inner());
    // Jobs queued on the global shell lock may have been cancelled while
    // waiting (navigation): don't spend extraction work on them.
    if cancelled() {
        return Err("cancelled".into());
    }
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, SelectObject, BITMAP,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
        SIIGBF_THUMBNAILONLY,
    };

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let _guard = if hr.is_ok() { Some(ComGuard) } else { None };

        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);

        let factory: IShellItemImageFactory =
            SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None)
                .map_err(|e| format!("SHCreateItemFromParsingName: {e}"))?;

        let size = SIZE {
            cx: px as i32,
            cy: px as i32,
        };

        let hbmp: HBITMAP = if icon_only {
            match factory.GetImage(size, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK) {
                Ok(b) => b,
                Err(_) => factory
                    .GetImage(size, SIIGBF_BIGGERSIZEOK)
                    .map_err(|e| format!("GetImage(icon): {e}"))?,
            }
        } else {
            match factory.GetImage(size, SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK) {
                Ok(b) => b,
                Err(_) => factory
                    .GetImage(size, SIIGBF_BIGGERSIZEOK)
                    .map_err(|e| format!("GetImage: {e}"))?,
            }
        };

        struct BitmapGuard(HBITMAP);
        impl Drop for BitmapGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = DeleteObject(self.0);
                }
            }
        }
        let _bmp_guard = BitmapGuard(hbmp);

        let mut bm = BITMAP::default();
        if GetObjectW(
            hbmp,
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bm as *mut _ as *mut _),
        ) == 0
        {
            return Err("GetObjectW failed".into());
        }

        let width = bm.bmWidth;
        // i32::MIN.abs() would panic (debug) / wrap (release): reject it.
        let Some(height) = bm.bmHeight.checked_abs() else {
            return Err("Invalid bitmap height".into());
        };
        if width <= 0 || height <= 0 {
            return Err("Empty bitmap".into());
        }
        // Checked pixel/byte counts with an absolute cap: a shell provider
        // (BIGGERSIZEOK / third-party) returning a gigantic bitmap must
        // not wrap the allocation size or force an unbounded Vec that
        // GetDIBits would then overflow.
        let Some(pixel_bytes) = (width as u64)
            .checked_mul(height as u64)
            .and_then(|px| px.checked_mul(4))
        else {
            return Err("Bitmap too large".into());
        };
        const MAX_PIXEL_BYTES: u64 = 4096 * 4096 * 4;
        if pixel_bytes > MAX_PIXEL_BYTES {
            return Err("Bitmap too large".into());
        }

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let hdc = CreateCompatibleDC(None);
        if hdc.is_invalid() {
            return Err("CreateCompatibleDC failed".into());
        }
        // RAII: the DC is released even if something below panics.
        struct DcGuard(windows::Win32::Graphics::Gdi::HDC);
        impl Drop for DcGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = DeleteDC(self.0);
                }
            }
        }
        let dc_guard = DcGuard(hdc);
        let old = SelectObject(hdc, hbmp);
        let mut pixels = vec![0u8; pixel_bytes as usize];
        let lines = GetDIBits(
            hdc,
            hbmp,
            0,
            height as u32,
            Some(pixels.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        SelectObject(hdc, old);
        drop(dc_guard);

        if lines == 0 {
            return Err("GetDIBits failed".into());
        }

        // BGRA -> RGBA
        for chunk in pixels.as_chunks_mut::<4>().0 {
            chunk.swap(0, 2);
        }

        let rgba = RgbaImage::from_raw(width as u32, height as u32, pixels)
            .ok_or_else(|| "Invalid RGBA buffer".to_string())?;
        let dyn_img = DynamicImage::ImageRgba8(rgba);
        let mut out = Cursor::new(Vec::new());
        dyn_img
            .write_to(&mut out, ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        Ok(out.into_inner())
    }
}

#[cfg(not(windows))]
fn extract_with_windows_shell(
    _path: &Path,
    _px: u32,
    _icon_only: bool,
    _cancelled: &dyn Fn() -> bool,
) -> Result<Vec<u8>, String> {
    Err("Not supported on non-Windows".into())
}
