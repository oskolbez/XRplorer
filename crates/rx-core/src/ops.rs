use crate::listing::dir_stats;
use crate::{CoreError, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOpResult {
    pub processed: usize,
    #[serde(default)]
    pub skipped: usize,
    #[serde(default)]
    pub replaced: usize,
    #[serde(default)]
    pub renamed: usize,
    #[serde(default)]
    pub cancelled: bool,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ConflictAction {
    Replace,
    Skip,
    /// Overwrite only when the source is newer than the existing target.
    KeepNewer,
    #[default]
    KeepBoth,
    Ask,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferConflict {
    pub source: String,
    pub target: String,
    pub is_dir: bool,
}

/// lstat-based existence: a broken symlink still occupies its name and
/// must count as an existing destination (Path::exists follows links).
fn path_exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Lists items that would collide when transferring `sources` into `dest_dir`.
pub fn plan_transfer(sources: &[PathBuf], dest_dir: &Path) -> Vec<TransferConflict> {
    let mut conflicts = Vec::new();
    if !dest_dir.is_dir() {
        return conflicts;
    }
    let mut seen = std::collections::HashSet::new();
    for source in sources {
        let Some(name) = source.file_name() else {
            continue;
        };
        let target = dest_dir.join(name);
        let key = target.to_string_lossy().to_lowercase();
        if path_exists(&target) || seen.contains(&key) {
            conflicts.push(TransferConflict {
                source: source.to_string_lossy().into_owned(),
                target: target.to_string_lossy().into_owned(),
                is_dir: source.is_dir(),
            });
        }
        seen.insert(key);
    }
    conflicts
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum UndoAction {
    Move { pairs: Vec<(PathBuf, PathBuf)> }, // (from_original, to_current)
    Rename { from: PathBuf, to: PathBuf },
    BatchRename { pairs: Vec<(PathBuf, PathBuf)> }, // (from_original, to_current)
    CreateDir { path: PathBuf },
    CreateFile {
        path: PathBuf,
        #[serde(default)]
        size: u64,
        #[serde(default)]
        modified_ms: u64,
    },
}

#[derive(Debug, Default)]
pub struct UndoStack {
    undo: Vec<UndoAction>,
    redo: Vec<UndoAction>,
    undo_times: Vec<u64>,
    redo_times: Vec<u64>,
}

static UNDO_LIMIT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(100);
static UNDO_ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

pub fn set_undo_limit(n: usize) {
    UNDO_LIMIT.store(n.clamp(1, 256), std::sync::atomic::Ordering::SeqCst);
}

pub fn set_undo_enabled(enabled: bool) {
    UNDO_ENABLED.store(enabled, std::sync::atomic::Ordering::SeqCst);
}

static UNDO_REMEMBER: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
static UNDO_EVEN_WITHOUT_SAVING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);
static PRESERVE_PERMS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

pub fn set_undo_remember(remember: bool) {
    UNDO_REMEMBER.store(remember, std::sync::atomic::Ordering::SeqCst);
}

pub fn set_undo_even_without_saving(even: bool) {
    UNDO_EVEN_WITHOUT_SAVING.store(even, std::sync::atomic::Ordering::SeqCst);
}

pub fn undo_remember() -> bool {
    UNDO_REMEMBER.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn undo_even_without_saving() -> bool {
    UNDO_EVEN_WITHOUT_SAVING.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn set_preserve_perms(preserve: bool) {
    PRESERVE_PERMS.store(preserve, std::sync::atomic::Ordering::SeqCst);
}

static BACKUP_REPLACE_DIR: std::sync::OnceLock<std::sync::Mutex<Option<PathBuf>>> =
    std::sync::OnceLock::new();

pub fn set_backup_replace_dir(dir: Option<PathBuf>) {
    let cell = BACKUP_REPLACE_DIR.get_or_init(|| std::sync::Mutex::new(None));
    *cell.lock().unwrap_or_else(|e| e.into_inner()) = dir;
}

fn backup_replace_dir() -> Option<PathBuf> {
    BACKUP_REPLACE_DIR
        .get()
        .and_then(|m| m.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

fn undo_limit() -> usize {
    UNDO_LIMIT.load(std::sync::atomic::Ordering::SeqCst).clamp(1, 256)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn push_capped(stack: &mut Vec<UndoAction>, action: UndoAction) {
    stack.push(action);
    let cap = undo_limit();
    while stack.len() > cap {
        stack.remove(0);
    }
}

fn trim_times(times: &mut Vec<u64>, len: usize) {
    while times.len() > len {
        times.remove(0);
    }
}

impl UndoStack {
    pub fn push(&mut self, action: UndoAction) {
        if !UNDO_ENABLED.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        self.undo_times.push(now_ms());
        push_capped(&mut self.undo, action);
        trim_times(&mut self.undo_times, self.undo.len());
        self.redo.clear();
        self.redo_times.clear();
    }

    /// Drains accumulated undo actions (used to merge several
    /// sub-operations into a single undo entry).
    pub fn take_undo_actions(&mut self) -> Vec<UndoAction> {
        self.undo_times.clear();
        std::mem::take(&mut self.undo)
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn undo(&mut self) -> Result<String> {
        // Peek instead of pop: on failure the action stays on the stack so
        // the user can remove the obstruction and retry.
        let action = self
            .undo
            .last()
            .cloned()
            .ok_or(CoreError::NothingToUndo)?;
        let message = reverse_action(&action)?;
        self.undo.pop();
        let t = self.undo_times.pop().unwrap_or_else(now_ms);
        push_capped(&mut self.redo, action);
        self.redo_times.push(t);
        trim_times(&mut self.redo_times, self.redo.len());
        Ok(message)
    }

    pub fn redo(&mut self) -> Result<String> {
        let action = self
            .redo
            .last()
            .cloned()
            .ok_or(CoreError::NothingToRedo)?;
        let message = apply_action(&action)?;
        self.redo.pop();
        let t = self.redo_times.pop().unwrap_or_else(now_ms);
        push_capped(&mut self.undo, action);
        self.undo_times.push(t);
        trim_times(&mut self.undo_times, self.undo.len());
        Ok(message)
    }

    /// Human-readable history, newest first: (undoable, redoable).
    pub fn history(&self) -> (Vec<String>, Vec<String>) {
        (
            self.undo.iter().rev().map(describe_action).collect(),
            self.redo.iter().rev().map(describe_action).collect(),
        )
    }

    /// Ages in milliseconds, newest first (parallel to `history`).
    pub fn history_ages(&self) -> (Vec<u64>, Vec<u64>) {
        let now = now_ms();
        (
            self.undo_times
                .iter()
                .rev()
                .map(|t| now.saturating_sub(*t))
                .collect(),
            self.redo_times
                .iter()
                .rev()
                .map(|t| now.saturating_sub(*t))
                .collect(),
        )
    }

    /// Reverses one specific action (`from_top` 0 = newest) without
    /// touching the actions above it. Later actions may make the older
    /// one fail; the entry is removed only on success.
    pub fn undo_at(&mut self, from_top: usize) -> Result<String> {
        let idx = self
            .undo
            .len()
            .checked_sub(1 + from_top)
            .ok_or(CoreError::NothingToUndo)?;
        let action = self.undo[idx].clone();
        let message = reverse_action(&action)?;
        self.undo.remove(idx);
        let t = if idx < self.undo_times.len() {
            self.undo_times.remove(idx)
        } else {
            now_ms()
        };
        push_capped(&mut self.redo, action);
        self.redo_times.push(t);
        trim_times(&mut self.redo_times, self.redo.len());
        Ok(message)
    }

    pub fn persisted_json(&self) -> Option<String> {
        serde_json::to_string(&PersistedUndo {
            undo: self.undo.clone(),
            redo: self.redo.clone(),
            undo_times: self.undo_times.clone(),
            redo_times: self.redo_times.clone(),
        })
        .ok()
    }

    pub fn from_persisted_json(text: &str) -> Option<Self> {
        let p: PersistedUndo = serde_json::from_str(text).ok()?;
        let mut stack = Self {
            undo: p.undo,
            redo: p.redo,
            undo_times: p.undo_times,
            redo_times: p.redo_times,
        };
        trim_times(&mut stack.undo_times, stack.undo.len());
        trim_times(&mut stack.redo_times, stack.redo.len());
        Some(stack)
    }

    pub fn next_undo_label(&self) -> Option<String> {
        self.undo.last().map(describe_action)
    }

    pub fn next_redo_label(&self) -> Option<String> {
        self.redo.last().map(describe_action)
    }
}

fn describe_action(action: &UndoAction) -> String {
    let name = |path: &PathBuf| {
        path.file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string())
    };
    match action {
        UndoAction::Move { pairs } => format!("Перемещение: {} элем.", pairs.len()),
        UndoAction::Rename { from, to } => {
            format!("Переименование: {} → {}", name(from), name(to))
        }
        UndoAction::BatchRename { pairs } => {
            format!("Пакетное переименование: {} элем.", pairs.len())
        }
        UndoAction::CreateDir { path } => format!("Создание папки: {}", name(path)),
        UndoAction::CreateFile { path, .. } => format!("Создание файла: {}", name(path)),
    }
}

fn reverse_action(action: &UndoAction) -> Result<String> {
    match action {
        UndoAction::Move { pairs } => {
            let count = pairs.len();
            // Pre-validate every pair before mutating anything, so a blocked
            // item does not leave earlier items already moved back.
            for (orig, curr) in pairs.iter().rev() {
                if !path_exists(curr) {
                    return Err(CoreError::InvalidPath(format!(
                        "Cannot undo move, item no longer exists: {}",
                        curr.display()
                    )));
                }
                if path_exists(orig) {
                    return Err(CoreError::InvalidPath(format!(
                        "Cannot undo move, target already exists: {}",
                        orig.display()
                    )));
                }
            }
            for (orig, curr) in pairs.iter().rev() {
                move_single(curr, orig)?;
            }
            Ok(format!("Undid move of {count} item(s)"))
        }
        UndoAction::Rename { from, to } => {
            if !path_exists(to) {
                return Err(CoreError::InvalidPath(format!(
                    "Cannot undo rename, item no longer exists: {}",
                    to.display()
                )));
            }
            if path_exists(from) {
                return Err(CoreError::InvalidPath(format!(
                    "Cannot undo rename, target already exists: {}",
                    from.display()
                )));
            }
            std::fs::rename(to, from)?;
            Ok(format!("Undid rename to {}", from.display()))
        }
        UndoAction::BatchRename { pairs } => {
            let reversed: Vec<(PathBuf, PathBuf)> = pairs
                .iter()
                .rev()
                .map(|(from, to)| (to.clone(), from.clone()))
                .collect();
            let (done, errors) = rename_many(&reversed);
            if !errors.is_empty() {
                return Err(CoreError::InvalidPath(errors.join("; ")));
            }
            Ok(format!("Undid batch rename of {} item(s)", done.len()))
        }
        UndoAction::CreateDir { path } => {
            if path_exists(path) {
                std::fs::remove_dir(path)?;
            }
            Ok(format!("Removed created folder {}", path.display()))
        }
        UndoAction::CreateFile {
            path,
            modified_ms,
            ..
        } => {
            if path_exists(path) {
                if *modified_ms > 0 {
                    let current_ms = std::fs::metadata(path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    if current_ms != *modified_ms {
                        return Err(CoreError::InvalidPath(format!(
                            "Cannot undo creation, file was modified afterwards: {}",
                            path.display()
                        )));
                    }
                }
                std::fs::remove_file(path)?;
            }
            Ok(format!("Removed created file {}", path.display()))
        }
    }
}

fn apply_action(action: &UndoAction) -> Result<String> {
    match action {
        UndoAction::Move { pairs } => {
            let count = pairs.len();
            for (orig, curr) in pairs {
                if !path_exists(orig) {
                    return Err(CoreError::InvalidPath(format!(
                        "Cannot redo move, item no longer exists: {}",
                        orig.display()
                    )));
                }
                if path_exists(curr) {
                    return Err(CoreError::InvalidPath(format!(
                        "Cannot redo move, target already exists: {}",
                        curr.display()
                    )));
                }
            }
            for (orig, curr) in pairs {
                move_single(orig, curr)?;
            }
            Ok(format!("Redid move of {count} item(s)"))
        }
        UndoAction::Rename { from, to } => {
            if !path_exists(from) {
                return Err(CoreError::InvalidPath(format!(
                    "Cannot redo rename, item no longer exists: {}",
                    from.display()
                )));
            }
            if path_exists(to) {
                return Err(CoreError::InvalidPath(format!(
                    "Cannot redo rename, target already exists: {}",
                    to.display()
                )));
            }
            std::fs::rename(from, to)?;
            Ok(format!("Redid rename to {}", to.display()))
        }
        UndoAction::BatchRename { pairs } => {
            let (done, errors) = rename_many(pairs);
            if !errors.is_empty() {
                return Err(CoreError::InvalidPath(errors.join("; ")));
            }
            Ok(format!("Redid batch rename of {} item(s)", done.len()))
        }
        UndoAction::CreateDir { path } => {
            if !path_exists(path) {
                std::fs::create_dir(path)?;
            }
            Ok(format!("Recreated folder {}", path.display()))
        }
        UndoAction::CreateFile { path, .. } => {
            if !path_exists(path) {
                std::fs::File::create(path)?;
            }
            Ok(format!("Recreated file {}", path.display()))
        }
    }
}

pub fn unique_dest_path(dest_dir: &Path, file_name: &std::ffi::OsStr) -> PathBuf {
    let candidate = dest_dir.join(file_name);
    if !path_exists(&candidate) {
        return candidate;
    }
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "item".to_string());
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();

    for idx in 1..10_000 {
        let next = dest_dir.join(format!("{stem} ({idx}){ext}"));
        if !path_exists(&next) {
            return next;
        }
    }
    // Practically unreachable (10k collisions): fall back to a
    // process/time-unique suffix instead of returning the existing path,
    // which callers would then overwrite.
    for attempt in 0..100u32 {
        let unique = format!(
            "{stem} ({}-{attempt}){ext}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let next = dest_dir.join(unique);
        if std::fs::symlink_metadata(&next).is_err() {
            return next;
        }
    }
    candidate
}

/// A user-supplied "name" must be a single normal path component: no
/// separators, no `.`/`..`, no drive/ADS colon. Prevents `../evil` or an
/// absolute target from escaping the intended folder via `Path::join`.
pub fn is_valid_single_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." {
        return false;
    }
    if name.contains(['/', '\\', ':']) {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!(components.next(), Some(std::path::Component::Normal(_)))
        && components.next().is_none()
}

fn validate_single_name(name: &str) -> Result<()> {
    if is_valid_single_name(name) {
        Ok(())
    } else {
        Err(CoreError::InvalidPath(format!(
            "Invalid file name: {name}"
        )))
    }
}

/// Lexically-normalized absolute form for comparison: canonicalizes the
/// existing prefix (resolving junctions and case on disk), then re-appends
/// the not-yet-existing tail.
fn normalized_abs(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut current = path;
    while let Some(parent) = current.parent() {
        if parent.as_os_str().is_empty() {
            break;
        }
        if let Ok(canon) = std::fs::canonicalize(parent) {
            let mut out = canon;
            for part in tail.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match current.file_name() {
            Some(name) => tail.push(name.to_os_string()),
            None => break,
        }
        current = parent;
    }
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

fn normalized_string(path: &Path) -> String {
    normalized_abs(path)
        .to_string_lossy()
        .to_lowercase()
        .replace('/', "\\")
}

fn same_normalized_path(a: &Path, b: &Path) -> bool {
    normalized_string(a) == normalized_string(b)
}

/// True when `child` equals `parent` or lies inside it (normalized,
/// case-insensitive on Windows-style separators).
fn is_within_normalized(child: &Path, parent: &Path) -> bool {
    let child = normalized_string(child);
    let parent = normalized_string(parent);
    if parent.ends_with('\\') {
        // Root parent (e.g. "c:\"): every path on that drive is inside it;
        // the strip_prefix form would leave a bare name without a leading
        // separator and miss the match.
        return child.starts_with(&parent)
            || child == parent.trim_end_matches('\\');
    }
    child == parent
        || child
            .strip_prefix(&parent)
            .is_some_and(|rest| rest.starts_with('\\'))
}

/// A sibling staging path (same directory as `dst`, so renames stay on the
/// same volume) that does not collide with an existing entry and is short
/// regardless of the destination's name length.
fn unique_sibling_path(dst: &Path, tag: &str) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let parent = dst.parent().unwrap_or_else(|| Path::new("."));
    loop {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".rx-{tag}{}-{}", std::process::id(), n));
        if std::fs::symlink_metadata(&candidate).is_err() {
            return candidate;
        }
    }
}

fn dispose_backup(backup: &Option<PathBuf>) {
    if let Some(b) = backup {
        if let Some(dir) = backup_replace_dir() {
            if std::fs::create_dir_all(&dir).is_ok() {
                let name = b
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "backup".to_string());
                // Reserve the destination name atomically (create_new) so
                // parallel disposals cannot overwrite each other's backup.
                let mut dest = dir.join(&name);
                let mut i = 1u32;
                loop {
                    match std::fs::OpenOptions::new().write(true).create_new(true).open(&dest) {
                        Ok(_) => break,
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                            dest = dir.join(format!("{name}.{i}"));
                            i += 1;
                        }
                        Err(_) => break,
                    }
                }
                let _ = std::fs::remove_file(&dest);
                if std::fs::rename(b, &dest).is_ok() {
                    prune_backup_dir(&dir, 1000);
                    return;
                }
                // Cross-device: copy the displaced file/tree, then remove
                // the original. Never silently delete the user's backup.
                let copied = if b.is_dir() && !b.is_symlink() {
                    copy_dir_recursive(b, &dest).is_ok()
                } else {
                    std::fs::copy(b, &dest).is_ok()
                };
                if copied {
                    delete_backup(backup);
                    prune_backup_dir(&dir, 1000);
                    return;
                }
            }
        }
    }
    delete_backup(backup);
}

fn prune_backup_dir(dir: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<(PathBuf, std::time::SystemTime)> = entries
        .flatten()
        .map(|e| {
            let p = e.path();
            let t = e
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(std::time::UNIX_EPOCH);
            (p, t)
        })
        .collect();
    if items.len() <= keep {
        return;
    }
    let excess = items.len() - keep;
    items.sort_by_key(|(_, t)| *t);
    for (p, _) in items.into_iter().take(excess) {
        remove_entry_path(&p);
    }
}

#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly_recursive(root: &Path) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(m) = std::fs::symlink_metadata(&cur) else {
            continue;
        };
        if m.file_type().is_symlink() {
            continue;
        }
        if m.is_dir() {
            if let Ok(rd) = std::fs::read_dir(&cur) {
                for entry in rd.flatten() {
                    stack.push(entry.path());
                }
            }
        }
        if m.permissions().readonly() {
            let mut perms = m.permissions();
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(&cur, perms);
        }
    }
}

#[allow(clippy::permissions_set_readonly_false)]
fn remove_entry_path(p: &Path) -> bool {
    let Ok(m) = std::fs::symlink_metadata(p) else {
        return false;
    };
    if m.file_type().is_symlink() {
        let target_is_dir = std::fs::metadata(p).map(|x| x.is_dir()).unwrap_or(false);
        return if target_is_dir {
            std::fs::remove_dir(p).is_ok()
        } else {
            std::fs::remove_file(p).is_ok()
        };
    }
    if m.is_dir() {
        clear_readonly_recursive(p);
        return std::fs::remove_dir_all(p).is_ok();
    }
    if m.permissions().readonly() {
        let mut perms = m.permissions();
        perms.set_readonly(false);
        let _ = std::fs::set_permissions(p, perms);
    }
    std::fs::remove_file(p).is_ok()
}

#[derive(Serialize, Deserialize)]
struct PersistedUndo {
    undo: Vec<UndoAction>,
    redo: Vec<UndoAction>,
    undo_times: Vec<u64>,
    redo_times: Vec<u64>,
}

fn delete_backup(backup: &Option<PathBuf>) {
    if let Some(backup) = backup {
        remove_entry_path(backup);
    }
}

/// Publishes a fully-staged file/tree at `dst`, replacing any existing
/// destination only after the staged copy is complete: the old destination
/// is renamed aside first and restored if publishing fails. Returns the
/// backup path (if the old destination was displaced) WITHOUT deleting it,
/// so cross-device moves can delete it only after source removal succeeds.
/// When `expect_absent` is set, a destination that appeared since target
/// resolution aborts the publish instead of being silently overwritten.
fn publish_keep_backup(
    staged: &Path,
    dst: &Path,
    expect_absent: bool,
) -> std::io::Result<Option<PathBuf>> {
    if expect_absent && std::fs::symlink_metadata(dst).is_ok() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            format!("destination appeared during transfer: {}", dst.display()),
        ));
    }
    if expect_absent {
        // Atomic no-replace publish for files: hard-link creation fails
        // if the destination appeared after the check above (a plain
        // rename on Windows would silently overwrite it instead).
        let staged_is_file = std::fs::symlink_metadata(staged)
            .map(|m| m.is_file())
            .unwrap_or(false);
        if staged_is_file {
            match std::fs::hard_link(staged, dst) {
                Ok(()) => {
                    let _ = std::fs::remove_file(staged);
                    return Ok(None);
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    return Err(e);
                }
                Err(_) => { /* fall through to the rename path */ }
            }
        }
    }
    let backup = if std::fs::symlink_metadata(dst).is_ok() {
        let backup = unique_sibling_path(dst, "bak");
        std::fs::rename(dst, &backup)?;
        Some(backup)
    } else {
        None
    };
    match std::fs::rename(staged, dst) {
        Ok(()) => Ok(backup),
        Err(e) => {
            if let Some(backup) = &backup {
                let _ = std::fs::rename(backup, dst);
            }
            Err(e)
        }
    }
}

