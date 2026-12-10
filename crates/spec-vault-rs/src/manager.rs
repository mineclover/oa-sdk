use crate::diff::{diff_authoring_spec_ir, diff_vault_commits};
use crate::hash::{
    compute_vault_commit_id, compute_vault_tree_digest, parse_markdown_sections_with_spans,
    validate_safe_rel_path,
};
use crate::scanner::{scan_workspace, WorkspaceScanOptions};
use crate::store::{LocalSqliteVaultStore, VaultStoreError};
use crate::types::{
    AuthoringSpecIr, VaultCommitDiffReport, VaultCommitRecord, VaultConfig, VaultProvenance,
    VaultProvenanceSource, VaultRefKind, VaultRefRecord, VaultRemoteConfig, VaultRemoteKind,
    VaultRemoteSyncMode, VaultRemoteSyncOutcome, VaultStatusReport, SPEC_VAULT_COMMIT_FORMAT,
    SPEC_VAULT_CONFIG_FORMAT, SPEC_VAULT_SYNC_PROTOCOL,
};
use chrono::Utc;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::blocking::Client as HttpClient;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum VaultManagerError {
    #[error("Store error: {0}")]
    Store(#[from] VaultStoreError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Breaking TypeSpec IR changes rejected: {0}")]
    BreakingIr(String),
    #[error("Remote unavailable: {0}")]
    RemoteUnavailable(String),
    #[error("{0}")]
    Invalid(String),
}

fn branch_ref_name(branch: &str) -> String {
    if branch.starts_with("heads/") {
        branch.to_string()
    } else {
        format!("heads/{}", branch)
    }
}

fn tag_ref_name(tag: &str) -> String {
    if tag.starts_with("tags/") {
        tag.to_string()
    } else {
        format!("tags/{}", tag)
    }
}

fn remote_tracking_ref_name(remote_name: &str, branch: &str) -> String {
    let clean = branch.strip_prefix("heads/").unwrap_or(branch);
    format!("remotes/{}/{}", remote_name, clean)
}

fn encode_uri_component(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

pub struct CommitWorkspaceInput {
    pub message: String,
    pub branch: Option<String>,
    pub author: Option<String>,
    pub source: VaultProvenanceSource,
    pub run_id: Option<String>,
    pub model: Option<String>,
    pub langfuse_trace_id: Option<String>,
    pub ir_json_path: Option<PathBuf>,
    pub reject_breaking: bool,
    pub tags: Vec<String>,
    pub created_at: Option<String>,
    pub skip_remote_sync: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitWorkspaceOutput {
    pub commit: VaultCommitRecord,
    pub remote_outcomes: Vec<VaultRemoteSyncOutcome>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSnapshotOutput {
    pub commit_id: String,
    pub restored_paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored_section_id: Option<String>,
}

pub struct SpecVaultManager {
    pub workspace_dir: PathBuf,
    pub vault_dir: PathBuf,
    pub config_path: PathBuf,
    pub store: LocalSqliteVaultStore,
    pub config: VaultConfig,
}

impl SpecVaultManager {
    pub fn init(
        workspace_dir: &Path,
        vault_dir: Option<&Path>,
        default_branch: Option<&str>,
        force: bool,
    ) -> Result<Self, VaultManagerError> {
        let ws = fs::canonicalize(workspace_dir).unwrap_or_else(|_| workspace_dir.to_path_buf());
        let vd = vault_dir
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| ws.join(".spec-vault"));
        fs::create_dir_all(&vd)?;
        let config_path = vd.join("config.json");

        let config: VaultConfig = if config_path.is_file() && !force {
            serde_json::from_slice(&fs::read(&config_path)?)?
        } else {
            let cfg = VaultConfig {
                format: SPEC_VAULT_CONFIG_FORMAT.to_string(),
                vault_id: format!("vault_{}", Uuid::new_v4()),
                default_branch: default_branch.unwrap_or("main").to_string(),
                created_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                workspace_root_hint: Some(ws.to_string_lossy().to_string()),
                remotes: Vec::new(),
            };
            fs::write(
                &config_path,
                format!("{}\n", serde_json::to_string_pretty(&cfg)?),
            )?;
            cfg
        };

        let mut store = LocalSqliteVaultStore::open(&vd)?;
        if store.get_meta("activeBranch")?.is_none() {
            store.set_meta("activeBranch", &config.default_branch)?;
        }

        Ok(Self {
            workspace_dir: ws,
            vault_dir: vd,
            config_path,
            store,
            config,
        })
    }

    pub fn open(workspace_dir: &Path, vault_dir: Option<&Path>) -> Result<Self, VaultManagerError> {
        let ws = fs::canonicalize(workspace_dir).unwrap_or_else(|_| workspace_dir.to_path_buf());
        let vd = vault_dir
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| ws.join(".spec-vault"));
        let config_path = vd.join("config.json");
        if !config_path.is_file() {
            return Err(VaultManagerError::Invalid(format!(
                "Spec Vault not initialized at '{}'. Run 'spec-vault init' first.",
                vd.display()
            )));
        }
        let config: VaultConfig = serde_json::from_slice(&fs::read(&config_path)?)?;
        let store = LocalSqliteVaultStore::open(&vd)?;
        Ok(Self {
            workspace_dir: ws,
            vault_dir: vd,
            config_path,
            store,
            config,
        })
    }

    fn save_config(&self) -> Result<(), VaultManagerError> {
        fs::write(
            &self.config_path,
            format!("{}\n", serde_json::to_string_pretty(&self.config)?),
        )?;
        Ok(())
    }

    pub fn active_branch(&self) -> Result<String, VaultManagerError> {
        Ok(self
            .store
            .get_meta("activeBranch")?
            .unwrap_or_else(|| self.config.default_branch.clone()))
    }

    pub fn add_remote(
        &mut self,
        remote: VaultRemoteConfig,
    ) -> Result<&VaultConfig, VaultManagerError> {
        self.config.remotes.retain(|r| r.name != remote.name);
        self.config.remotes.push(remote);
        self.save_config()?;
        Ok(&self.config)
    }

    fn resolve_remote(&self, name: Option<&str>) -> Result<VaultRemoteConfig, VaultManagerError> {
        if let Some(n) = name {
            self.config
                .remotes
                .iter()
                .find(|r| r.name == n)
                .cloned()
                .ok_or_else(|| VaultManagerError::Invalid(format!("Unknown vault remote '{}'.", n)))
        } else {
            self.config.remotes.first().cloned().ok_or_else(|| {
                VaultManagerError::Invalid("No remotes configured in Spec Vault.".to_string())
            })
        }
    }

    pub fn resolve_commit_id(&self, ref_or_id: &str) -> Result<Option<String>, VaultManagerError> {
        if ref_or_id.starts_with("b3:") && ref_or_id.len() == 67 {
            return Ok(Some(ref_or_id.to_string()));
        }
        if ref_or_id == "HEAD" {
            let b = self.active_branch()?;
            return Ok(self
                .store
                .get_ref(&branch_ref_name(&b))?
                .map(|r| r.commit_id));
        }
        if let Some(r) = self.store.get_ref(ref_or_id)? {
            return Ok(Some(r.commit_id));
        }
        if let Some(r) = self.store.get_ref(&branch_ref_name(ref_or_id))? {
            return Ok(Some(r.commit_id));
        }
        if let Some(r) = self.store.get_ref(&tag_ref_name(ref_or_id))? {
            return Ok(Some(r.commit_id));
        }
        Ok(None)
    }

    pub fn resolve_commit(
        &self,
        ref_or_id: &str,
    ) -> Result<Option<VaultCommitRecord>, VaultManagerError> {
        let Some(cid) = self.resolve_commit_id(ref_or_id)? else {
            return Ok(None);
        };
        Ok(self.store.get_commit(&cid)?)
    }

    pub fn create_branch(
        &mut self,
        branch: &str,
        from_ref: &str,
    ) -> Result<VaultRefRecord, VaultManagerError> {
        let cid = self.resolve_commit_id(from_ref)?.ok_or_else(|| {
            VaultManagerError::Invalid(format!("Source ref '{}' has no commit.", from_ref))
        })?;
        let rname = branch_ref_name(branch);
        let cas = self
            .store
            .update_ref_cas(&rname, VaultRefKind::Branch, &cid, None)?;
        if !cas.ok {
            return Err(VaultManagerError::Invalid(format!(
                "Branch '{}' already exists at {}.",
                branch,
                cas.previous_commit_id.unwrap_or_default()
            )));
        }
        Ok(self.store.get_ref(&rname)?.unwrap())
    }

    pub fn create_tag(
        &mut self,
        tag: &str,
        target_ref: &str,
    ) -> Result<VaultRefRecord, VaultManagerError> {
        let cid = self.resolve_commit_id(target_ref)?.ok_or_else(|| {
            VaultManagerError::Invalid(format!("Target ref '{}' has no commit.", target_ref))
        })?;
        let rname = tag_ref_name(tag);
        let cas = self
            .store
            .update_ref_cas(&rname, VaultRefKind::Tag, &cid, None)?;
        if !cas.ok {
            return Err(VaultManagerError::Invalid(format!(
                "Tag '{}' already exists at {}.",
                tag,
                cas.previous_commit_id.unwrap_or_default()
            )));
        }
        Ok(self.store.get_ref(&rname)?.unwrap())
    }

    pub fn commit_workspace(
        &mut self,
        input: CommitWorkspaceInput,
    ) -> Result<CommitWorkspaceOutput, VaultManagerError> {
        let branch = match input.branch {
            Some(b) => b,
            None => self.active_branch()?,
        };
        let ref_name = branch_ref_name(&branch);
        let parent_id = self.store.get_ref(&ref_name)?.map(|r| r.commit_id);
        let parent_commit = match &parent_id {
            Some(pid) => self.store.get_commit(pid)?,
            None => None,
        };

        let scan_out = scan_workspace(
            &self.workspace_dir,
            &WorkspaceScanOptions {
                cache_path: Some(self.vault_dir.join("scan-cache.json")),
                use_vault_ignore: true,
                include_bytes: true,
                ..Default::default()
            },
        )?;
        let files = scan_out.manifest.files;
        for entry in &files {
            if let Some(bytes) = scan_out.file_bytes.get(&entry.path) {
                self.store.put_blob(bytes, Some(&entry.digest))?;
            }
        }

        let mut ir_digest: Option<String> = None;
        if let Some(ir_path) = &input.ir_json_path {
            let ir_bytes = fs::read(ir_path)?;
            let next_ir: AuthoringSpecIr = serde_json::from_slice(&ir_bytes)?;
            let digest = self.store.put_blob(&ir_bytes, None)?;
            if input.reject_breaking {
                if let Some(prev) = &parent_commit {
                    if let Some(prev_ir) = self.store.load_ir_from_commit(prev)? {
                        let ir_diff = diff_authoring_spec_ir(Some(&prev_ir), Some(&next_ir));
                        if ir_diff.breaking_count > 0 {
                            let details: Vec<String> = ir_diff
                                .changes
                                .iter()
                                .filter(|c| c.severity == "breaking")
                                .map(|c| format!("[{}] {}: {}", c.code, c.target, c.detail))
                                .collect();
                            return Err(VaultManagerError::BreakingIr(details.join("; ")));
                        }
                    }
                }
            }
            ir_digest = Some(digest);
        }

        let tree_digest = compute_vault_tree_digest(&files);

        let parents: Vec<String> = parent_id.iter().cloned().collect();
        let created_at = input
            .created_at
            .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let provenance = VaultProvenance {
            author: input
                .author
                .or_else(|| std::env::var("USER").ok())
                .unwrap_or_else(|| "spec-vault-rs".to_string()),
            source: input.source,
            run_id: input.run_id,
            model: input.model,
            langfuse_trace_id: input.langfuse_trace_id,
            langfuse_trace_url: None,
            tsp_entrypoint: None,
            ir_hash: ir_digest.clone(),
            notes: None,
        };

        let commit_id = compute_vault_commit_id(
            SPEC_VAULT_COMMIT_FORMAT,
            &branch,
            &parents,
            &input.message,
            &created_at,
            &tree_digest,
            ir_digest.as_deref(),
            &provenance,
            &input.tags,
        );

        let commit = VaultCommitRecord {
            format: SPEC_VAULT_COMMIT_FORMAT.to_string(),
            commit_id: commit_id.clone(),
            branch: branch.clone(),
            parents,
            message: input.message,
            created_at,
            tree_digest,
            ir_digest,
            files,
            provenance,
            tags: input.tags.clone(),
        };

        self.store.put_commit(&commit)?;
        let cas = self.store.update_ref_cas(
            &ref_name,
            VaultRefKind::Branch,
            &commit_id,
            parent_id.as_deref(),
        )?;
        if !cas.ok {
            return Err(VaultManagerError::Invalid(format!(
                "CAS mismatch updating '{}'.",
                branch
            )));
        }
        self.store.set_meta("activeBranch", &branch)?;

        for tag in &input.tags {
            let tname = tag_ref_name(tag);
            let existing = self.store.get_ref(&tname)?.map(|r| r.commit_id);
            let _ = self.store.update_ref_cas(
                &tname,
                VaultRefKind::Tag,
                &commit_id,
                existing.as_deref(),
            )?;
        }

        let mut remote_outcomes = Vec::new();
        if !input.skip_remote_sync {
            let remotes = self.config.remotes.clone();
            for remote in remotes {
                if remote.sync_mode == VaultRemoteSyncMode::Manual {
                    continue;
                }
                match self.push(Some(&remote.name), Some(&branch)) {
                    Ok(outcome) => {
                        if remote.sync_mode == VaultRemoteSyncMode::Mirror
                            && outcome.status == "conflict"
                        {
                            return Err(VaultManagerError::Invalid(format!(
                                "Mirror remote '{}' conflict on '{}'",
                                remote.name, branch
                            )));
                        }
                        remote_outcomes.push(outcome);
                    }
                    Err(VaultManagerError::RemoteUnavailable(msg))
                        if remote.sync_mode == VaultRemoteSyncMode::PushOnCommit =>
                    {
                        remote_outcomes.push(VaultRemoteSyncOutcome {
                            remote: remote.name,
                            action: "push".to_string(),
                            status: "deferred-offline".to_string(),
                            local_commit_id: Some(commit.commit_id.clone()),
                            remote_commit_id: None,
                            uploaded_blobs: 0,
                            downloaded_blobs: 0,
                            uploaded_commits: 0,
                            downloaded_commits: 0,
                            detail: Some(msg),
                        });
                    }
                    Err(e) => return Err(e),
                }
            }
        }

        Ok(CommitWorkspaceOutput {
            commit,
            remote_outcomes,
        })
    }

    pub fn status(&self, branch: Option<&str>) -> Result<VaultStatusReport, VaultManagerError> {
        let branch_name = match branch {
            Some(b) => b.to_string(),
            None => self.active_branch()?,
        };
        let head_ref = self.store.get_ref(&branch_ref_name(&branch_name))?;
        let head_commit = match &head_ref {
            Some(r) => self.store.get_commit(&r.commit_id)?,
            None => None,
        };
        let tracked: BTreeMap<String, String> = head_commit
            .as_ref()
            .map(|c| {
                c.files
                    .iter()
                    .map(|f| (f.path.clone(), f.digest.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let scan_out = scan_workspace(
            &self.workspace_dir,
            &WorkspaceScanOptions {
                cache_path: Some(self.vault_dir.join("scan-cache.json")),
                use_vault_ignore: true,
                include_bytes: false,
                ..Default::default()
            },
        )?;
        let current = scan_out.manifest.files;
        let current_set: BTreeSet<String> = current.iter().map(|f| f.path.clone()).collect();

        let mut added = Vec::new();
        let mut modified = Vec::new();
        let mut removed = Vec::new();

        for file in &current {
            match tracked.get(&file.path) {
                None => added.push(file.path.clone()),
                Some(prev) if prev != &file.digest => modified.push(file.path.clone()),
                _ => {}
            }
        }
        for rel in tracked.keys() {
            if !current_set.contains(rel) {
                removed.push(rel.clone());
            }
        }

        Ok(VaultStatusReport {
            branch: branch_name,
            head_commit_id: head_ref.map(|r| r.commit_id),
            workspace_dirty: !added.is_empty() || !modified.is_empty() || !removed.is_empty(),
            added,
            modified,
            removed,
            tracked_files: tracked.len(),
            workspace_files: current.len(),
        })
    }

    pub fn log(
        &self,
        branch: Option<&str>,
        limit: usize,
    ) -> Result<Vec<VaultCommitRecord>, VaultManagerError> {
        Ok(self.store.list_commits(branch, limit)?)
    }

    pub fn diff_refs(
        &self,
        base_ref: &str,
        target_ref: &str,
    ) -> Result<VaultCommitDiffReport, VaultManagerError> {
        let base_commit = self.resolve_commit(base_ref)?;
        let target_commit = self.resolve_commit(target_ref)?.ok_or_else(|| {
            VaultManagerError::Invalid(format!("Target ref '{}' not found.", target_ref))
        })?;
        let base_ir = match &base_commit {
            Some(c) => self.store.load_ir_from_commit(c)?,
            None => None,
        };
        let target_ir = self.store.load_ir_from_commit(&target_commit)?;
        Ok(diff_vault_commits(
            base_ref,
            target_ref,
            base_commit.as_ref(),
            &target_commit,
            base_ir.as_ref(),
            target_ir.as_ref(),
        ))
    }

    pub fn restore_snapshot(
        &self,
        ref_or_id: &str,
        file_path: Option<&str>,
        section_id: Option<&str>,
        clean_extra_files: bool,
    ) -> Result<RestoreSnapshotOutput, VaultManagerError> {
        let commit = self.resolve_commit(ref_or_id)?.ok_or_else(|| {
            VaultManagerError::Invalid(format!("Snapshot '{}' not found.", ref_or_id))
        })?;

        let resolve_safe_dest = |rel: &str| -> Result<PathBuf, VaultManagerError> {
            validate_safe_rel_path(rel).map_err(VaultManagerError::Invalid)?;
            let dest = self.workspace_dir.join(rel);
            if !dest.starts_with(&self.workspace_dir) {
                return Err(VaultManagerError::Invalid(format!(
                    "UNSAFE_FILE_PATH: '{}' escapes workspace root",
                    rel
                )));
            }
            Ok(dest)
        };

        if let (Some(fp), Some(sec_id)) = (file_path, section_id) {
            let dest = resolve_safe_dest(fp)?;
            let fentry = commit.files.iter().find(|f| f.path == fp).ok_or_else(|| {
                VaultManagerError::Invalid(format!("File '{}' missing in snapshot.", fp))
            })?;
            let blob = self.store.get_blob(&fentry.digest)?.ok_or_else(|| {
                VaultManagerError::Invalid(format!("Blob '{}' missing.", fentry.digest))
            })?;
            let hist_text = String::from_utf8_lossy(&blob).replace("\r\n", "\n");
            let hist_spans = parse_markdown_sections_with_spans(&hist_text);
            let hist_span = hist_spans.iter().find(|s| s.id == sec_id).ok_or_else(|| {
                VaultManagerError::Invalid(format!("Section '{}' not found.", sec_id))
            })?;
            let hist_lines: Vec<&str> = hist_text.split('\n').collect();
            let historical_section_text =
                hist_lines[(hist_span.start_line - 1)..hist_span.end_line].join("\n");

            if !dest.is_file() {
                if let Some(p) = dest.parent() {
                    fs::create_dir_all(p)?;
                }
                fs::write(&dest, &hist_text)?;
            } else {
                let current_text = fs::read_to_string(&dest)?.replace("\r\n", "\n");
                let current_spans = parse_markdown_sections_with_spans(&current_text);
                let current_span = current_spans
                    .iter()
                    .find(|s| s.id == sec_id)
                    .or_else(|| current_spans.iter().find(|s| s.title == hist_span.title));
                let current_lines: Vec<&str> = current_text.split('\n').collect();
                let updated = if let Some(cs) = current_span {
                    let mut combined = Vec::new();
                    combined.extend_from_slice(&current_lines[..(cs.start_line - 1)]);
                    combined.push(&historical_section_text);
                    combined.extend_from_slice(&current_lines[cs.end_line..]);
                    combined.join("\n")
                } else {
                    format!(
                        "{}\n\n{}\n",
                        current_text.trim_end(),
                        historical_section_text
                    )
                };
                fs::write(&dest, updated)?;
            }

            return Ok(RestoreSnapshotOutput {
                commit_id: commit.commit_id,
                restored_paths: vec![fp.to_string()],
                restored_section_id: Some(sec_id.to_string()),
            });
        }

        let mut restored_paths = Vec::new();
        for f in &commit.files {
            if let Some(only) = file_path {
                if f.path != only {
                    continue;
                }
            }
            let dest = resolve_safe_dest(&f.path)?;
            let blob = self
                .store
                .get_blob(&f.digest)?
                .ok_or_else(|| VaultManagerError::Invalid(format!("Missing blob {}", f.digest)))?;
            if let Some(p) = dest.parent() {
                fs::create_dir_all(p)?;
            }
            fs::write(dest, blob)?;
            restored_paths.push(f.path.clone());
        }

        if clean_extra_files && file_path.is_none() {
            let expected: BTreeSet<&str> = commit.files.iter().map(|f| f.path.as_str()).collect();
            let scan_out = scan_workspace(
                &self.workspace_dir,
                &WorkspaceScanOptions {
                    no_cache: true,
                    use_vault_ignore: true,
                    ..Default::default()
                },
            )?;
            for existing in scan_out.manifest.files {
                if !expected.contains(existing.path.as_str()) {
                    if let Ok(safe_del) = resolve_safe_dest(&existing.path) {
                        let _ = fs::remove_file(safe_del);
                    }
                }
            }
        }

        Ok(RestoreSnapshotOutput {
            commit_id: commit.commit_id,
            restored_paths,
            restored_section_id: None,
        })
    }

    fn build_http_client(
        &self,
        remote: &VaultRemoteConfig,
    ) -> Result<(HttpClient, Option<String>), VaultManagerError> {
        let timeout = Duration::from_millis(remote.timeout_ms.unwrap_or(15_000));
        let client = HttpClient::builder()
            .timeout(timeout)
            .build()
            .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
        let token = remote
            .auth_env_var
            .as_deref()
            .and_then(|env_k| std::env::var(env_k).ok());
        Ok((client, token))
    }

    fn http_get_ref(
        &self,
        client: &HttpClient,
        endpoint: &str,
        token: Option<&str>,
        ref_name: &str,
    ) -> Result<Option<VaultRefRecord>, VaultManagerError> {
        let url = format!(
            "{}/v1/vault/refs/{}",
            endpoint.trim_end_matches('/'),
            encode_uri_component(ref_name)
        );
        let mut req = client
            .get(&url)
            .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL);
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        let resp = req
            .send()
            .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(VaultManagerError::Invalid(format!(
                "HTTP {} getting ref",
                resp.status()
            )));
        }
        Ok(Some(
            resp.json()
                .map_err(|e| VaultManagerError::Invalid(e.to_string()))?,
        ))
    }

    fn http_get_ancestors(
        &self,
        client: &HttpClient,
        endpoint: &str,
        token: Option<&str>,
        commit_id: &str,
    ) -> Result<Vec<String>, VaultManagerError> {
        let anc_url = format!(
            "{}/v1/vault/commits/{}/ancestors",
            endpoint.trim_end_matches('/'),
            encode_uri_component(commit_id)
        );
        let mut areq = client
            .get(&anc_url)
            .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL);
        if let Some(t) = token {
            areq = areq.bearer_auth(t);
        }
        let aresp = areq
            .send()
            .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
        if aresp.status().as_u16() == 404 {
            return Ok(Vec::new());
        }
        if !aresp.status().is_success() {
            let status = aresp.status();
            let detail = aresp.text().unwrap_or_default();
            return Err(VaultManagerError::Invalid(format!(
                "HTTP {} getting ancestors for {}: {}",
                status,
                commit_id,
                detail.chars().take(256).collect::<String>()
            )));
        }
        let anc_val: Value = aresp
            .json()
            .map_err(|e| VaultManagerError::Invalid(e.to_string()))?;
        let arr = anc_val
            .get("ancestors")
            .and_then(|v| v.as_array())
            .ok_or_else(|| {
                VaultManagerError::Invalid(format!(
                    "Malformed ancestors response for {}",
                    commit_id
                ))
            })?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item.as_str().ok_or_else(|| {
                VaultManagerError::Invalid(format!("Non-string ancestor entry for {}", commit_id))
            })?;
            out.push(s.to_string());
        }
        Ok(out)
    }

    fn topo_order_commits(missing: BTreeMap<String, VaultCommitRecord>) -> Vec<VaultCommitRecord> {
        fn visit(
            cid: &str,
            missing: &BTreeMap<String, VaultCommitRecord>,
            emitted: &mut BTreeSet<String>,
            visiting: &mut BTreeSet<String>,
            out: &mut Vec<VaultCommitRecord>,
        ) {
            if emitted.contains(cid) || visiting.contains(cid) {
                return;
            }
            let Some(rec) = missing.get(cid) else {
                return;
            };
            visiting.insert(cid.to_string());
            for parent in &rec.parents {
                if missing.contains_key(parent) {
                    visit(parent, missing, emitted, visiting, out);
                }
            }
            visiting.remove(cid);
            emitted.insert(cid.to_string());
            out.push(rec.clone());
        }

        let mut emitted = BTreeSet::new();
        let mut visiting = BTreeSet::new();
        let mut out = Vec::with_capacity(missing.len());
        let keys: Vec<String> = missing.keys().cloned().collect();
        for cid in keys {
            visit(&cid, &missing, &mut emitted, &mut visiting, &mut out);
        }
        out
    }

    pub fn push(
        &mut self,
        remote_name: Option<&str>,
        branch: Option<&str>,
    ) -> Result<VaultRemoteSyncOutcome, VaultManagerError> {
        let remote = self.resolve_remote(remote_name)?;
        let branch_name = match branch {
            Some(b) => b.to_string(),
            None => self.active_branch()?,
        };
        let ref_name = branch_ref_name(&branch_name);
        let local_ref = self.store.get_ref(&ref_name)?.ok_or_else(|| {
            VaultManagerError::Invalid(format!("Branch '{}' has no commits.", branch_name))
        })?;
        let local_tip = local_ref.commit_id;

        if remote.kind == VaultRemoteKind::LocalDir {
            let mut rstore = LocalSqliteVaultStore::open(Path::new(&remote.endpoint))?;
            let remote_tip = rstore.get_ref(&ref_name)?.map(|r| r.commit_id);
            if remote_tip.as_deref() == Some(&local_tip) {
                return Ok(VaultRemoteSyncOutcome {
                    remote: remote.name,
                    action: "push".to_string(),
                    status: "up-to-date".to_string(),
                    local_commit_id: Some(local_tip),
                    remote_commit_id: remote_tip,
                    uploaded_blobs: 0,
                    downloaded_blobs: 0,
                    uploaded_commits: 0,
                    downloaded_commits: 0,
                    detail: None,
                });
            }
            let ancestors = self.store.get_ancestors(&local_tip)?;
            if let Some(rtip) = &remote_tip {
                if !ancestors.contains(rtip) {
                    return Ok(VaultRemoteSyncOutcome {
                        remote: remote.name,
                        action: "push".to_string(),
                        status: "conflict".to_string(),
                        local_commit_id: Some(local_tip),
                        remote_commit_id: Some(rtip.clone()),
                        uploaded_blobs: 0,
                        downloaded_blobs: 0,
                        uploaded_commits: 0,
                        downloaded_commits: 0,
                        detail: Some(format!("CONFLICT_DIVERGED_REF: remote at {}", rtip)),
                    });
                }
            }
            let mut remote_known: BTreeSet<String> = match &remote_tip {
                Some(rtip) => rstore.get_ancestors(rtip)?.into_iter().collect(),
                None => BTreeSet::new(),
            };
            let mut missing_map: BTreeMap<String, VaultCommitRecord> = BTreeMap::new();
            for cid in ancestors {
                if remote_known.contains(&cid) {
                    continue;
                }
                if rstore.get_commit(&cid)?.is_some() {
                    remote_known.insert(cid);
                    continue;
                }
                if let Some(c) = self.store.get_commit(&cid)? {
                    missing_map.insert(cid, c);
                }
            }
            let to_push = Self::topo_order_commits(missing_map);
            let mut uploaded_blobs = 0usize;
            for c in &to_push {
                for f in &c.files {
                    if !rstore.has_blob(&f.digest)? {
                        let bytes = self.store.get_blob(&f.digest)?.ok_or_else(|| {
                            VaultManagerError::Invalid(format!(
                                "Missing local blob {} during local-dir push",
                                f.digest
                            ))
                        })?;
                        rstore.put_blob(&bytes, Some(&f.digest))?;
                        uploaded_blobs += 1;
                    }
                }
                if let Some(ir) = &c.ir_digest {
                    if !rstore.has_blob(ir)? {
                        let bytes = self.store.get_blob(ir)?.ok_or_else(|| {
                            VaultManagerError::Invalid(format!(
                                "Missing local IR blob {} during local-dir push",
                                ir
                            ))
                        })?;
                        rstore.put_blob(&bytes, Some(ir))?;
                        uploaded_blobs += 1;
                    }
                }
                rstore.put_commit(c)?;
            }
            let cas = rstore.update_ref_cas(
                &ref_name,
                VaultRefKind::Branch,
                &local_tip,
                remote_tip.as_deref(),
            )?;
            if !cas.ok {
                return Ok(VaultRemoteSyncOutcome {
                    remote: remote.name,
                    action: "push".to_string(),
                    status: "conflict".to_string(),
                    local_commit_id: Some(local_tip),
                    remote_commit_id: cas.previous_commit_id,
                    uploaded_blobs,
                    downloaded_blobs: 0,
                    uploaded_commits: to_push.len(),
                    downloaded_commits: 0,
                    detail: Some("CONFLICT_DIVERGED_REF: CAS rejected update".to_string()),
                });
            }
            return Ok(VaultRemoteSyncOutcome {
                remote: remote.name,
                action: "push".to_string(),
                status: "synced".to_string(),
                local_commit_id: Some(local_tip.clone()),
                remote_commit_id: Some(local_tip),
                uploaded_blobs,
                downloaded_blobs: 0,
                uploaded_commits: to_push.len(),
                downloaded_commits: 0,
                detail: None,
            });
        }

        // HTTP remote (`spec-vault-sync/v1`)
        let endpoint = remote.endpoint.trim_end_matches('/').to_string();
        let (client, token) = self.build_http_client(&remote)?;
        let remote_ref = self.http_get_ref(&client, &endpoint, token.as_deref(), &ref_name)?;
        let remote_tip = remote_ref.map(|r| r.commit_id);

        if remote_tip.as_deref() == Some(&local_tip) {
            return Ok(VaultRemoteSyncOutcome {
                remote: remote.name,
                action: "push".to_string(),
                status: "up-to-date".to_string(),
                local_commit_id: Some(local_tip),
                remote_commit_id: remote_tip,
                uploaded_blobs: 0,
                downloaded_blobs: 0,
                uploaded_commits: 0,
                downloaded_commits: 0,
                detail: None,
            });
        }

        let ancestors = self.store.get_ancestors(&local_tip)?;
        if let Some(rtip) = &remote_tip {
            if !ancestors.contains(rtip) {
                return Ok(VaultRemoteSyncOutcome {
                    remote: remote.name,
                    action: "push".to_string(),
                    status: "conflict".to_string(),
                    local_commit_id: Some(local_tip),
                    remote_commit_id: Some(rtip.clone()),
                    uploaded_blobs: 0,
                    downloaded_blobs: 0,
                    uploaded_commits: 0,
                    downloaded_commits: 0,
                    detail: Some(format!("CONFLICT_DIVERGED_REF: remote at {}", rtip)),
                });
            }
        }

        let mut remote_known: BTreeSet<String> = match &remote_tip {
            Some(rtip) => self
                .http_get_ancestors(&client, &endpoint, token.as_deref(), rtip)?
                .into_iter()
                .collect(),
            None => BTreeSet::new(),
        };
        let mut missing_map: BTreeMap<String, VaultCommitRecord> = BTreeMap::new();
        for cid in &ancestors {
            if remote_known.contains(cid) {
                continue;
            }
            let commit_url = format!(
                "{}/v1/vault/commits/{}",
                endpoint,
                encode_uri_component(cid)
            );
            let mut req = client
                .get(&commit_url)
                .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL);
            if let Some(t) = &token {
                req = req.bearer_auth(t);
            }
            let resp = req
                .send()
                .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
            if resp.status().as_u16() == 404 {
                if let Some(c) = self.store.get_commit(cid)? {
                    missing_map.insert(cid.clone(), c);
                }
            } else if resp.status().is_success() {
                remote_known.insert(cid.clone());
            } else {
                let status = resp.status();
                let detail = resp.text().unwrap_or_default();
                return Err(VaultManagerError::Invalid(format!(
                    "HTTP {} checking remote commit {}: {}",
                    status,
                    cid,
                    detail.chars().take(256).collect::<String>()
                )));
            }
        }
        let commits_to_push = Self::topo_order_commits(missing_map);

        let mut digests = BTreeSet::new();
        for c in &commits_to_push {
            for f in &c.files {
                digests.insert(f.digest.clone());
            }
            if let Some(ir) = &c.ir_digest {
                digests.insert(ir.clone());
            }
        }
        let digest_vec: Vec<String> = digests.into_iter().collect();
        let mut uploaded_blobs = 0usize;
        if !digest_vec.is_empty() {
            let missing_url = format!("{}/v1/vault/objects/missing", endpoint);
            let mut req = client
                .post(&missing_url)
                .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL)
                .json(&json!({ "digests": digest_vec }));
            if let Some(t) = &token {
                req = req.bearer_auth(t);
            }
            let resp = req
                .send()
                .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
            if !resp.status().is_success() {
                let status = resp.status();
                let detail = resp.text().unwrap_or_default();
                return Err(VaultManagerError::Invalid(format!(
                    "HTTP {} negotiating missing blobs: {}",
                    status,
                    detail.chars().take(256).collect::<String>()
                )));
            }
            let missing_body: Value = resp
                .json()
                .map_err(|e| VaultManagerError::Invalid(e.to_string()))?;
            let arr = missing_body
                .get("missing")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    VaultManagerError::Invalid(
                        "Malformed missing blobs response from remote".to_string(),
                    )
                })?;
            for item in arr {
                let d = item.as_str().ok_or_else(|| {
                    VaultManagerError::Invalid(
                        "Non-string digest in missing blobs response".to_string(),
                    )
                })?;
                let bytes = self.store.get_blob(d)?.ok_or_else(|| {
                    VaultManagerError::Invalid(format!("Missing local blob {}", d))
                })?;
                let put_url = format!("{}/v1/vault/objects/{}", endpoint, encode_uri_component(d));
                let mut preq = client
                    .put(&put_url)
                    .header("content-type", "application/octet-stream")
                    .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL)
                    .body(bytes);
                if let Some(t) = &token {
                    preq = preq.bearer_auth(t);
                }
                let presp = preq
                    .send()
                    .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
                if !presp.status().is_success() {
                    return Err(VaultManagerError::Invalid(format!(
                        "HTTP {} putting blob {}",
                        presp.status(),
                        d
                    )));
                }
                uploaded_blobs += 1;
            }
        }

        for c in &commits_to_push {
            let commits_url = format!("{}/v1/vault/commits", endpoint);
            let mut req = client
                .post(&commits_url)
                .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL)
                .json(c);
            if let Some(t) = &token {
                req = req.bearer_auth(t);
            }
            let resp = req
                .send()
                .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
            if !resp.status().is_success() {
                return Err(VaultManagerError::Invalid(format!(
                    "HTTP {} putting commit",
                    resp.status()
                )));
            }
        }

        let cas_url = format!(
            "{}/v1/vault/refs/{}",
            endpoint,
            encode_uri_component(&ref_name)
        );
        let mut creq = client
            .post(&cas_url)
            .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL)
            .json(&json!({
                "kind": "branch",
                "commitId": local_tip,
                "expectedCommitId": remote_tip,
            }));
        if let Some(t) = &token {
            creq = creq.bearer_auth(t);
        }
        let cresp = creq
            .send()
            .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
        let status = cresp.status();
        let status_code = status.as_u16();
        if status_code == 409 {
            let cas_val: Value = cresp
                .json()
                .map_err(|e| VaultManagerError::Invalid(e.to_string()))?;
            return Ok(VaultRemoteSyncOutcome {
                remote: remote.name,
                action: "push".to_string(),
                status: "conflict".to_string(),
                local_commit_id: Some(local_tip),
                remote_commit_id: cas_val
                    .get("previousCommitId")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                uploaded_blobs,
                downloaded_blobs: 0,
                uploaded_commits: commits_to_push.len(),
                downloaded_commits: 0,
                detail: Some("CONFLICT_DIVERGED_REF: HTTP 409 CAS mismatch".to_string()),
            });
        }
        if !status.is_success() {
            let detail = cresp.text().unwrap_or_default();
            return Err(VaultManagerError::Invalid(format!(
                "HTTP {} updating ref {}: {}",
                status,
                ref_name,
                detail.chars().take(256).collect::<String>()
            )));
        }
        let cas_val: Value = cresp
            .json()
            .map_err(|e| VaultManagerError::Invalid(e.to_string()))?;
        let cas_ok = cas_val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        if !cas_ok {
            return Err(VaultManagerError::Invalid(format!(
                "Unexpected non-ok CAS response with HTTP {} for ref {}",
                status_code, ref_name
            )));
        }

        let tname = remote_tracking_ref_name(&remote.name, &branch_name);
        let prev_track = self.store.get_ref(&tname)?.map(|r| r.commit_id);
        let _ = self.store.update_ref_cas(
            &tname,
            VaultRefKind::RemoteTracking,
            &local_tip,
            prev_track.as_deref(),
        )?;

        Ok(VaultRemoteSyncOutcome {
            remote: remote.name,
            action: "push".to_string(),
            status: "synced".to_string(),
            local_commit_id: Some(local_tip.clone()),
            remote_commit_id: Some(local_tip),
            uploaded_blobs,
            downloaded_blobs: 0,
            uploaded_commits: commits_to_push.len(),
            downloaded_commits: 0,
            detail: None,
        })
    }

    pub fn fetch(
        &mut self,
        remote_name: Option<&str>,
        branch: Option<&str>,
    ) -> Result<VaultRemoteSyncOutcome, VaultManagerError> {
        let remote = self.resolve_remote(remote_name)?;
        let branch_name = match branch {
            Some(b) => b.to_string(),
            None => self.active_branch()?,
        };
        let ref_name = branch_ref_name(&branch_name);
        let local_tip = self.store.get_ref(&ref_name)?.map(|r| r.commit_id);

        if remote.kind == VaultRemoteKind::LocalDir {
            let rstore = LocalSqliteVaultStore::open(Path::new(&remote.endpoint))?;
            let Some(rref) = rstore.get_ref(&ref_name)? else {
                return Ok(VaultRemoteSyncOutcome {
                    remote: remote.name,
                    action: "fetch".to_string(),
                    status: "up-to-date".to_string(),
                    local_commit_id: local_tip,
                    remote_commit_id: None,
                    uploaded_blobs: 0,
                    downloaded_blobs: 0,
                    uploaded_commits: 0,
                    downloaded_commits: 0,
                    detail: None,
                });
            };
            let ancestors = rstore.get_ancestors(&rref.commit_id)?;
            let mut missing_commits = Vec::new();
            for cid in ancestors {
                if self.store.get_commit(&cid)?.is_none() {
                    if let Some(c) = rstore.get_commit(&cid)? {
                        missing_commits.push(c);
                    }
                }
            }
            missing_commits.reverse();
            let mut downloaded_blobs = 0usize;
            for c in &missing_commits {
                for f in &c.files {
                    if !self.store.has_blob(&f.digest)? {
                        let bytes = rstore.get_blob(&f.digest)?.ok_or_else(|| {
                            VaultManagerError::Invalid(format!(
                                "Missing remote blob {} during local-dir fetch",
                                f.digest
                            ))
                        })?;
                        self.store.put_blob(&bytes, Some(&f.digest))?;
                        downloaded_blobs += 1;
                    }
                }
                if let Some(ir) = &c.ir_digest {
                    if !self.store.has_blob(ir)? {
                        let bytes = rstore.get_blob(ir)?.ok_or_else(|| {
                            VaultManagerError::Invalid(format!(
                                "Missing remote IR blob {} during local-dir fetch",
                                ir
                            ))
                        })?;
                        self.store.put_blob(&bytes, Some(ir))?;
                        downloaded_blobs += 1;
                    }
                }
                self.store.put_commit(c)?;
            }
            let tname = remote_tracking_ref_name(&remote.name, &branch_name);
            let prev_track = self.store.get_ref(&tname)?.map(|r| r.commit_id);
            let _ = self.store.update_ref_cas(
                &tname,
                VaultRefKind::RemoteTracking,
                &rref.commit_id,
                prev_track.as_deref(),
            )?;
            return Ok(VaultRemoteSyncOutcome {
                remote: remote.name,
                action: "fetch".to_string(),
                status: if missing_commits.is_empty() {
                    "up-to-date"
                } else {
                    "synced"
                }
                .to_string(),
                local_commit_id: local_tip,
                remote_commit_id: Some(rref.commit_id),
                uploaded_blobs: 0,
                downloaded_blobs,
                uploaded_commits: 0,
                downloaded_commits: missing_commits.len(),
                detail: None,
            });
        }

        let endpoint = remote.endpoint.trim_end_matches('/').to_string();
        let (client, token) = self.build_http_client(&remote)?;
        let Some(rref) = self.http_get_ref(&client, &endpoint, token.as_deref(), &ref_name)? else {
            return Ok(VaultRemoteSyncOutcome {
                remote: remote.name,
                action: "fetch".to_string(),
                status: "up-to-date".to_string(),
                local_commit_id: local_tip,
                remote_commit_id: None,
                uploaded_blobs: 0,
                downloaded_blobs: 0,
                uploaded_commits: 0,
                downloaded_commits: 0,
                detail: None,
            });
        };

        let ancestors =
            self.http_get_ancestors(&client, &endpoint, token.as_deref(), &rref.commit_id)?;
        if ancestors.is_empty() {
            return Err(VaultManagerError::Invalid(format!(
                "Remote returned empty ancestor chain for ref tip {}",
                rref.commit_id
            )));
        }

        let mut missing_map: BTreeMap<String, VaultCommitRecord> = BTreeMap::new();
        for cid in &ancestors {
            if self.store.get_commit(cid)?.is_some() {
                continue;
            }
            let curl = format!(
                "{}/v1/vault/commits/{}",
                endpoint,
                encode_uri_component(cid)
            );
            let mut creq = client
                .get(&curl)
                .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL);
            if let Some(t) = &token {
                creq = creq.bearer_auth(t);
            }
            let cresp = creq
                .send()
                .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
            if !cresp.status().is_success() {
                let status = cresp.status();
                let detail = cresp.text().unwrap_or_default();
                return Err(VaultManagerError::Invalid(format!(
                    "HTTP {} fetching commit {}: {}",
                    status,
                    cid,
                    detail.chars().take(256).collect::<String>()
                )));
            }
            let c: VaultCommitRecord = cresp
                .json()
                .map_err(|e| VaultManagerError::Invalid(e.to_string()))?;
            missing_map.insert(cid.clone(), c);
        }
        let missing_commits = Self::topo_order_commits(missing_map);

        let mut downloaded_blobs = 0usize;
        for c in &missing_commits {
            let mut needed = BTreeSet::new();
            for f in &c.files {
                needed.insert(f.digest.clone());
            }
            if let Some(ir) = &c.ir_digest {
                needed.insert(ir.clone());
            }
            for d in needed {
                if self.store.has_blob(&d)? {
                    continue;
                }
                let burl = format!("{}/v1/vault/objects/{}", endpoint, encode_uri_component(&d));
                let mut breq = client
                    .get(&burl)
                    .header("x-spec-vault-protocol", SPEC_VAULT_SYNC_PROTOCOL);
                if let Some(t) = &token {
                    breq = breq.bearer_auth(t);
                }
                let bresp = breq
                    .send()
                    .map_err(|e| VaultManagerError::RemoteUnavailable(e.to_string()))?;
                if !bresp.status().is_success() {
                    let status = bresp.status();
                    let detail = bresp.text().unwrap_or_default();
                    return Err(VaultManagerError::Invalid(format!(
                        "HTTP {} fetching blob {}: {}",
                        status,
                        d,
                        detail.chars().take(256).collect::<String>()
                    )));
                }
                let bytes = bresp
                    .bytes()
                    .map_err(|e| VaultManagerError::Invalid(e.to_string()))?;
                self.store.put_blob(&bytes, Some(&d))?;
                downloaded_blobs += 1;
            }
            self.store.put_commit(c)?;
        }

        let tname = remote_tracking_ref_name(&remote.name, &branch_name);
        let prev_track = self.store.get_ref(&tname)?.map(|r| r.commit_id);
        let _ = self.store.update_ref_cas(
            &tname,
            VaultRefKind::RemoteTracking,
            &rref.commit_id,
            prev_track.as_deref(),
        )?;

        Ok(VaultRemoteSyncOutcome {
            remote: remote.name,
            action: "fetch".to_string(),
            status: if missing_commits.is_empty() {
                "up-to-date"
            } else {
                "synced"
            }
            .to_string(),
            local_commit_id: local_tip,
            remote_commit_id: Some(rref.commit_id),
            uploaded_blobs: 0,
            downloaded_blobs,
            uploaded_commits: 0,
            downloaded_commits: missing_commits.len(),
            detail: None,
        })
    }

    pub fn pull(
        &mut self,
        remote_name: Option<&str>,
        branch: Option<&str>,
        restore_files: bool,
    ) -> Result<VaultRemoteSyncOutcome, VaultManagerError> {
        let branch_name = match branch {
            Some(b) => b.to_string(),
            None => self.active_branch()?,
        };
        let mut outcome = self.fetch(remote_name, Some(&branch_name))?;
        let Some(remote_tip) = outcome.remote_commit_id.clone() else {
            outcome.action = "pull".to_string();
            return Ok(outcome);
        };
        let ref_name = branch_ref_name(&branch_name);
        let local_tip = self.store.get_ref(&ref_name)?.map(|r| r.commit_id);
        if local_tip.as_deref() == Some(remote_tip.as_str()) {
            outcome.action = "pull".to_string();
            outcome.status = "up-to-date".to_string();
            return Ok(outcome);
        }

        let remote_anc = self.store.get_ancestors(&remote_tip)?;
        if local_tip.is_none() || remote_anc.contains(local_tip.as_ref().unwrap()) {
            let cas = self.store.update_ref_cas(
                &ref_name,
                VaultRefKind::Branch,
                &remote_tip,
                local_tip.as_deref(),
            )?;
            if !cas.ok {
                outcome.action = "pull".to_string();
                outcome.status = "conflict".to_string();
                outcome.detail = Some("CONFLICT_DIVERGED_REF".to_string());
                return Ok(outcome);
            }
            if restore_files {
                let _ = self.restore_snapshot(&remote_tip, None, None, true)?;
            }
            outcome.action = "pull".to_string();
            outcome.status = "fast-forwarded".to_string();
            outcome.local_commit_id = Some(remote_tip.clone());
            outcome.remote_commit_id = Some(remote_tip);
            return Ok(outcome);
        }

        let local_anc = self.store.get_ancestors(local_tip.as_ref().unwrap())?;
        if local_anc.contains(&remote_tip) {
            outcome.action = "pull".to_string();
            outcome.status = "up-to-date".to_string();
            return Ok(outcome);
        }

        outcome.action = "pull".to_string();
        outcome.status = "conflict".to_string();
        outcome.detail = Some("CONFLICT_DIVERGED_REF".to_string());
        Ok(outcome)
    }

    pub fn sync(
        &mut self,
        remote_name: Option<&str>,
        branch: Option<&str>,
        restore_files: bool,
    ) -> Result<VaultRemoteSyncOutcome, VaultManagerError> {
        let branch_name = match branch {
            Some(b) => b.to_string(),
            None => self.active_branch()?,
        };
        let mut outcome = self.fetch(remote_name, Some(&branch_name))?;
        let local_tip = self
            .store
            .get_ref(&branch_ref_name(&branch_name))?
            .map(|r| r.commit_id);
        let remote_tip = outcome.remote_commit_id.clone();

        if local_tip == remote_tip {
            outcome.action = "sync".to_string();
            outcome.status = "up-to-date".to_string();
            return Ok(outcome);
        }
        if local_tip.is_none() && remote_tip.is_some() {
            let mut pulled = self.pull(remote_name, Some(&branch_name), restore_files)?;
            pulled.action = "sync".to_string();
            return Ok(pulled);
        }
        if local_tip.is_some() && remote_tip.is_none() {
            let mut pushed = self.push(remote_name, Some(&branch_name))?;
            pushed.action = "sync".to_string();
            return Ok(pushed);
        }

        let rtip = remote_tip.as_ref().unwrap();
        let ltip = local_tip.as_ref().unwrap();
        if self.store.get_ancestors(rtip)?.contains(ltip) {
            let mut pulled = self.pull(remote_name, Some(&branch_name), restore_files)?;
            pulled.action = "sync".to_string();
            return Ok(pulled);
        }
        if self.store.get_ancestors(ltip)?.contains(rtip) {
            let mut pushed = self.push(remote_name, Some(&branch_name))?;
            pushed.action = "sync".to_string();
            return Ok(pushed);
        }

        outcome.action = "sync".to_string();
        outcome.status = "conflict".to_string();
        outcome.detail = Some("CONFLICT_DIVERGED_REF".to_string());
        Ok(outcome)
    }
}
