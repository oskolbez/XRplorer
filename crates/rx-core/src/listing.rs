use crate::{CoreError, Result};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_hidden: bool,
    pub size: u64,
    pub modified_ms: u64,
    pub created_ms: u64,
    pub attributes: String,
    pub extension: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveInfo {
    pub name: String,
    pub path: String,
    pub free_bytes: u64,
    pub total_bytes: u64,
    /// Volume label (Windows), empty when unavailable.
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirStats {
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    pub pattern: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
    #[serde(default = "default_max_depth")]
    pub max_depth: usize,
    #[serde(default)]
    pub show_hidden: bool,
    /// Case-sensitive name matching (default: case-insensitive).
    #[serde(default)]
    pub match_case: bool,
    /// Inclusive lower/upper bounds for the file size in bytes.
    #[serde(default)]
    pub min_size: Option<u64>,
    #[serde(default)]
    pub max_size: Option<u64>,
    /// Descend into symlinked/junction directories during recursive
    /// search (cycle-safe via a visited-canonical set).
    #[serde(default)]
    pub follow_links: bool,
    /// Inclusive bounds for the modification time (Unix milliseconds).
    #[serde(default)]
    pub modified_after_ms: Option<u64>,
    #[serde(default)]
    pub modified_before_ms: Option<u64>,
    /// Wall-clock budget for the walk (and, for duplicates, hashing).
    /// On expiry the partial results collected so far are returned.
    #[serde(default = "default_search_duration_ms")]
    pub max_duration_ms: u64,
}

fn default_search_duration_ms() -> u64 {
    30_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub size: u64,
    pub files: Vec<FileEntry>,
}

fn default_max_results() -> usize {
    2000
}

fn default_max_depth() -> usize {
    64
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            pattern: String::new(),
            extensions: Vec::new(),
            max_results: default_max_results(),
            max_depth: default_max_depth(),
            show_hidden: false,
            match_case: false,
            min_size: None,
            max_size: None,
            follow_links: false,
            modified_after_ms: None,
            modified_before_ms: None,
            max_duration_ms: default_search_duration_ms(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SortField {
    Name,
    Size,
    Modified,
    Extension,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SortOrder {
    Asc,
    Desc,
}

pub fn list_directory(path: &Path, show_hidden: bool) -> Result<Vec<FileEntry>> {
    if !path.exists() {
        return Err(CoreError::InvalidPath(path.display().to_string()));
    }
    let read_dir = std::fs::read_dir(path)?;
    let mut entries = Vec::with_capacity(128);

    for item in read_dir.flatten() {
        let entry_path = item.path();
        let name = item.file_name().to_string_lossy().into_owned();
        // metadata() follows links: a broken symlink errors there but is
        // still a real directory entry - list it from its lstat facts
        // instead of silently dropping it.
        let meta = item.metadata().ok();
        let link_meta = if meta.is_none() {
            std::fs::symlink_metadata(&entry_path).ok()
        } else {
            None
        };
        let is_hidden = match (&meta, &link_meta) {
            (Some(m), _) => is_entry_hidden(&name, m),
            (None, Some(m)) => is_entry_hidden(&name, m),
            (None, None) => name.starts_with('.'),
        };
        if !show_hidden && is_hidden {
            continue;
        }
        let is_dir = match (&meta, item.file_type()) {
            (Some(m), _) => m.is_dir(),
            _ => item.file_type().map(|t| t.is_dir()).unwrap_or(false),
        };
        let size = match &meta {
            Some(m) if !is_dir => m.len(),
            _ => 0,
        };
        let modified_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let created_ms = meta.as_ref().map(created_ms).unwrap_or(0);
        let attributes = match (&meta, &link_meta) {
            (Some(m), _) => attributes_string(m, is_dir),
            (None, Some(m)) => attributes_string(m, is_dir),
            (None, None) => {
                if is_dir {
                    "D".to_string()
                } else {
                    String::new()
                }
            }
        };
        let extension = if is_dir {
            String::new()
        } else {
            entry_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default()
        };

        entries.push(FileEntry {
            name,
            path: entry_path.to_string_lossy().into_owned(),
            is_dir,
            is_hidden,
            size,
            modified_ms,
            created_ms,
            attributes,
            extension,
        });
    }

    Ok(entries)
}

#[cfg(windows)]
pub(crate) fn is_entry_hidden(name: &str, meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
    let attrs = meta.file_attributes();
    (attrs & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)) != 0 || name.starts_with('.')
}

#[cfg(windows)]
fn attributes_string(meta: &std::fs::Metadata, is_dir: bool) -> String {
    use std::os::windows::fs::MetadataExt;
    let attrs = meta.file_attributes();
    let mut out = String::new();
    if is_dir {
        out.push('D');
    }
    if attrs & 0x1 != 0 {
        out.push('R');
    }
    if attrs & 0x2 != 0 {
        out.push('H');
    }
    if attrs & 0x4 != 0 {
        out.push('S');
    }
    if attrs & 0x20 != 0 {
        out.push('A');
    }
    if attrs & 0x400 != 0 {
        out.push('L');
    }
    if attrs & 0x40 != 0 {
        out.push('O');
    }
    out
}

#[cfg(not(windows))]
fn attributes_string(_meta: &std::fs::Metadata, is_dir: bool) -> String {
    if is_dir {
        "D".to_string()
    } else {
        String::new()
    }
}

fn created_ms(meta: &std::fs::Metadata) -> u64 {
    meta.created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(not(windows))]
pub(crate) fn is_entry_hidden(name: &str, _meta: &std::fs::Metadata) -> bool {
    name.starts_with('.')
}

/// Sorts by one or more keys; the first key is the primary sort. Remaining
/// ties fall back to the natural name order. Folders stay on top.
pub fn sort_entries_by(entries: &mut [FileEntry], keys: &[(SortField, SortOrder)]) {
    sort_entries_by_with(entries, keys, true);
}

/// Like [`sort_entries_by`], but lets the caller disable the "folders first"
/// rule so folders sort together with files.
pub fn sort_entries_by_with(
    entries: &mut [FileEntry],
    keys: &[(SortField, SortOrder)],
    folders_first: bool,
) {
    sort_entries_by_with_opts(entries, keys, folders_first, false, false);
}

/// Extended sort: `folders_always_asc` keeps folders in ascending name
/// order regardless of the primary sort direction; `by_base` sorts names
/// by their stem (without extension) for the Name key.
pub fn sort_entries_by_with_opts(
    entries: &mut [FileEntry],
    keys: &[(SortField, SortOrder)],
    folders_first: bool,
    folders_always_asc: bool,
    by_base: bool,
) {
    fn base_of(name: &str) -> &str {
        match name.rfind('.') {
            Some(i) if i > 0 => &name[..i],
            _ => name,
        }
    }
    entries.sort_by(|a, b| {
        if folders_first {
            match (a.is_dir, b.is_dir) {
                (true, false) => return Ordering::Less,
                (false, true) => return Ordering::Greater,
                (true, true) if folders_always_asc => {
                    return natural_cmp(&a.name, &b.name);
                }
                _ => {}
            }
        }

        for (field, order) in keys {
            let cmp = match field {
                SortField::Name => {
                    if by_base {
                        natural_cmp(base_of(&a.name), base_of(&b.name))
                    } else {
                        natural_cmp(&a.name, &b.name)
                    }
                }
                SortField::Size => a.size.cmp(&b.size),
                SortField::Modified => a.modified_ms.cmp(&b.modified_ms),
                SortField::Extension => a.extension.cmp(&b.extension),
            };
            let cmp = match order {
                SortOrder::Asc => cmp,
                SortOrder::Desc => cmp.reverse(),
            };
            if cmp != Ordering::Equal {
                return cmp;
            }
        }
        natural_cmp(&a.name, &b.name)
    });
}

pub fn sort_entries(entries: &mut [FileEntry], field: SortField, order: SortOrder) {
    sort_entries_by(entries, &[(field, order)]);
}

pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut ia = a.chars().peekable();
    let mut ib = b.chars().peekable();

    while let (Some(&ca), Some(&cb)) = (ia.peek(), ib.peek()) {
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let na = consume_number(&mut ia);
            let nb = consume_number(&mut ib);
            // Digit strings with leading zeros stripped: longer means
            // larger, then lexicographic - correct for arbitrarily long
            // runs (no u64 saturation ties).
            let ord = na.len().cmp(&nb.len()).then_with(|| na.cmp(&nb));
            match ord {
                Ordering::Equal => continue,
                non_eq => return non_eq,
            }
        }
        let la = ca.to_lowercase().next().unwrap_or(ca);
        let lb = cb.to_lowercase().next().unwrap_or(cb);
        match la.cmp(&lb) {
            Ordering::Equal => {
                ia.next();
                ib.next();
            }
            non_eq => return non_eq,
        }
    }
    ia.peek().is_some().cmp(&ib.peek().is_some())
}

fn consume_number(it: &mut std::iter::Peekable<std::str::Chars<'_>>) -> String {
    let mut digits = String::new();
    while let Some(&c) = it.peek() {
        if c.is_ascii_digit() {
            digits.push(c);
            it.next();
        } else {
            break;
        }
    }
    let trimmed = digits.trim_start_matches('0');
    if trimmed.is_empty() {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Matches a file name against a filter query.
///
/// Supported syntax:
/// - plain text: case-insensitive substring match
/// - `*.mp4`, `report?.pdf`, `[abc]*`: glob match (`*`, `?`, `[...]`)
/// - `re:^IMG_\d+\.(png|jpg)$`: case-insensitive regular expression
#[derive(Debug)]
enum QueryMatcher {
    Substring(String),
    /// Pattern precompiled to chars once per filter call (not per entry).
    Glob(Vec<char>),
    Regex(regex::Regex),
}

impl QueryMatcher {
    fn new(query: &str) -> Self {
        let q = query.trim();
        if let Some(pattern) = q.strip_prefix("re:") {
            if let Ok(re) = regex::RegexBuilder::new(pattern)
                .case_insensitive(true)
                .build()
            {
                return Self::Regex(re);
            }
        }
        if q.contains('*') || q.contains('?') || q.contains('[') {
            Self::Glob(q.to_lowercase().chars().collect())
        } else {
            Self::Substring(q.to_lowercase())
        }
    }

    fn matches(&self, name: &str) -> bool {
        match self {
            Self::Substring(q) => name.to_lowercase().contains(q),
            Self::Glob(pattern) => glob_match(pattern, &name.to_lowercase()),
            Self::Regex(re) => re.is_match(name),
        }
    }
}

/// Minimal case-insensitive glob matcher supporting `*`, `?` and `[...]`.
fn glob_match(pattern: &[char], text: &str) -> bool {
    let p: &[char] = pattern;
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;

    while ti < t.len() {
        if pi < p.len() {
            match p[pi] {
                '*' => {
                    star = Some((pi, ti));
                    pi += 1;
                    continue;
                }
                '?' => {
                    pi += 1;
                    ti += 1;
                    continue;
                }
                '[' => {
                    if let Some((matched, next_pi)) = match_class(p, pi, t[ti]) {
                        if matched {
                            pi = next_pi;
                            ti += 1;
                            continue;
                        }
                    } else if p[pi] == t[ti] {
                        pi += 1;
                        ti += 1;
                        continue;
                    }
                }
                c if c == t[ti] => {
                    pi += 1;
                    ti += 1;
                    continue;
                }
                _ => {}
            }
        }
        match star {
            Some((sp, st)) => {
                pi = sp + 1;
                ti = st + 1;
                star = Some((sp, st + 1));
            }
            None => return false,
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Parses a `[...]` character class starting at `start`. Returns `(matched, next index)`.
fn match_class(p: &[char], start: usize, c: char) -> Option<(bool, usize)> {
    let mut i = start + 1;
    let mut negate = false;
    if i < p.len() && (p[i] == '!' || p[i] == '^') {
        negate = true;
        i += 1;
    }
    let mut matched = false;
    let mut first = true;
    while i < p.len() && (p[i] != ']' || first) {
        first = false;
        if i + 2 < p.len() && p[i + 1] == '-' && p[i + 2] != ']' {
            if p[i] <= c && c <= p[i + 2] {
                matched = true;
            }
            i += 3;
        } else {
            if p[i] == c {
                matched = true;
            }
            i += 1;
        }
    }
    if i >= p.len() {
        return None;
    }
    Some((matched != negate, i + 1))
}

/// Recursively sums a directory, bounded by a time budget and entry cap.
/// Symlinks/junctions are skipped to avoid cycles. Partial results are marked
/// with `truncated`.
pub fn dir_stats(root: &Path, budget: std::time::Duration, max_entries: u64) -> DirStats {
    use std::time::Instant;
    let started = Instant::now();
    let mut stats = DirStats {
        size: 0,
        files: 0,
        dirs: 0,
        truncated: false,
    };
    let mut stack = vec![root.to_path_buf()];
    let mut visited: u64 = 0;

    while let Some(dir) = stack.pop() {
        if started.elapsed() > budget || visited >= max_entries {
            stats.truncated = true;
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for item in rd.flatten() {
            visited += 1;
            if started.elapsed() > budget || visited >= max_entries {
                stats.truncated = true;
                break;
            }
            let Ok(ft) = item.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stats.dirs += 1;
                stack.push(item.path());
            } else {
                stats.files += 1;
                stats.size =
                    stats
                        .size
                        .saturating_add(item.metadata().map(|m| m.len()).unwrap_or(0));
            }
        }
    }
    stats
}

/// Recursively searches `root` for entries whose name contains `pattern`
/// (case-insensitive) and whose extension is in `extensions` (when non-empty).
pub fn search_files(root: &Path, opts: &SearchOptions) -> Vec<FileEntry> {
    let mut out = Vec::new();
    if opts.max_results == 0 || !root.is_dir() {
        return out;
    }
    let pattern = if opts.match_case {
        opts.pattern.trim().to_string()
    } else {
        opts.pattern.trim().to_lowercase()
    };
    let extensions: Vec<String> = opts
        .extensions
        .iter()
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| !e.is_empty())
        .collect();

    let budget = std::time::Duration::from_millis(opts.max_duration_ms.min(600_000));
    let started = std::time::Instant::now();
    let mut visited_dirs: std::collections::HashSet<std::path::PathBuf> =
        std::collections::HashSet::new();
    if opts.follow_links {
        if let Ok(canon) = std::fs::canonicalize(root) {
            visited_dirs.insert(canon);
        }
    }
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > opts.max_depth {
            continue;
        }
        if started.elapsed() > budget {
            return out;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for item in read_dir.flatten() {
            if out.len() >= opts.max_results {
                return out;
            }
            if started.elapsed() > budget {
                return out;
            }
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                if !opts.follow_links {
                    continue;
                }
                match item.metadata() {
                    Ok(m) if m.is_dir() => {
                        if depth < opts.max_depth {
                            if let Ok(canon) = std::fs::canonicalize(item.path()) {
                                if visited_dirs.insert(canon) {
                                    stack.push((item.path(), depth + 1));
                                }
                            }
                        }
                        continue;
                    }
                    Ok(_) => { /* symlink to a file: fall through and
                                  report it like a regular file */ }
                    Err(_) => continue,
                }
            }
            let path = item.path();
            let name = item.file_name().to_string_lossy().into_owned();
            let is_dir = file_type.is_dir();
            let meta = item.metadata().ok();
            let hidden = meta
                .as_ref()
                .map(|m| is_entry_hidden(&name, m))
                .unwrap_or_else(|| name.starts_with('.'));
            if hidden && !opts.show_hidden {
                continue;
            }
            if is_dir {
                if opts.follow_links {
                    if let Ok(canon) = std::fs::canonicalize(&path) {
                        visited_dirs.insert(canon);
                    }
                }
                stack.push((path.clone(), depth + 1));
            }

            let extension = if is_dir {
                String::new()
            } else {
                path.extension()
                    .and_then(|e| e.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default()
            };
            let name_ok = pattern.is_empty()
                || if opts.match_case {
                    name.contains(&pattern)
                } else {
                    name.to_lowercase().contains(&pattern)
                };
            let ext_ok = extensions.is_empty() || extensions.iter().any(|e| e == &extension);
            if !name_ok || !ext_ok {
                continue;
            }
            let modified_ms = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let size = if is_dir {
                0
            } else {
                meta.as_ref().map(|m| m.len()).unwrap_or(0)
            };
            if !is_dir
                && (opts.min_size.is_some_and(|min| size < min)
                    || opts.max_size.is_some_and(|max| size > max)
                    || opts
                        .modified_after_ms
                        .is_some_and(|after| modified_ms < after)
                    || opts
                        .modified_before_ms
                        .is_some_and(|before| modified_ms > before))
            {
                continue;
            }
            let created_ms = meta.as_ref().map(created_ms).unwrap_or(0);
            let attributes = meta
                .as_ref()
                .map(|m| attributes_string(m, is_dir))
                .unwrap_or_default();
            out.push(FileEntry {
                name,
                path: path.to_string_lossy().into_owned(),
                is_dir,
                is_hidden: hidden,
                size,
                modified_ms,
                created_ms,
                attributes,
                extension,
            });
        }
    }
    out
}

/// Recursively finds files with identical contents under `root`.
/// Candidates are grouped by size first, then hashed (FNV-1a 64) and finally
/// compared byte-by-byte, so only true duplicates end up in a group. The
/// `pattern`/`extensions`/`show_hidden` options narrow the candidate set like
/// `search_files` does; `max_depth` bounds the walk.
pub fn find_duplicates(
    root: &Path,
    opts: &SearchOptions,
    max_groups: usize,
) -> Vec<DuplicateGroup> {
    use std::collections::HashMap;

    if max_groups == 0 || !root.is_dir() {
        return Vec::new();
    }
    let pattern = if opts.match_case {
        opts.pattern.trim().to_string()
    } else {
        opts.pattern.trim().to_lowercase()
    };
    let extensions: Vec<String> = opts
        .extensions
        .iter()
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| !e.is_empty())
        .collect();

    let budget = std::time::Duration::from_millis(opts.max_duration_ms.min(600_000));
    let started = std::time::Instant::now();
    let mut by_size: HashMap<u64, Vec<std::path::PathBuf>> = HashMap::new();
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > opts.max_depth || started.elapsed() > budget {
            continue;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for item in read_dir.flatten() {
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            let path = item.path();
            let name = item.file_name().to_string_lossy().into_owned();
            let Ok(meta) = item.metadata() else {
                continue;
            };
            // Hidden check applies to directories too, before descending:
            // otherwise duplicates inside a hidden folder are reported
            // even with show_hidden=false.
            if is_entry_hidden(&name, &meta) && !opts.show_hidden {
                continue;
            }
            if file_type.is_dir() {
                stack.push((path, depth + 1));
                continue;
            }
            let size = meta.len();
            if size == 0 {
                continue;
            }
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            if opts.min_size.is_some_and(|min| size < min)
                || opts.max_size.is_some_and(|max| size > max)
                || opts
                    .modified_after_ms
                    .is_some_and(|after| modified_ms < after)
                || opts
                    .modified_before_ms
                    .is_some_and(|before| modified_ms > before)
            {
                continue;
            }
            let extension = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            let name_ok = pattern.is_empty()
                || if opts.match_case {
                    name.contains(&pattern)
                } else {
                    name.to_lowercase().contains(&pattern)
                };
            let ext_ok = extensions.is_empty() || extensions.iter().any(|e| e == &extension);
            if name_ok && ext_ok {
                by_size.entry(size).or_default().push(path);
            }
        }
    }

    let mut groups: Vec<DuplicateGroup> = Vec::new();
    'hashing: for (size, paths) in by_size {
        if paths.len() < 2 {
            continue;
        }
        let mut by_hash: HashMap<u64, Vec<std::path::PathBuf>> = HashMap::new();
        for path in paths {
            if started.elapsed() > budget {
                break 'hashing;
            }
            if let Ok(hash) = hash_file(&path, started + budget) {
                by_hash.entry(hash).or_default().push(path);
            }
        }
        for candidates in by_hash.into_values() {
            if started.elapsed() > budget {
                break 'hashing;
            }
            if candidates.len() < 2 {
                continue;
            }
            // The hash can theoretically collide - confirm equality byte-wise.
            let mut partitions: Vec<Vec<std::path::PathBuf>> = Vec::new();
            for path in candidates {
                let mut placed = false;
                for part in partitions.iter_mut() {
                    if files_equal(&part[0], &path, started + budget) {
                        part.push(path.clone());
                        placed = true;
                        break;
                    }
                }
                if !placed {
                    partitions.push(vec![path]);
                }
            }
            for mut part in partitions {
                if part.len() < 2 {
                    continue;
                }
                part.sort();
                let files: Vec<FileEntry> = part
                    .iter()
                    .filter_map(|p| entry_from_path(p, opts.show_hidden))
                    .collect();
                if files.len() >= 2 {
                    groups.push(DuplicateGroup { size, files });
                }
            }
        }
    }
    groups.sort_by(|a, b| {
        b.size
            .cmp(&a.size)
            .then_with(|| a.files[0].path.cmp(&b.files[0].path))
    });
    groups.truncate(max_groups);
    groups
}

fn past_deadline(deadline: std::time::Instant) -> bool {
    std::time::Instant::now() > deadline
}

/// FNV-1a 64-bit over the whole file; cheap, dependency-free pre-check.
/// Aborts with a TimedOut error once `deadline` passes (checked per chunk,
/// so one huge candidate cannot blow the caller's whole budget).
fn hash_file(path: &Path, deadline: std::time::Instant) -> std::io::Result<u64> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    loop {
        if past_deadline(deadline) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "duplicate search deadline exceeded",
            ));
        }
        let n = file.read(&mut buf)?;
        if n == 0 {
            return Ok(hash);
        }
        for &byte in &buf[..n] {
            hash ^= byte as u64;
            hash = hash.wrapping_mul(0x100_0000_01b3);
        }
    }
}

