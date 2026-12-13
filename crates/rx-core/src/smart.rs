//! "Smart rules" auto-sorting: move files of a folder into category
//! subfolders by extension, with a dry-run plan and undo support.

use crate::{Result, UndoStack};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SmartRule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// Extensions without the dot, case-insensitive (`["pdf", "epub"]`).
    #[serde(default)]
    pub extensions: Vec<String>,
    /// Target subfolder relative to the sorted directory.
    pub target: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SmartPlanItem {
    pub source: String,
    pub target_dir: String,
    pub rule: String,
}

fn normalized_extensions(rule: &SmartRule) -> Vec<String> {
    rule.extensions
        .iter()
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| !e.is_empty())
        .collect()
}

/// A rule target must be a relative path inside the sorted directory:
/// no absolute/drive prefix and no `..`/`.` components (a crafted or
/// imported rule set must not move files outside the folder).
fn valid_relative_target(target: &str) -> bool {
    let target = target.trim();
    if target.is_empty() {
        return false;
    }
    Path::new(target)
        .components()
        .all(|c| matches!(c, std::path::Component::Normal(_)))
}

fn rule_for<'a>(entry: &std::fs::DirEntry, rules: &'a [SmartRule]) -> Option<&'a SmartRule> {
    let ext = entry
        .path()
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())?;
    rules.iter().find(|r| {
        r.enabled
            && valid_relative_target(&r.target)
            && normalized_extensions(r).contains(&ext)
    })
}

struct PlannedMove {
    source: PathBuf,
    target_dir: PathBuf,
    rule_label: String,
}

fn plan_moves(dir: &Path, rules: &[SmartRule]) -> Vec<PlannedMove> {
    let mut out = Vec::new();
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in read_dir.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        // Hidden files are ignored, as documented (dotfiles and
        // Hidden-attribute files alike).
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if crate::listing::is_entry_hidden(&name, &meta) {
            continue;
        }
        let Some(rule) = rule_for(&entry, rules) else {
            continue;
        };
        out.push(PlannedMove {
            source: entry.path(),
            target_dir: dir.join(rule.target.trim()),
            rule_label: if rule.name.is_empty() {
                rule.target.clone()
            } else {
                rule.name.clone()
            },
        });
    }
    out.sort_by(|a, b| {
        a.target_dir
            .cmp(&b.target_dir)
            .then_with(|| a.source.cmp(&b.source))
    });
    out
}

/// Dry run: which file would go where. Directories, hidden files and files
/// already inside a target folder are ignored.
pub fn plan_smart_sort(dir: &Path, rules: &[SmartRule]) -> Vec<SmartPlanItem> {
    plan_moves(dir, rules)
        .into_iter()
        .map(|m| SmartPlanItem {
            source: m.source.to_string_lossy().into_owned(),
            target_dir: m.target_dir.to_string_lossy().into_owned(),
            rule: m.rule_label,
        })
        .collect()
}

