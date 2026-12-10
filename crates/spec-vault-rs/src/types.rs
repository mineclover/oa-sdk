use serde::{Deserialize, Serialize};

pub const SPEC_VAULT_CONFIG_FORMAT: &str = "spec-vault-config/v1";
pub const SPEC_VAULT_COMMIT_FORMAT: &str = "spec-vault-commit/v1";
pub const SPEC_VAULT_SYNC_PROTOCOL: &str = "spec-vault-sync/v1";

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VaultRemoteSyncMode {
    #[default]
    Manual,
    PushOnCommit,
    Mirror,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VaultRemoteKind {
    Http,
    LocalDir,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultRemoteConfig {
    pub name: String,
    pub kind: VaultRemoteKind,
    pub endpoint: String,
    #[serde(default)]
    pub sync_mode: VaultRemoteSyncMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_env_var: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultConfig {
    pub format: String,
    pub vault_id: String,
    pub default_branch: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_root_hint: Option<String>,
    #[serde(default)]
    pub remotes: Vec<VaultRemoteConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSectionEntry {
    pub id: String,
    pub title: String,
    pub hash: String,
    pub level: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub byte_length: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VaultFileKind {
    Tsp,
    Markdown,
    Json,
    Contract,
    Artifact,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileEntry {
    pub path: String,
    pub kind: VaultFileKind,
    pub digest: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_seal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sections: Option<Vec<VaultSectionEntry>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VaultProvenanceSource {
    Cli,
    Sdk,
    DagRuntime,
    HitlDraft,
    Promotion,
    Sync,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultProvenance {
    pub author: String,
    pub source: VaultProvenanceSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub langfuse_trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub langfuse_trace_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tsp_entrypoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ir_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCommitRecord {
    pub format: String,
    pub commit_id: String,
    pub branch: String,
    pub parents: Vec<String>,
    pub message: String,
    pub created_at: String,
    pub tree_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ir_digest: Option<String>,
    pub files: Vec<VaultFileEntry>,
    pub provenance: VaultProvenance,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VaultRefKind {
    Branch,
    Tag,
    RemoteTracking,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultRefRecord {
    pub name: String,
    pub kind: VaultRefKind,
    pub commit_id: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCasRefResult {
    pub ok: bool,
    pub name: String,
    pub kind: VaultRefKind,
    pub previous_commit_id: Option<String>,
    pub commit_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultIntegrityIssue {
    pub code: String,
    pub target: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultIntegrityReport {
    pub ok: bool,
    pub checked_commits: usize,
    pub checked_blobs: usize,
    pub checked_refs: usize,
    pub issues: Vec<VaultIntegrityIssue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultGcReport {
    pub dry_run: bool,
    pub kept_commits: usize,
    pub kept_blobs: usize,
    pub pruned_blobs: usize,
    pub reclaimed_bytes: u64,
    pub pruned_digests: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatusReport {
    pub branch: String,
    pub head_commit_id: Option<String>,
    pub workspace_dirty: bool,
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
    pub tracked_files: usize,
    pub workspace_files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultRemoteSyncOutcome {
    pub remote: String,
    pub action: String,
    pub status: String,
    pub local_commit_id: Option<String>,
    pub remote_commit_id: Option<String>,
    pub uploaded_blobs: usize,
    pub downloaded_blobs: usize,
    pub uploaded_commits: usize,
    pub downloaded_commits: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSectionMatch {
    pub commit_id: String,
    pub branch: String,
    pub created_at: String,
    pub file_path: String,
    pub section: VaultSectionEntry,
}

// TypeSpec Authoring IR (`authoring-tsp-ir/v1`) subset for Rust semantic diff

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrRefTarget {
    pub kind: String,
    #[serde(default)]
    pub target_schemas: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrFieldSemanticMeta {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub ref_target: Option<IrRefTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrFieldNode {
    pub name: String,
    pub required: bool,
    pub value_type: String,
    #[serde(default)]
    pub enum_values: Vec<String>,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub semantic: Option<IrFieldSemanticMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrModelNode {
    pub name: String,
    #[serde(default)]
    pub fields: Vec<IrFieldNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrProseSlotNode {
    pub id: String,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrRecipeNode {
    pub id: String,
    pub graph_role: String,
    #[serde(default)]
    pub frontmatter_fields: Vec<IrFieldNode>,
    #[serde(default)]
    pub section_fields: Vec<IrFieldNode>,
    #[serde(default)]
    pub prose_slots: Vec<IrProseSlotNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoringSpecIr {
    pub format: String,
    pub ir_digest: String,
    #[serde(default)]
    pub models: Vec<IrModelNode>,
    #[serde(default)]
    pub recipes: Vec<IrRecipeNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultIrChangeItem {
    pub code: String,
    pub severity: String,
    pub target: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultIrDiffReport {
    pub base_ir_hash: Option<String>,
    pub next_ir_hash: Option<String>,
    pub has_changes: bool,
    pub breaking_count: usize,
    pub additive_count: usize,
    pub non_breaking_count: usize,
    pub recommended_bump: String,
    pub changes: Vec<VaultIrChangeItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSectionDiffItem {
    pub id: String,
    pub title: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileDiffItem {
    pub path: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_diffs: Option<Vec<VaultSectionDiffItem>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCommitDiffReport {
    pub base_ref: String,
    pub target_ref: String,
    pub base_commit_id: Option<String>,
    pub target_commit_id: String,
    pub file_diffs: Vec<VaultFileDiffItem>,
    pub ir_diff: Option<VaultIrDiffReport>,
}