fn files_equal(a: &Path, b: &Path, deadline: std::time::Instant) -> bool {
    use std::io::Read;
    let (Ok(mut fa), Ok(mut fb)) = (std::fs::File::open(a), std::fs::File::open(b)) else {
        return false;
    };
    let mut ba = vec![0u8; 64 * 1024];
    let mut bb = vec![0u8; 64 * 1024];
    loop {
        if past_deadline(deadline) {
            return false;
        }
        let na = match fa.read(&mut ba) {
            Ok(n) => n,
            Err(_) => return false,
        };
        let nb = match fb.read(&mut bb) {
            Ok(n) => n,
            Err(_) => return false,
        };
        if na != nb {
            return false;
        }
        if na == 0 {
            return true;
        }
        if ba[..na] != bb[..nb] {
            return false;
        }
    }
}

pub fn entry_from_path(path: &Path, show_hidden: bool) -> Option<FileEntry> {
    let meta = std::fs::metadata(path).ok()?;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let is_hidden = is_entry_hidden(&name, &meta);
    if is_hidden && !show_hidden {
        return None;
    }
    let is_dir = meta.is_dir();
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let extension = if is_dir {
        String::new()
    } else {
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default()
    };
    Some(FileEntry {
        name,
        path: path.to_string_lossy().into_owned(),
        is_dir,
        is_hidden,
        size: if is_dir { 0 } else { meta.len() },
        modified_ms,
        created_ms: created_ms(&meta),
        attributes: attributes_string(&meta, is_dir),
        extension,
    })
}

