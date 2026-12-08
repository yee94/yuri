//! Directory listing, filename/content search, binary detection and file fingerprints.
//! Filename search mirrors `packages/web/server/lib/fs/search.js`; the fingerprint
//! mirrors `packages/web/server/lib/fs/image-fingerprint.js`.

use std::cmp::Ordering;
use std::collections::VecDeque;
use std::fs::{self, File, Metadata};
use std::io::Read;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder, gitconfig_excludes_path};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const EXCLUDED_DIRS: [&str; 11] = [
    "node_modules",
    ".git",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".cache",
    "coverage",
    "tmp",
    "logs",
    "target",
];
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
const FINGERPRINT_CHUNK_BYTES: usize = 256 * 1024;
pub const FINGERPRINT_MAX_BYTES: u64 = 32 * 1024 * 1024;
const DEFAULT_FIND_LIMIT: usize = 100;
const MAX_FIND_SCAN_ENTRIES: usize = 50_000;
const BASENAME_MATCH_BONUS: i64 = 120;
const DEFAULT_MAX_MATCHES: usize = 500;
const DEFAULT_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 2000;
const SEARCH_BATCH_FILES: usize = 256;
const SEARCH_MAX_THREADS: usize = 8;

fn io_error(context: &str, path: &Path, error: std::io::Error) -> String {
    format!("{context} {}: {error}", path.display())
}

fn mtime_ms(metadata: &Metadata) -> f64 {
    let Ok(modified) = metadata.modified() else {
        return 0.0;
    };
    match modified.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_secs() as f64 * 1e3 + f64::from(after.subsec_nanos()) / 1e6,
        Err(before) => -(before.duration().as_secs_f64() * 1e3),
    }
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryInfo {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub is_file: bool,
    pub is_symbolic_link: bool,
}

fn read_sorted(dir: &Path) -> std::io::Result<Vec<fs::DirEntry>> {
    let mut entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    // Byte order, like libuv's scandir behind Node's `readdir`.
    entries.sort_by_key(fs::DirEntry::file_name);
    Ok(entries)
}