/// Publishes and immediately deletes the displaced old destination.
fn publish_staged(staged: &Path, dst: &Path, expect_absent: bool) -> std::io::Result<()> {
    let backup = publish_keep_backup(staged, dst, expect_absent)?;
    dispose_backup(&backup);
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    copy_dir_recursive_controlled(src, dst, &|| false, &mut |_| {})
}

/// Temporary name used while copying: a cancelled transfer must never leave a
/// half-written file under the real name (and must not destroy an existing
/// target that is being replaced).
fn partial_path(dst: &Path) -> PathBuf {
    unique_sibling_path(dst, "part")
}

fn copy_file_controlled(
    src: &Path,
    dst: &Path,
    expect_absent: bool,
    is_cancelled: &dyn Fn() -> bool,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<()> {
    use std::io::{Read, Write};
    // Create the staging file with create_new so a pre-existing file (or a
    // planted link) at a guessed staging name is never truncated.
    let mut part = partial_path(dst);
    let mut writer = loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&part)
        {
            Ok(w) => break w,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                part = partial_path(dst);
            }
            Err(e) => return Err(CoreError::from(e)),
        }
    };
    let result = (|| -> Result<()> {
        let mut reader = std::fs::File::open(src)?;
        let mut buffer = vec![0u8; 1024 * 1024];
        loop {
            if is_cancelled() {
                return Err(CoreError::Cancelled);
            }
            let read = reader.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            writer.write_all(&buffer[..read])?;
            on_bytes(read as u64);
        }
        // Surface flush errors before publishing the staged file.
        writer.flush()?;
        Ok(())
    })();
    drop(writer);
    match result {
        Ok(()) => {
            if expect_absent && std::fs::symlink_metadata(dst).is_ok() {
                let _ = std::fs::remove_file(&part);
                return Err(CoreError::InvalidPath(format!(
                    "Destination appeared during transfer: {}",
                    dst.display()
                )));
            }
            // Windows rename replaces an existing file destination, so a
            // verified staged copy can publish directly; on failure the
            // old destination is still intact.
            std::fs::rename(&part, dst).map_err(|e| {
                let _ = std::fs::remove_file(&part);
                CoreError::from(e)
            })?;
            // Best-effort metadata preservation (mtime first, then
            // permissions: a readonly source must not block the mtime set).
            if let Ok(meta) = std::fs::metadata(src) {
                if let Ok(modified) = meta.modified() {
                    if let Ok(file) = std::fs::OpenOptions::new().write(true).open(dst) {
                        let _ = file.set_modified(modified);
                    }
                }
                if PRESERVE_PERMS.load(std::sync::atomic::Ordering::SeqCst) {
                    let _ = std::fs::set_permissions(dst, meta.permissions());
                }
            }
            Ok(())
        }
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            Err(e)
        }
    }
}