pub fn filter_entries(entries: &[FileEntry], query: &str) -> Vec<FileEntry> {
    if query.trim().is_empty() {
        return entries.to_vec();
    }
    let matcher = QueryMatcher::new(query);
    entries
        .iter()
        .filter(|e| matcher.matches(&e.name))
        .cloned()
        .collect()
}

#[cfg(windows)]
pub fn get_disk_free_bytes(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);

    let mut free_avail = 0u64;
    let mut total = 0u64;
    let mut total_free = 0u64;

    unsafe {
        if GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut free_avail),
            Some(&mut total),
            Some(&mut total_free),
        )
        .is_ok()
        {
            return Some((free_avail, total));
        }
    }
    None
}

#[cfg(not(windows))]
pub fn get_disk_free_bytes(_path: &Path) -> Option<(u64, u64)> {
    None
}

#[cfg(windows)]
pub fn list_drives() -> Vec<DriveInfo> {
    use windows::Win32::Storage::FileSystem::GetLogicalDrives;
    let mask = unsafe { GetLogicalDrives() };
    let mut drives = Vec::new();
    for i in 0..26u32 {
        if (mask & (1 << i)) != 0 {
            let letter = (b'A' + i as u8) as char;
            let path = format!("{letter}:\\");
            let (free_bytes, total_bytes) = get_disk_free_bytes(Path::new(&path)).unwrap_or((0, 0));
            drives.push(DriveInfo {
                name: format!("({letter}:)"),
                path: path.clone(),
                free_bytes,
                total_bytes,
                label: volume_label(&path),
            });
        }
    }
    drives
}