pub fn list_dir(dir: &Path) -> Result<Vec<DirEntryInfo>, String> {
    let entries = read_sorted(dir).map_err(|e| io_error("cannot list", dir, e))?;
    entries
        .into_iter()
        .map(|entry| {
            let file_type = entry
                .file_type()
                .map_err(|e| io_error("cannot inspect", &entry.path(), e))?;
            Ok(DirEntryInfo {
                name: entry.file_name().to_string_lossy().into_owned(),
                path: entry.path().to_string_lossy().into_owned(),
                is_directory: file_type.is_dir(),
                is_file: file_type.is_file(),
                is_symbolic_link: file_type.is_symlink(),
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Breadth-first walk with git ignore semantics
// ---------------------------------------------------------------------------

/// Ignore matchers in effect for one directory, highest priority first.
struct IgnoreChain {
    matcher: Gitignore,
    parent: Rules,
}

type Rules = Option<Arc<IgnoreChain>>;

fn push_rules(parent: Rules, root: &Path, file: &Path) -> Rules {
    if !file.is_file() {
        return parent;
    }
    let mut builder = GitignoreBuilder::new(root);
    // A bad line is skipped by the builder; the remaining patterns still apply.
    let _ = builder.add(file);
    match builder.build() {
        Ok(matcher) if !matcher.is_empty() => Some(Arc::new(IgnoreChain { matcher, parent })),
        _ => parent,
    }
}

/// `info/exclude` lives in the common git dir, which linked worktrees point to indirectly.
fn common_git_dir(repo_root: &Path) -> PathBuf {
    let dot_git = repo_root.join(".git");
    let Some(git_dir) = fs::read_to_string(&dot_git).ok().and_then(|content| {
        content
            .strip_prefix("gitdir:")
            .map(|target| repo_root.join(target.trim()))
    }) else {
        return dot_git;
    };
    match fs::read_to_string(git_dir.join("commondir")) {
        Ok(common) => git_dir.join(common.trim()),
        Err(_) => git_dir,
    }
}

fn repo_base_rules(repo_root: &Path) -> Rules {
    let global = gitconfig_excludes_path()
        .and_then(|file| push_rules(None, repo_root, &file));
    let exclude = common_git_dir(repo_root).join("info/exclude");
    push_rules(global, repo_root, &exclude)
}

/// Rules inherited by `root` from its enclosing repository; the second value says
/// whether there is one. Outside a repository nothing is ignored, as with `git check-ignore`.
fn inherited_rules(root: &Path) -> (Rules, bool) {
    let Some(repo_root) = root.ancestors().find(|dir| dir.join(".git").exists()) else {
        return (None, false);
    };
    if repo_root == root {
        return (None, false);
    }
    let mut above: Vec<&Path> = root
        .ancestors()
        .skip(1)
        .take_while(|dir| dir.starts_with(repo_root))
        .collect();
    above.reverse();
    let rules = above.into_iter().fold(repo_base_rules(repo_root), |rules, dir| {
        push_rules(rules, dir, &dir.join(".gitignore"))
    });
    (rules, true)
}

fn is_ignored(rules: &Rules, path: &Path, is_dir: bool) -> bool {
    let mut current = rules;
    while let Some(link) = current {
        match link.matcher.matched(path, is_dir) {
            Match::Ignore(_) => return true,
            Match::Whitelist(_) => return false,
            Match::None => current = &link.parent,
        }
    }
    false
}

struct WalkEntry {
    name: String,
    path: PathBuf,
    is_dir: bool,
}

#[derive(Clone, Copy)]
struct WalkOptions {
    include_hidden: bool,
    respect_gitignore: bool,
}

/// Visits regular files and traversable directories in breadth-first order. Symlinks are
/// not followed. An unreadable root is an error; unreadable descendants are skipped.
fn walk(
    root: &Path,
    options: WalkOptions,
    mut visit: impl FnMut(WalkEntry) -> ControlFlow<()>,
) -> Result<(), String> {
    let root_entries = read_sorted(root).map_err(|e| io_error("cannot read", root, e))?;
    let (rules, in_repo) = if options.respect_gitignore {
        inherited_rules(root)
    } else {
        (None, false)
    };
    let mut queue = VecDeque::from([(root.to_path_buf(), rules, in_repo)]);
    let mut root_entries = Some(root_entries);

    while let Some((dir, mut rules, mut in_repo)) = queue.pop_front() {
        let entries = match root_entries.take() {
            Some(entries) => entries,
            None => read_sorted(&dir).unwrap_or_default(),
        };
        if options.respect_gitignore {
            if entries.iter().any(|entry| entry.file_name() == ".git") {
                rules = repo_base_rules(&dir);
                in_repo = true;
            }
            if in_repo {
                rules = push_rules(rules, &dir, &dir.join(".gitignore"));
            }
        }
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".git"
                || name == ".DS_Store"
                || (!options.include_hidden && name.starts_with('.'))
            {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let is_dir = file_type.is_dir();
            if !is_dir && !file_type.is_file() {
                continue;
            }
            if is_dir && EXCLUDED_DIRS.contains(&name.to_lowercase().as_str()) {
                continue;
            }
            let path = entry.path();
            if is_ignored(&rules, &path, is_dir) {
                continue;
            }
            if is_dir {
                queue.push_back((path.clone(), rules.clone(), in_repo));
            }
            if visit(WalkEntry { name, path, is_dir }).is_break() {
                return Ok(());
            }
        }
    }
    Ok(())
}

fn relative_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn absolute_root(root: &str) -> Result<PathBuf, String> {
    if root.is_empty() {
        return Err("root is required".into());
    }
    std::path::absolute(root).map_err(|e| io_error("invalid root", Path::new(root), e))
}

// ---------------------------------------------------------------------------
// Filename search
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FindType {
    #[default]
    File,
    Directory,
    All,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindRequest {
    pub root: String,
    #[serde(default)]
    pub query: String,
    pub limit: Option<usize>,
    #[serde(default, rename = "type")]
    pub kind: FindType,
    #[serde(default)]
    pub include_hidden: bool,
    pub respect_gitignore: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundEntry {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension: Option<String>,
    #[serde(rename = "type")]
    pub kind: FindType,
}

#[derive(Debug, Serialize)]
pub struct FindResult {
    pub files: Vec<FoundEntry>,
    /// More candidates may exist beyond the returned ones.
    pub truncated: bool,
}

fn is_boundary(unit: u16) -> bool {
    matches!(u8::try_from(unit), Ok(b'/' | b'_' | b'-' | b'.' | b' '))
}

fn is_camel_boundary(prev: u16, curr: u16) -> bool {
    matches!(u8::try_from(prev), Ok(b'a'..=b'z')) && matches!(u8::try_from(curr), Ok(b'A'..=b'Z'))
}

/// Port of `fuzzyMatchScoreNormalized`, extended with camelCase boundary detection and
/// cohesion checks so cross-directory scatter cannot drown real filename/path matches.
fn fuzzy_score_detailed(query: &[u16], candidate: &str) -> Option<(i64, bool)> {
    if query.is_empty() {
        return Some((0, true));
    }
    let orig: Vec<u16> = candidate.encode_utf16().collect();
    let c: Vec<u16> = candidate.to_lowercase().encode_utf16().collect();
    let length = c.len() as i64;
    let same_len = orig.len() == c.len();
    let boundary_at = |index: usize| {
        index == 0
            || is_boundary(c[index - 1])
            || (same_len && is_camel_boundary(orig[index - 1], orig[index]))
    };
    if let Some(index) = c.windows(query.len()).position(|window| window == query) {
        let bonus = if index == 0 {
            20
        } else if boundary_at(index) {
            15
        } else {
            0
        };
        return Some((100 + bonus - index.min(20) as i64 - length / 5, true));
    }

    let mut score = 0i64;
    let mut next = 0usize;
    let mut consecutive = 0u32;
    let mut first_match: Option<usize> = None;
    let mut last_match = 0usize;
    let mut max_gap = 0usize;
    let mut all_boundary_or_consecutive = true;
    let mut matched = 0usize;
    for &unit in query {
        if unit == u16::from(b' ') {
            continue;
        }
        let index = next + c.get(next..)?.iter().position(|&other| other == unit)?;
        let gap = index - next;
        if first_match.is_some() {
            max_gap = max_gap.max(gap);
        } else {
            first_match = Some(index);
        }
        let is_consecutive = matched > 0 && gap == 0;
        consecutive = if is_consecutive { consecutive + 1 } else { 0 };
        let at_boundary = boundary_at(index);
        if !at_boundary && !is_consecutive {
            all_boundary_or_consecutive = false;
        }
        score += 10 + (18 - index as i64).max(0) - (gap as i64).min(10);
        if index == 0 {
            score += 12;
        } else if at_boundary {
            score += 10;
        }
        if consecutive > 0 {
            score += 12;
        }
        last_match = index;
        next = index + 1;
        matched += 1;
    }
    let span = first_match.map_or(0, |start| last_match - start + 1);
    let compact = matched > 0 && max_gap <= 2 && span <= matched + 3;
    let total = score + (24 - length / 3).max(0);
    let final_score = if all_boundary_or_consecutive {
        total
    } else {
        total.min(85)
    };
    Some((final_score, all_boundary_or_consecutive || compact))
}

fn score_find_term(term: &[u16], name: &str, relative: &str) -> Option<i64> {
    let has_dot = term.contains(&u16::from(b'.'));
    let name_lower: Vec<u16> = name.to_lowercase().encode_utf16().collect();
    let is_name_substring = !term.is_empty() && name_lower.windows(term.len()).any(|w| w == term);
    if is_name_substring {
        if let Some((name_score, _)) = fuzzy_score_detailed(term, name) {
            return Some(name_score + BASENAME_MATCH_BONUS);
        }
    } else {
        let stem = if has_dot {
            name
        } else {
            name.rsplit_once('.').map_or(name, |(prefix, _)| prefix)
        };
        if let Some((name_score, coherent)) = fuzzy_score_detailed(term, stem)
            && coherent
        {
            return Some(name_score + BASENAME_MATCH_BONUS);
        }
    }
    let rel_lower: Vec<u16> = relative.to_lowercase().encode_utf16().collect();
    let is_rel_substring = !term.is_empty() && rel_lower.windows(term.len()).any(|w| w == term);
    if is_rel_substring {
        if let Some((rel_score, _)) = fuzzy_score_detailed(term, relative) {
            return Some(rel_score);
        }
    } else {
        let rel_stem = if has_dot {
            relative
        } else {
            match relative.rsplit_once('/') {
                Some((dir, file)) => match file.rsplit_once('.') {
                    Some((stem, _)) => &relative[..dir.len() + 1 + stem.len()],
                    None => relative,
                },
                None => relative.rsplit_once('.').map_or(relative, |(stem, _)| stem),
            }
        };
        if let Some((rel_score, coherent)) = fuzzy_score_detailed(term, rel_stem)
            && coherent
        {
            return Some(rel_score);
        }
    }
    None
}

fn score_find_candidate(terms: &[Vec<u16>], name: &str, relative: &str) -> Option<i64> {
    if terms.is_empty() {
        return Some(0);
    }
    let mut total = 0i64;
    for term in terms {
        total += score_find_term(term, name, relative)?;
    }
    Some(total)
}

/// `localeCompare` order for ASCII (ICU root collation); other characters sort by code point.
fn locale_compare(a: &str, b: &str) -> Ordering {
    const PUNCTUATION: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    fn primary(c: char) -> u32 {
        if let Some(rank) = PUNCTUATION.find(c) {
            rank as u32
        } else if c.is_ascii_digit() {
            100 + u32::from(c)
        } else if c.is_ascii_alphabetic() {
            200 + u32::from(c.to_ascii_lowercase())
        } else {
            1000 + u32::from(c)
        }
    }
    a.chars()
        .map(primary)
        .cmp(b.chars().map(primary))
        // Case is a tertiary difference with lowercase first, the reverse of code point order.
        .then_with(|| b.cmp(a))
}

pub fn find_files(request: &FindRequest) -> Result<FindResult, String> {
    let root = absolute_root(&request.root)?;
    let limit = request.limit.unwrap_or(DEFAULT_FIND_LIMIT);
    let terms: Vec<Vec<u16>> = request
        .query
        .split_whitespace()
        .map(|term| term.to_lowercase().encode_utf16().collect())
        .collect();
    let match_all = terms.is_empty();
    let options = WalkOptions {
        include_hidden: request.include_hidden,
        respect_gitignore: request.respect_gitignore.unwrap_or(true),
    };

    let mut candidates: Vec<(i64, usize, FoundEntry)> = Vec::new();
    let mut scanned = 0usize;
    let mut stopped_early = false;
    walk(&root, options, |entry| {
        let wanted = match request.kind {
            FindType::File => !entry.is_dir,
            FindType::Directory => entry.is_dir,
            FindType::All => true,
        };
        if !wanted {
            return ControlFlow::Continue(());
        }
        if match_all {
            if candidates.len() >= limit {
                stopped_early = true;
                return ControlFlow::Break(());
            }
        } else {
            scanned += 1;
            if scanned > MAX_FIND_SCAN_ENTRIES {
                stopped_early = true;
                return ControlFlow::Break(());
            }
        }
        let relative = relative_path(&root, &entry.path);
        let Some(score) = score_find_candidate(&terms, &entry.name, &relative) else {
            return ControlFlow::Continue(());
        };
        let extension = (!entry.is_dir)
            .then(|| entry.name.rsplit_once('.'))
            .flatten()
            .map(|(_, extension)| extension.to_lowercase());
        candidates.push((
            score,
            relative.encode_utf16().count(),
            FoundEntry {
                path: entry.path.to_string_lossy().into_owned(),
                relative_path: relative,
                extension,
                kind: if entry.is_dir {
                    FindType::Directory
                } else {
                    FindType::File
                },
                name: entry.name,
            },
        ));
        ControlFlow::Continue(())
    })?;

    if !match_all {
        candidates.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then(a.1.cmp(&b.1))
                .then_with(|| locale_compare(&a.2.relative_path, &b.2.relative_path))
        });
    }
    let truncated = stopped_early || candidates.len() > limit;
    candidates.truncate(limit);
    Ok(FindResult {
        files: candidates.into_iter().map(|(_, _, entry)| entry).collect(),
        truncated,
    })
}

// ---------------------------------------------------------------------------
// Content search
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub root: String,
    pub query: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    pub max_matches: Option<usize>,
    pub max_file_bytes: Option<u64>,
    #[serde(default)]
    pub include_hidden: bool,
    pub respect_gitignore: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentMatch {
    pub path: String,
    pub relative_path: String,
    /// 1-based.
    pub line: usize,
    /// 1-based, in UTF-16 code units so it indexes JS strings directly.
    pub column: usize,
    pub text: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub matches: Vec<ContentMatch>,
    pub truncated: bool,
    pub files_searched: usize,
    /// Binary, oversized or unreadable files.
    pub files_skipped: usize,
}

struct SearchContext<'a> {
    root: &'a Path,
    pattern: Regex,
    max_file_bytes: u64,
    /// One more than requested, to tell "exactly full" from "truncated".
    cap: usize,
}

fn search_file(context: &SearchContext, path: &Path) -> Option<Vec<ContentMatch>> {
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(context.max_file_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > context.max_file_bytes || is_binary_bytes(&bytes) {
        return None;
    }
    let content = String::from_utf8_lossy(&bytes);
    let relative = relative_path(context.root, path);
    Some(
        content
            .lines()
            .enumerate()
            .filter_map(|(index, line)| {
                let found = context.pattern.find(line)?;
                Some(ContentMatch {
                    path: path.to_string_lossy().into_owned(),
                    relative_path: relative.clone(),
                    line: index + 1,
                    column: line[..found.start()].encode_utf16().count() + 1,
                    text: line.chars().take(MAX_LINE_CHARS).collect(),
                })
            })
            .take(context.cap)
            .collect(),
    )
}

/// Scans a batch in parallel and appends results in walk order.
fn search_batch(context: &SearchContext, batch: &[PathBuf], result: &mut SearchResult) {
    if batch.is_empty() {
        return;
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(SEARCH_MAX_THREADS);
    let scanned: Vec<Option<Vec<ContentMatch>>> = std::thread::scope(|scope| {
        let handles: Vec<_> = batch
            .chunks(batch.len().div_ceil(threads))
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|path| search_file(context, path))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|handle| {
                handle
                    .join()
                    .unwrap_or_else(|payload| std::panic::resume_unwind(payload))
            })
            .collect()
    });
    for file in scanned {
        match file {
            Some(matches) => {
                result.files_searched += 1;
                let room = context.cap - result.matches.len();
                result.matches.extend(matches.into_iter().take(room));
            }
            None => result.files_skipped += 1,
        }
    }
}

pub fn search_content(request: &SearchRequest) -> Result<SearchResult, String> {
    if request.query.is_empty() {
        return Err("query is required".into());
    }
    let root = absolute_root(&request.root)?;
    let max_matches = request.max_matches.unwrap_or(DEFAULT_MAX_MATCHES);
    let source = if request.regex {
        request.query.clone()
    } else {
        regex::escape(&request.query)
    };
    let context = SearchContext {
        root: &root,
        pattern: RegexBuilder::new(&source)
            .case_insensitive(!request.case_sensitive)
            .build()
            .map_err(|e| format!("invalid search pattern: {e}"))?,
        max_file_bytes: request.max_file_bytes.unwrap_or(DEFAULT_MAX_FILE_BYTES),
        cap: max_matches.saturating_add(1),
    };
    let options = WalkOptions {
        include_hidden: request.include_hidden,
        respect_gitignore: request.respect_gitignore.unwrap_or(true),
    };

    let mut result = SearchResult::default();
    let mut batch = Vec::with_capacity(SEARCH_BATCH_FILES);
    walk(&root, options, |entry| {
        if !entry.is_dir {
            batch.push(entry.path);
        }
        if batch.len() == SEARCH_BATCH_FILES {
            search_batch(&context, &batch, &mut result);
            batch.clear();
        }
        if result.matches.len() >= context.cap {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    })?;
    if result.matches.len() < context.cap {
        search_batch(&context, &batch, &mut result);
    }
    result.truncated = result.matches.len() > max_matches;
    result.matches.truncate(max_matches);
    Ok(result)
}

// ---------------------------------------------------------------------------
// Binary detection, fingerprint, stat
// ---------------------------------------------------------------------------

/// A NUL byte, or more than 30% control characters, in the first 8 KiB.
pub fn is_binary_bytes(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
    if head.contains(&0) {
        return true;
    }
    let control = head
        .iter()
        // Backspace, tab, newlines, form feed and ESC are normal in text and logs.
        .filter(|&&byte| (byte < 0x20 && !matches!(byte, 8..=13 | 27)) || byte == 0x7f)
        .count();
    control * 10 > head.len() * 3
}

pub fn is_binary_file(path: &Path) -> Result<bool, String> {
    let metadata = fs::metadata(path).map_err(|e| io_error("cannot stat", path, e))?;
    // Opening a FIFO or device could block forever.
    if !metadata.is_file() {
        return Err(format!("not a regular file: {}", path.display()));
    }
    let mut head = Vec::with_capacity(BINARY_SNIFF_BYTES);
    File::open(path)
        .and_then(|file| {
            file.take(BINARY_SNIFF_BYTES as u64)
                .read_to_end(&mut head)
        })
        .map_err(|e| io_error("cannot read", path, e))?;
    Ok(is_binary_bytes(&head))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fingerprint {
    pub size: u64,
    pub mtime_ms: f64,
    pub sha256: String,
}

#[cfg(unix)]
fn version_of(metadata: &Metadata) -> impl PartialEq + use<> {
    use std::os::unix::fs::MetadataExt;
    (
        metadata.dev(),
        metadata.ino(),
        metadata.size(),
        (metadata.mtime(), metadata.mtime_nsec()),
        (metadata.ctime(), metadata.ctime_nsec()),
    )
}

#[cfg(not(unix))]
fn version_of(metadata: &Metadata) -> impl PartialEq + use<> {
    (metadata.len(), metadata.modified().ok(), metadata.created().ok())
}

fn fingerprint_observed(path: &Path, mut on_chunk: impl FnMut()) -> Result<Fingerprint, String> {
    let changed = || "file changed during fingerprint read".to_owned();
    let stat = || fs::metadata(path).map_err(|e| io_error("cannot stat", path, e));
    let before = stat()?;
    if !before.is_file() || before.len() > FINGERPRINT_MAX_BYTES {
        return Err("invalid file fingerprint size".into());
    }
    let version = version_of(&before);
    let mut file = File::open(path).map_err(|e| io_error("cannot open", path, e))?;
    let opened = file
        .metadata()
        .map_err(|e| io_error("cannot stat", path, e))?;
    if version_of(&opened) != version {
        return Err(changed());
    }
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; FINGERPRINT_CHUNK_BYTES];
    let mut total = 0u64;
    loop {
        let read = match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(io_error("cannot read", path, error)),
        };
        total += read as u64;
        if total > FINGERPRINT_MAX_BYTES {
            return Err("file exceeds fingerprint limit".into());
        }
        hash.update(&buffer[..read]);
        on_chunk();
    }
    if version_of(&stat()?) != version || total != before.len() {
        return Err(changed());
    }
    Ok(Fingerprint {
        size: total,
        mtime_ms: mtime_ms(&before),
        sha256: hash
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    })
}

pub fn file_fingerprint(path: &Path) -> Result<Fingerprint, String> {
    fingerprint_observed(path, || {})
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub path: String,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub size: u64,
    pub mtime_ms: f64,
    pub is_binary: bool,
    pub fingerprint: Option<Fingerprint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint_error: Option<String>,
}

pub fn stat_fast(path: &Path) -> Result<FileStat, String> {
    let metadata = fs::metadata(path).map_err(|e| io_error("cannot stat", path, e))?;
    let (kind, is_binary, fingerprint) = if metadata.is_file() {
        ("file", is_binary_file(path)?, Some(file_fingerprint(path)))
    } else if metadata.is_dir() {
        ("directory", false, None)
    } else {
        ("other", false, None)
    };
    let (fingerprint, fingerprint_error) = match fingerprint {
        Some(Ok(value)) => (Some(value), None),
        Some(Err(error)) => (None, Some(error)),
        None => (None, None),
    };
    Ok(FileStat {
        path: path.to_string_lossy().into_owned(),
        kind,
        size: metadata.len(),
        mtime_ms: mtime_ms(&metadata),
        is_binary,
        fingerprint,
        fingerprint_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{TempDir, git};

    fn find(root: &Path, query: &str) -> FindRequest {
        FindRequest {
            root: root.to_string_lossy().into_owned(),
            query: query.into(),
            limit: None,
            kind: FindType::File,
            include_hidden: false,
            respect_gitignore: None,
        }
    }

    fn search(root: &Path, query: &str) -> SearchRequest {
        SearchRequest {
            root: root.to_string_lossy().into_owned(),
            query: query.into(),
            regex: false,
            case_sensitive: false,
            max_matches: None,
            max_file_bytes: None,
            include_hidden: false,
            respect_gitignore: None,
        }
    }

    fn paths(result: &FindResult) -> Vec<&str> {
        result
            .files
            .iter()
            .map(|file| file.relative_path.as_str())
            .collect()
    }

    #[test]
    fn lists_directory_and_reports_failure() {
        let dir = TempDir::new();
        dir.write("b.txt", "b");
        dir.write("a/c.txt", "c");
        let entries = list_dir(dir.path()).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries[0].is_directory && entries[0].name == "a");
        assert!(entries[1].is_file && entries[1].name == "b.txt");
        assert!(list_dir(&dir.path().join("missing")).is_err());
    }

    #[test]
    fn find_skips_excluded_and_hidden_entries() {
        let dir = TempDir::new();
        for file in [
            "src/main.rs",
            "node_modules/x.js",
            "target/y",
            "dist/z",
            ".git/config",
            ".DS_Store",
            ".env",
        ] {
            dir.write(file, "x");
        }
        assert_eq!(
            paths(&find_files(&find(dir.path(), "")).unwrap()),
            ["src/main.rs"]
        );
        let mut hidden = find(dir.path(), "");
        hidden.include_hidden = true;
        assert_eq!(
            paths(&find_files(&hidden).unwrap()),
            [".env", "src/main.rs"]
        );
        assert!(find_files(&find(&dir.path().join("missing"), "")).is_err());
    }

    #[test]
    fn find_ranks_fuzzy_matches_and_honours_limit_and_type() {
        let dir = TempDir::new();
        dir.write("alpha/server.ts", "");
        dir.write("s_e_r_v.md", "");
        dir.write("unrelated.txt", "");
        let result = find_files(&find(dir.path(), " SERV ")).unwrap();
        // As in search.js, a subsequence hitting every boundary outscores a substring.
        assert_eq!(paths(&result), ["s_e_r_v.md", "alpha/server.ts"]);
        assert_eq!(result.files[1].extension.as_deref(), Some("ts"));
        assert!(!result.truncated);

        let mut limited = find(dir.path(), "");
        limited.limit = Some(1);
        let result = find_files(&limited).unwrap();
        assert_eq!(result.files.len(), 1);
        assert!(result.truncated);

        let mut directories = find(dir.path(), "alp");
        directories.kind = FindType::Directory;
        assert_eq!(paths(&find_files(&directories).unwrap()), ["alpha"]);
    }

    #[test]
    fn find_scans_past_early_noise_and_prioritizes_coherent_basename_matches() {
        let dir = TempDir::new();
        for index in 0..240 {
            dir.write(&format!("packages/docs/palette/note-{index:03}.md"), "");
        }
        dir.write("packages/electron/menu-i18n.test.mjs", "");
        dir.write("packages/vscode/package.json", "");
        dir.write("packages/ui/src/components/onboarding/TourCapabilitiesTheater.tsx", "");
        dir.write("packages/mobile/ios/App/App/YuriVideoPlugin.swift", "");
        dir.write("packages/nsh/App.tsx", "");
        dir.write("packages/nsh/desktop-command-palette.tsx", "");
        dir.write("packages/ui/src/components/ui/CommandPalette.tsx", "");

        let mut palette_req = find(dir.path(), "palette");
        palette_req.limit = Some(10);
        let palette_res = find_files(&palette_req).unwrap();
        let palette_paths = paths(&palette_res);
        assert!(palette_paths.contains(&"packages/ui/src/components/ui/CommandPalette.tsx"));
        assert!(palette_paths.contains(&"packages/nsh/desktop-command-palette.tsx"));
        assert!(!palette_paths.contains(&"packages/electron/menu-i18n.test.mjs"));
        assert!(!palette_paths.contains(&"packages/ui/src/components/onboarding/TourCapabilitiesTheater.tsx"));

        let vps_res = find_files(&find(dir.path(), "vps")).unwrap();
        assert!(paths(&vps_res).is_empty());

        let nsh_res = find_files(&find(dir.path(), "nsh")).unwrap();
        assert!(paths(&nsh_res).contains(&"packages/nsh/App.tsx"));

        let multi_res = find_files(&find(dir.path(), "nsh palette")).unwrap();
        assert_eq!(paths(&multi_res), ["packages/nsh/desktop-command-palette.tsx"]);

        let acronym_res = find_files(&find(dir.path(), "CP")).unwrap();
        assert!(paths(&acronym_res).contains(&"packages/ui/src/components/ui/CommandPalette.tsx"));
    }

    #[test]
    fn collation_matches_locale_compare_for_ascii() {
        let mut names = ["b", "A", "a", "a.ts", "a_b", "a-b", "a1", "a/b"];
        names.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(names, ["a", "A", "a_b", "a-b", "a.ts", "a/b", "a1", "b"]);
    }

    #[test]
    fn gitignore_rules_apply_inside_repositories_only() {
        let dir = TempDir::new();
        dir.write(".gitignore", "*.log\nsecret/\n");
        dir.write("keep.txt", "");
        dir.write("debug.log", "");
        dir.write("secret/key.txt", "");
        dir.write("sub/.gitignore", "!important.log\n");
        dir.write("sub/important.log", "");
        dir.write("sub/other.log", "");
        assert_eq!(find_files(&find(dir.path(), "")).unwrap().files.len(), 5);

        git(dir.path(), &["init", "-q"]);
        assert_eq!(
            paths(&find_files(&find(dir.path(), "")).unwrap()),
            ["keep.txt", "sub/important.log"]
        );
        // Rules from the repository root still apply when searching a subdirectory.
        assert_eq!(
            paths(&find_files(&find(&dir.path().join("sub"), "")).unwrap()),
            ["important.log"]
        );
        let mut all = find(dir.path(), "");
        all.respect_gitignore = Some(false);
        assert_eq!(find_files(&all).unwrap().files.len(), 5);
    }

    #[test]
    fn content_search_literal_regex_case_and_limits() {
        let dir = TempDir::new();
        dir.write("a.txt", "first\r\n你 Hello a.b\nhello axb\n");
        dir.write("bin.dat", b"hello\0world");

        let result = search_content(&search(dir.path(), "hello")).unwrap();
        assert_eq!(result.matches.len(), 2);
        assert_eq!((result.matches[0].line, result.matches[0].column), (2, 3));
        assert_eq!(result.matches[0].text, "你 Hello a.b");
        assert_eq!((result.files_searched, result.files_skipped), (1, 1));

        let mut sensitive = search(dir.path(), "hello");
        sensitive.case_sensitive = true;
        assert_eq!(search_content(&sensitive).unwrap().matches.len(), 1);

        assert_eq!(
            search_content(&search(dir.path(), "a.b"))
                .unwrap()
                .matches
                .len(),
            1
        );
        let mut pattern = search(dir.path(), "a.b$");
        pattern.regex = true;
        assert_eq!(search_content(&pattern).unwrap().matches.len(), 2);
        pattern.query = "(".into();
        assert!(search_content(&pattern).is_err());

        let mut limited = search(dir.path(), "hello");
        limited.max_matches = Some(1);
        let result = search_content(&limited).unwrap();
        assert_eq!(result.matches.len(), 1);
        assert!(result.truncated);
        limited.max_matches = Some(2);
        assert!(!search_content(&limited).unwrap().truncated);
    }

    #[test]
    fn content_search_keeps_walk_order_across_batches() {
        let dir = TempDir::new();
        for index in 0..600 {
            dir.write(&format!("f{index:04}.txt"), "needle");
        }
        let mut request = search(dir.path(), "needle");
        request.max_matches = Some(300);
        let result = search_content(&request).unwrap();
        assert!(result.truncated);
        assert_eq!(result.matches.len(), 300);
        assert!(
            result
                .matches
                .iter()
                .enumerate()
                .all(|(index, found)| found.relative_path == format!("f{index:04}.txt"))
        );
    }

    #[test]
    fn detects_binary_content() {
        assert!(!is_binary_bytes(b""));
        assert!(!is_binary_bytes("text\t\x1b[0m 中文\r\n".as_bytes()));
        assert!(is_binary_bytes(b"a\0b"));
        assert!(is_binary_bytes(&[1, 2, 3, b'a', b'b']));
        let mut late_nul = vec![b'a'; BINARY_SNIFF_BYTES];
        late_nul.push(0);
        assert!(!is_binary_bytes(&late_nul));
    }

    #[test]
    fn fingerprint_streams_and_detects_modification() {
        let dir = TempDir::new();
        let file = dir.write("abc", "abc");
        let fingerprint = file_fingerprint(&file).unwrap();
        assert_eq!(fingerprint.size, 3);
        assert_eq!(
            fingerprint.sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(fingerprint.mtime_ms > 0.0);

        let large = dir.write("large", vec![7u8; FINGERPRINT_CHUNK_BYTES * 2 + 5]);
        let mut chunks = 0;
        fingerprint_observed(&large, || chunks += 1).unwrap();
        assert_eq!(chunks, 3);

        let error = fingerprint_observed(&large, || {
            fs::write(&large, b"changed").unwrap();
        })
        .unwrap_err();
        assert_eq!(error, "file changed during fingerprint read");
        assert!(file_fingerprint(dir.path()).is_err());
    }

    #[test]
    fn stat_reports_files_directories_and_oversized_files() {
        let dir = TempDir::new();
        let file = dir.write("a", "abc");
        let stat = stat_fast(&file).unwrap();
        assert_eq!((stat.kind, stat.size, stat.is_binary), ("file", 3, false));
        assert!(stat.fingerprint.is_some());
        assert_eq!(stat_fast(dir.path()).unwrap().kind, "directory");

        let huge = dir.path().join("huge");
        File::create(&huge)
            .unwrap()
            .set_len(FINGERPRINT_MAX_BYTES + 1)
            .unwrap();
        let stat = stat_fast(&huge).unwrap();
        assert!(stat.fingerprint.is_none() && stat.fingerprint_error.is_some());
        assert!(stat_fast(&dir.path().join("missing")).is_err());
    }
}
