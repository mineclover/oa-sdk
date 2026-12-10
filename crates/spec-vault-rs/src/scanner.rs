use crate::diff::diff_file_sections;
use crate::hash::{
    blake3_seal_bytes, compute_vault_tree_digest, seal_markdown_document, validate_safe_rel_path,
};
use crate::types::{VaultFileDiffItem, VaultFileEntry, VaultFileKind};
use chrono::Utc;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Instant, UNIX_EPOCH};
use uuid::Uuid;

pub const WORKSPACE_SCAN_FORMAT: &str = "workspace-scan/v1";
pub const WORKSPACE_SCAN_CACHE_FORMAT: &str = "workspace-scan-cache/v1";
pub const VAULT_IGNORE_FILENAME: &str = ".vaultignore";
pub const DEFAULT_SCAN_CACHE_FILENAME: &str = ".spec-scan-cache.json";

pub const DEFAULT_SCAN_IGNORE_DIRS: &[&str] = &[
    ".spec-vault",
    ".git",
    "node_modules",
    "dist",
    ".next",
    "build",
    "coverage",
    ".turbo",
    "target",
];

#[derive(Debug, Clone)]
pub struct VaultIgnoreRule {
    pub raw: String,
    pub pattern: String,
    pub negated: bool,
    pub directory_only: bool,
    pub anchored_or_has_slash: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScanStats {
    pub total_files: usize,
    pub total_bytes: u64,
    pub markdown_files: usize,
    pub total_sections: usize,
    pub cache_hits: usize,
    pub cache_misses: usize,
    pub ignored_count: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScanManifest {
    pub format: String,
    pub hash_spec: String,
    pub scanned_at: String,
    pub tree_digest: String,
    pub files: Vec<VaultFileEntry>,
    pub stats: WorkspaceScanStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScanCacheEntry {
    pub path: String,
    pub mtime_ms: i64,
    pub size: u64,
    pub entry: VaultFileEntry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScanCache {
    pub format: String,
    pub hash_spec: String,
    pub updated_at: String,
    pub entries: BTreeMap<String, WorkspaceScanCacheEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedSectionTarget {
    pub path: String,
    pub section_id: String,
    pub title: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScanDiffReport {
    pub base_tree_digest: Option<String>,
    pub target_tree_digest: String,
    pub tree_changed: bool,
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
    pub unchanged_count: usize,
    pub file_diffs: Vec<VaultFileDiffItem>,
    pub changed_section_targets: Vec<ChangedSectionTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceVerifyIssue {
    pub code: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceVerifyReport {
    pub ok: bool,
    pub expected_tree_digest: String,
    pub actual_tree_digest: String,
    pub checked_files: usize,
    pub checked_sections: usize,
    pub issues: Vec<WorkspaceVerifyIssue>,
    pub diff: WorkspaceScanDiffReport,
}

#[derive(Debug, Clone, Default)]
pub struct WorkspaceScanOptions {
    pub cache_path: Option<PathBuf>,
    pub no_cache: bool,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub ignore_file: Option<PathBuf>,
    pub use_vault_ignore: bool,
    pub include_bytes: bool,
    pub scanned_at: Option<String>,
}

impl WorkspaceScanOptions {
    pub fn new() -> Self {
        Self {
            use_vault_ignore: true,
            ..Default::default()
        }
    }
}

pub struct WorkspaceScanOutput {
    pub manifest: WorkspaceScanManifest,
    pub file_bytes: BTreeMap<String, Vec<u8>>,
}

pub fn classify_file_kind(rel_path: &str) -> VaultFileKind {
    let lower = rel_path.to_lowercase();
    if lower.ends_with(".tsp") {
        VaultFileKind::Tsp
    } else if lower.ends_with(".md") || lower.ends_with(".mdx") {
        VaultFileKind::Markdown
    } else if lower.ends_with(".schema.json")
        || lower.ends_with("profile.json")
        || lower.ends_with("registry.json")
        || lower.ends_with("manifest.json")
    {
        VaultFileKind::Contract
    } else if lower.ends_with(".json") {
        VaultFileKind::Json
    } else if lower.starts_with("artifacts/") {
        VaultFileKind::Artifact
    } else {
        VaultFileKind::Other
    }
}

#[derive(Debug, Clone)]
enum GlobToken {
    StarStarSlash,
    StarStar,
    Star,
    Question,
    Literal(char),
}

fn tokenize_glob(pattern: &str) -> Vec<GlobToken> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '*' && i + 1 < chars.len() && chars[i + 1] == '*' {
            if i + 2 < chars.len() && chars[i + 2] == '/' {
                tokens.push(GlobToken::StarStarSlash);
                i += 3;
                continue;
            }
            tokens.push(GlobToken::StarStar);
            i += 2;
            continue;
        }
        if chars[i] == '*' {
            tokens.push(GlobToken::Star);
            i += 1;
            continue;
        }
        if chars[i] == '?' {
            tokens.push(GlobToken::Question);
            i += 1;
            continue;
        }
        tokens.push(GlobToken::Literal(chars[i]));
        i += 1;
    }
    tokens
}

pub fn match_glob_pattern(pattern: &str, rel_path: &str) -> bool {
    let clean_pattern = pattern.strip_prefix("./").unwrap_or(pattern);
    let clean_path = rel_path.strip_prefix("./").unwrap_or(rel_path);
    let tokens = tokenize_glob(clean_pattern);
    let chars: Vec<char> = clean_path.chars().collect();
    let s_len = chars.len();

    let mut dp = vec![false; s_len + 1];
    dp[0] = true;

    for tok in &tokens {
        let mut next = vec![false; s_len + 1];
        for (si, &active) in dp.iter().enumerate() {
            if !active {
                continue;
            }
            match tok {
                GlobToken::StarStarSlash => {
                    next[si] = true;
                    for (k, &ch) in chars.iter().enumerate().skip(si) {
                        if ch == '/' {
                            next[k + 1] = true;
                        }
                    }
                }
                GlobToken::StarStar => {
                    for slot in next.iter_mut().skip(si) {
                        *slot = true;
                    }
                }
                GlobToken::Star => {
                    next[si] = true;
                    for (k, &ch) in chars.iter().enumerate().skip(si) {
                        if ch == '/' {
                            break;
                        }
                        next[k + 1] = true;
                    }
                }
                GlobToken::Question => {
                    if si < s_len && chars[si] != '/' {
                        next[si + 1] = true;
                    }
                }
                GlobToken::Literal(expected) => {
                    if si < s_len && chars[si] == *expected {
                        next[si + 1] = true;
                    }
                }
            }
        }
        dp = next;
    }

    dp[s_len]
}

pub fn match_glob_against_rel_path(glob: &str, rel_path: &str) -> bool {
    let clean = glob.trim().trim_start_matches('/').trim_end_matches('/');
    if clean.is_empty() {
        return false;
    }
    if clean.contains('/') {
        let with_sub = format!("{}/**", clean);
        return match_glob_pattern(clean, rel_path) || match_glob_pattern(&with_sub, rel_path);
    }
    let basename = rel_path.rsplit('/').next().unwrap_or(rel_path);
    match_glob_pattern(clean, rel_path) || match_glob_pattern(clean, basename)
}

pub fn parse_vault_ignore_rules(content: &str) -> Vec<VaultIgnoreRule> {
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let mut rules = Vec::new();
    for raw_line in normalized.split('\n') {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let (negated, after_bang) = if let Some(rest) = trimmed.strip_prefix('!') {
            (true, rest.trim())
        } else {
            (false, trimmed)
        };
        if after_bang.is_empty() {
            continue;
        }
        let anchored = after_bang.starts_with('/');
        let mut body = after_bang.trim_start_matches('/');
        let directory_only = body.ends_with('/');
        if directory_only {
            body = body.trim_end_matches('/');
        }
        if body.is_empty() {
            continue;
        }
        let has_slash = anchored || body.contains('/');
        rules.push(VaultIgnoreRule {
            raw: trimmed.to_string(),
            pattern: body.to_string(),
            negated,
            directory_only,
            anchored_or_has_slash: has_slash,
        });
    }
    rules
}

fn does_rule_match_path(rule: &VaultIgnoreRule, rel_path: &str, is_dir: bool) -> bool {
    let segments: Vec<&str> = rel_path.split('/').collect();
    if rule.directory_only {
        if rule.anchored_or_has_slash {
            if is_dir && match_glob_pattern(&rule.pattern, rel_path) {
                return true;
            }
            let with_sub = format!("{}/**", rule.pattern);
            return match_glob_pattern(&with_sub, rel_path);
        }
        let limit = if is_dir {
            segments.len()
        } else {
            segments.len().saturating_sub(1)
        };
        for seg in segments.iter().take(limit) {
            if match_glob_pattern(&rule.pattern, seg) {
                return true;
            }
        }
        return false;
    }

    if rule.anchored_or_has_slash {
        let with_sub = format!("{}/**", rule.pattern);
        return match_glob_pattern(&rule.pattern, rel_path)
            || match_glob_pattern(&with_sub, rel_path);
    }

    if match_glob_pattern(&rule.pattern, rel_path) {
        return true;
    }
    if is_dir {
        return segments
            .last()
            .is_some_and(|last| match_glob_pattern(&rule.pattern, last));
    }
    segments
        .iter()
        .any(|seg| match_glob_pattern(&rule.pattern, seg))
}

pub fn should_ignore_vault_path(rel_path: &str, is_dir: bool, rules: &[VaultIgnoreRule]) -> bool {
    let clean = rel_path.trim_start_matches('/').trim_end_matches('/');
    if clean.is_empty() {
        return false;
    }
    let segments: Vec<&str> = clean.split('/').collect();
    for seg in &segments {
        if DEFAULT_SCAN_IGNORE_DIRS.contains(seg) {
            return true;
        }
    }
    if !is_dir && segments.last().copied() == Some(DEFAULT_SCAN_CACHE_FILENAME) {
        return true;
    }

    let mut ignored = false;
    let mut last_matched_idx: Option<usize> = None;
    for (idx, rule) in rules.iter().enumerate() {
        if does_rule_match_path(rule, clean, is_dir) {
            ignored = !rule.negated;
            last_matched_idx = Some(idx);
        }
    }

    if ignored && is_dir {
        let start = last_matched_idx.map(|i| i + 1).unwrap_or(0);
        let dir_prefix = format!("{}/", clean);
        for later in rules.iter().skip(start) {
            if !later.negated {
                continue;
            }
            if !later.anchored_or_has_slash
                || later.pattern.starts_with(&dir_prefix)
                || later.pattern.starts_with("**")
            {
                return false;
            }
        }
    }

    ignored
}

fn load_scan_cache(cache_path: Option<&Path>) -> BTreeMap<String, WorkspaceScanCacheEntry> {
    let Some(p) = cache_path else {
        return BTreeMap::new();
    };
    if !p.is_file() {
        return BTreeMap::new();
    }
    let Ok(raw) = fs::read(p) else {
        return BTreeMap::new();
    };
    let Ok(parsed) = serde_json::from_slice::<WorkspaceScanCache>(&raw) else {
        return BTreeMap::new();
    };
    if parsed.format != WORKSPACE_SCAN_CACHE_FORMAT {
        return BTreeMap::new();
    }
    parsed.entries
}

fn write_json_atomic(path: &Path, payload: &impl Serialize) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let parent_dir = path.parent().unwrap_or_else(|| Path::new("."));
    let fname = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "scan.json".to_string());
    let tmp = parent_dir.join(format!("{}.tmp-{}", fname, Uuid::new_v4()));
    let json_bytes = serde_json::to_vec_pretty(payload).map_err(io::Error::other)?;
    fs::write(&tmp, [json_bytes, b"\n".to_vec()].concat())?;
    fs::rename(&tmp, path)?;
    Ok(())
}

fn resolve_inside_workspace_rel(workspace_dir: &Path, target: Option<&Path>) -> Option<String> {
    let t = target?;
    let abs_ws = fs::canonicalize(workspace_dir).unwrap_or_else(|_| workspace_dir.to_path_buf());
    let abs_target = fs::canonicalize(t).unwrap_or_else(|_| {
        if t.is_absolute() {
            t.to_path_buf()
        } else {
            abs_ws.join(t)
        }
    });
    let rel = abs_target.strip_prefix(&abs_ws).ok()?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if rel_str.is_empty() {
        None
    } else {
        Some(rel_str)
    }
}

pub fn scan_workspace(
    workspace_dir: &Path,
    options: &WorkspaceScanOptions,
) -> Result<WorkspaceScanOutput, io::Error> {
    let started = Instant::now();
    let cache_abs = options.cache_path.as_deref();
    let use_cache = cache_abs.is_some() && !options.no_cache;
    let cache_rel_in_ws = resolve_inside_workspace_rel(workspace_dir, cache_abs);

    let ignore_rules = if options.use_vault_ignore {
        let ignore_path = options
            .ignore_file
            .as_ref()
            .map(|p| {
                if p.is_absolute() {
                    p.clone()
                } else {
                    workspace_dir.join(p)
                }
            })
            .unwrap_or_else(|| workspace_dir.join(VAULT_IGNORE_FILENAME));
        if ignore_path.is_file() {
            let content = fs::read_to_string(&ignore_path)?;
            parse_vault_ignore_rules(&content)
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    let exclude_globs: Vec<String> = options
        .exclude
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let include_globs: Vec<String> = options
        .include
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let mut ignored_count: usize = 0;
    let mut candidate_rel_paths = Vec::new();

    #[allow(clippy::too_many_arguments)]
    fn walk(
        dir: &Path,
        prefix: &str,
        cache_rel: Option<&str>,
        ignore_rules: &[VaultIgnoreRule],
        exclude_globs: &[String],
        include_globs: &[String],
        ignored_count: &mut usize,
        out: &mut Vec<String>,
    ) -> io::Result<()> {
        if !dir.is_dir() {
            return Ok(());
        }
        let mut entries: Vec<_> = fs::read_dir(dir)?.filter_map(|e| e.ok()).collect();
        entries.sort_by(|a, b| {
            a.file_name()
                .to_string_lossy()
                .cmp(&b.file_name().to_string_lossy())
        });
        for entry in entries {
            let name_os = entry.file_name();
            let name = name_os.to_string_lossy();
            let rel = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{}/{}", prefix, name)
            };
            if cache_rel.is_some_and(|c| c == rel) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                if should_ignore_vault_path(&rel, true, ignore_rules) {
                    *ignored_count += 1;
                    continue;
                }
                walk(
                    &entry.path(),
                    &rel,
                    cache_rel,
                    ignore_rules,
                    exclude_globs,
                    include_globs,
                    ignored_count,
                    out,
                )?;
            } else if ft.is_file() {
                if name == DEFAULT_SCAN_CACHE_FILENAME {
                    continue;
                }
                if should_ignore_vault_path(&rel, false, ignore_rules)
                    || exclude_globs
                        .iter()
                        .any(|g| match_glob_against_rel_path(g, &rel))
                {
                    *ignored_count += 1;
                    continue;
                }
                if !include_globs.is_empty()
                    && !include_globs
                        .iter()
                        .any(|g| match_glob_against_rel_path(g, &rel))
                {
                    *ignored_count += 1;
                    continue;
                }
                validate_safe_rel_path(&rel).map_err(io::Error::other)?;
                out.push(rel);
            }
        }
        Ok(())
    }

    if workspace_dir.is_dir() {
        walk(
            workspace_dir,
            "",
            cache_rel_in_ws.as_deref(),
            &ignore_rules,
            &exclude_globs,
            &include_globs,
            &mut ignored_count,
            &mut candidate_rel_paths,
        )?;
    }
    candidate_rel_paths.sort();

    let prev_cache = if !options.no_cache {
        load_scan_cache(cache_abs)
    } else {
        BTreeMap::new()
    };

    let cache_hits = AtomicUsize::new(0);
    let cache_misses = AtomicUsize::new(0);

    struct ScannedItem {
        entry: VaultFileEntry,
        cache_entry: WorkspaceScanCacheEntry,
        bytes: Option<Vec<u8>>,
    }

    let scanned: Result<Vec<ScannedItem>, io::Error> = candidate_rel_paths
        .par_iter()
        .map(|rel| {
            let abs = workspace_dir.join(rel);
            let meta = fs::metadata(&abs)?;
            let size = meta.len();
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let cached = if options.no_cache {
                None
            } else {
                prev_cache.get(rel)
            };

            let (entry, kept_bytes) = if options.include_bytes {
                let bytes = fs::read(&abs)?;
                let digest = blake3_seal_bytes(&bytes);
                let kind = classify_file_kind(rel);
                if let Some(c) = cached {
                    if c.mtime_ms == mtime_ms
                        && c.size == size
                        && c.entry.digest == digest
                        && c.entry.kind == kind
                    {
                        cache_hits.fetch_add(1, Ordering::Relaxed);
                        (c.entry.clone(), Some(bytes))
                    } else {
                        cache_misses.fetch_add(1, Ordering::Relaxed);
                        (build_entry(rel, kind, digest, &bytes), Some(bytes))
                    }
                } else {
                    cache_misses.fetch_add(1, Ordering::Relaxed);
                    (build_entry(rel, kind, digest, &bytes), Some(bytes))
                }
            } else if let Some(c) = cached {
                if c.mtime_ms == mtime_ms && c.size == size {
                    cache_hits.fetch_add(1, Ordering::Relaxed);
                    (c.entry.clone(), None)
                } else {
                    cache_misses.fetch_add(1, Ordering::Relaxed);
                    let bytes = fs::read(&abs)?;
                    let digest = blake3_seal_bytes(&bytes);
                    let kind = classify_file_kind(rel);
                    (build_entry(rel, kind, digest, &bytes), None)
                }
            } else {
                cache_misses.fetch_add(1, Ordering::Relaxed);
                let bytes = fs::read(&abs)?;
                let digest = blake3_seal_bytes(&bytes);
                let kind = classify_file_kind(rel);
                (build_entry(rel, kind, digest, &bytes), None)
            };

            Ok(ScannedItem {
                cache_entry: WorkspaceScanCacheEntry {
                    path: rel.clone(),
                    mtime_ms,
                    size,
                    entry: entry.clone(),
                },
                entry,
                bytes: kept_bytes,
            })
        })
        .collect();

    let items = scanned?;
    let mut files = Vec::with_capacity(items.len());
    let mut next_cache_entries = BTreeMap::new();
    let mut file_bytes = BTreeMap::new();
    let mut total_bytes: u64 = 0;
    let mut markdown_files: usize = 0;
    let mut total_sections: usize = 0;

    for item in items {
        total_bytes += item.entry.size;
        if item.entry.kind == VaultFileKind::Markdown {
            markdown_files += 1;
            total_sections += item.entry.sections.as_ref().map(|s| s.len()).unwrap_or(0);
        }
        next_cache_entries.insert(item.entry.path.clone(), item.cache_entry);
        if let Some(b) = item.bytes {
            file_bytes.insert(item.entry.path.clone(), b);
        }
        files.push(item.entry);
    }

    let scanned_at = options
        .scanned_at
        .clone()
        .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    let tree_digest = compute_vault_tree_digest(&files);

    let manifest = WorkspaceScanManifest {
        format: WORKSPACE_SCAN_FORMAT.to_string(),
        hash_spec: "hash-spec/v1".to_string(),
        scanned_at: scanned_at.clone(),
        tree_digest,
        files,
        stats: WorkspaceScanStats {
            total_files: candidate_rel_paths.len(),
            total_bytes,
            markdown_files,
            total_sections,
            cache_hits: cache_hits.load(Ordering::Relaxed),
            cache_misses: cache_misses.load(Ordering::Relaxed),
            ignored_count,
            duration_ms: started.elapsed().as_millis() as u64,
        },
    };

    if use_cache {
        if let Some(cp) = cache_abs {
            let cache_payload = WorkspaceScanCache {
                format: WORKSPACE_SCAN_CACHE_FORMAT.to_string(),
                hash_spec: "hash-spec/v1".to_string(),
                updated_at: scanned_at,
                entries: next_cache_entries,
            };
            write_json_atomic(cp, &cache_payload)?;
        }
    }

    Ok(WorkspaceScanOutput {
        manifest,
        file_bytes,
    })
}

fn build_entry(rel: &str, kind: VaultFileKind, digest: String, bytes: &[u8]) -> VaultFileEntry {
    if kind == VaultFileKind::Markdown {
        let text = String::from_utf8_lossy(bytes);
        let sealed = seal_markdown_document(&text);
        VaultFileEntry {
            path: rel.to_string(),
            kind,
            digest,
            size: bytes.len() as u64,
            doc_seal: Some(sealed.doc_seal),
            sections: Some(sealed.sections),
        }
    } else {
        VaultFileEntry {
            path: rel.to_string(),
            kind,
            digest,
            size: bytes.len() as u64,
            doc_seal: None,
            sections: None,
        }
    }
}

pub fn diff_workspace_scans(
    base: Option<&WorkspaceScanManifest>,
    next: &WorkspaceScanManifest,
) -> WorkspaceScanDiffReport {
    let base_files = base.map(|b| b.files.as_slice()).unwrap_or(&[]);
    let base_map: BTreeMap<&str, &VaultFileEntry> =
        base_files.iter().map(|f| (f.path.as_str(), f)).collect();
    let next_map: BTreeMap<&str, &VaultFileEntry> =
        next.files.iter().map(|f| (f.path.as_str(), f)).collect();

    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut removed = Vec::new();
    let mut unchanged_count: usize = 0;
    let mut file_diffs = Vec::new();
    let mut changed_section_targets = Vec::new();

    for (path, base_file) in &base_map {
        let Some(next_file) = next_map.get(path) else {
            removed.push((*path).to_string());
            let section_diffs = diff_file_sections(Some(base_file), None);
            if let Some(diffs) = &section_diffs {
                for s in diffs {
                    if s.status != "unchanged" {
                        changed_section_targets.push(ChangedSectionTarget {
                            path: (*path).to_string(),
                            section_id: s.id.clone(),
                            title: s.title.clone(),
                            status: s.status.clone(),
                            base_hash: s.base_hash.clone(),
                            target_hash: None,
                        });
                    }
                }
            }
            file_diffs.push(VaultFileDiffItem {
                path: (*path).to_string(),
                status: "removed".to_string(),
                base_digest: Some(base_file.digest.clone()),
                next_digest: None,
                section_diffs,
            });
            continue;
        };

        if base_file.digest != next_file.digest || base_file.doc_seal != next_file.doc_seal {
            modified.push((*path).to_string());
            let section_diffs = diff_file_sections(Some(base_file), Some(next_file));
            if let Some(diffs) = &section_diffs {
                for s in diffs {
                    if s.status != "unchanged" {
                        changed_section_targets.push(ChangedSectionTarget {
                            path: (*path).to_string(),
                            section_id: s.id.clone(),
                            title: s.title.clone(),
                            status: s.status.clone(),
                            base_hash: s.base_hash.clone(),
                            target_hash: s.next_hash.clone(),
                        });
                    }
                }
            }
            file_diffs.push(VaultFileDiffItem {
                path: (*path).to_string(),
                status: "modified".to_string(),
                base_digest: Some(base_file.digest.clone()),
                next_digest: Some(next_file.digest.clone()),
                section_diffs,
            });
        } else {
            unchanged_count += 1;
        }
    }

    for (path, next_file) in &next_map {
        if base_map.contains_key(path) {
            continue;
        }
        added.push((*path).to_string());
        let section_diffs = diff_file_sections(None, Some(next_file));
        if let Some(diffs) = &section_diffs {
            for s in diffs {
                if s.status != "unchanged" {
                    changed_section_targets.push(ChangedSectionTarget {
                        path: (*path).to_string(),
                        section_id: s.id.clone(),
                        title: s.title.clone(),
                        status: s.status.clone(),
                        base_hash: None,
                        target_hash: s.next_hash.clone(),
                    });
                }
            }
        }
        file_diffs.push(VaultFileDiffItem {
            path: (*path).to_string(),
            status: "added".to_string(),
            base_digest: None,
            next_digest: Some(next_file.digest.clone()),
            section_diffs,
        });
    }

    file_diffs.sort_by(|a, b| a.path.cmp(&b.path));
    changed_section_targets.sort_by(|a, b| {
        a.path
            .cmp(&b.path)
            .then_with(|| a.section_id.cmp(&b.section_id))
    });

    let base_tree_digest = base.map(|b| b.tree_digest.clone());
    let target_tree_digest = if next.tree_digest.is_empty() {
        compute_vault_tree_digest(&next.files)
    } else {
        next.tree_digest.clone()
    };

    WorkspaceScanDiffReport {
        tree_changed: base_tree_digest.as_deref() != Some(target_tree_digest.as_str()),
        base_tree_digest,
        target_tree_digest,
        added,
        modified,
        removed,
        unchanged_count,
        file_diffs,
        changed_section_targets,
    }
}

pub fn verify_workspace_against_manifest(
    workspace_dir: &Path,
    baseline: &WorkspaceScanManifest,
    allow_extra: bool,
    include: &[String],
    exclude: &[String],
    use_vault_ignore: bool,
) -> Result<WorkspaceVerifyReport, io::Error> {
    let actual_output = scan_workspace(
        workspace_dir,
        &WorkspaceScanOptions {
            cache_path: None,
            no_cache: true,
            include: include.to_vec(),
            exclude: exclude.to_vec(),
            ignore_file: None,
            use_vault_ignore,
            include_bytes: false,
            scanned_at: None,
        },
    )?;
    let actual = actual_output.manifest;
    let diff = diff_workspace_scans(Some(baseline), &actual);

    let base_map: BTreeMap<&str, &VaultFileEntry> = baseline
        .files
        .iter()
        .map(|f| (f.path.as_str(), f))
        .collect();
    let actual_map: BTreeMap<&str, &VaultFileEntry> =
        actual.files.iter().map(|f| (f.path.as_str(), f)).collect();
    let mut issues = Vec::new();

    for removed_path in &diff.removed {
        let base_file = base_map.get(removed_path.as_str()).unwrap();
        issues.push(WorkspaceVerifyIssue {
            code: "MISSING_FILE".to_string(),
            path: removed_path.clone(),
            section_id: None,
            expected: Some(base_file.digest.clone()),
            actual: None,
            detail: format!(
                "Baseline file '{}' is missing from workspace.",
                removed_path
            ),
        });
    }

    if !allow_extra {
        let extra_set: BTreeSet<&String> = diff.added.iter().collect();
        for added_path in extra_set {
            let actual_file = actual_map.get(added_path.as_str()).unwrap();
            issues.push(WorkspaceVerifyIssue {
                code: "EXTRA_FILE".to_string(),
                path: added_path.clone(),
                section_id: None,
                expected: None,
                actual: Some(actual_file.digest.clone()),
                detail: format!(
                    "Unexpected untracked file '{}' present in workspace.",
                    added_path
                ),
            });
        }
    }

    for mod_path in &diff.modified {
        let base_file = base_map.get(mod_path.as_str()).unwrap();
        let actual_file = actual_map.get(mod_path.as_str()).unwrap();
        if base_file.digest != actual_file.digest {
            issues.push(WorkspaceVerifyIssue {
                code: "DIGEST_MISMATCH".to_string(),
                path: mod_path.clone(),
                section_id: None,
                expected: Some(base_file.digest.clone()),
                actual: Some(actual_file.digest.clone()),
                detail: format!(
                    "BLAKE3 digest mismatch on '{}' ({} != {}).",
                    mod_path, base_file.digest, actual_file.digest
                ),
            });
        }
        if base_file.doc_seal != actual_file.doc_seal {
            issues.push(WorkspaceVerifyIssue {
                code: "DOC_SEAL_MISMATCH".to_string(),
                path: mod_path.clone(),
                section_id: None,
                expected: base_file.doc_seal.clone(),
                actual: actual_file.doc_seal.clone(),
                detail: format!("Markdown doc_seal mismatch on '{}'.", mod_path),
            });
        }
        if let Some(section_diffs) = diff_file_sections(Some(base_file), Some(actual_file)) {
            for sec_diff in section_diffs {
                if sec_diff.status == "unchanged" {
                    continue;
                }
                issues.push(WorkspaceVerifyIssue {
                    code: "SECTION_HASH_MISMATCH".to_string(),
                    path: mod_path.clone(),
                    section_id: Some(sec_diff.id.clone()),
                    expected: sec_diff.base_hash.clone(),
                    actual: sec_diff.next_hash.clone(),
                    detail: format!(
                        "Markdown section '{}' ({}) {} in '{}'.",
                        sec_diff.id, sec_diff.title, sec_diff.status, mod_path
                    ),
                });
            }
        }
    }

    let checked_sections: usize = baseline
        .files
        .iter()
        .map(|f| f.sections.as_ref().map(|s| s.len()).unwrap_or(0))
        .sum();
    let ok = issues.is_empty() && (allow_extra || actual.tree_digest == baseline.tree_digest);

    Ok(WorkspaceVerifyReport {
        ok,
        expected_tree_digest: baseline.tree_digest.clone(),
        actual_tree_digest: actual.tree_digest,
        checked_files: baseline.files.len(),
        checked_sections,
        issues,
        diff,
    })
}

pub fn save_scan_manifest(path: &Path, manifest: &WorkspaceScanManifest) -> io::Result<()> {
    write_json_atomic(path, manifest)
}

pub fn load_scan_manifest(path: &Path) -> io::Result<WorkspaceScanManifest> {
    let bytes = fs::read(path)?;
    serde_json::from_slice(&bytes).map_err(io::Error::other)
}
