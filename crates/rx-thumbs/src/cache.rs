use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct ThumbCache {
    dir: PathBuf,
    conn: Mutex<Connection>,
    max_bytes: AtomicU64,
    total_bytes: AtomicU64,
}

impl ThumbCache {
    /// Locks the connection, recovering from poisoning: one panic while
    /// holding it must not permanently disable the cache.
    fn lock_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn total_add(&self, n: u64) {
        let _ = self.total_bytes.try_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |v| Some(v.saturating_add(n)),
        );
    }

    fn total_sub(&self, n: u64) {
        let _ = self.total_bytes.try_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |v| Some(v.saturating_sub(n)),
        );
    }

    pub fn open(dir: PathBuf, max_bytes: u64) -> Result<Self, String> {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let db_path = dir.join("index.db");
        let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS thumbs (
                 cache_key TEXT PRIMARY KEY,
                 thumb_name TEXT NOT NULL,
                 size_bytes INTEGER NOT NULL,
                 last_accessed INTEGER NOT NULL
             );",
        )
        .map_err(|e| e.to_string())?;

        let total: i64 = conn
            .query_row("SELECT COALESCE(SUM(size_bytes), 0) FROM thumbs", [], |r| {
                r.get(0)
            })
            .unwrap_or(0);

        Ok(Self {
            dir,
            conn: Mutex::new(conn),
            max_bytes: AtomicU64::new(max_bytes),
            total_bytes: AtomicU64::new(total.max(0) as u64),
        })
    }

    pub fn make_key(path: &str, mtime_ms: u64, file_size: u64, px: u32) -> String {
        let mut hasher = Sha256::new();
        hasher.update(path.as_bytes());
        hasher.update(mtime_ms.to_le_bytes());
        hasher.update(file_size.to_le_bytes());
        hasher.update(px.to_le_bytes());
        let digest = hasher.finalize();
        digest.iter().map(|b| format!("{b:02x}")).collect()
    }

    pub fn get(&self, key: &str) -> Option<PathBuf> {
        let conn = self.lock_conn();
        let (thumb_name, size, last_accessed): (String, i64, i64) = conn
            .query_row(
                "SELECT thumb_name, size_bytes, last_accessed FROM thumbs WHERE cache_key = ?1",
                params![key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .ok()?;

        let full = self.dir.join(&thumb_name);
        if full.exists() {
            // Throttle the LRU touch: a write per hit serializes every
            // cache lookup on the connection lock. One update per minute
            // per entry keeps eviction order accurate enough.
            let now = now_ms();
            if now - last_accessed > 60_000 {
                let _ = conn.execute(
                    "UPDATE thumbs SET last_accessed = ?1 WHERE cache_key = ?2",
                    params![now, key],
                );
            }
            Some(full)
        } else {
            let _ = conn.execute("DELETE FROM thumbs WHERE cache_key = ?1", params![key]);
            self.total_sub(size.max(0) as u64);
            None
        }
    }

    pub fn delete(&self, key: &str) {
        let conn = self.lock_conn();
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT thumb_name, size_bytes FROM thumbs WHERE cache_key = ?1",
                params![key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        if let Some((name, size)) = row {
            let _ = conn.execute("DELETE FROM thumbs WHERE cache_key = ?1", params![key]);
            self.total_sub(size.max(0) as u64);
            let _ = std::fs::remove_file(self.dir.join(name));
        }
    }

    pub fn put(&self, key: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        use std::sync::atomic::AtomicUsize;
        static PUT_SEQ: AtomicUsize = AtomicUsize::new(0);
        let ext = detect_image_ext(bytes);
        let thumb_name = format!("{key}.{ext}");
        let full = self.dir.join(&thumb_name);
        // Write the file OUTSIDE the connection lock (unique temp name +
        // rename, so concurrent puts never interleave and readers never
        // see a half-written thumbnail); only the DB insert/accounting
        // below is serialized. Holding the lock across file IO capped
        // thumbnail throughput at one write at a time.
        let tmp = self.dir.join(format!(
            "{thumb_name}.tmp{}-{}",
            std::process::id(),
            PUT_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        if let Err(e) = std::fs::write(&tmp, bytes) {
            return Err(e.to_string());
        }
        if let Err(e) = std::fs::rename(&tmp, &full) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
        let conn = self.lock_conn();

        let now = now_ms();
        let len = bytes.len() as i64;
        let old: Option<(String, i64)> = conn
            .query_row(
                "SELECT thumb_name, size_bytes FROM thumbs WHERE cache_key = ?1",
                params![key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        if let Err(e) = conn.execute(
            "INSERT OR REPLACE INTO thumbs (cache_key, thumb_name, size_bytes, last_accessed)
             VALUES (?1, ?2, ?3, ?4)",
            params![key, thumb_name, len, now],
        ) {
            let _ = std::fs::remove_file(&full);
            return Err(e.to_string());
        }
        if let Some((old_name, old_size)) = old {
            if old_name != thumb_name {
                let _ = std::fs::remove_file(self.dir.join(old_name));
            }
            let delta = len - old_size;
            if delta >= 0 {
                self.total_add(delta as u64);
            } else {
                self.total_sub((-delta) as u64);
            }
        } else {
            self.total_add(len.max(0) as u64);
        }
        if self.total_bytes.load(Ordering::Relaxed) > self.max_bytes.load(Ordering::Relaxed) {
            self.evict_if_needed(&conn, Some(key));
        }
        // Eviction may have deleted this very entry (single thumbnail
        // larger than the whole cache): do not hand back a dead path.
        if !full.exists() {
            return Err("thumbnail exceeds cache limit".to_string());
        }
        Ok(full)
    }

    pub fn max_bytes(&self) -> u64 {
        self.max_bytes.load(Ordering::Relaxed)
    }

    pub fn set_max_bytes(&self, bytes: u64) {
        self.max_bytes
            .store(bytes.max(16 * 1024 * 1024), Ordering::Relaxed);
        let conn = self.lock_conn();
        self.evict_if_needed(&conn, None);
    }

    /// Returns (total bytes on disk, number of cached thumbnails).
    pub fn stats(&self) -> (u64, u64) {
        let conn = self.lock_conn();
        let count = conn
            .query_row("SELECT COUNT(*) FROM thumbs", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0)
            .max(0) as u64;
        (self.total_bytes.load(Ordering::Relaxed), count)
    }

    pub fn clear(&self) {
        let conn = self.lock_conn();
        let _ = conn.execute("DELETE FROM thumbs", []);
        if let Ok(read_dir) = std::fs::read_dir(&self.dir) {
            for item in read_dir.flatten() {
                let name = item.file_name();
                let name = name.to_string_lossy();
                if name == "index.db" || name.starts_with("index.db-") {
                    continue;
                }
                let _ = std::fs::remove_file(item.path());
            }
        }
        self.total_bytes.store(0, Ordering::Relaxed);
    }

    fn evict_if_needed(&self, conn: &Connection, exclude_key: Option<&str>) {
        let max_bytes = self.max_bytes.load(Ordering::Relaxed);
        let target = (max_bytes as f64 * 0.8) as u64;
        let mut current = self.total_bytes.load(Ordering::Relaxed);
        if current <= max_bytes {
            return;
        }
        let to_delete: Vec<(String, String)> = {
            let Ok(mut stmt) = conn.prepare(
                "SELECT cache_key, thumb_name, size_bytes FROM thumbs ORDER BY last_accessed ASC, cache_key ASC",
            ) else {
                return;
            };
            let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            }) else {
                return;
            };
            let mut to_delete = Vec::new();
            for row in rows.flatten() {
                // Never evict the entry just inserted by the current put:
                // with coarse timestamps it can tie-sort first.
                if exclude_key == Some(row.0.as_str()) {
                    continue;
                }
                if current <= target {
                    break;
                }
                current = current.saturating_sub(row.2.max(0) as u64);
                to_delete.push((row.0, row.1));
            }
            to_delete
        };
        for (key, name) in to_delete {
            let _ = std::fs::remove_file(self.dir.join(name));
            let _ = conn.execute("DELETE FROM thumbs WHERE cache_key = ?1", params![key]);
        }
        self.total_bytes.store(current, Ordering::Relaxed);
    }
}

fn detect_image_ext(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "jpg"
    } else if bytes.starts_with(b"\x89PNG") {
        "png"
    } else if bytes.starts_with(b"GIF8") {
        "gif"
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "webp"
    } else {
        "bin"
    }
}

/// Millisecond timestamps: second granularity made whole batches tie on
/// `last_accessed`, letting LRU eviction pick just-inserted entries.
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
