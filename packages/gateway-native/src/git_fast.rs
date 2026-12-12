//! Read-only Git snapshots parsed from the machine-readable output of the `git` CLI.
//! A failed command is always an error, never an empty snapshot.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::{Command, Stdio};

use serde::Serialize;

#[cfg(windows)]
const NULL_CONFIG_PATH: &str = "NUL";
#[cfg(not(windows))]
const NULL_CONFIG_PATH: &str = "/dev/null";

fn is_unreadable_global_config_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("unable to access")
        && (lower.contains("operation not permitted") || lower.contains("permission denied"))
        && (lower.contains("unknown error occurred while reading the configuration files")
            || lower.contains("unable to read config file"))
}

fn exec_git(dir: &Path, args: &[&str], ignore_global_config: bool) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    // Snapshots must not take index.lock away from the user's own git commands.
    cmd.arg("--no-optional-locks")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null());
    if ignore_global_config {
        cmd.env("GIT_CONFIG_GLOBAL", NULL_CONFIG_PATH);
    }
    cmd.output().map_err(|e| format!("cannot run git: {e}"))
}

fn run_git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut output = exec_git(dir, args, false)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let already_null = std::env::var_os("GIT_CONFIG_GLOBAL")
            .is_some_and(|v| v == NULL_CONFIG_PATH);
        if !already_null && is_unreadable_global_config_error(&stderr) {
            output = exec_git(dir, args, true)?;
        }
    }
    if !output.status.success() {
        return Err(format!(
            "git {} failed: {}",
            args.first().copied().unwrap_or_default(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(output.stdout)
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// `Ok(false)` is Git saying "not a work tree"; other failures stay errors.
pub fn is_git_repo(dir: &Path) -> Result<bool, String> {
    match run_git(dir, &["rev-parse", "--is-inside-work-tree"]) {
        Ok(stdout) => Ok(stdout.trim_ascii() == b"true"),
        Err(error) if error.contains("not a git repository") => Ok(false),
        Err(error) => Err(error),
    }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusEntry {
    pub path: String,
    /// Git's status letter; the two-letter `XY` pair for conflicts.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusSummary {
    /// `null` when HEAD is detached.
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    pub is_clean: bool,
    pub staged: Vec<StatusEntry>,
    pub unstaged: Vec<StatusEntry>,
    pub untracked: Vec<String>,
    pub conflicted: Vec<StatusEntry>,
}

fn parse_header(summary: &mut StatusSummary, header: &str) {
    if let Some(head) = header.strip_prefix("branch.head ") {
        summary.branch = (head != "(detached)").then(|| head.to_owned());
    } else if let Some(upstream) = header.strip_prefix("branch.upstream ") {
        summary.upstream = Some(upstream.to_owned());
    } else if let Some(counts) = header.strip_prefix("branch.ab ") {
        for count in counts.split(' ') {
            if let Some(ahead) = count.strip_prefix('+') {
                summary.ahead = ahead.parse().unwrap_or(0);
            } else if let Some(behind) = count.strip_prefix('-') {
                summary.behind = behind.parse().unwrap_or(0);
            }
        }
    }
}

/// Parses `git status --porcelain=v2 --branch -z`.
pub fn parse_status(output: &[u8]) -> Result<StatusSummary, String> {
    let mut summary = StatusSummary::default();
    let mut records = output.split(|&byte| byte == 0).filter(|r| !r.is_empty());
    while let Some(record) = records.next() {
        let record = text(record);
        let malformed = || "malformed git status record".to_owned();
        let (kind, rest) = record.split_once(' ').ok_or_else(malformed)?;
        // Number of space-separated fields preceding the path.
        let fields = match kind {
            "#" => {
                parse_header(&mut summary, rest);
                continue;
            }
            "?" => {
                summary.untracked.push(rest.to_owned());
                continue;
            }
            "!" => continue,
            "1" => 7,
            "2" => 8,
            "u" => 9,
            _ => return Err(malformed()),
        };
        let mut parts = rest.splitn(fields + 1, ' ');
        let xy = parts.next().filter(|xy| xy.len() == 2 && xy.is_ascii());
        let xy = xy.ok_or_else(malformed)?;
        let path = parts.nth(fields - 1).ok_or_else(malformed)?.to_owned();
        // Renames and copies carry the original path as the following record.
        let orig_path = match kind {
            "2" => Some(text(records.next().ok_or_else(malformed)?)),
            _ => None,
        };
        if kind == "u" {
            summary.conflicted.push(StatusEntry {
                path,
                status: xy.to_owned(),
                orig_path,
            });
            continue;
        }
        for (index, list) in [&mut summary.staged, &mut summary.unstaged]
            .into_iter()
            .enumerate()
        {
            let status = &xy[index..=index];
            if status != "." {
                list.push(StatusEntry {
                    path: path.clone(),
                    status: status.to_owned(),
                    orig_path: orig_path
                        .clone()
                        .filter(|_| matches!(status, "R" | "C")),
                });
            }
        }
    }
    summary.is_clean = summary.staged.is_empty()
        && summary.unstaged.is_empty()
        && summary.untracked.is_empty()
        && summary.conflicted.is_empty();
    Ok(summary)
}

pub fn git_status_summary(dir: &Path) -> Result<StatusSummary, String> {
    parse_status(&run_git(
        dir,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z",
        ],
    )?)
}

// ---------------------------------------------------------------------------
// Diff summary
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct FileDiff {
    pub file: String,
    pub status: &'static str,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffSummary {
    pub diffs: Vec<FileDiff>,
    pub diff_count: usize,
    pub has_diffs: bool,
}

/// Parses `git diff --raw --numstat --no-renames -z`: raw records (status) come as
/// `:meta\0path\0`, numstat records (counts) as `add\tdel\tpath\0`.
pub fn parse_diff(output: &[u8]) -> Result<DiffSummary, String> {
    let malformed = || "malformed git diff record".to_owned();
    let mut files: BTreeMap<String, FileDiff> = BTreeMap::new();
    let entry = |files: &mut BTreeMap<String, FileDiff>, file: String| {
        files.entry(file.clone()).or_insert(FileDiff {
            file,
            status: "modified",
            additions: 0,
            deletions: 0,
        });
    };
    let mut records = output.split(|&byte| byte == 0).filter(|r| !r.is_empty());
    while let Some(record) = records.next() {
        if record.starts_with(b":") {
            let file = text(records.next().ok_or_else(malformed)?);
            let status = match record.rsplit(|&byte| byte == b' ').next() {
                Some(b"A") => "added",
                Some(b"D") => "deleted",
                _ => "modified",
            };
            entry(&mut files, file.clone());
            if let Some(diff) = files.get_mut(&file) {
                diff.status = status;
            }
            continue;
        }
        let record = text(record);
        let mut parts = record.splitn(3, '\t');
        let (Some(additions), Some(deletions), Some(file)) =
            (parts.next(), parts.next(), parts.next())
        else {
            return Err(malformed());
        };
        entry(&mut files, file.to_owned());
        if let Some(diff) = files.get_mut(file) {
            // Binary files report "-".
            diff.additions += additions.parse().unwrap_or(0);
            diff.deletions += deletions.parse().unwrap_or(0);
        }
    }
    let diffs: Vec<FileDiff> = files.into_values().collect();
    Ok(DiffSummary {
        diff_count: diffs.len(),
        has_diffs: !diffs.is_empty(),
        diffs,
    })
}

pub fn git_diff_summary(dir: &Path, staged: bool) -> Result<DiffSummary, String> {
    let mut args = vec![
        "diff",
        // Repository config must not make a summary execute external programs.
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        // Paths stay repository-root relative, like status, whatever `diff.relative` says.
        "--no-relative",
        "--raw",
        "--numstat",
        "-z",
    ];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    parse_diff(&run_git(dir, &args)?)
}

// ---------------------------------------------------------------------------
// Branches and worktrees
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    #[serde(rename = "ref")]
    pub full_ref: String,
    pub commit: String,
    pub upstream: Option<String>,
    pub is_current: bool,
    pub is_remote: bool,
}

#[derive(Debug, Serialize)]
pub struct BranchList {
    /// `null` when HEAD is detached or unborn.
    pub current: Option<String>,
    pub branches: Vec<Branch>,
}

pub fn git_list_branches(dir: &Path) -> Result<BranchList, String> {
    let output = run_git(
        dir,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(HEAD)%00%(symref)",
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    let branches: Vec<Branch> = text(&output)
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split('\0').collect();
            let [full_ref, commit, upstream, head, symref] = fields[..] else {
                return None;
            };
            // Skip aliases such as refs/remotes/origin/HEAD.
            if !symref.is_empty() {
                return None;
            }
            let (name, is_remote) = match full_ref.strip_prefix("refs/heads/") {
                Some(name) => (name, false),
                None => (full_ref.strip_prefix("refs/remotes/")?, true),
            };
            Some(Branch {
                name: name.to_owned(),
                full_ref: full_ref.to_owned(),
                commit: commit.to_owned(),
                upstream: (!upstream.is_empty()).then(|| upstream.to_owned()),
                is_current: head == "*",
                is_remote,
            })
        })
        .collect();
    Ok(BranchList {
        current: branches
            .iter()
            .find(|branch| branch.is_current)
            .map(|branch| branch.name.clone()),
        branches,
    })
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub branch_ref: Option<String>,
    pub is_bare: bool,
    pub is_detached: bool,
    pub is_locked: bool,
    pub is_prunable: bool,
}

pub fn parse_worktrees(output: &str) -> Vec<Worktree> {
    let mut worktrees: Vec<Worktree> = Vec::new();
    for line in output.lines() {
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        if key == "worktree" {
            worktrees.push(Worktree {
                path: value.to_owned(),
                ..Worktree::default()
            });
            continue;
        }
        let Some(current) = worktrees.last_mut() else {
            continue;
        };
        match key {
            "HEAD" => current.head = Some(value.to_owned()),
            "branch" => {
                current.branch_ref = Some(value.to_owned());
                current.branch = Some(
                    value
                        .strip_prefix("refs/heads/")
                        .unwrap_or(value)
                        .to_owned(),
                );
            }
            "bare" => current.is_bare = true,
            "detached" => current.is_detached = true,
            "locked" => current.is_locked = true,
            "prunable" => current.is_prunable = true,
            _ => {}
        }
    }
    worktrees
}

pub fn git_list_worktrees(dir: &Path) -> Result<Vec<Worktree>, String> {
    Ok(parse_worktrees(&text(&run_git(
        dir,
        &["worktree", "list", "--porcelain"],
    )?)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{TempDir, git};

    fn repo() -> TempDir {
        let dir = TempDir::new();
        git(dir.path(), &["init", "-q", "-b", "main"]);
        dir.write("tracked.txt", "one\ntwo\n");
        dir.write("gone.txt", "bye\n");
        dir.write("old name.txt", "rename me\nplease\n");
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-qm", "init"]);
        dir
    }

    #[test]
    fn detects_repositories() {
        assert!(is_git_repo(repo().path()).unwrap());
        let plain = TempDir::new();
        assert!(!is_git_repo(plain.path()).unwrap());
        assert!(is_git_repo(&plain.path().join("missing")).is_err());
        assert!(git_status_summary(plain.path()).is_err());
        assert!(git_diff_summary(plain.path(), false).is_err());
    }

    #[test]
    fn status_and_diff_cover_staged_unstaged_untracked_and_renames() {
        let dir = repo();
        assert!(git_status_summary(dir.path()).unwrap().is_clean);
        assert!(!git_diff_summary(dir.path(), false).unwrap().has_diffs);

        git(dir.path(), &["mv", "old name.txt", "new name.txt"]);
        dir.write("added.txt", "a\n");
        git(dir.path(), &["add", "added.txt"]);
        dir.write("tracked.txt", "one\nTWO\nthree\n");
        std::fs::remove_file(dir.path().join("gone.txt")).unwrap();
        dir.write("new dir/空 格.txt", "u\n");

        let status = git_status_summary(dir.path()).unwrap();
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert!(!status.is_clean);
        assert_eq!(status.untracked, ["new dir/空 格.txt"]);
        let renamed = status.staged.iter().find(|e| e.status == "R").unwrap();
        assert_eq!(renamed.path, "new name.txt");
        assert_eq!(renamed.orig_path.as_deref(), Some("old name.txt"));
        assert!(status.staged.iter().any(|e| e.path == "added.txt"));
        assert!(
            status
                .unstaged
                .iter()
                .any(|e| e.path == "gone.txt" && e.status == "D")
        );

        let unstaged = git_diff_summary(dir.path(), false).unwrap();
        assert_eq!(unstaged.diff_count, 2);
        assert_eq!(
            unstaged.diffs,
            [
                FileDiff {
                    file: "gone.txt".into(),
                    status: "deleted",
                    additions: 0,
                    deletions: 1
                },
                FileDiff {
                    file: "tracked.txt".into(),
                    status: "modified",
                    additions: 2,
                    deletions: 1
                },
            ]
        );
        let staged = git_diff_summary(dir.path(), true).unwrap();
        let statuses: Vec<_> = staged
            .diffs
            .iter()
            .map(|d| (d.file.as_str(), d.status))
            .collect();
        assert_eq!(
            statuses,
            [
                ("added.txt", "added"),
                ("new name.txt", "added"),
                ("old name.txt", "deleted")
            ]
        );
    }

    #[test]
    fn status_reports_conflicts_upstream_and_detached_head() {
        let dir = repo();
        git(dir.path(), &["checkout", "-qb", "other"]);
        dir.write("tracked.txt", "other\n");
        git(dir.path(), &["commit", "-qam", "other"]);
        git(dir.path(), &["checkout", "-q", "main"]);
        git(dir.path(), &["branch", "-q", "--set-upstream-to=other"]);
        dir.write("tracked.txt", "main\n");
        git(dir.path(), &["commit", "-qam", "main"]);

        let status = git_status_summary(dir.path()).unwrap();
        assert_eq!(status.upstream.as_deref(), Some("other"));
        assert_eq!((status.ahead, status.behind), (1, 1));

        assert!(
            !Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@example.invalid",
                    "merge",
                    "other"
                ])
                .output()
                .unwrap()
                .status
                .success()
        );
        let status = git_status_summary(dir.path()).unwrap();
        assert_eq!(status.conflicted.len(), 1);
        assert_eq!(status.conflicted[0].status, "UU");
        assert_eq!(git_diff_summary(dir.path(), false).unwrap().diff_count, 1);

        git(dir.path(), &["merge", "--abort"]);
        git(dir.path(), &["checkout", "-q", "--detach"]);
        assert_eq!(git_status_summary(dir.path()).unwrap().branch, None);
    }

    #[test]
    fn lists_branches_and_worktrees() {
        let dir = repo();
        let linked = TempDir::new();
        let target = linked.path().join("wt");
        git(
            dir.path(),
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feature/x",
                target.to_str().unwrap(),
            ],
        );

        let branches = git_list_branches(dir.path()).unwrap();
        assert_eq!(branches.current.as_deref(), Some("main"));
        let names: Vec<_> = branches.branches.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(names, ["feature/x", "main"]);

        let worktrees = git_list_worktrees(dir.path()).unwrap();
        assert_eq!(worktrees.len(), 2);
        assert_eq!(worktrees[0].branch.as_deref(), Some("main"));
        assert_eq!(worktrees[1].path, target.to_str().unwrap());
        assert_eq!(
            worktrees[1].branch_ref.as_deref(),
            Some("refs/heads/feature/x")
        );
    }

    #[test]
    fn rejects_malformed_output() {
        assert!(parse_status(b"1 M. short\0").is_err());
        assert!(parse_status(b"bogus\0").is_err());
        assert!(parse_diff(b"1\t2\0").is_err());
    }

    #[test]
    fn detects_unreadable_global_config_errors() {
        assert!(is_unreadable_global_config_error(
            "warning: unable to access '/Users/example/.gitconfig': Operation not permitted\nfatal: unknown error occurred while reading the configuration files\n"
        ));
        assert!(is_unreadable_global_config_error(
            "warning: unable to access '/home/example/.gitconfig': Permission denied\nfatal: unable to read config file '/home/example/.gitconfig': Permission denied\n"
        ));
        assert!(!is_unreadable_global_config_error(
            "fatal: not a git repository (or any of the parent directories): .git\n"
        ));
    }
}
