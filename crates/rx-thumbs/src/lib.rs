pub mod cache;
pub mod extract;

use cache::ThumbCache;
use extract::extract_thumbnail_png;
use rayon::ThreadPool;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbRequest {
    pub path: String,
    pub extension: String,
    pub mtime_ms: u64,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbReady {
    pub epoch: u64,
    pub file_path: String,
    pub thumb_path: String,
    pub mtime_ms: u64,
    pub size: u64,
    pub px: u32,
    pub done: usize,
    pub total: usize,
}

pub struct ThumbnailPool {
    cache: Arc<ThumbCache>,
    pool: ThreadPool,
    epoch: Arc<AtomicU64>,
    high_quality: Arc<AtomicBool>,
    /// Serializes "check epoch + fire callback" against `cancel()` so a
    /// cancelled batch can never deliver a stale callback (TOCTOU).
    epoch_gate: Arc<std::sync::Mutex<()>>,
}

impl ThumbnailPool {
    pub fn new(cache_dir: PathBuf, max_bytes: u64, threads: usize) -> Result<Self, String> {
        let cache = Arc::new(ThumbCache::open(cache_dir, max_bytes)?);
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads.max(2))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            cache,
            pool,
            epoch: Arc::new(AtomicU64::new(1)),
            high_quality: Arc::new(AtomicBool::new(false)),
            epoch_gate: Arc::new(std::sync::Mutex::new(())),
        })
    }

    pub fn next_epoch(&self) -> u64 {
        let _guard = self.epoch_gate.lock().unwrap_or_else(|e| e.into_inner());
        self.epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Invalidates all queued/running thumbnail jobs (used on navigation).
    pub fn cancel(&self) -> u64 {
        self.next_epoch()
    }

    pub fn cache_stats(&self) -> (u64, u64) {
        self.cache.stats()
    }

    pub fn cache_limit(&self) -> u64 {
        self.cache.max_bytes()
    }

    pub fn set_cache_limit(&self, bytes: u64) {
        self.cache.set_max_bytes(bytes);
    }

    pub fn set_quality(&self, high_quality: bool) {
        self.high_quality.store(high_quality, Ordering::SeqCst);
    }

    pub fn clear_cache(&self) {
        // In-flight jobs must not resurrect cleared entries via cache.put.
        self.cancel();
        self.cache.clear();
    }

    pub fn submit_batch<F>(
        &self,
        items: Vec<ThumbRequest>,
        px: u32,
        high_quality: bool,
        on_ready: F,
    ) -> u64
    where
        F: Fn(ThumbReady) + Send + Sync + 'static,
    {
        // Do not bump the epoch here: several batches (e.g. both panes) may run
        // concurrently. Cancellation happens explicitly via `cancel()`.
        let epoch = self.epoch.load(Ordering::SeqCst);
        // Single-flight within the batch: duplicate cache keys (same file
        // or same icon extension) are extracted once, not per request.
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let items: Vec<ThumbRequest> = items
            .into_iter()
            .filter(|item| {
                let icon_only = extract::is_icon_only(&item.extension);
                let (key_path, key_mtime, key_size) = if icon_only {
                    (format!("icon:{}", item.extension), 0, 0)
                } else {
                    (item.path.clone(), item.mtime_ms, item.size)
                };
                let mut key = ThumbCache::make_key(&key_path, key_mtime, key_size, px);
                if !icon_only && high_quality {
                    key.push_str("|hq");
                }
                seen.insert(key)
            })
            .collect();
        let total = items.len();
        if total == 0 {
            return epoch;
        }
        let done = Arc::new(AtomicUsize::new(0));
        let on_ready = Arc::new(on_ready);

        for item in items {
            let cache = Arc::clone(&self.cache);
            let current_epoch = Arc::clone(&self.epoch);
            let epoch_gate = Arc::clone(&self.epoch_gate);
            let done = Arc::clone(&done);
            let on_ready = Arc::clone(&on_ready);

            self.pool.spawn(move || {
                if current_epoch.load(Ordering::Relaxed) != epoch {
                    return;
                }

                let icon_only = extract::is_icon_only(&item.extension);
                let (key_path, key_mtime, key_size) = if icon_only {
                    (format!("icon:{}", item.extension), 0, 0)
                } else {
                    (item.path.clone(), item.mtime_ms, item.size)
                };
                let mut key = ThumbCache::make_key(&key_path, key_mtime, key_size, px);
                if high_quality && !icon_only {
                    key.push_str("|hq");
                }
                let is_stale = || current_epoch.load(Ordering::Relaxed) != epoch;
                let thumb_path = if let Some(cached) = cache.get(&key) {
                    Some(cached)
                } else {
                    match extract_thumbnail_png(
                        PathBuf::from(&item.path).as_path(),
                        &item.extension,
                        px,
                        high_quality,
                        &is_stale,
                    ) {
                        // Recheck before caching: a job cancelled during
                        // extraction must not put (and possibly evict
                        // current thumbnails) after navigation.
                        Ok(bytes) if !is_stale() => match cache.put(&key, &bytes) {
                            Ok(p) => {
                                if is_stale() {
                                    cache.delete(&key);
                                    None
                                } else {
                                    Some(p)
                                }
                            }
                            Err(_) => None,
                        },
                        _ => None,
                    }
                };

                let finished = done.fetch_add(1, Ordering::SeqCst) + 1;
                // Gate check+callback against cancel(): either the epoch
                // is still current and the callback fires, or cancel()
                // wins and nothing is delivered for this stale job.
                let _gate = epoch_gate.lock().unwrap_or_else(|e| e.into_inner());
                if current_epoch.load(Ordering::Relaxed) != epoch {
                    return;
                }

                on_ready(ThumbReady {
                    epoch,
                    file_path: item.path,
                    thumb_path: thumb_path
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    mtime_ms: item.mtime_ms,
                    size: item.size,
                    px,
                    done: finished,
                    total,
                });
            });
        }

        epoch
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageFormat, RgbaImage};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[cfg(windows)]
    #[test]
    fn test_shell_icon_extraction() {
        let base = std::env::temp_dir().join(format!(
            "rx_icon_test_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        for ext in ["txt", "zip", "pdf", "md"] {
            let path = base.join(format!("sample.{ext}"));
            std::fs::write(&path, b"hello world").unwrap();
            let result = extract_thumbnail_png(&path, ext, 64, false, &|| false);
            assert!(result.is_ok(), "{ext} icon extraction failed: {result:?}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_image_thumbnail_and_cache() {
        let base = std::env::temp_dir().join(format!(
            "rx_thumbs_test_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let cache_dir = base.join("cache");
        std::fs::create_dir_all(&base).unwrap();

        let img_path = base.join("test.png");
        let img = RgbaImage::new(400, 300);
        img.save_with_format(&img_path, ImageFormat::Png).unwrap();

        let cache = ThumbCache::open(cache_dir, 10 * 1024 * 1024).unwrap();
        let bytes = extract_thumbnail_png(&img_path, "png", 128, false, &|| false).unwrap();
        assert!(!bytes.is_empty());

        let key = ThumbCache::make_key("test.png", 1, 100, 128);
        let saved = cache.put(&key, &bytes).unwrap();
        assert!(saved.exists());
        assert_eq!(cache.get(&key).unwrap(), saved);

        // A JPEG payload must be stored with a .jpg extension, not .png.
        let jpeg_key = ThumbCache::make_key("test2.jpg", 1, 100, 128);
        let jpeg_bytes = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        let jpeg_path = cache.put(&jpeg_key, &jpeg_bytes).unwrap();
        assert_eq!(jpeg_path.extension().unwrap(), "jpg");

        let (bytes, count) = cache.stats();
        assert_eq!(count, 2);
        assert!(bytes > 0);
        cache.clear();
        assert_eq!(cache.stats(), (0, 0));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_cancel_invalidates_epoch() {
        let base = std::env::temp_dir().join(format!(
            "rx_thumbs_cancel_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let pool = ThumbnailPool::new(base.clone(), 1024 * 1024, 2).unwrap();
        let before = pool.submit_batch(Vec::new(), 128, false, |_| {});
        let after = pool.cancel();
        assert!(after > before);
        let _ = std::fs::remove_dir_all(&base);
    }
}
