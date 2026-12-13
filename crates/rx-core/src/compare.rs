//! Bounded line-based file comparison (LCS diff) used by the compare dialog.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiffKind {
    Same,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: DiffKind,
    pub text: String,
}

const MAX_BYTES: usize = 1024 * 1024;
/// Above this many DP cells the middle block is reported as replaced wholesale.
const MAX_DP_CELLS: usize = 4_000_000;

fn read_text(path: &Path) -> Result<String, String> {
    use std::io::Read;
    // Reject oversized files by metadata before reading anything (a huge
    // or sparse file must not be loaded into memory first), and cap the
    // read itself in case the file grows between the check and the read.
    let len = std::fs::metadata(path)
        .map_err(|e| format!("{}: {e}", path.display()))?
        .len();
    if len > MAX_BYTES as u64 {
        return Err(format!("{}: файл больше 1 МБ", path.display()));
    }
    let mut bytes = Vec::with_capacity(len as usize);
    std::fs::File::open(path)
        .map_err(|e| format!("{}: {e}", path.display()))?
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if bytes.len() > MAX_BYTES {
        return Err(format!("{}: файл больше 1 МБ", path.display()));
    }
    Ok(String::from_utf8_lossy(&bytes).replace("\r\n", "\n"))
}

/// Compares two text files line by line. Identical runs are emitted once,
/// removed lines (only in `left`) before added lines (only in `right`).
pub fn diff_files(left: &Path, right: &Path) -> Result<Vec<DiffLine>, String> {
    let left = read_text(left)?;
    let right = read_text(right)?;
    Ok(diff_text(&left, &right))
}

pub fn diff_text(left: &str, right: &str) -> Vec<DiffLine> {
    let a: Vec<&str> = left.split('\n').collect();
    let b: Vec<&str> = right.split('\n').collect();

    // Trim the common prefix and suffix so the DP table stays small.
    let mut start = 0usize;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end_a = a.len();
    let mut end_b = b.len();
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }

    let mut out: Vec<DiffLine> = a[..start]
        .iter()
        .map(|line| DiffLine {
            kind: DiffKind::Same,
            text: line.to_string(),
        })
        .collect();
    let mid_a = &a[start..end_a];
    let mid_b = &b[start..end_b];

    if mid_a.len().saturating_mul(mid_b.len()) > MAX_DP_CELLS {
        // Too large to align: report the middle as removed + added blocks.
        for line in mid_a {
            out.push(DiffLine {
                kind: DiffKind::Removed,
                text: line.to_string(),
            });
        }
        for line in mid_b {
            out.push(DiffLine {
                kind: DiffKind::Added,
                text: line.to_string(),
            });
        }
    } else {
        let n = mid_a.len();
        let m = mid_b.len();
        // lcs[i][j] = LCS length of mid_a[i..] and mid_b[j..], flat table.
        let stride = m + 1;
        let mut lcs = vec![0u32; (n + 1) * stride];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                lcs[i * stride + j] = if mid_a[i] == mid_b[j] {
                    lcs[(i + 1) * stride + (j + 1)] + 1
                } else {
                    lcs[(i + 1) * stride + j].max(lcs[i * stride + (j + 1)])
                };
            }
        }
        let (mut i, mut j) = (0usize, 0usize);
        while i < n && j < m {
            if mid_a[i] == mid_b[j] {
                out.push(DiffLine {
                    kind: DiffKind::Same,
                    text: mid_a[i].to_string(),
                });
                i += 1;
                j += 1;
            } else if lcs[(i + 1) * stride + j] >= lcs[i * stride + (j + 1)] {
                out.push(DiffLine {
                    kind: DiffKind::Removed,
                    text: mid_a[i].to_string(),
                });
                i += 1;
            } else {
                out.push(DiffLine {
                    kind: DiffKind::Added,
                    text: mid_b[j].to_string(),
                });
                j += 1;
            }
        }
        while i < n {
            out.push(DiffLine {
                kind: DiffKind::Removed,
                text: mid_a[i].to_string(),
            });
            i += 1;
        }
        while j < m {
            out.push(DiffLine {
                kind: DiffKind::Added,
                text: mid_b[j].to_string(),
            });
            j += 1;
        }
    }

    for line in &a[end_a..] {
        out.push(DiffLine {
            kind: DiffKind::Same,
            text: line.to_string(),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_identical_text() {
        let diff = diff_text("one\ntwo\nthree", "one\ntwo\nthree");
        assert!(diff.iter().all(|d| d.kind == DiffKind::Same));
        assert_eq!(diff.len(), 3);
    }

    #[test]
    fn test_changed_line() {
        let diff = diff_text("keep\ndata\ntail", "keep\ntada\ntail");
        assert_eq!(
            diff[0],
            DiffLine {
                kind: DiffKind::Same,
                text: "keep".into()
            }
        );
        assert_eq!(diff[1].kind, DiffKind::Removed);
        assert_eq!(diff[1].text, "data");
        assert_eq!(diff[2].kind, DiffKind::Added);
        assert_eq!(diff[2].text, "tada");
        assert_eq!(
            diff[3],
            DiffLine {
                kind: DiffKind::Same,
                text: "tail".into()
            }
        );
        assert_eq!(diff.len(), 4);
    }

    #[test]
    fn test_added_block() {
        let diff = diff_text("a\nb", "a\nnew1\nnew2\nb");
        let kinds: Vec<DiffKind> = diff.iter().map(|d| d.kind).collect();
        assert_eq!(
            kinds,
            vec![
                DiffKind::Same,
                DiffKind::Added,
                DiffKind::Added,
                DiffKind::Same
            ]
        );
    }

    #[test]
    fn test_removed_only() {
        let diff = diff_text("a\nx\nb", "a\nb");
        let kinds: Vec<DiffKind> = diff.iter().map(|d| d.kind).collect();
        assert_eq!(
            kinds,
            vec![DiffKind::Same, DiffKind::Removed, DiffKind::Same]
        );
    }

    #[test]
    fn test_diff_files_reads_disk() {
        let dir = std::env::temp_dir().join(format!(
            "rx_compare_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let left = dir.join("left.txt");
        let right = dir.join("right.txt");
        std::fs::write(&left, "same\ndifferent\n").unwrap();
        std::fs::write(&right, "same\nother\n").unwrap();
        let diff = diff_files(&left, &right).unwrap();
        assert_eq!(diff.len(), 4);
        assert!(diff_files(&dir.join("missing.txt"), &right).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