fn copy_dir_recursive_controlled(
    src: &Path,
    dst: &Path,
    is_cancelled: &dyn Fn() -> bool,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<()> {
    copy_dir_recursive_depth(src, dst, is_cancelled, on_bytes, 0)
}

fn copy_dir_recursive_depth(
    src: &Path,
    dst: &Path,
    is_cancelled: &dyn Fn() -> bool,
    on_bytes: &mut dyn FnMut(u64),
    depth: usize,
) -> Result<()> {
    // Depth guard: a crafted extremely deep tree (only reachable via
    // \\?\ long paths) must error out instead of overflowing the stack.
    // Normal MAX_PATH trees are far shallower than this.
    if depth > 512 {
        return Err(CoreError::InvalidPath(format!(
            "Folder tree too deep: {}",
            src.display()
        )));
    }
    if is_cancelled() {
        return Err(CoreError::Cancelled);
    }
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        if is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let entry = entry?;
        let target = dst.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            // Recreate the link instead of following it: opening a
            // symlink-to-file would copy out-of-tree content into the tree,
            // and a junction-to-dir/broken link would abort the whole copy.
            let link_target = std::fs::read_link(entry.path())?;
            let is_dir_link = std::fs::metadata(entry.path())
                .map(|m| m.is_dir())
                .unwrap_or(false);
            #[cfg(windows)]
            {
                if is_dir_link {
                    std::os::windows::fs::symlink_dir(&link_target, &target)?;
                } else {
                    std::os::windows::fs::symlink_file(&link_target, &target)?;
                }
            }
            #[cfg(not(windows))]
            {
                std::os::unix::fs::symlink(&link_target, &target)?;
            }
            continue;
        }
        if file_type.is_dir() {
            copy_dir_recursive_depth(&entry.path(), &target, is_cancelled, on_bytes, depth + 1)?;
        } else {
            copy_file_controlled(&entry.path(), &target, false, is_cancelled, on_bytes)?;
        }
    }
    Ok(())
}

#[allow(clippy::permissions_set_readonly_false)]
fn move_single(src: &Path, dst: &Path) -> Result<()> {
    // A symlink/junction must be recreated as a link, never materialized
    // into a copy of its target (rename already handles the same-volume
    // case, so this only matters for the cross-device fallback below).
    if let Ok(m) = std::fs::symlink_metadata(src) {
        if m.file_type().is_symlink() {
            match std::fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(_) => {
                    let target = std::fs::read_link(src)?;
                    if let Some(parent) = dst.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                    let is_dir_link = std::fs::metadata(src).map(|md| md.is_dir()).unwrap_or(false);
                    #[cfg(windows)]
                    {
                        if is_dir_link {
                            std::os::windows::fs::symlink_dir(&target, dst)?;
                        } else {
                            std::os::windows::fs::symlink_file(&target, dst)?;
                        }
                    }
                    #[cfg(not(windows))]
                    std::os::unix::fs::symlink(&target, dst)?;
                    std::fs::remove_file(src)?;
                    return Ok(());
                }
            }
        }
    }
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(e) if e.raw_os_error() == Some(17) || e.raw_os_error() == Some(18) => {
            // Cross-device fallback: copy + remove
            if src.is_dir() {
                copy_dir_recursive(src, dst)?;
                if let Err(rm_err) = std::fs::remove_dir_all(src) {
                    let _ = std::fs::remove_dir_all(dst);
                    return Err(format_move_io_err(src, rm_err));
                }
            } else {
                std::fs::copy(src, dst)?;
                if !PRESERVE_PERMS.load(std::sync::atomic::Ordering::SeqCst) {
                    if let Ok(md) = std::fs::metadata(dst) {
                        let mut perms = md.permissions();
                        perms.set_readonly(false);
                        let _ = std::fs::set_permissions(dst, perms);
                    }
                }
                if let Err(rm_err) = std::fs::remove_file(src) {
                    let _ = std::fs::remove_file(dst);
                    return Err(format_move_io_err(src, rm_err));
                }
            }
            Ok(())
        }
        Err(e) => Err(format_move_io_err(src, e)),
    }
}