#[cfg(not(windows))]
pub fn list_drives() -> Vec<DriveInfo> {
    vec![DriveInfo {
        name: "/".to_string(),
        path: "/".to_string(),
        free_bytes: 0,
        total_bytes: 0,
        label: String::new(),
    }]
}

#[cfg(windows)]
fn volume_label(root: &str) -> String {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetVolumeInformationW;
    let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let mut buf = vec![0u16; 256];
    let ok = unsafe {
        GetVolumeInformationW(PCWSTR(wide.as_ptr()), Some(&mut buf), None, None, None, None)
    };
    if ok.is_err() {
        return String::new();
    }
    String::from_utf16_lossy(&buf)
        .trim_end_matches('\0')
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(name: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "rx_core_{name}_{}_{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn test_natural_sort_folders_first() {
        let mut items = vec![
            FileEntry {
                name: "file10.txt".into(),
                path: "file10.txt".into(),
                is_dir: false,
                is_hidden: false,
                size: 10,
                modified_ms: 0,
                created_ms: 0,
                attributes: String::new(),
                extension: "txt".into(),
            },
            FileEntry {
                name: "file2.txt".into(),
                path: "file2.txt".into(),
                is_dir: false,
                is_hidden: false,
                size: 20,
                modified_ms: 0,
                created_ms: 0,
                attributes: String::new(),
                extension: "txt".into(),
            },
            FileEntry {
                name: "ZFolder".into(),
                path: "ZFolder".into(),
                is_dir: true,
                is_hidden: false,
                size: 0,
                modified_ms: 0,
                created_ms: 0,
                attributes: String::new(),
                extension: "".into(),
            },
        ];

        sort_entries(&mut items, SortField::Name, SortOrder::Asc);
        assert_eq!(items[0].name, "ZFolder");
        assert_eq!(items[1].name, "file2.txt");
        assert_eq!(items[2].name, "file10.txt");
    }

    #[test]
    fn test_secondary_sort() {
        let entry = |name: &str, size: u64| FileEntry {
            name: name.into(),
            path: name.into(),
            is_dir: false,
            is_hidden: false,
            size,
            modified_ms: 0,
            created_ms: 0,
            attributes: String::new(),
            extension: name.rsplit('.').next().unwrap_or("").into(),
        };
        let mut items = vec![entry("b.txt", 50), entry("a.txt", 100), entry("c.md", 50)];
        sort_entries_by(
            &mut items,
            &[
                (SortField::Size, SortOrder::Asc),
                (SortField::Name, SortOrder::Asc),
            ],
        );
        assert_eq!(
            items.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["b.txt", "c.md", "a.txt"]
        );
        sort_entries_by(
            &mut items,
            &[
                (SortField::Size, SortOrder::Asc),
                (SortField::Name, SortOrder::Desc),
            ],
        );
        assert_eq!(
            items.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["c.md", "b.txt", "a.txt"]
        );
    }

    #[test]
    fn test_folders_first_toggle() {
        let entry = |name: &str, is_dir: bool| FileEntry {
            name: name.into(),
            path: name.into(),
            is_dir,
            is_hidden: false,
            size: 0,
            modified_ms: 0,
            created_ms: 0,
            attributes: String::new(),
            extension: String::new(),
        };
        let mut items = vec![entry("a.txt", false), entry("zsub", true)];
        sort_entries_by_with(&mut items, &[(SortField::Name, SortOrder::Asc)], true);
        assert_eq!(items[0].name, "zsub");
        sort_entries_by_with(&mut items, &[(SortField::Name, SortOrder::Asc)], false);
        assert_eq!(items[0].name, "a.txt");
        assert_eq!(items[1].name, "zsub");
    }

    #[test]
    fn test_list_and_filter_directory() {
        let dir = TestDir::new("list_filter");
        std::fs::create_dir(dir.path().join("SubA")).unwrap();
        std::fs::write(dir.path().join("Video_01.mp4"), b"123").unwrap();
        std::fs::write(dir.path().join("Notes.txt"), b"hello").unwrap();

        let entries = list_directory(dir.path(), false).unwrap();
        assert_eq!(entries.len(), 3);
        let sub = entries.iter().find(|e| e.name == "SubA").unwrap();
        assert!(sub.attributes.contains('D'));
        let video = entries.iter().find(|e| e.name == "Video_01.mp4").unwrap();
        assert!(video.created_ms > 0);

        let filtered = filter_entries(&entries, "video");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "Video_01.mp4");
    }

    #[test]
    fn test_dir_stats() {
        let dir = TestDir::new("stats");
        std::fs::create_dir_all(dir.path().join("a").join("b")).unwrap();
        std::fs::write(dir.path().join("one.bin"), vec![1u8; 100]).unwrap();
        std::fs::write(dir.path().join("a").join("two.bin"), vec![2u8; 50]).unwrap();
        std::fs::write(
            dir.path().join("a").join("b").join("three.bin"),
            vec![3u8; 25],
        )
        .unwrap();

        let stats = dir_stats(dir.path(), std::time::Duration::from_secs(5), 10_000);
        assert_eq!(stats.size, 175);
        assert_eq!(stats.files, 3);
        assert_eq!(stats.dirs, 2); // a + a/b
        assert!(!stats.truncated);

        let capped = dir_stats(dir.path(), std::time::Duration::from_secs(5), 1);
        assert!(capped.truncated);
    }

    #[test]
    fn test_search_files_recursive() {
        let dir = TestDir::new("search");
        std::fs::create_dir_all(dir.path().join("sub").join("deeper")).unwrap();
        std::fs::write(dir.path().join("needle.txt"), b"a").unwrap();
        std::fs::write(dir.path().join("sub").join("needle.mp4"), b"bb").unwrap();
        std::fs::write(
            dir.path().join("sub").join("deeper").join("Needle_02.MKV"),
            b"ccc",
        )
        .unwrap();
        std::fs::write(dir.path().join("other.txt"), b"d").unwrap();

        let opts = SearchOptions {
            pattern: "needle".into(),
            ..Default::default()
        };
        let mut found = search_files(dir.path(), &opts);
        found.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(found.len(), 3);
        assert!(found.iter().any(|e| e.name == "needle.mp4"));
        assert!(found.iter().any(|e| e.name == "Needle_02.MKV"));

        let case_sensitive = search_files(
            dir.path(),
            &SearchOptions {
                pattern: "Needle".into(),
                match_case: true,
                ..Default::default()
            },
        );
        assert_eq!(case_sensitive.len(), 1);
        assert_eq!(case_sensitive[0].name, "Needle_02.MKV");

        let opts = SearchOptions {
            pattern: "needle".into(),
            extensions: vec!["mkv".into()],
            ..Default::default()
        };
        let video = search_files(dir.path(), &opts);
        assert_eq!(video.len(), 1);
        assert_eq!(video[0].name, "Needle_02.MKV");

        let capped = search_files(
            dir.path(),
            &SearchOptions {
                pattern: String::new(),
                max_results: 2,
                ..Default::default()
            },
        );
        assert_eq!(capped.len(), 2);
    }

    #[test]
    fn test_filter_glob_and_regex() {
        let entries = vec![
            FileEntry {
                name: "Video_01.mp4".into(),
                path: "Video_01.mp4".into(),
                is_dir: false,
                is_hidden: false,
                size: 1,
                modified_ms: 0,
                created_ms: 0,
                attributes: String::new(),
                extension: "mp4".into(),
            },
            FileEntry {
                name: "Video_02.mkv".into(),
                path: "Video_02.mkv".into(),
                is_dir: false,
                is_hidden: false,
                size: 2,
                modified_ms: 0,
                created_ms: 0,
                attributes: String::new(),
                extension: "mkv".into(),
            },
            FileEntry {
                name: "notes.txt".into(),
                path: "notes.txt".into(),
                is_dir: false,
                is_hidden: false,
                size: 3,
                modified_ms: 0,
                created_ms: 0,
                attributes: String::new(),
                extension: "txt".into(),
            },
        ];

        let globbed = filter_entries(&entries, "video_*.mp4");
        assert_eq!(globbed.len(), 1);
        assert_eq!(globbed[0].name, "Video_01.mp4");

        let question = filter_entries(&entries, "Video_0?.mkv");
        assert_eq!(question.len(), 1);

        let class = filter_entries(&entries, "[nv]*");
        assert_eq!(class.len(), 3);

        let regex = filter_entries(&entries, r"re:^video_\d+\.(mp4|mkv)$");
        assert_eq!(regex.len(), 2);

        let all = filter_entries(&entries, "");
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn test_search_files_size_and_date_filters() {
        let dir = TestDir::new("search_bounds");
        std::fs::write(dir.path().join("small.txt"), vec![1u8; 10]).unwrap();
        std::fs::write(dir.path().join("big.txt"), vec![2u8; 1000]).unwrap();

        let mut found = search_files(
            dir.path(),
            &SearchOptions {
                min_size: Some(100),
                ..Default::default()
            },
        );
        found.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "big.txt");

        let found = search_files(
            dir.path(),
            &SearchOptions {
                max_size: Some(50),
                ..Default::default()
            },
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "small.txt");

        // Far-future "modified after" excludes everything, far-future
        // "modified before" keeps everything.
        let found = search_files(
            dir.path(),
            &SearchOptions {
                modified_after_ms: Some(u64::MAX / 2),
                ..Default::default()
            },
        );
        assert!(found.is_empty());
        let found = search_files(
            dir.path(),
            &SearchOptions {
                modified_before_ms: Some(u64::MAX / 2),
                ..Default::default()
            },
        );
        assert_eq!(found.len(), 2);
    }

    #[test]
    fn test_find_duplicates() {
        let dir = TestDir::new("dups");
        std::fs::create_dir_all(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("a.txt"), b"same content").unwrap();
        std::fs::write(dir.path().join("sub").join("b.txt"), b"same content").unwrap();
        // Same length as the duplicates, different bytes: must not match.
        std::fs::write(dir.path().join("c.txt"), b"diff content").unwrap();
        std::fs::write(dir.path().join("unique.txt"), b"unique").unwrap();

        let groups = find_duplicates(dir.path(), &SearchOptions::default(), 100);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].files.len(), 2);
        assert_eq!(groups[0].size, 12);
        let mut names: Vec<_> = groups[0].files.iter().map(|e| e.name.clone()).collect();
        names.sort();
        assert_eq!(names, vec!["a.txt", "b.txt"]);

        // Extension filter narrows candidates.
        let groups = find_duplicates(
            dir.path(),
            &SearchOptions {
                extensions: vec!["md".into()],
                ..Default::default()
            },
            100,
        );
        assert!(groups.is_empty());

        // Group cap is honored.
        let groups = find_duplicates(dir.path(), &SearchOptions::default(), 0);
        assert!(groups.is_empty());
    }

    #[test]
    fn test_find_duplicates_skips_hidden_dirs() {
        let dir = TestDir::new("dups_hidden");
        std::fs::create_dir_all(dir.path().join(".hidden")).unwrap();
        std::fs::write(dir.path().join(".hidden").join("x.txt"), b"dup-content").unwrap();
        std::fs::write(dir.path().join(".hidden").join("y.txt"), b"dup-content").unwrap();
        std::fs::write(dir.path().join("visible.txt"), b"dup-content").unwrap();

        // show_hidden=false (default): the hidden folder is pruned, so the
        // two copies inside it do not form a group with the visible one.
        let groups = find_duplicates(dir.path(), &SearchOptions::default(), 100);
        assert!(groups.is_empty(), "groups: {groups:?}");

        let groups = find_duplicates(
            dir.path(),
            &SearchOptions {
                show_hidden: true,
                ..Default::default()
            },
            100,
        );
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].files.len(), 3);
    }
}
