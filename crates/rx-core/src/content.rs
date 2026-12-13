//! Bounded full-text search inside files.
//!
//! Files are read line by line through a `Take` reader (so huge files cannot
//! blow up memory), binary content is skipped, and the walk is bounded by a
//! max result count and a max number of inspected files.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSearchOptions {
    pub pattern: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default = "default_max_file_bytes")]
    pub max_file_bytes: u64,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
    #[serde(default = "default_max_files")]
    pub max_files: usize,
    #[serde(default = "default_max_depth")]
    pub max_depth: usize,
    #[serde(default = "default_max_duration_ms")]
    pub max_duration_ms: u64,
    #[serde(default)]
    pub show_hidden: bool,
    #[serde(default)]
    pub match_case: bool,
}

fn default_max_file_bytes() -> u64 {
    8 * 1024 * 1024
}
fn default_max_results() -> usize {
    200
}
fn default_max_files() -> usize {
    50_000
}
fn default_max_depth() -> usize {
    64
}
fn default_max_duration_ms() -> u64 {
    3000
}

impl Default for ContentSearchOptions {
    fn default() -> Self {
        Self {
            pattern: String::new(),
            extensions: Vec::new(),
            max_file_bytes: default_max_file_bytes(),
            max_results: default_max_results(),
            max_files: default_max_files(),
            max_depth: default_max_depth(),
            max_duration_ms: default_max_duration_ms(),
            show_hidden: false,
            match_case: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentMatch {
    pub path: String,
    pub name: String,
    pub line: u32,
    pub column: u32,
    pub preview: String,
    pub size: u64,
    pub modified_ms: u64,
    pub extension: String,
}

enum Matcher {
    Substring {
        needle: String,
        /// Lowercased once at construction (not per line).
        needle_lower: String,
        match_case: bool,
    },
    Regex(regex::Regex),
}

impl Matcher {
    fn new(pattern: &str, match_case: bool) -> Option<Self> {
        if let Some(source) = pattern.strip_prefix("re:") {
            let regex = regex::RegexBuilder::new(source)
                .case_insensitive(!match_case)
                .build()
                .ok()?;
            Some(Self::Regex(regex))
        } else if pattern.is_empty() {
            None
        } else {
            Some(Self::Substring {
                needle_lower: pattern.to_lowercase(),
                needle: pattern.to_string(),
                match_case,
            })
        }
    }

    /// Returns the byte offset of the match inside the original line.
    fn find(&self, line: &str) -> Option<usize> {
        match self {
            Self::Regex(regex) => regex.find(line).map(|m| m.start()),
            Self::Substring {
                needle,
                needle_lower,
                match_case,
            } => {
                if *match_case {
                    line.find(needle.as_str())
                } else {
                    let haystack = line.to_lowercase();
                    let offset = haystack.find(needle_lower.as_str())?;
                    // Lowercasing can change byte lengths (e.g. U+0130), so
                    // map the lowered offset back to the original line.
                    let mut acc = 0usize;
                    for (idx, ch) in line.char_indices() {
                        let folded: usize =
                            ch.to_lowercase().map(|c| c.len_utf8()).sum();
                        if offset < acc + folded {
                            return Some(idx);
                        }
                        acc += folded;
                    }
                    Some(line.len())
                }
            }
        }
    }
}

fn preview_of(line: &str) -> String {
    line.trim().chars().take(200).collect()
}

fn hidden(name: &str, meta: &std::fs::Metadata) -> bool {
    crate::listing::is_entry_hidden(name, meta)
}

fn first_match_in_file(
    path: &Path,
    matcher: &Matcher,
    max_file_bytes: u64,
    started: std::time::Instant,
    budget: std::time::Duration,
) -> Option<(u32, u32, String)> {
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file.take(max_file_bytes));
    let mut buf = Vec::new();
    let mut line_no = 0u32;
    loop {
        buf.clear();
        let read = reader.read_until(b'\n', &mut buf).ok()?;
        if read == 0 {
            return None;
        }
        line_no += 1;
        // A single huge line (no newline) is bounded by the `take` cap, but
        // many lines in one file must also respect the overall deadline.
        if line_no.is_multiple_of(256) && started.elapsed() > budget {
            return None;
        }
        if buf.contains(&0) {
            return None; // binary file
        }
        let text = String::from_utf8_lossy(&buf);
        if let Some(offset) = matcher.find(&text) {
            return Some((line_no, offset as u32 + 1, preview_of(&text)));
        }
    }
}

/// Searches file contents under `root`, returning the first matching line of
/// each file.
pub fn search_file_contents(root: &Path, opts: &ContentSearchOptions) -> Vec<ContentMatch> {
    let mut results = Vec::new();
    if opts.max_results == 0 || !root.is_dir() {
        return results;
    }
    let Some(matcher) = Matcher::new(&opts.pattern, opts.match_case) else {
        return results;
    };
    let extensions: Vec<String> = opts
        .extensions
        .iter()
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| !e.is_empty())
        .collect();

    // Clamp caller-supplied budgets so a huge max_file_bytes / duration
    // cannot pin the caller thread (or buffer a giant single line).
    let max_file_bytes = opts.max_file_bytes.min(64 * 1024 * 1024);
    let max_duration_ms = opts.max_duration_ms.min(120_000);
    let max_files = opts.max_files.min(1_000_000);
    let max_depth = opts.max_depth.min(256);
    let budget = std::time::Duration::from_millis(max_duration_ms);

    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut files_checked = 0usize;
    let started = std::time::Instant::now();
    'walk: while let Some((dir, depth)) = stack.pop() {
        if started.elapsed().as_millis() as u64 > max_duration_ms {
            break;
        }
        if depth > max_depth {
            // Prune only this branch; sibling dirs at allowed depth that
            // are still on the stack must still be visited.
            continue;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for item in read_dir.flatten() {
            if started.elapsed().as_millis() as u64 > max_duration_ms {
                break 'walk;
            }
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            let path = item.path();
            let name = item.file_name().to_string_lossy().into_owned();
            let meta = item.metadata().ok();
            let is_hidden = meta
                .as_ref()
                .map(|m| hidden(&name, m))
                .unwrap_or_else(|| name.starts_with('.'));
            if is_hidden && !opts.show_hidden {
                continue;
            }
            if file_type.is_dir() {
                stack.push((path, depth + 1));
                continue;
            }
            if files_checked >= max_files {
                break 'walk;
            }
            let extension = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if !extensions.is_empty() && !extensions.iter().any(|e| e == &extension) {
                continue;
            }
            files_checked += 1;
            let Some((line, column, preview)) = first_match_in_file(
                &path,
                &matcher,
                max_file_bytes,
                started,
                budget,
            )
            else {
                continue;
            };
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ms = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            results.push(ContentMatch {
                path: path.to_string_lossy().into_owned(),
                name,
                line,
                column,
                preview,
                size,
                modified_ms,
                extension,
            });
            if results.len() >= opts.max_results {
                break 'walk;
            }
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "rx_content_{name}_{}_{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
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
    fn finds_matches_with_line_and_extension_filter() {
        let dir = TestDir::new("basic");
        std::fs::create_dir_all(dir.path().join("nested")).unwrap();
        std::fs::write(
            dir.path().join("nested").join("code.rs"),
            b"fn main() {\n    let needle = 1;\n}\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("notes.md"), b"nothing here\nNEEDLE upper\n").unwrap();
        std::fs::write(dir.path().join("image.bin"), [0u8, 1, 2, 3]).unwrap();

        let opts = ContentSearchOptions {
            pattern: "needle".into(),
            ..Default::default()
        };
        let mut found = search_file_contents(dir.path(), &opts);
        found.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(found.len(), 2);
        let code = found.iter().find(|m| m.name == "code.rs").unwrap();
        assert_eq!(code.line, 2);
        assert!(code.preview.contains("needle"));
        let md = found.iter().find(|m| m.name == "notes.md").unwrap();
        assert_eq!(md.line, 2);

        let opts = ContentSearchOptions {
            pattern: "needle".into(),
            extensions: vec!["rs".into()],
            ..Default::default()
        };
        let only_rs = search_file_contents(dir.path(), &opts);
        assert_eq!(only_rs.len(), 1);
        assert_eq!(only_rs[0].name, "code.rs");
    }

    #[test]
    fn respects_byte_limit_case_and_result_cap() {
        let dir = TestDir::new("limits");
        let mut big = b"padding\n".repeat(50);
        big.extend_from_slice(b"needle at the end\n");
        std::fs::write(dir.path().join("big.txt"), &big).unwrap();
        std::fs::write(dir.path().join("one.txt"), b"Needle\n").unwrap();
        std::fs::write(dir.path().join("two.txt"), b"needle\n").unwrap();

        // The needle sits beyond the byte budget of the big file.
        let opts = ContentSearchOptions {
            pattern: "needle".into(),
            max_file_bytes: 128,
            ..Default::default()
        };
        let found = search_file_contents(dir.path(), &opts);
        assert!(found.iter().all(|m| m.name != "big.txt"));
        assert_eq!(found.len(), 2);

        // Case-sensitive search only matches the lowercase files.
        let opts = ContentSearchOptions {
            pattern: "Needle".into(),
            match_case: true,
            ..Default::default()
        };
        let found = search_file_contents(dir.path(), &opts);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "one.txt");

        // Result cap.
        let opts = ContentSearchOptions {
            pattern: "needle".into(),
            max_results: 1,
            ..Default::default()
        };
        assert_eq!(search_file_contents(dir.path(), &opts).len(), 1);
    }

    #[test]
    fn regex_and_binary_handling() {
        let dir = TestDir::new("regex");
        std::fs::write(dir.path().join("a.log"), b"error 404\nok\nerror 500\n").unwrap();
        std::fs::write(dir.path().join("bin.dat"), [b'a', 0, b'b']).unwrap();

        let opts = ContentSearchOptions {
            pattern: r"re:error \d+".into(),
            ..Default::default()
        };
        let found = search_file_contents(dir.path(), &opts);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 1);

        let opts = ContentSearchOptions {
            pattern: "a".into(),
            ..Default::default()
        };
        let found = search_file_contents(dir.path(), &opts);
        assert!(found.iter().all(|m| m.name != "bin.dat"));
    }

    #[test]
    fn depth_limit_prunes_branch_not_whole_walk() {
        let dir = TestDir::new("depth");
        std::fs::create_dir_all(dir.path().join("a")).unwrap();
        std::fs::create_dir_all(dir.path().join("b").join("c")).unwrap();
        std::fs::write(dir.path().join("a").join("in-a.txt"), b"needle\n").unwrap();
        std::fs::write(dir.path().join("b").join("c").join("deep.txt"), b"needle\n").unwrap();
        std::fs::write(dir.path().join("b").join("in-b.txt"), b"needle\n").unwrap();

        let opts = ContentSearchOptions {
            pattern: "needle".into(),
            max_depth: 1,
            ..Default::default()
        };
        let found = search_file_contents(dir.path(), &opts);
        let names: Vec<&str> = found.iter().map(|m| m.name.as_str()).collect();
        assert!(names.contains(&"in-a.txt"), "found: {names:?}");
        assert!(names.contains(&"in-b.txt"), "found: {names:?}");
        assert!(!names.contains(&"deep.txt"), "found: {names:?}");
    }
}