enum TargetOutcome {
    Use(PathBuf, TargetKind),
    Skip,
    Failed,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TargetKind {
    Direct,
    Replaced,
    Renamed,
}

fn resolve_target(
    dest_dir: &Path,
    source: &Path,
    name: &std::ffi::OsStr,
    conflict: ConflictAction,
    explicit_rename: bool,
    errors: &mut Vec<String>,
) -> TargetOutcome {
    let target = dest_dir.join(name);
    if !path_exists(&target) {
        return TargetOutcome::Use(target, TargetKind::Direct);
    }
    if explicit_rename {
        errors.push(format!("Target already exists: {}", target.display()));
        return TargetOutcome::Failed;
    }
    match conflict {
        ConflictAction::Skip => TargetOutcome::Skip,
        ConflictAction::KeepNewer => {
            let source_newer = std::fs::metadata(source)
                .and_then(|m| m.modified())
                .ok()
                .zip(std::fs::metadata(&target).and_then(|m| m.modified()).ok())
                .is_some_and(|(src, dst)| src > dst);
            if target.is_dir() || !source_newer {
                return TargetOutcome::Skip;
            }
            // Do not delete the old target yet: the replacement is staged
            // first and only swapped in once complete (see publish_staged
            // and copy_file_controlled), so a cancelled/failed transfer
            // leaves the original intact.
            TargetOutcome::Use(target, TargetKind::Replaced)
        }
        ConflictAction::Replace => {
            // See KeepNewer above: never delete before the staged copy exists.
            TargetOutcome::Use(target, TargetKind::Replaced)
        }
        ConflictAction::KeepBoth | ConflictAction::Ask => {
            TargetOutcome::Use(unique_dest_path(dest_dir, name), TargetKind::Renamed)
        }
    }
}

pub fn copy_items(sources: &[PathBuf], dest_dir: &Path) -> Result<FileOpResult> {
    copy_items_with(sources, dest_dir, ConflictAction::KeepBoth, None)
}

pub fn copy_items_with(
    sources: &[PathBuf],
    dest_dir: &Path,
    conflict: ConflictAction,
    rename_to: Option<&str>,
) -> Result<FileOpResult> {
    let mut noop = |_: TransferProgress| {};
    transfer_items(
        sources,
        dest_dir,
        conflict,
        rename_to,
        false,
        None,
        &mut noop,
        &|| false,
    )
}

pub fn copy_items_controlled(
    sources: &[PathBuf],
    dest_dir: &Path,
    conflict: ConflictAction,
    rename_to: Option<&str>,
    on_progress: &mut dyn FnMut(TransferProgress),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<FileOpResult> {
    transfer_items(
        sources,
        dest_dir,
        conflict,
        rename_to,
        false,
        None,
        on_progress,
        is_cancelled,
    )
}

pub fn move_items(
    sources: &[PathBuf],
    dest_dir: &Path,
    undo: Option<&mut UndoStack>,
) -> Result<FileOpResult> {
    move_items_with(sources, dest_dir, ConflictAction::KeepBoth, None, undo)
}

pub fn move_items_with(
    sources: &[PathBuf],
    dest_dir: &Path,
    conflict: ConflictAction,
    rename_to: Option<&str>,
    undo: Option<&mut UndoStack>,
) -> Result<FileOpResult> {
    let mut noop = |_: TransferProgress| {};
    transfer_items(
        sources,
        dest_dir,
        conflict,
        rename_to,
        true,
        undo,
        &mut noop,
        &|| false,
    )
}

pub fn move_items_controlled(
    sources: &[PathBuf],
    dest_dir: &Path,
    conflict: ConflictAction,
    rename_to: Option<&str>,
    undo: Option<&mut UndoStack>,
    on_progress: &mut dyn FnMut(TransferProgress),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<FileOpResult> {
    transfer_items(
        sources,
        dest_dir,
        conflict,
        rename_to,
        true,
        undo,
        on_progress,
        is_cancelled,
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub done_items: u32,
    pub total_items: u32,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub current: String,
}

fn estimate_transfer_bytes(
    sources: &[PathBuf],
    is_cancelled: &dyn Fn() -> bool,
) -> Vec<u64> {
    use std::time::{Duration, Instant};
    // One global budget for the whole estimate (previously each directory
    // got its own 1.5 s, so many large/network dirs could block the start
    // of a transfer for minutes with no cancel/progress response).
    let start = Instant::now();
    let budget = Duration::from_secs(3);
    sources
        .iter()
        .map(|src| {
            if src.is_dir() {
                let remaining = budget.saturating_sub(start.elapsed());
                if remaining.is_zero() || is_cancelled() {
                    0
                } else {
                    dir_stats(src, remaining.min(Duration::from_millis(1500)), 500_000).size
                }
            } else {
                std::fs::metadata(src).map(|m| m.len()).unwrap_or(0)
            }
        })
        .collect()
}

/// Copies a directory tree to a staging sibling of `dst` and only then
/// swaps it into place, so cancelling/failing mid-copy never destroys an
/// existing destination (and never leaves a partial tree under its name).
/// Returns the displaced old destination as a backup WITHOUT deleting it.
fn copy_dir_stage_publish(
    src: &Path,
    dst: &Path,
    expect_absent: bool,
    is_cancelled: &dyn Fn() -> bool,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<Option<PathBuf>> {
    let mut stage = unique_sibling_path(dst, "stage");
    loop {
        match std::fs::create_dir(&stage) {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                stage = unique_sibling_path(dst, "stage");
            }
            Err(e) => return Err(CoreError::from(e)),
        }
    }
    let result = copy_dir_recursive_controlled(src, &stage, is_cancelled, on_bytes);
    match result {
        Ok(()) => match publish_keep_backup(&stage, dst, expect_absent) {
            Ok(backup) => Ok(backup),
            Err(e) => {
                let _ = remove_entry_path(&stage); let _ = (); // remove_dir_all(&stage);
                Err(CoreError::from(e))
            }
        },
        Err(e) => {
            let _ = remove_entry_path(&stage); let _ = (); // remove_dir_all(&stage);
            Err(e)
        }
    }
}

fn copy_dir_staged(
    src: &Path,
    dst: &Path,
    expect_absent: bool,
    is_cancelled: &dyn Fn() -> bool,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<()> {
    let backup = copy_dir_stage_publish(src, dst, expect_absent, is_cancelled, on_bytes)?;
    dispose_backup(&backup);
    Ok(())
}

/// Copies a single file via a staging sibling + publish swap, so a file
/// can replace an existing *directory* destination (plain rename onto a
/// directory fails on Windows) and a failed copy never truncates the old
/// destination in place.
fn copy_file_staged(
    src: &Path,
    dst: &Path,
    expect_absent: bool,
    is_cancelled: &dyn Fn() -> bool,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<()> {
    let stage = unique_sibling_path(dst, "stage");
    copy_file_controlled(src, &stage, false, is_cancelled, on_bytes)?;
    if let Err(e) = publish_staged(&stage, dst, expect_absent) {
        let _ = std::fs::remove_file(&stage);
        return Err(CoreError::from(e));
    }
    Ok(())
}

fn backup_note(backup: &Option<PathBuf>) -> String {
    match backup {
        Some(path) => format!("; previous destination preserved at {}", path.display()),
        None => String::new(),
    }
}

fn format_move_io_err(path: &Path, err: std::io::Error) -> CoreError {
    if matches!(err.raw_os_error(), Some(32) | Some(33)) {
        // ERROR_SHARING_VIOLATION (32) / ERROR_LOCK_VIOLATION (33)
        CoreError::InvalidPath(format!(
            "Файл занят другой программой и не может быть перемещён: {}",
            path.display()
        ))
    } else {
        CoreError::from(err)
    }
}

fn rollback_published(dst: &Path, backup: &Option<PathBuf>) {
    let _ = std::fs::remove_file(dst);
    if let Some(b) = backup {
        let _ = std::fs::rename(b, dst);
    }
}

/// Cross-device move fallback: staged copy + publish, then remove source.
/// The displaced-old-destination backup is deleted only after the source
/// has been removed successfully; if source removal fails, the backup is
/// retained and reported instead of silently losing the old destination.
fn move_via_staging(
    src: &Path,
    dst: &Path,
    expect_absent: bool,
    is_cancelled: &dyn Fn() -> bool,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<()> {
    let link_meta = std::fs::symlink_metadata(src).ok();
    if link_meta.as_ref().is_some_and(|m| m.file_type().is_symlink()) {
        // Recreate the link at the destination (like a same-volume rename
        // would move it), never materialize its target as a regular file.
        let target = std::fs::read_link(src)?;
        let is_dir_link = std::fs::metadata(src).map(|m| m.is_dir()).unwrap_or(false);
        let stage = unique_sibling_path(dst, "stage");
        #[cfg(windows)]
        let created = if is_dir_link {
            std::os::windows::fs::symlink_dir(&target, &stage)
        } else {
            std::os::windows::fs::symlink_file(&target, &stage)
        };
        #[cfg(not(windows))]
        let created = std::os::unix::fs::symlink(&target, &stage);
        created?;
        return match publish_keep_backup(&stage, dst, expect_absent) {
            Ok(backup) => match std::fs::remove_file(src) {
                Ok(()) => {
                    dispose_backup(&backup);
                    Ok(())
                }
                Err(e) => Err(CoreError::InvalidPath(format!(
                    "Moved link to {} but could not remove the source link: {e}{}",
                    dst.display(),
                    backup_note(&backup)
                ))),
            },
            Err(e) => {
                let _ = std::fs::remove_file(&stage);
                Err(CoreError::from(e))
            }
        };
    }
    let is_real_dir = link_meta.map(|m| m.is_dir()).unwrap_or(false);
    if is_real_dir {
        let backup = copy_dir_stage_publish(src, dst, expect_absent, is_cancelled, on_bytes)?;
        return match std::fs::remove_dir_all(src) {
            Ok(()) => {
                dispose_backup(&backup);
                Ok(())
            }
            Err(e) => Err(CoreError::InvalidPath(format!(
                "Copied to {} but could not remove the source folder: {e}{}",
                dst.display(),
                backup_note(&backup)
            ))),
        };
    }
    let stage = unique_sibling_path(dst, "stage");
    copy_file_controlled(src, &stage, false, is_cancelled, on_bytes)?;
    let backup = match publish_keep_backup(&stage, dst, expect_absent) {
        Ok(backup) => backup,
        Err(e) => {
            let _ = std::fs::remove_file(&stage);
            return Err(CoreError::from(e));
        }
    };
    match std::fs::remove_file(src) {
        Ok(()) => {
            dispose_backup(&backup);
            Ok(())
        }
        Err(e) => {
            // Roll back the destination copy so a locked source file is not
            // silently left duplicated at the destination.
            rollback_published(dst, &backup);
            Err(format_move_io_err(src, e))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn transfer_items(
    sources: &[PathBuf],
    dest_dir: &Path,
    conflict: ConflictAction,
    rename_to: Option<&str>,
    move_mode: bool,
    undo: Option<&mut UndoStack>,
    on_progress: &mut dyn FnMut(TransferProgress),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<FileOpResult> {
    if !dest_dir.is_dir() {
        return Err(CoreError::InvalidPath(dest_dir.display().to_string()));
    }
    let total_items = sources.len() as u32;
    let estimates = estimate_transfer_bytes(sources, is_cancelled);
    let bytes_total = estimates
        .iter()
        .fold(0u64, |acc, v| acc.saturating_add(*v));
    let mut bytes_done = 0u64;
    let mut done_items = 0u32;
    let mut processed = 0usize;
    let mut skipped = 0usize;
    let mut replaced = 0usize;
    let mut renamed = 0usize;
    let mut errors = Vec::new();
    let mut moved_pairs = Vec::new();
    let mut cancelled = false;

    for (index, src) in sources.iter().enumerate() {
        if is_cancelled() {
            cancelled = true;
            break;
        }
        let Some(name) = src.file_name() else {
            errors.push(format!("Invalid source path: {}", src.display()));
            done_items += 1;
            continue;
        };
        let explicit = index == 0 && rename_to.is_some();
        let target_name: std::ffi::OsString = if explicit {
            std::ffi::OsString::from(rename_to.unwrap_or_default())
        } else {
            name.to_os_string()
        };
        if explicit && !is_valid_single_name(rename_to.unwrap_or_default()) {
            errors.push(format!(
                "Invalid target name: {}",
                rename_to.unwrap_or_default()
            ));
            skipped += 1;
            done_items += 1;
            on_progress(TransferProgress {
                done_items,
                total_items,
                bytes_done,
                bytes_total,
                current: src.to_string_lossy().into_owned(),
            });
            continue;
        }
        // Self-copy/self-move guard: when the resolved target *is* the
        // source, Replace/KeepNewer resolution (and any move) would
        // destroy or no-op the source itself. Copy with KeepBoth/Ask is
        // safe and legitimate (it creates "name (1).ext" next to the
        // original, like Explorer's duplicate), so let it through.
        let dst_candidate = dest_dir.join(&target_name);
        let destructive_self = move_mode
            || matches!(
                conflict,
                ConflictAction::Replace | ConflictAction::KeepNewer
            );
        if destructive_self && same_normalized_path(src, &dst_candidate) {
            skipped += 1;
            done_items += 1;
            on_progress(TransferProgress {
                done_items,
                total_items,
                bytes_done,
                bytes_total,
                current: src.to_string_lossy().into_owned(),
            });
            continue;
        }
        // A directory must never be copied/moved into its own subtree:
        // the walk would recurse into the freshly created destination
        // until it fails on path length or fills the disk.
        // Followed is_dir: a junction-to-dir source walks its target when
        // copying, so the descendant check must use the resolved target.
        let src_is_dir = std::fs::metadata(src).map(|m| m.is_dir()).unwrap_or(false);
        if src_is_dir && is_within_normalized(dest_dir, src) {
            errors.push(format!(
                "Cannot {} a folder into itself: {}",
                if move_mode { "move" } else { "copy" },
                src.display()
            ));
            skipped += 1;
            done_items += 1;
            on_progress(TransferProgress {
                done_items,
                total_items,
                bytes_done,
                bytes_total,
                current: src.to_string_lossy().into_owned(),
            });
            continue;
        }
        let (dst, target_kind) =
            match resolve_target(dest_dir, src, &target_name, conflict, explicit, &mut errors) {
                TargetOutcome::Use(path, kind) => (path, kind),
                TargetOutcome::Skip => {
                    skipped += 1;
                    done_items += 1;
                    on_progress(TransferProgress {
                        done_items,
                        total_items,
                        bytes_done,
                        bytes_total,
                        current: src.to_string_lossy().into_owned(),
                    });
                    continue;
                }
                TargetOutcome::Failed => {
                    done_items += 1;
                    on_progress(TransferProgress {
                        done_items,
                        total_items,
                        bytes_done,
                        bytes_total,
                        current: src.to_string_lossy().into_owned(),
                    });
                    continue;
                }
            };
        // Direct/Renamed targets did not exist at resolution time: if one
        // appears during a long copy, publishing must abort instead of
        // silently overwriting the newer file. Replaced targets are
        // expected to exist and are swapped atomically at publish time.
        let expect_absent = target_kind != TargetKind::Replaced;

        let current = src.to_string_lossy().into_owned();
        on_progress(TransferProgress {
            done_items,
            total_items,
            bytes_done,
            bytes_total,
            current: current.clone(),
        });

        let res: Result<()> = if move_mode {
            // publish_staged renames the source into place, swapping any
            // existing destination aside (and restoring it on failure), so
            // a failed move never loses the old destination.
            match publish_staged(src, &dst, expect_absent) {
                Ok(()) => {
                    let len = std::fs::metadata(&dst).map(|m| m.len()).unwrap_or(0);
                    bytes_done = bytes_done
                        .saturating_add(estimates[index].max(len));
                    Ok(())
                }
                Err(e) if e.raw_os_error() == Some(17) || e.raw_os_error() == Some(18) => {
                    // ERROR_NOT_SAME_DEVICE (17 on Windows, EXDEV 18 on Unix):
                    // dst was restored, src intact.
                    let mut copied = 0u64;
                    let mut on_bytes = |amount: u64| {
                        copied += amount;
                        on_progress(TransferProgress {
                            done_items,
                            total_items,
                            bytes_done: bytes_done.saturating_add(copied),
                            bytes_total,
                            current: current.clone(),
                        });
                    };
                    let result =
                        move_via_staging(src, &dst, expect_absent, is_cancelled, &mut on_bytes);
                    if result.is_ok() {
                        bytes_done = bytes_done.saturating_add(copied);
                    }
                    result
                }
                Err(e) => Err(format_move_io_err(src, e)),
            }
        } else if src.is_dir() {
            let mut copied = 0u64;
            let mut on_bytes = |amount: u64| {
                copied += amount;
                on_progress(TransferProgress {
                    done_items,
                    total_items,
                    bytes_done: bytes_done + copied,
                    bytes_total,
                    current: current.clone(),
                });
            };
            // Stage beside the destination and swap in only when the whole
            // tree copied successfully (existing dst stays intact on error).
            let result = copy_dir_staged(src, &dst, expect_absent, is_cancelled, &mut on_bytes);
            if result.is_ok() {
                bytes_done = bytes_done.saturating_add(copied);
            }
            result
        } else {
            let mut copied = 0u64;
            let mut on_bytes = |amount: u64| {
                copied += amount;
                on_progress(TransferProgress {
                    done_items,
                    total_items,
                    bytes_done: bytes_done + copied,
                    bytes_total,
                    current: current.clone(),
                });
            };
            let result = copy_file_staged(src, &dst, expect_absent, is_cancelled, &mut on_bytes);
            if result.is_ok() {
                bytes_done = bytes_done.saturating_add(copied);
            }
            result
        };

        match res {
            Ok(()) => {
                processed += 1;
                // Count replaced/renamed only for items that actually landed.
                match target_kind {
                    TargetKind::Replaced => replaced += 1,
                    TargetKind::Renamed => renamed += 1,
                    TargetKind::Direct => {}
                }
                if move_mode {
                    moved_pairs.push((src.clone(), dst));
                }
            }
            Err(CoreError::Cancelled) => {
                cancelled = true;
                break;
            }
            Err(e) => errors.push(format!("{}: {e}", src.display())),
        }
        done_items += 1;
        on_progress(TransferProgress {
            done_items,
            total_items,
            bytes_done,
            bytes_total,
            current,
        });
    }

    if let (Some(stack), false) = (undo, moved_pairs.is_empty()) {
        stack.push(UndoAction::Move { pairs: moved_pairs });
    }
    Ok(FileOpResult {
        processed,
        skipped,
        replaced,
        renamed,
        cancelled,
        errors,
    })
}

pub fn rename_item(path: &Path, new_name: &str, undo: Option<&mut UndoStack>) -> Result<PathBuf> {
    validate_single_name(new_name)?;
    let parent = path
        .parent()
        .ok_or_else(|| CoreError::InvalidPath(path.display().to_string()))?;
    let target = parent.join(new_name);
    if target.exists() {
        // Case-only rename (a.txt -> A.txt) on a case-insensitive volume:
        // the target "exists" because it is the same file. Go via a temp
        // name so the rename actually happens; any other existing target
        // is an error (never overwritten).
        let case_only = same_normalized_path(&target, path)
            && target.to_string_lossy() != path.to_string_lossy();
        if !case_only {
            return Err(CoreError::InvalidPath(format!(
                "Target already exists: {}",
                target.display()
            )));
        }
        let temp = unique_sibling_path(&target, "rename");
        std::fs::rename(path, &temp)?;
        if let Err(e) = std::fs::rename(&temp, &target) {
            let _ = std::fs::rename(&temp, path);
            return Err(CoreError::from(e));
        }
    } else {
        std::fs::rename(path, &target)?;
    }
    if let Some(stack) = undo {
        stack.push(UndoAction::Rename {
            from: path.to_path_buf(),
            to: target.clone(),
        });
    }
    Ok(target)
}

/// Renames a set of files in two phases (via unique temp names) so that swaps
/// and rename chains (A->B, B->A) work. Returns successful (from, to) pairs.
///
/// The batch is all-or-nothing: if staging any item fails, everything
/// staged so far is rolled back; in phase 2 a target that appeared (or was
/// created externally) after validation aborts the rename for that item
/// and rolls back the whole batch instead of overwriting it (Windows
/// `rename` replaces existing files).
fn rename_many(pairs: &[(PathBuf, PathBuf)]) -> (Vec<(PathBuf, PathBuf)>, Vec<String>) {
    let mut errors = Vec::new();
    let mut staged: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::new(); // (temp, target, original)

    for (from, to) in pairs {
        if from == to {
            continue;
        }
        if !from.exists() {
            errors.push(format!("Source does not exist: {}", from.display()));
            continue;
        }
        let temp = unique_sibling_path(from, "rename");
        match std::fs::rename(from, &temp) {
            Ok(()) => staged.push((temp, to.clone(), from.clone())),
            Err(e) => errors.push(format!("{}: {e}", from.display())),
        }
    }

    if !errors.is_empty() {
        // Roll back staging; never proceed to phase 2 with a partial set
        // (a staged item could otherwise land on a not-yet-renamed source).
        for (temp, _target, original) in staged {
            if let Err(e) = std::fs::rename(&temp, &original) {
                errors.push(format!(
                    "Rollback failed for {} (staged at {}): {e}",
                    original.display(),
                    temp.display()
                ));
            }
        }
        return (Vec::new(), errors);
    }

    let mut done: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut pending: std::collections::VecDeque<(PathBuf, PathBuf, PathBuf)> =
        staged.into_iter().collect();
    while let Some((temp, target, original)) = pending.pop_front() {
        // Targets that are themselves sources in this batch were staged
        // away above, so any existing target here appeared externally.
        let abort = if std::fs::symlink_metadata(&target).is_ok() {
            errors.push(format!("Target already exists: {}", target.display()));
            true
        } else {
            match std::fs::rename(&temp, &target) {
                Ok(()) => {
                    done.push((original.clone(), target));
                    false
                }
                Err(e) => {
                    errors.push(format!("{}: {e}", target.display()));
                    true
                }
            }
        };
        if abort {
            // Roll back this item and everything already renamed.
            if std::fs::rename(&temp, &original).is_err() {
                errors.push(format!(
                    "Rollback failed for {} (staged at {})",
                    original.display(),
                    temp.display()
                ));
            }
            for (temp, _t, original) in pending.iter() {
                if std::fs::rename(temp, original).is_err() {
                    errors.push(format!(
                        "Rollback failed for {} (staged at {})",
                        original.display(),
                        temp.display()
                    ));
                }
            }
            for (original, target) in done.iter() {
                if std::fs::rename(target, original).is_err() {
                    errors.push(format!(
                        "Rollback failed for {} (renamed to {})",
                        original.display(),
                        target.display()
                    ));
                }
            }
            return (Vec::new(), errors);
        }
    }
    (done, errors)
}

fn same_path(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// Renames many items at once, recording a single undo action for the batch.
pub fn batch_rename(
    items: &[(PathBuf, String)],
    undo: Option<&mut UndoStack>,
) -> Result<FileOpResult> {
    let mut pairs = Vec::new();
    let mut errors = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let source_keys: std::collections::HashSet<String> = items
        .iter()
        .map(|(p, _)| p.to_string_lossy().to_lowercase())
        .collect();

    for (path, new_name) in items {
        let new_name = new_name.trim();
        if new_name.is_empty() {
            errors.push(format!("Empty name for {}", path.display()));
            continue;
        }
        if !is_valid_single_name(new_name) {
            errors.push(format!(
                "Invalid target name for {}: {}",
                path.display(),
                new_name
            ));
            continue;
        }
        let Some(parent) = path.parent() else {
            errors.push(format!("Invalid path: {}", path.display()));
            continue;
        };
        let target = parent.join(new_name);
        let key = target.to_string_lossy().to_lowercase();
        if !seen.insert(key.clone()) {
            errors.push(format!("Duplicate target name: {}", target.display()));
            continue;
        }
        // A target that exists is fine only if it is itself being renamed in
        // this batch (swaps / chains) or is the same item (case-only rename).
        if path_exists(&target) && !same_path(&target, path) && !source_keys.contains(&key) {
            errors.push(format!("Target already exists: {}", target.display()));
            continue;
        }
        pairs.push((path.clone(), target));
    }

    // Validation errors abort the whole batch instead of renaming half of it.
    if !errors.is_empty() {
        return Ok(FileOpResult {
            processed: 0,
            skipped: 0,
            replaced: 0,
            renamed: 0,
            cancelled: false,
            errors,
        });
    }

    let (done, rename_errors) = rename_many(&pairs);
    errors.extend(rename_errors);
    if let Some(stack) = undo {
        if !done.is_empty() {
            stack.push(UndoAction::BatchRename {
                pairs: done.clone(),
            });
        }
    }
    Ok(FileOpResult {
        processed: done.len(),
        skipped: 0,
        replaced: 0,
        renamed: 0,
        cancelled: false,
        errors,
    })
}

pub fn create_dir(parent: &Path, name: &str, undo: Option<&mut UndoStack>) -> Result<PathBuf> {
    validate_single_name(name)?;
    let target = unique_dest_path(parent, std::ffi::OsStr::new(name));
    std::fs::create_dir(&target)?;
    if let Some(stack) = undo {
        stack.push(UndoAction::CreateDir {
            path: target.clone(),
        });
    }
    Ok(target)
}

pub fn create_file(parent: &Path, name: &str, undo: Option<&mut UndoStack>) -> Result<PathBuf> {
    validate_single_name(name)?;
    if !parent.is_dir() {
        return Err(CoreError::InvalidPath(parent.display().to_string()));
    }
    // create_new in a retry loop: never truncate a file that appeared
    // between the existence probe and creation.
    let mut target = unique_dest_path(parent, std::ffi::OsStr::new(name));
    let mut created = false;
    for _ in 0..100 {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(_file) => {
                created = true;
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                target = unique_dest_path(parent, std::ffi::OsStr::new(name));
            }
            Err(e) => return Err(CoreError::from(e)),
        }
    }
    if !created {
        return Err(CoreError::InvalidPath(format!(
            "Could not create a unique file name for: {}",
            target.display()
        )));
    }
    if let Some(stack) = undo {
        let (size, modified_ms) = std::fs::metadata(&target)
            .map(|m| {
                (
                    m.len(),
                    m.modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0),
                )
            })
            .unwrap_or((0, 0));
        stack.push(UndoAction::CreateFile {
            path: target.clone(),
            size,
            modified_ms,
        });
    }
    Ok(target)
}

#[cfg(windows)]
pub fn delete_to_trash(paths: &[PathBuf]) -> Result<FileOpResult> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FO_DELETE,
        SHFILEOPSTRUCTW,
    };

    let mut processed = 0;
    let mut errors = Vec::new();
    for p in paths {
        let mut wide: Vec<u16> = p.as_os_str().encode_wide().collect();
        wide.push(0);
        wide.push(0); // double null-terminated
        let mut op = SHFILEOPSTRUCTW {
            hwnd: Default::default(),
            wFunc: FO_DELETE,
            pFrom: PCWSTR(wide.as_ptr()),
            pTo: PCWSTR::null(),
            fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI).0 as u16,
            fAnyOperationsAborted: false.into(),
            hNameMappings: std::ptr::null_mut(),
            lpszProgressTitle: PCWSTR::null(),
        };
        let code = unsafe { SHFileOperationW(&mut op) };
        if code == 0 && !op.fAnyOperationsAborted.as_bool() {
            processed += 1;
        } else {
            errors.push(format!("{}: SHFileOperationW error {code}", p.display()));
        }
    }
    Ok(FileOpResult {
        processed,
        skipped: 0,
        replaced: 0,
        renamed: 0,
        cancelled: false,
        errors,
    })
}

pub fn delete_permanent(paths: &[PathBuf]) -> Result<FileOpResult> {
    let mut processed = 0;
    let mut errors = Vec::new();
    for p in paths {
        let res = match std::fs::symlink_metadata(p) {
            Ok(m) if m.file_type().is_symlink() => {
                let target_is_dir = std::fs::metadata(p).map(|x| x.is_dir()).unwrap_or(false);
                if target_is_dir {
                    std::fs::remove_dir(p)
                } else {
                    std::fs::remove_file(p)
                }
            }
            Ok(m) if m.is_dir() => std::fs::remove_dir_all(p),
            Ok(_) => std::fs::remove_file(p),
            Err(e) => Err(e),
        };
        match res {
            Ok(()) => processed += 1,
            Err(e) => errors.push(format!("{}: {e}", p.display())),
        }
    }
    Ok(FileOpResult {
        processed,
        skipped: 0,
        replaced: 0,
        renamed: 0,
        cancelled: false,
        errors,
    })
}

#[cfg(not(windows))]
pub fn delete_to_trash(paths: &[PathBuf]) -> Result<FileOpResult> {
    let mut processed = 0;
    let mut errors = Vec::new();
    for p in paths {
        let res = if p.is_dir() {
            std::fs::remove_dir_all(p)
        } else {
            std::fs::remove_file(p)
        };
        match res {
            Ok(()) => processed += 1,
            Err(e) => errors.push(format!("{}: {e}", p.display())),
        }
    }
    Ok(FileOpResult {
        processed,
        skipped: 0,
        replaced: 0,
        renamed: 0,
        cancelled: false,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(name: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "rx_core_ops_{name}_{}_{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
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
    fn test_create_file_and_undo() {
        let dir = TestDir::new("create_file");
        let mut undo = UndoStack::default();
        let file = create_file(dir.path(), "note.txt", Some(&mut undo)).unwrap();
        assert!(file.exists());
        undo.undo().unwrap();
        assert!(!file.exists());
        undo.redo().unwrap();
        assert!(file.exists());
    }

    #[test]
    fn test_batch_rename_swap_and_undo() {
        let dir = TestDir::new("batch");
        let a = dir.path().join("a.txt");
        let b = dir.path().join("b.txt");
        std::fs::write(&a, b"A").unwrap();
        std::fs::write(&b, b"B").unwrap();

        let mut undo = UndoStack::default();
        let res = batch_rename(
            &[(a.clone(), "b.txt".into()), (b.clone(), "a.txt".into())],
            Some(&mut undo),
        )
        .unwrap();
        assert_eq!(res.processed, 2);
        assert!(res.errors.is_empty());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "B");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "A");

        undo.undo().unwrap();
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "A");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "B");

        undo.redo().unwrap();
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "B");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "A");
    }

    #[test]
    fn test_batch_rename_collisions() {
        let dir = TestDir::new("batch_collision");
        let a = dir.path().join("a.txt");
        let b = dir.path().join("b.txt");
        std::fs::write(&a, b"A").unwrap();
        std::fs::write(&b, b"B").unwrap();

        // Existing target outside the batch.
        let res = batch_rename(&[(a.clone(), "b.txt".into())], None).unwrap();
        assert_eq!(res.processed, 0);
        assert_eq!(res.errors.len(), 1);
        assert!(a.exists() && b.exists());

        // Duplicate target inside the batch.
        let res = batch_rename(
            &[(a.clone(), "x.txt".into()), (b.clone(), "x.txt".into())],
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 0);
        assert_eq!(res.errors.len(), 1);
        assert!(!dir.path().join("x.txt").exists());
    }

    #[test]
    fn test_copy_conflict_policies() {
        let src_dir = TestDir::new("conf_src");
        let dst_dir = TestDir::new("conf_dst");
        let src = src_dir.path().join("same.txt");
        std::fs::write(&src, b"NEW").unwrap();
        let target = dst_dir.path().join("same.txt");
        std::fs::write(&target, b"OLD").unwrap();

        // Skip: existing target is untouched.
        let res = copy_items_with(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::Skip,
            None,
        )
        .unwrap();
        assert_eq!((res.processed, res.skipped), (0, 1));
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "OLD");

        // Replace: existing target is overwritten.
        let res = copy_items_with(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::Replace,
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 1);
        assert_eq!(res.replaced, 1);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "NEW");

        // Keep both: incoming file gets a unique name and is reported.
        std::fs::write(&src, b"NEW2").unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::KeepBoth,
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 1);
        assert_eq!(res.renamed, 1);
        assert!(dst_dir.path().join("same (1).txt").exists());

        // Explicit rename.
        std::fs::write(&src, b"NEW3").unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::Replace,
            Some("renamed.txt"),
        )
        .unwrap();
        assert_eq!(res.processed, 1);
        assert!(dst_dir.path().join("renamed.txt").exists());

        // Explicit rename refuses to overwrite.
        let res = copy_items_with(
            &[src],
            dst_dir.path(),
            ConflictAction::Replace,
            Some("renamed.txt"),
        )
        .unwrap();
        assert_eq!(res.processed, 0);
        assert_eq!(res.errors.len(), 1);
    }

