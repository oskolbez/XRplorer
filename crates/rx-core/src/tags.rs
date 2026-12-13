//! Persistent color labels and tags for files and folders.
//!
//! Metadata is keyed by a normalized path (lowercase, backslash separators,
//! no trailing separator) because Windows paths are case-insensitive. The
//! whole store is a small JSON document written atomically next to the app's
//! session file.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

/// Color label ids shared with the UI palette (order is the palette order).
pub const LABEL_COLORS: [&str; 7] = ["red", "orange", "yellow", "green", "blue", "purple", "gray"];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FileMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

impl FileMeta {
    pub fn is_empty(&self) -> bool {
        self.color.is_none()
            && self.tags.is_empty()
            && self.icon.is_none()
            && self.comment.is_none()
    }
}

/// Path key used for lookups: `D:/Pics/A.JPG` and `d:\pics\a.jpg` are the same.
pub fn normalize_key(path: &str) -> String {
    let mut p = path.trim().replace('/', "\\");
    while p.len() > 3 && p.ends_with('\\') {
        p.pop();
    }
    p.to_lowercase()
}

fn normalize_tag(tag: &str) -> Option<String> {
    let t = tag.trim().to_lowercase();
    if t.is_empty() || t.chars().count() > 64 || t.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(t)
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TagStore(BTreeMap<String, FileMeta>);

impl TagStore {
    /// Loads the store; a missing or corrupt file yields an empty store (the
    /// app must still start, and the next save repairs the file).
    pub fn load(path: &Path) -> Self {
        use std::io::Read;
        const MAX_STORE_BYTES: u64 = 32 * 1024 * 1024;
        let Ok(file) = std::fs::File::open(path) else {
            return Self::default();
        };
        let mut data = Vec::new();
        if file.take(MAX_STORE_BYTES + 1).read_to_end(&mut data).is_err()
            || data.len() as u64 > MAX_STORE_BYTES
        {
            return Self::default();
        }
        let mut store: Self = serde_json::from_slice(&data).unwrap_or_default();
        // Re-validate against the same limits the setters enforce, so a
        // hand-edited/imported file cannot smuggle oversized entries in.
        store.0.retain(|_, meta| {
            if let Some(color) = &meta.color {
                if !LABEL_COLORS.contains(&color.as_str()) {
                    meta.color = None;
                }
            }
            meta.tags.retain(|t| normalize_tag(t).is_some());
            meta.tags.sort();
            meta.tags.dedup();
            if let Some(icon) = &meta.icon {
                if icon.chars().count() > 8 || icon.chars().any(|c| c.is_control()) {
                    meta.icon = None;
                }
            }
            if let Some(comment) = &meta.comment {
                if comment.chars().count() > 2000 {
                    meta.comment = None;
                }
            }
            !meta.is_empty()
        });
        store
    }

    /// Serializes the store separately from writing, so callers can
    /// snapshot under a short-lived lock and do disk IO after releasing it.
    pub fn to_bytes(&self) -> Result<Vec<u8>, String> {
        serde_json::to_vec_pretty(self).map_err(|e| e.to_string())
    }

    /// Atomic write: serialize to a uniquely-named sibling temp file, then
    /// rename over the real one so a crash mid-write cannot truncate the
    /// store (and concurrent instances cannot interleave each other's
    /// temp writes).
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let data = self
            .to_bytes()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        Self::write_atomic(path, &data)
    }

    /// Writes pre-serialized `data` to `path` atomically (temp + rename).
    pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        for _ in 0..100 {
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let tmp = path.with_extension(format!("json.tmp{}-{n}", std::process::id()));
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp) {
                Ok(mut file) => {
                    let written = file.write_all(data).and_then(|()| file.sync_all());
                    drop(file);
                    if let Err(e) = written {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(e);
                    }
                    return match std::fs::rename(&tmp, path) {
                        Ok(()) => Ok(()),
                        Err(e) => {
                            let _ = std::fs::remove_file(&tmp);
                            Err(e)
                        }
                    };
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not allocate a unique temp file for the tag store",
        ))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn meta_for(&self, path: &str) -> FileMeta {
        self.0
            .get(&normalize_key(path))
            .cloned()
            .unwrap_or_default()
    }

    /// Sets (or clears with `None`) the color label. Returns true if changed.
    pub fn set_color(&mut self, path: &str, color: Option<&str>) -> bool {
        let key = normalize_key(path);
        let color = color
            .map(|c| c.trim().to_lowercase())
            .filter(|c| LABEL_COLORS.contains(&c.as_str()));
        let changed = {
            let entry = self.0.entry(key.clone()).or_default();
            if entry.color == color {
                false
            } else {
                entry.color = color;
                true
            }
        };
        // Prune even when unchanged: clearing metadata on a never-tagged
        // path must not leave a permanent empty "{}" entry behind.
        self.prune(&key);
        changed
    }

    /// Adds a tag (normalized to lowercase, deduplicated). Returns true if changed.
    pub fn add_tag(&mut self, path: &str, tag: &str) -> bool {
        let Some(tag) = normalize_tag(tag) else {
            return false;
        };
        let key = normalize_key(path);
        let entry = self.0.entry(key).or_default();
        if entry.tags.contains(&tag) {
            return false;
        }
        entry.tags.push(tag);
        entry.tags.sort();
        true
    }

    /// Removes a tag. Returns true if changed.
    pub fn remove_tag(&mut self, path: &str, tag: &str) -> bool {
        let Some(tag) = normalize_tag(tag) else {
            return false;
        };
        let key = normalize_key(path);
        let Some(entry) = self.0.get_mut(&key) else {
            return false;
        };
        let before = entry.tags.len();
        entry.tags.retain(|t| *t != tag);
        let changed = entry.tags.len() != before;
        self.prune(&key);
        changed
    }

    /// Sets (or clears with `None`) a custom icon (emoji/short text).
    /// Invalid icons (too long, control characters) are rejected unchanged.
    /// Returns true if changed.
    pub fn set_icon(&mut self, path: &str, icon: Option<&str>) -> bool {
        let key = normalize_key(path);
        let icon = match icon {
            None => None,
            Some(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.chars().count() > 8 || trimmed.chars().any(|c| c.is_control()) {
                    return false;
                } else {
                    Some(trimmed.to_string())
                }
            }
        };
        let changed = {
            let entry = self.0.entry(key.clone()).or_default();
            if entry.icon == icon {
                false
            } else {
                entry.icon = icon;
                true
            }
        };
        self.prune(&key);
        changed
    }

    /// Sets (or clears with `None`) a free-form comment. Returns true if changed.
    pub fn set_comment(&mut self, path: &str, comment: Option<&str>) -> bool {
        let key = normalize_key(path);
        let comment = match comment {
            None => None,
            Some(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.chars().count() > 2000
                    || trimmed
                        .chars()
                        .any(|c| c.is_control() && c != '\n' && c != '\t')
                {
                    return false;
                } else {
                    Some(trimmed.to_string())
                }
            }
        };
        let changed = {
            let entry = self.0.entry(key.clone()).or_default();
            if entry.comment == comment {
                false
            } else {
                entry.comment = comment;
                true
            }
        };
        self.prune(&key);
        changed
    }

    /// Carries metadata over when a file is renamed or moved. Moving a
    /// folder also remaps every descendant key under it.
    pub fn move_path(&mut self, from: &str, to: &str) {
        let from_key = normalize_key(from);
        let to_key = normalize_key(to);
        if from_key == to_key {
            return;
        }
        if let Some(mut meta) = self.0.remove(&from_key) {
            if let Some(existing) = self.0.get(&to_key) {
                if meta.color.is_none() {
                    meta.color = existing.color.clone();
                }
                if meta.icon.is_none() {
                    meta.icon = existing.icon.clone();
                }
                if meta.comment.is_none() {
                    meta.comment = existing.comment.clone();
                }
                for tag in &existing.tags {
                    if !meta.tags.contains(tag) {
                        meta.tags.push(tag.clone());
                    }
                }
                meta.tags.sort();
            }
            self.0.insert(to_key.clone(), meta);
        }
        // Descendants of a moved folder follow it.
        let prefix = format!("{from_key}\\");
        let descendants: Vec<(String, String)> = self
            .0
            .keys()
            .filter(|k| k.starts_with(&prefix))
            .map(|k| {
                (
                    k.clone(),
                    format!("{to_key}{}", &k[from_key.len()..]),
                )
            })
            .collect();
        for (old_key, new_key) in descendants {
            if let Some(meta) = self.0.remove(&old_key) {
                self.0.insert(new_key, meta);
            }
        }
    }

    /// All known tags, sorted, for autocomplete and the tag dialog.
    pub fn all_tags(&self) -> Vec<String> {
        let mut tags: Vec<String> = self
            .0
            .values()
            .flat_map(|m| m.tags.iter().cloned())
            .collect();
        tags.sort();
        tags.dedup();
        tags
    }

    fn prune(&mut self, key: &str) {
        if self.0.get(key).is_some_and(|m| m.is_empty()) {
            self.0.remove(key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_file(tag: &str) -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "rx_tags_{tag}_{}_{}.json",
            std::process::id(),
            stamp
        ))
    }

    #[test]
    fn test_color_and_tag_lifecycle() {
        let mut store = TagStore::default();
        let path = "C:\\Pics\\a.jpg";

        assert!(store.set_color(path, Some("red")));
        assert!(!store.set_color(path, Some("red")));
        assert_eq!(store.meta_for(path).color.as_deref(), Some("red"));

        assert!(store.add_tag(path, "  Work "));
        assert!(!store.add_tag(path, "work")); // dedupe: nothing changed
        assert!(store.add_tag(path, "holiday"));
        assert_eq!(store.meta_for(path).tags, vec!["holiday", "work"]);

        assert!(store.remove_tag(path, "Work"));
        assert!(!store.remove_tag(path, "work"));
        assert_eq!(store.meta_for(path).tags, vec!["holiday"]);

        assert!(store.set_color(path, None));
        assert_eq!(store.meta_for(path).tags, vec!["holiday"]);
        store.remove_tag(path, "holiday");
        assert_eq!(store.len(), 0, "empty entries must be pruned");
    }

    #[test]
    fn test_paths_are_case_and_separator_insensitive() {
        let mut store = TagStore::default();
        store.set_color("D:/Pics/A.JPG", Some("blue"));
        assert_eq!(
            store.meta_for("d:\\pics\\a.jpg").color.as_deref(),
            Some("blue")
        );
        assert_eq!(
            store.meta_for("D:\\Pics\\A.JPG\\").color.as_deref(),
            Some("blue")
        );
    }

    #[test]
    fn test_unknown_color_is_rejected() {
        let mut store = TagStore::default();
        assert!(!store.set_color("C:\\x", Some("neon")));
        assert_eq!(store.meta_for("C:\\x"), FileMeta::default());
    }

    #[test]
    fn test_icon_lifecycle() {
        let mut store = TagStore::default();
        let path = "C:\\Projects";
        assert!(store.set_icon(path, Some("📁")));
        assert!(!store.set_icon(path, Some("📁")));
        assert_eq!(store.meta_for(path).icon.as_deref(), Some("📁"));
        // Too long or empty icons are rejected.
        assert!(!store.set_icon(path, Some("123456789")));
        assert!(store.set_icon(path, None));
        assert_eq!(store.len(), 0, "clearing the icon prunes the entry");
    }

    #[test]
    fn test_comment_lifecycle() {
        let mut store = TagStore::default();
        let path = "C:\\notes.txt";
        assert!(store.set_comment(path, Some("  important note  ")));
        assert!(!store.set_comment(path, Some("important note")));
        assert_eq!(
            store.meta_for(path).comment.as_deref(),
            Some("important note")
        );
        // Too long comments are rejected without touching the current one.
        assert!(!store.set_comment(path, Some(&"x".repeat(2001))));
        assert_eq!(
            store.meta_for(path).comment.as_deref(),
            Some("important note")
        );
        assert!(store.set_comment(path, None));
        assert_eq!(store.len(), 0, "clearing the comment prunes the entry");
    }

    #[test]
    fn test_persistence_round_trip() {
        let file = temp_file("roundtrip");
        let mut store = TagStore::default();
        store.set_color("C:\\a.txt", Some("green"));
        store.add_tag("C:\\a.txt", "docs");
        store.add_tag("C:\\b", "docs");
        store.add_tag("C:\\b", "media");
        store.save(&file).unwrap();

        let loaded = TagStore::load(&file);
        assert_eq!(loaded.meta_for("c:\\A.TXT").color.as_deref(), Some("green"));
        assert_eq!(loaded.meta_for("C:\\b").tags, vec!["docs", "media"]);
        assert_eq!(loaded.all_tags(), vec!["docs", "media"]);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn test_move_path_carries_metadata() {
        let mut store = TagStore::default();
        store.set_color("C:\\old.txt", Some("red"));
        store.add_tag("C:\\old.txt", "keep");
        store.move_path("C:\\old.txt", "C:\\new.txt");
        assert_eq!(store.meta_for("C:\\old.txt"), FileMeta::default());
        let meta = store.meta_for("C:\\new.txt");
        assert_eq!(meta.color.as_deref(), Some("red"));
        assert_eq!(meta.tags, vec!["keep"]);
    }

    #[test]
    fn test_corrupt_file_loads_empty() {
        let file = temp_file("corrupt");
        std::fs::write(&file, b"{not json").unwrap();
        assert_eq!(TagStore::load(&file).len(), 0);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn test_clearing_untagged_path_does_not_insert_entry() {
        let mut store = TagStore::default();
        assert!(!store.set_color("C:\\never\\tagged.txt", None));
        assert!(!store.set_icon("C:\\never\\tagged.txt", None));
        assert!(!store.set_comment("C:\\never\\tagged.txt", None));
        assert_eq!(store.len(), 0);
    }
}