/// Moves every planned file into its category folder, recording a single
/// undoable move for the whole run. Existing targets are kept via the
/// `KeepBoth` policy.
///
/// Note: execution re-plans from `dir`/`rules` (paths are carried as
/// `PathBuf` internally, never through lossy strings). The UI preview is a
/// dry run over the same inputs; files added/removed externally between
/// preview and execution are picked up/dropped accordingly.
pub fn execute_smart_sort(
    dir: &Path,
    rules: &[SmartRule],
    undo: Option<&mut UndoStack>,
) -> Result<crate::FileOpResult> {
    let plan = plan_moves(dir, rules);
    let mut processed = 0usize;
    let mut skipped = 0usize;
    let mut renamed = 0usize;
    let mut errors = Vec::new();

    // Group by destination so a category needs a single transfer call.
    let mut groups: Vec<(PathBuf, Vec<PathBuf>)> = Vec::new();
    for item in plan {
        match groups.iter_mut().find(|(d, _)| *d == item.target_dir) {
            Some((_, files)) => files.push(item.source),
            None => groups.push((item.target_dir, vec![item.source])),
        }
    }

    // Collect every group's move pairs in a scratch stack, then push one
    // merged undo action so a single Ctrl+Z restores the whole run.
    let mut local_undo = UndoStack::default();
    for (target_dir, sources) in groups {
        if let Err(e) = std::fs::create_dir_all(&target_dir) {
            errors.push(format!("{}: {e}", target_dir.display()));
            continue;
        }
        match crate::move_items_with(
            &sources,
            &target_dir,
            crate::ConflictAction::KeepBoth,
            None,
            Some(&mut local_undo),
        ) {
            Ok(r) => {
                processed += r.processed;
                skipped += r.skipped;
                renamed += r.renamed;
                errors.extend(r.errors);
            }
            Err(e) => errors.push(e.to_string()),
        }
    }

    if let Some(stack) = undo {
        let mut pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
        for action in local_undo.take_undo_actions() {
            if let crate::UndoAction::Move { pairs: group_pairs } = action {
                pairs.extend(group_pairs);
            }
        }
        if !pairs.is_empty() {
            stack.push(crate::UndoAction::Move { pairs });
        }
    }

    Ok(crate::FileOpResult {
        processed,
        skipped,
        replaced: 0,
        renamed,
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
                "rx_smart_{name}_{}_{}",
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

    fn rules() -> Vec<SmartRule> {
        vec![
            SmartRule {
                id: "books".into(),
                name: "Книги".into(),
                extensions: vec!["fb2".into(), "EPUB".into(), ".pdf".into()],
                target: "Книги".into(),
                enabled: true,
            },
            SmartRule {
                id: "video".into(),
                name: "Видео".into(),
                extensions: vec!["mp4".into(), "mkv".into()],
                target: "Видео".into(),
                enabled: true,
            },
            SmartRule {
                id: "off".into(),
                name: "Выкл".into(),
                extensions: vec!["txt".into()],
                target: "Выкл".into(),
                enabled: false,
            },
        ]
    }

    #[test]
    fn test_plan_matches_extensions_and_skips_others() {
        let dir = TestDir::new("plan");
        for name in ["a.pdf", "b.EPUB", "c.mp4", "d.txt", "e.unknown"] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        std::fs::create_dir_all(dir.path().join("sub")).unwrap();

        let plan = plan_smart_sort(dir.path(), &rules());
        let mut names: Vec<String> = plan
            .iter()
            .map(|p| Path::new(&p.source).file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec!["a.pdf", "b.EPUB", "c.mp4"]);
        let item = |name: &str| plan.iter().find(|p| p.source.ends_with(name)).unwrap();
        assert!(item("a.pdf").target_dir.ends_with("Книги"));
        assert!(item("b.EPUB").target_dir.ends_with("Книги"));
        assert!(item("c.mp4").target_dir.ends_with("Видео"));
        assert_eq!(item("a.pdf").rule, "Книги");
    }

    #[test]
    fn test_plan_ignores_disabled_and_empty_rules() {
        let dir = TestDir::new("disabled");
        std::fs::write(dir.path().join("a.txt"), b"x").unwrap();
        std::fs::write(dir.path().join("b.mp4"), b"x").unwrap();
        let mut r = rules();
        r[1].target = "   ".into();
        let plan = plan_smart_sort(dir.path(), &r);
        assert!(plan.is_empty(), "plan: {plan:?}");
    }

    #[test]
    fn test_execute_moves_and_undo_restores() {
        let dir = TestDir::new("exec");
        let original = ["a.pdf", "b.mp4", "keep.bin"];
        for name in original {
            std::fs::write(dir.path().join(name), name.as_bytes()).unwrap();
        }
        let mut undo = UndoStack::default();
        let res = execute_smart_sort(dir.path(), &rules(), Some(&mut undo)).unwrap();
        assert_eq!(res.processed, 2);
        assert!(res.errors.is_empty());
        assert!(!dir.path().join("a.pdf").exists());
        assert!(dir.path().join("Книги").join("a.pdf").exists());
        assert!(dir.path().join("Видео").join("b.mp4").exists());
        assert!(dir.path().join("keep.bin").exists());

        while undo.can_undo() {
            undo.undo().unwrap();
        }
        for name in original {
            assert!(dir.path().join(name).exists(), "{name} was not restored");
        }
    }

    #[test]
    fn test_execute_keeps_existing_target() {
        let dir = TestDir::new("conflict");
        std::fs::create_dir_all(dir.path().join("Книги")).unwrap();
        std::fs::write(dir.path().join("Книги").join("a.pdf"), b"OLD").unwrap();
        std::fs::write(dir.path().join("a.pdf"), b"NEW").unwrap();

        let res = execute_smart_sort(dir.path(), &rules(), None).unwrap();
        assert_eq!(res.processed, 1);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("Книги").join("a.pdf")).unwrap(),
            "OLD"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("Книги").join("a (1).pdf")).unwrap(),
            "NEW"
        );
    }
}