    #[test]
    fn test_move_conflict_replace_is_undoable() {
        let src_dir = TestDir::new("mv_conf_src");
        let dst_dir = TestDir::new("mv_conf_dst");
        let src = src_dir.path().join("doc.txt");
        std::fs::write(&src, b"NEW").unwrap();
        let target = dst_dir.path().join("doc.txt");
        std::fs::write(&target, b"OLD").unwrap();

        let mut undo = UndoStack::default();
        let res = move_items_with(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::Replace,
            None,
            Some(&mut undo),
        )
        .unwrap();
        assert_eq!(res.processed, 1);
        assert!(!src.exists());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "NEW");

        undo.undo().unwrap();
        assert!(src.exists());
        assert!(!target.exists());
    }

    #[test]
    fn test_plan_transfer_conflicts() {
        let src_dir = TestDir::new("plan_src");
        let dst_dir = TestDir::new("plan_dst");
        let a = src_dir.path().join("dup.txt");
        let b = src_dir.path().join("free.txt");
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        std::fs::write(dst_dir.path().join("dup.txt"), b"existing").unwrap();

        let conflicts = plan_transfer(&[a, b], dst_dir.path());
        assert_eq!(conflicts.len(), 1);
        assert!(conflicts[0].target.ends_with("dup.txt"));
    }

    #[test]
    fn test_controlled_copy_progress_and_cancel() {
        let src_dir = TestDir::new("ctrl_src");
        let dst_dir = TestDir::new("ctrl_dst");
        let big = src_dir.path().join("big.bin");
        std::fs::write(&big, vec![7u8; 3 * 1024 * 1024]).unwrap();

        let mut events = Vec::new();
        let res = copy_items_controlled(
            std::slice::from_ref(&big),
            dst_dir.path(),
            ConflictAction::KeepBoth,
            None,
            &mut |p| events.push((p.done_items, p.bytes_done)),
            &|| false,
        )
        .unwrap();
        assert_eq!(res.processed, 1);
        assert!(events.len() >= 2);
        assert_eq!(events.last().unwrap().1, 3 * 1024 * 1024);

        let big2 = src_dir.path().join("big2.bin");
        std::fs::write(&big2, vec![1u8; 3 * 1024 * 1024]).unwrap();
        let cancelled = std::sync::atomic::AtomicBool::new(false);
        let res = copy_items_controlled(
            &[big2],
            dst_dir.path(),
            ConflictAction::KeepBoth,
            None,
            &mut |p| {
                if p.bytes_done > 0 {
                    cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            },
            &|| cancelled.load(std::sync::atomic::Ordering::SeqCst),
        )
        .unwrap();
        assert!(res.cancelled);
        assert_eq!(res.processed, 0);
    }

    #[test]
    fn test_move_and_undo() {
        let src_dir = TestDir::new("move_src");
        let dst_dir = TestDir::new("move_dst");
        let file = src_dir.path().join("sample.txt");
        std::fs::write(&file, b"data").unwrap();

        let mut undo = UndoStack::default();
        let res = move_items(std::slice::from_ref(&file), dst_dir.path(), Some(&mut undo)).unwrap();
        assert_eq!(res.processed, 1);
        assert!(!file.exists());
        assert!(dst_dir.path().join("sample.txt").exists());

        undo.undo().unwrap();
        assert!(file.exists());
        assert!(!dst_dir.path().join("sample.txt").exists());
    }

    #[test]
    fn test_copy_handles_name_collision() {
        let src_dir = TestDir::new("copy_src");
        let dst_dir = TestDir::new("copy_dst");
        let src = src_dir.path().join("pic.png");
        std::fs::write(&src, b"img1").unwrap();
        std::fs::write(dst_dir.path().join("pic.png"), b"img0").unwrap();

        let res = copy_items(&[src], dst_dir.path()).unwrap();
        assert_eq!(res.processed, 1);
        assert!(dst_dir.path().join("pic (1).png").exists());
    }

    #[test]
    fn test_redo_after_undo() {
        let src_dir = TestDir::new("redo_src");
        let dst_dir = TestDir::new("redo_dst");
        let file = src_dir.path().join("redo.txt");
        std::fs::write(&file, b"data").unwrap();

        let mut undo = UndoStack::default();
        move_items(std::slice::from_ref(&file), dst_dir.path(), Some(&mut undo)).unwrap();
        assert!(undo.can_undo());

        undo.undo().unwrap();
        assert!(file.exists());
        assert!(undo.can_redo());

        undo.redo().unwrap();
        assert!(!file.exists());
        assert!(dst_dir.path().join("redo.txt").exists());
        assert!(!undo.can_redo());
    }

    #[test]
    fn test_keep_newer_conflict_policy() {
        let src_dir = TestDir::new("kn_src");
        let dst_dir = TestDir::new("kn_dst");
        let src = src_dir.path().join("doc.txt");
        let dst = dst_dir.path().join("doc.txt");
        std::fs::write(&src, b"fresh").unwrap();
        std::fs::write(&dst, b"stale").unwrap();

        // Source older than the target: skipped, target untouched.
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        std::fs::File::options()
            .write(true)
            .open(&src)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(old))
            .unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::KeepNewer,
            None,
        )
        .unwrap();
        assert_eq!(res.skipped, 1);
        assert_eq!(std::fs::read(&dst).unwrap(), b"stale");

        // Source newer than the target: replaced.
        let fresh = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        std::fs::File::options()
            .write(true)
            .open(&src)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(fresh))
            .unwrap();
        let res = copy_items_with(&[src], dst_dir.path(), ConflictAction::KeepNewer, None).unwrap();
        assert_eq!(res.replaced, 1);
        assert_eq!(std::fs::read(&dst).unwrap(), b"fresh");
    }

    #[test]
    fn test_undo_history_labels() {
        let dir = TestDir::new("history");
        let mut undo = UndoStack::default();
        let (undoable, redoable) = undo.history();
        assert!(undoable.is_empty() && redoable.is_empty());

        let a = create_dir(dir.path(), "hist-a", Some(&mut undo)).unwrap();
        create_dir(dir.path(), "hist-b", Some(&mut undo)).unwrap();
        let (undoable, redoable) = undo.history();
        assert_eq!(undoable.len(), 2);
        assert!(redoable.is_empty());
        assert_eq!(undo.next_undo_label().unwrap(), "Создание папки: hist-b");

        undo.undo().unwrap();
        let (undoable, redoable) = undo.history();
        assert_eq!(undoable, vec!["Создание папки: hist-a".to_string()]);
        assert_eq!(redoable, vec!["Создание папки: hist-b".to_string()]);
        assert_eq!(undo.next_undo_label().unwrap(), "Создание папки: hist-a");
        assert_eq!(undo.next_redo_label().unwrap(), "Создание папки: hist-b");
        assert!(a.exists());
    }

    #[test]
    fn test_undo_at_specific_and_persist() {
        let dir = TestDir::new("undo_at");
        let mut undo = UndoStack::default();
        let a = create_dir(dir.path(), "ua-a", Some(&mut undo)).unwrap();
        let b = create_dir(dir.path(), "ua-b", Some(&mut undo)).unwrap();
        let (ages, _) = undo.history_ages();
        assert_eq!(ages.len(), 2);
        // Undo the OLDER action specifically; the newer folder must stay.
        undo.undo_at(1).unwrap();
        assert!(!a.exists());
        assert!(b.exists());
        let (undoable, redoable) = undo.history();
        assert_eq!(undoable, vec!["Создание папки: ua-b".to_string()]);
        assert_eq!(redoable.len(), 1);
        // Persistence roundtrip keeps both stacks.
        let json = undo.persisted_json().unwrap();
        let restored = UndoStack::from_persisted_json(&json).unwrap();
        let (u2, r2) = restored.history();
        assert_eq!(u2, undoable);
        assert_eq!(r2.len(), 1);
        assert!(UndoStack::from_persisted_json("{broken").is_none());
    }

    #[test]
    fn test_new_action_clears_redo() {
        let dir = TestDir::new("redo_clear");
        let mut undo = UndoStack::default();
        create_dir(dir.path(), "a", Some(&mut undo)).unwrap();
        undo.undo().unwrap();
        assert!(undo.can_redo());
        create_dir(dir.path(), "b", Some(&mut undo)).unwrap();
        assert!(!undo.can_redo());
    }

    #[test]
    fn test_controlled_copy_reports_progress() {
        let src_dir = TestDir::new("ctrl_src");
        let dst_dir = TestDir::new("ctrl_dst");
        let src = src_dir.path().join("data.bin");
        std::fs::write(&src, vec![7u8; 3 * 1024 * 1024]).unwrap();

        let mut events = Vec::new();
        let mut on_progress = |p: TransferProgress| events.push(p);
        let res = copy_items_controlled(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::KeepBoth,
            None,
            &mut on_progress,
            &|| false,
        )
        .unwrap();

        assert_eq!(res.processed, 1);
        assert!(!res.cancelled);
        assert!(dst_dir.path().join("data.bin").exists());
        assert!(!events.is_empty());
        let last = events.last().unwrap();
        assert_eq!((last.done_items, last.total_items), (1, 1));
        assert!(last.bytes_done >= 3 * 1024 * 1024);
        assert!(last.bytes_total >= last.bytes_done);
        assert!(last.current.contains("data.bin"));
    }

    #[test]
    fn test_controlled_copy_cancel_removes_partial_file() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let src_dir = TestDir::new("cancel_src");
        let dst_dir = TestDir::new("cancel_dst");
        let src = src_dir.path().join("data.bin");
        std::fs::write(&src, vec![7u8; 8 * 1024 * 1024]).unwrap();

        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancelled);
        let mut chunks = 0usize;
        let mut on_progress = move |_p: TransferProgress| {
            chunks += 1;
            if chunks >= 2 {
                flag.store(true, Ordering::SeqCst);
            }
        };
        let is_cancelled = {
            let f = Arc::clone(&cancelled);
            move || f.load(Ordering::SeqCst)
        };
        let res = copy_items_controlled(
            std::slice::from_ref(&src),
            dst_dir.path(),
            ConflictAction::KeepBoth,
            None,
            &mut on_progress,
            &is_cancelled,
        )
        .unwrap();

        assert!(res.cancelled);
        assert_eq!(res.processed, 0);
        // Neither the half-written file nor the .rxpart temp may survive.
        let leftovers: Vec<_> = std::fs::read_dir(dst_dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert!(leftovers.is_empty(), "leftovers: {leftovers:?}");
        assert!(src.exists(), "source must stay intact");
    }

    #[test]
    fn test_controlled_dir_copy_cancel_removes_new_tree() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let src_dir = TestDir::new("cancel_dir_src");
        let dst_dir = TestDir::new("cancel_dir_dst");
        let tree = src_dir.path().join("tree");
        std::fs::create_dir_all(tree.join("sub")).unwrap();
        std::fs::write(tree.join("a.bin"), vec![1u8; 4 * 1024 * 1024]).unwrap();
        std::fs::write(tree.join("sub/b.bin"), vec![2u8; 4 * 1024 * 1024]).unwrap();

        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancelled);
        let mut chunks = 0usize;
        let mut on_progress = move |_p: TransferProgress| {
            chunks += 1;
            if chunks >= 2 {
                flag.store(true, Ordering::SeqCst);
            }
        };
        let is_cancelled = {
            let f = Arc::clone(&cancelled);
            move || f.load(Ordering::SeqCst)
        };
        let res = copy_items_controlled(
            std::slice::from_ref(&tree),
            dst_dir.path(),
            ConflictAction::KeepBoth,
            None,
            &mut on_progress,
            &is_cancelled,
        )
        .unwrap();

        assert!(res.cancelled);
        assert!(
            !dst_dir.path().join("tree").exists(),
            "partially copied tree must be removed"
        );
        assert!(tree.join("a.bin").exists());
    }

    #[test]
    fn test_self_copy_with_replace_keeps_source() {
        let dir = TestDir::new("self_copy");
        let file = dir.path().join("f.txt");
        std::fs::write(&file, b"precious").unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&file),
            dir.path(),
            ConflictAction::Replace,
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 0);
        assert_eq!(std::fs::read(&file).unwrap(), b"precious");
    }

    #[test]
    fn test_self_copy_keep_both_creates_numbered_copy() {
        let dir = TestDir::new("self_copy_keepboth");
        let file = dir.path().join("f.txt");
        std::fs::write(&file, b"precious").unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&file),
            dir.path(),
            ConflictAction::KeepBoth,
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 1);
        assert_eq!(std::fs::read(&file).unwrap(), b"precious");
        assert_eq!(
            std::fs::read(dir.path().join("f (1).txt")).unwrap(),
            b"precious"
        );
    }

    #[test]
    fn test_replace_file_onto_existing_folder() {
        let dir = TestDir::new("file_onto_dir");
        let src_dir = dir.path().join("src");
        let dst_dir = dir.path().join("dst");
        std::fs::create_dir_all(&src_dir).unwrap();
        std::fs::create_dir_all(dst_dir.join("Trip")).unwrap();
        std::fs::write(dst_dir.join("Trip").join("keep.txt"), b"old").unwrap();
        let src = src_dir.join("Trip");
        std::fs::write(&src, b"NEWFILE").unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&src),
            &dst_dir,
            ConflictAction::Replace,
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 1, "errors: {:?}", res.errors);
        assert_eq!(std::fs::read(dst_dir.join("Trip")).unwrap(), b"NEWFILE");
    }

    #[test]
    fn test_within_root_parent() {
        assert!(is_within_normalized(Path::new("C:\\dest"), Path::new("C:\\")));
        assert!(is_within_normalized(Path::new("C:\\"), Path::new("C:\\")));
        assert!(!is_within_normalized(Path::new("D:\\dest"), Path::new("C:\\")));
    }

    #[test]
    fn test_broken_symlink_destination_counts_as_existing() {
        #[cfg(windows)]
        {
            let dir = TestDir::new("broken_link_dst");
            let src_dir = dir.path().join("src");
            let dst_dir = dir.path().join("dst");
            std::fs::create_dir_all(&src_dir).unwrap();
            std::fs::create_dir_all(&dst_dir).unwrap();
            let src = src_dir.join("f.txt");
            std::fs::write(&src, b"data").unwrap();
            let link = dst_dir.join("f.txt");
            if std::os::windows::fs::symlink_file("C:\\definitely\\missing-target", &link).is_err() {
                return; // no symlink privilege in this environment
            }
            let res = copy_items_with(
                std::slice::from_ref(&src),
                &dst_dir,
                ConflictAction::KeepBoth,
                None,
            )
            .unwrap();
            assert_eq!(res.processed, 1, "errors: {:?}", res.errors);
            assert_eq!(std::fs::read(dst_dir.join("f (1).txt")).unwrap(), b"data");
        }
    }

    #[test]
    fn test_copy_dir_into_own_descendant_is_rejected() {
        let dir = TestDir::new("descendant");
        let tree = dir.path().join("a");
        std::fs::create_dir_all(&tree).unwrap();
        std::fs::write(tree.join("x.txt"), b"x").unwrap();
        let inner = tree.join("b");
        std::fs::create_dir_all(&inner).unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&tree),
            &inner,
            ConflictAction::Replace,
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 0);
        assert!(!res.errors.is_empty());
        assert!(!inner.join("a").exists(), "no recursive copy into itself");
    }

    #[test]
    fn test_cancelled_replace_copy_keeps_old_target() {
        let dir = TestDir::new("replace_cancel");
        let src = dir.path().join("new.txt");
        let dst = dir.path().join("dst.txt");
        std::fs::write(&src, vec![9u8; 1024]).unwrap();
        std::fs::write(&dst, b"OLD").unwrap();
        let mut sink = |_: u64| {};
        let res = copy_file_controlled(&src, &dst, false, &|| true, &mut sink);
        assert!(res.is_err());
        assert_eq!(std::fs::read(&dst).unwrap(), b"OLD");
    }

    #[test]
    fn test_replace_copy_overwrites_after_success() {
        let dir = TestDir::new("replace_ok");
        let src_dir = dir.path().join("src");
        let dst_dir = dir.path().join("dst");
        std::fs::create_dir_all(&src_dir).unwrap();
        std::fs::create_dir_all(&dst_dir).unwrap();
        let src = src_dir.join("f.txt");
        std::fs::write(&src, b"NEW").unwrap();
        std::fs::write(dst_dir.join("f.txt"), b"OLD").unwrap();
        let res = copy_items_with(
            std::slice::from_ref(&src),
            &dst_dir,
            ConflictAction::Replace,
            None,
        )
        .unwrap();
        assert_eq!(res.processed, 1);
        assert_eq!(std::fs::read(dst_dir.join("f.txt")).unwrap(), b"NEW");
    }

    #[test]
    fn test_invalid_names_rejected() {
        let dir = TestDir::new("bad_names");
        assert!(create_file(dir.path(), "../evil.txt", None).is_err());
        assert!(create_dir(dir.path(), "..\\evil", None).is_err());
        let file = dir.path().join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        assert!(rename_item(&file, "../evil.txt", None).is_err());
        assert!(file.exists());
    }

    #[test]
    fn test_case_only_rename() {
        let dir = TestDir::new("case_only");
        let file = dir.path().join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        let target = rename_item(&file, "A.txt", None).unwrap();
        assert!(target.exists());
        // On a case-insensitive volume `a.txt` still "exists" (same file),
        // so check the actual on-disk name casing via the directory listing.
        let names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["A.txt".to_string()]);
    }
}
