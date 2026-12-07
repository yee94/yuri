//! JSON method dispatch shared by the C-ABI and the sidecar binary.

use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{fs_scanner, git_fast};

#[derive(Deserialize)]
struct PathParams {
    path: PathBuf,
}

#[derive(Deserialize)]
struct DirParams {
    dir: PathBuf,
    #[serde(default)]
    staged: bool,
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, String> {
    serde_json::from_value(params).map_err(|e| format!("invalid params: {e}"))
}

pub fn to_value<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| format!("cannot serialize result: {e}"))
}

pub fn status(dir: &Path) -> Result<Value, String> {
    to_value(git_fast::git_status_summary(dir)?)
}

pub fn worktrees(dir: &Path) -> Result<Value, String> {
    Ok(json!({ "worktrees": git_fast::git_list_worktrees(dir)? }))
}

pub fn dispatch(method: &str, params: Value) -> Result<Value, String> {
    match method {
        "version" => Ok(json!({ "version": crate::VERSION })),
        "fs-list" => {
            let params: PathParams = parse(params)?;
            Ok(json!({ "entries": fs_scanner::list_dir(&params.path)? }))
        }
        "fs-find" => to_value(fs_scanner::find_files(&parse(params)?)?),
        "fs-search" => to_value(fs_scanner::search_content(&parse(params)?)?),
        "fs-stat" => {
            let params: PathParams = parse(params)?;
            to_value(fs_scanner::stat_fast(&params.path)?)
        }
        "git-is-repo" => {
            let params: DirParams = parse(params)?;
            Ok(json!({ "isGitRepository": git_fast::is_git_repo(&params.dir)? }))
        }
        "git-status" => status(&parse::<DirParams>(params)?.dir),
        "git-diff-summary" => {
            let params: DirParams = parse(params)?;
            to_value(git_fast::git_diff_summary(&params.dir, params.staged)?)
        }
        "git-branches" => to_value(git_fast::git_list_branches(
            &parse::<DirParams>(params)?.dir,
        )?),
        "git-worktrees" => worktrees(&parse::<DirParams>(params)?.dir),
        _ => Err(format!("unknown method {method}")),
    }
}
