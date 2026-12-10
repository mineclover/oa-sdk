use crate::hash::{
    blake3_seal_bytes, compute_vault_commit_id, compute_vault_tree_digest, seal_markdown_document,
    validate_safe_rel_path,
};
use crate::types::{
    AuthoringSpecIr, VaultCasRefResult, VaultCommitRecord, VaultGcReport, VaultIntegrityIssue,
    VaultIntegrityReport, VaultRefKind, VaultRefRecord, VaultSectionEntry, VaultSectionMatch,
    SPEC_VAULT_COMMIT_FORMAT,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use thiserror::Error;
use uuid::Uuid;

const PACK_MAGIC_V1: &[u8; 8] = b"SVPK01\0\0";
const MAX_PACK_META_BYTES: usize = 64 * 1024 * 1024;
const MAX_PACK_BLOBS: usize = 1_000_000;
const MAX_PACK_DIGEST_BYTES: usize = 128;
const MAX_PACK_BLOB_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum VaultStoreError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Invalid BLAKE3 digest format: {0}")]
    InvalidDigest(String),
    #[error("CAS integrity mismatch: expected {expected}, got {actual}")]
    CasMismatch { expected: String, actual: String },
    #[error("Unsafe relative file path: {0}")]
    UnsafePath(String),
    #[error("Invalid packfile: {0}")]
    InvalidPack(String),
}

fn ref_kind_to_str(kind: &VaultRefKind) -> &'static str {
    match kind {
        VaultRefKind::Branch => "branch",
        VaultRefKind::Tag => "tag",
        VaultRefKind::RemoteTracking => "remote-tracking",
    }
}

fn str_to_ref_kind(s: &str) -> VaultRefKind {
    match s {
        "tag" => VaultRefKind::Tag,
        "remote-tracking" => VaultRefKind::RemoteTracking,
        _ => VaultRefKind::Branch,
    }
}

fn split_b3_digest(digest: &str) -> Result<(&str, &str), VaultStoreError> {
    let Some(hex_part) = digest.strip_prefix("b3:") else {
        return Err(VaultStoreError::InvalidDigest(digest.to_string()));
    };
    if hex_part.len() != 64
        || !hex_part
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(VaultStoreError::InvalidDigest(digest.to_string()));
    }
    Ok((hex_part, &hex_part[0..2]))
}

pub struct LocalSqliteVaultStore {
    pub vault_dir: PathBuf,
    pub objects_dir: PathBuf,
    pub db_path: PathBuf,
    conn: Connection,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPackManifestMeta {
    pub format: String,
    pub created_at: String,
    pub commits: Vec<VaultCommitRecord>,
    pub refs: Vec<VaultRefRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPackResult {
    pub pack_path: String,
    pub commits: usize,
    pub blobs: usize,
    pub compressed_bytes: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultUnpackResult {
    pub pack_path: String,
    pub imported_commits: usize,
    pub imported_blobs: usize,
    pub updated_refs: usize,
}

impl LocalSqliteVaultStore {
    pub fn open<P: AsRef<Path>>(vault_dir: P) -> Result<Self, VaultStoreError> {
        let vault_dir = fs::canonicalize(vault_dir.as_ref())
            .unwrap_or_else(|_| vault_dir.as_ref().to_path_buf());
        let objects_dir = vault_dir.join("objects").join("b3");
        let db_path = vault_dir.join("vault.sqlite");
        fs::create_dir_all(&objects_dir)?;

        let conn = Connection::open(&db_path)?;
        conn.execute_batch(
            r#"
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS meta (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS refs (
              name TEXT PRIMARY KEY,
              kind TEXT NOT NULL,
              commit_id TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS commits (
              commit_id TEXT PRIMARY KEY,
              branch TEXT NOT NULL,
              parents_json TEXT NOT NULL,
              message TEXT NOT NULL,
              created_at TEXT NOT NULL,
              tree_digest TEXT NOT NULL,
              ir_digest TEXT,
              record_json TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_commits_branch_time
              ON commits(branch, created_at DESC);

            CREATE TABLE IF NOT EXISTS commit_files (
              commit_id TEXT NOT NULL,
              file_path TEXT NOT NULL,
              kind TEXT NOT NULL,
              digest TEXT NOT NULL,
              size INTEGER NOT NULL,
              doc_seal TEXT,
              PRIMARY KEY (commit_id, file_path)
            );

            CREATE INDEX IF NOT EXISTS idx_commit_files_digest
              ON commit_files(digest);

            CREATE TABLE IF NOT EXISTS section_index (
              commit_id TEXT NOT NULL,
              file_path TEXT NOT NULL,
              section_id TEXT NOT NULL,
              section_title TEXT NOT NULL,
              section_hash TEXT NOT NULL,
              level INTEGER NOT NULL,
              start_line INTEGER NOT NULL,
              end_line INTEGER NOT NULL,
              byte_length INTEGER NOT NULL,
              PRIMARY KEY (commit_id, file_path, section_id)
            );

            CREATE INDEX IF NOT EXISTS idx_section_index_hash
              ON section_index(section_hash);
            "#,
        )?;

        Ok(Self {
            vault_dir,
            objects_dir,
            db_path,
            conn,
        })
    }

    fn blob_path(&self, digest: &str) -> Result<PathBuf, VaultStoreError> {
        let (hex_part, shard) = split_b3_digest(digest)?;
        Ok(self.objects_dir.join(shard).join(hex_part))
    }

    pub fn has_blob(&self, digest: &str) -> Result<bool, VaultStoreError> {
        Ok(self.blob_path(digest)?.is_file())
    }

    pub fn put_blob(
        &self,
        bytes: &[u8],
        expected_digest: Option<&str>,
    ) -> Result<String, VaultStoreError> {
        let computed = blake3_seal_bytes(bytes);
        if let Some(expected) = expected_digest {
            if expected != computed {
                return Err(VaultStoreError::CasMismatch {
                    expected: expected.to_string(),
                    actual: computed,
                });
            }
        }
        let target = self.blob_path(&computed)?;
        if target.is_file() {
            return Ok(computed);
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp_path = target.with_extension(format!("tmp-{}", Uuid::new_v4()));
        fs::write(&tmp_path, bytes)?;
        fs::rename(&tmp_path, &target)?;
        Ok(computed)
    }

    pub fn get_blob(&self, digest: &str) -> Result<Option<Vec<u8>>, VaultStoreError> {
        let target = self.blob_path(digest)?;
        if !target.is_file() {
            return Ok(None);
        }
        Ok(Some(fs::read(target)?))
    }

    pub fn stat_blob_size(&self, digest: &str) -> Result<Option<u64>, VaultStoreError> {
        let target = self.blob_path(digest)?;
        if !target.is_file() {
            return Ok(None);
        }
        Ok(Some(fs::metadata(target)?.len()))
    }

    pub fn delete_blob(&self, digest: &str) -> Result<bool, VaultStoreError> {
        let target = self.blob_path(digest)?;
        if !target.is_file() {
            return Ok(false);
        }
        fs::remove_file(target)?;
        Ok(true)
    }

    pub fn list_blob_digests(&self) -> Result<Vec<String>, VaultStoreError> {
        if !self.objects_dir.is_dir() {
            return Ok(Vec::new());
        }
        let mut digests = Vec::new();
        for shard_entry in fs::read_dir(&self.objects_dir)? {
            let shard_entry = shard_entry?;
            if !shard_entry.file_type()?.is_dir() {
                continue;
            }
            let shard_name = shard_entry.file_name();
            let shard_str = shard_name.to_string_lossy();
            if shard_str.len() != 2
                || !shard_str
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                continue;
            }
            for file_entry in fs::read_dir(shard_entry.path())? {
                let file_entry = file_entry?;
                if !file_entry.file_type()?.is_file() {
                    continue;
                }
                let fname = file_entry.file_name();
                let fstr = fname.to_string_lossy();
                if fstr.len() == 64 && fstr.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                {
                    digests.push(format!("b3:{}", fstr));
                }
            }
        }
        digests.sort();
        Ok(digests)
    }

    pub fn put_commit(&mut self, commit: &VaultCommitRecord) -> Result<(), VaultStoreError> {
        if commit.format != SPEC_VAULT_COMMIT_FORMAT {
            return Err(VaultStoreError::InvalidPack(format!(
                "Invalid commit format '{}' (expected '{}')",
                commit.format, SPEC_VAULT_COMMIT_FORMAT
            )));
        }
        if commit.branch.trim().is_empty() || commit.message.trim().is_empty() {
            return Err(VaultStoreError::InvalidPack(
                "Commit branch and message must be non-empty".to_string(),
            ));
        }
        split_b3_digest(&commit.commit_id)?;
        split_b3_digest(&commit.tree_digest)?;
        for parent in &commit.parents {
            split_b3_digest(parent)?;
        }
        if let Some(ir) = &commit.ir_digest {
            split_b3_digest(ir)?;
        }
        for f in &commit.files {
            validate_safe_rel_path(&f.path).map_err(VaultStoreError::UnsafePath)?;
            split_b3_digest(&f.digest)?;
            if let Some(doc_seal) = &f.doc_seal {
                split_b3_digest(doc_seal)?;
            }
        }
        let parents_json = serde_json::to_string(&commit.parents)?;
        let record_json = serde_json::to_string(commit)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            r#"INSERT OR IGNORE INTO commits (
                 commit_id, branch, parents_json, message, created_at, tree_digest, ir_digest, record_json
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
            params![
                commit.commit_id,
                commit.branch,
                parents_json,
                commit.message,
                commit.created_at,
                commit.tree_digest,
                commit.ir_digest,
                record_json,
            ],
        )?;

        {
            let mut insert_file = tx.prepare(
                r#"INSERT OR IGNORE INTO commit_files (
                     commit_id, file_path, kind, digest, size, doc_seal
                   ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
            )?;
            let mut insert_section = tx.prepare(
                r#"INSERT OR IGNORE INTO section_index (
                     commit_id, file_path, section_id, section_title, section_hash, level, start_line, end_line, byte_length
                   ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"#,
            )?;
            for file in &commit.files {
                let kind_str = serde_json::to_value(&file.kind)?;
                let kind_label = kind_str.as_str().unwrap_or("other");
                insert_file.execute(params![
                    commit.commit_id,
                    file.path,
                    kind_label,
                    file.digest,
                    file.size as i64,
                    file.doc_seal,
                ])?;
                if let Some(sections) = &file.sections {
                    for sec in sections {
                        insert_section.execute(params![
                            commit.commit_id,
                            file.path,
                            sec.id,
                            sec.title,
                            sec.hash,
                            sec.level as i64,
                            sec.start_line as i64,
                            sec.end_line as i64,
                            sec.byte_length as i64,
                        ])?;
                    }
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_commit(
        &self,
        commit_id: &str,
    ) -> Result<Option<VaultCommitRecord>, VaultStoreError> {
        let row: Option<String> = self
            .conn
            .query_row(
                "SELECT record_json FROM commits WHERE commit_id = ?1",
                params![commit_id],
                |r| r.get(0),
            )
            .optional()?;
        match row {
            None => Ok(None),
            Some(json_str) => Ok(Some(serde_json::from_str(&json_str)?)),
        }
    }

    pub fn delete_commits(&mut self, commit_ids: &[String]) -> Result<usize, VaultStoreError> {
        if commit_ids.is_empty() {
            return Ok(0);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut removed = 0;
        {
            let mut del_sec = tx.prepare("DELETE FROM section_index WHERE commit_id = ?1")?;
            let mut del_files = tx.prepare("DELETE FROM commit_files WHERE commit_id = ?1")?;
            let mut del_commit = tx.prepare("DELETE FROM commits WHERE commit_id = ?1")?;
            for cid in commit_ids {
                del_sec.execute(params![cid])?;
                del_files.execute(params![cid])?;
                removed += del_commit.execute(params![cid])?;
            }
        }
        tx.commit()?;
        Ok(removed)
    }

    pub fn list_commits(
        &self,
        branch: Option<&str>,
        limit: usize,
    ) -> Result<Vec<VaultCommitRecord>, VaultStoreError> {
        let mut out = Vec::new();
        if let Some(branch_name) = branch {
            let mut stmt = self.conn.prepare(
                "SELECT record_json FROM commits WHERE branch = ?1 ORDER BY created_at DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![branch_name, limit as i64], |r| {
                r.get::<_, String>(0)
            })?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare("SELECT record_json FROM commits ORDER BY created_at DESC LIMIT ?1")?;
            let rows = stmt.query_map(params![limit as i64], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        }
        Ok(out)
    }

    pub fn get_ancestors(&self, commit_id: &str) -> Result<Vec<String>, VaultStoreError> {
        let mut visited = BTreeSet::new();
        let mut order = Vec::new();
        let mut queue = VecDeque::new();
        queue.push_back(commit_id.to_string());
        let mut stmt = self
            .conn
            .prepare("SELECT parents_json FROM commits WHERE commit_id = ?1")?;

        while let Some(current) = queue.pop_front() {
            if visited.contains(&current) {
                continue;
            }
            let row: Option<String> = stmt.query_row(params![&current], |r| r.get(0)).optional()?;
            let Some(parents_json) = row else {
                continue;
            };
            visited.insert(current.clone());
            order.push(current);
            let parents: Vec<String> = serde_json::from_str(&parents_json)?;
            for p in parents {
                if !visited.contains(&p) {
                    queue.push_back(p);
                }
            }
        }
        Ok(order)
    }

    pub fn get_ref(&self, name: &str) -> Result<Option<VaultRefRecord>, VaultStoreError> {
        let row: Option<(String, String, String, String)> = self
            .conn
            .query_row(
                "SELECT name, kind, commit_id, updated_at FROM refs WHERE name = ?1",
                params![name],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        Ok(
            row.map(|(name, kind, commit_id, updated_at)| VaultRefRecord {
                name,
                kind: str_to_ref_kind(&kind),
                commit_id,
                updated_at,
            }),
        )
    }

    pub fn list_refs(
        &self,
        kind: Option<&VaultRefKind>,
    ) -> Result<Vec<VaultRefRecord>, VaultStoreError> {
        let mut out = Vec::new();
        if let Some(k) = kind {
            let mut stmt = self.conn.prepare(
                "SELECT name, kind, commit_id, updated_at FROM refs WHERE kind = ?1 ORDER BY name ASC",
            )?;
            let rows = stmt.query_map(params![ref_kind_to_str(k)], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?;
            for r in rows {
                let (name, kind_s, commit_id, updated_at) = r?;
                out.push(VaultRefRecord {
                    name,
                    kind: str_to_ref_kind(&kind_s),
                    commit_id,
                    updated_at,
                });
            }
        } else {
            let mut stmt = self
                .conn
                .prepare("SELECT name, kind, commit_id, updated_at FROM refs ORDER BY name ASC")?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?;
            for r in rows {
                let (name, kind_s, commit_id, updated_at) = r?;
                out.push(VaultRefRecord {
                    name,
                    kind: str_to_ref_kind(&kind_s),
                    commit_id,
                    updated_at,
                });
            }
        }
        Ok(out)
    }

    pub fn update_ref_cas(
        &mut self,
        name: &str,
        kind: VaultRefKind,
        commit_id: &str,
        expected_commit_id: Option<&str>,
    ) -> Result<VaultCasRefResult, VaultStoreError> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT commit_id, kind FROM refs WHERE name = ?1",
                params![name],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let current_commit_id = existing.as_ref().map(|e| e.0.clone());
        if current_commit_id.as_deref() != expected_commit_id {
            let existing_kind = existing
                .as_ref()
                .map(|e| str_to_ref_kind(&e.1))
                .unwrap_or(kind);
            drop(tx);
            return Ok(VaultCasRefResult {
                ok: false,
                name: name.to_string(),
                kind: existing_kind,
                previous_commit_id: current_commit_id.clone(),
                commit_id: current_commit_id.unwrap_or_else(|| commit_id.to_string()),
                error_code: Some("CAS_MISMATCH".to_string()),
            });
        }

        let kind_str = ref_kind_to_str(&kind);
        if existing.is_some() {
            tx.execute(
                "UPDATE refs SET kind = ?1, commit_id = ?2, updated_at = ?3 WHERE name = ?4",
                params![kind_str, commit_id, &now, name],
            )?;
        } else {
            tx.execute(
                "INSERT INTO refs (name, kind, commit_id, updated_at) VALUES (?1, ?2, ?3, ?4)",
                params![name, kind_str, commit_id, &now],
            )?;
        }
        tx.commit()?;
        Ok(VaultCasRefResult {
            ok: true,
            name: name.to_string(),
            kind,
            previous_commit_id: current_commit_id,
            commit_id: commit_id.to_string(),
            error_code: None,
        })
    }

    pub fn delete_ref(&mut self, name: &str) -> Result<bool, VaultStoreError> {
        let changes = self
            .conn
            .execute("DELETE FROM refs WHERE name = ?1", params![name])?;
        Ok(changes > 0)
    }

    pub fn find_sections_by_hash(
        &self,
        hash: &str,
    ) -> Result<Vec<VaultSectionMatch>, VaultStoreError> {
        let mut stmt = self.conn.prepare(
            r#"SELECT s.commit_id, c.branch, c.created_at, s.file_path,
                      s.section_id, s.section_title, s.section_hash, s.level, s.start_line, s.end_line, s.byte_length
               FROM section_index s
               JOIN commits c ON c.commit_id = s.commit_id
               WHERE s.section_hash = ?1
               ORDER BY c.created_at DESC"#,
        )?;
        let rows = stmt.query_map(params![hash], |r| {
            Ok(VaultSectionMatch {
                commit_id: r.get(0)?,
                branch: r.get(1)?,
                created_at: r.get(2)?,
                file_path: r.get(3)?,
                section: VaultSectionEntry {
                    id: r.get(4)?,
                    title: r.get(5)?,
                    hash: r.get(6)?,
                    level: r.get::<_, i64>(7)? as usize,
                    start_line: r.get::<_, i64>(8)? as usize,
                    end_line: r.get::<_, i64>(9)? as usize,
                    byte_length: r.get::<_, i64>(10)? as usize,
                },
            })
        })?;
        let mut matches = Vec::new();
        for r in rows {
            matches.push(r?);
        }
        Ok(matches)
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>, VaultStoreError> {
        self.conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()
            .map_err(Into::into)
    }

    pub fn set_meta(&mut self, key: &str, value: &str) -> Result<(), VaultStoreError> {
        self.conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn load_ir_from_commit(
        &self,
        commit: &VaultCommitRecord,
    ) -> Result<Option<AuthoringSpecIr>, VaultStoreError> {
        let Some(ir_digest) = commit.ir_digest.as_deref() else {
            return Ok(None);
        };
        let Some(bytes) = self.get_blob(ir_digest)? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    pub fn verify_integrity(&self) -> Result<VaultIntegrityReport, VaultStoreError> {
        let mut issues = Vec::new();
        let refs = self.list_refs(None)?;
        let commits = self.list_commits(None, 100_000)?;
        let commit_map: BTreeMap<&str, &VaultCommitRecord> =
            commits.iter().map(|c| (c.commit_id.as_str(), c)).collect();

        for r in &refs {
            if !commit_map.contains_key(r.commit_id.as_str()) {
                issues.push(VaultIntegrityIssue {
                    code: "ORPHAN_REF".to_string(),
                    target: r.name.clone(),
                    detail: format!("Ref '{}' points to missing commit {}.", r.name, r.commit_id),
                });
            }
        }

        let mut checked_blobs = BTreeSet::new();
        for commit in &commits {
            for parent in &commit.parents {
                if !commit_map.contains_key(parent.as_str()) {
                    issues.push(VaultIntegrityIssue {
                        code: "BROKEN_PARENT".to_string(),
                        target: commit.commit_id.clone(),
                        detail: format!(
                            "Commit {} references missing parent {}.",
                            commit.commit_id, parent
                        ),
                    });
                }
            }

            if let Some(ir_digest) = &commit.ir_digest {
                match self.get_blob(ir_digest)? {
                    None => issues.push(VaultIntegrityIssue {
                        code: "MISSING_IR_BLOB".to_string(),
                        target: ir_digest.clone(),
                        detail: format!(
                            "Commit {} missing IR snapshot blob {}.",
                            commit.commit_id, ir_digest
                        ),
                    }),
                    Some(bytes) => {
                        checked_blobs.insert(ir_digest.clone());
                        let actual = blake3_seal_bytes(&bytes);
                        if &actual != ir_digest {
                            issues.push(VaultIntegrityIssue {
                                code: "BLOB_HASH_MISMATCH".to_string(),
                                target: ir_digest.clone(),
                                detail: format!(
                                    "IR blob hash mismatch: expected {}, got {}.",
                                    ir_digest, actual
                                ),
                            });
                        }
                    }
                }
            }

            for file in &commit.files {
                if let Err(err_msg) = validate_safe_rel_path(&file.path) {
                    issues.push(VaultIntegrityIssue {
                        code: "UNSAFE_FILE_PATH".to_string(),
                        target: format!("{}:{}", commit.commit_id, file.path),
                        detail: err_msg,
                    });
                    continue;
                }
                match self.get_blob(&file.digest)? {
                    None => issues.push(VaultIntegrityIssue {
                        code: "MISSING_BLOB".to_string(),
                        target: file.digest.clone(),
                        detail: format!(
                            "File '{}' in {} missing CAS blob {}.",
                            file.path, commit.commit_id, file.digest
                        ),
                    }),
                    Some(bytes) => {
                        checked_blobs.insert(file.digest.clone());
                        let actual = blake3_seal_bytes(&bytes);
                        if actual != file.digest {
                            issues.push(VaultIntegrityIssue {
                                code: "BLOB_HASH_MISMATCH".to_string(),
                                target: file.digest.clone(),
                                detail: format!(
                                    "File '{}' CAS digest mismatch: expected {}, got {}.",
                                    file.path, file.digest, actual
                                ),
                            });
                        } else if let Some(expected_doc_seal) = &file.doc_seal {
                            let text = String::from_utf8_lossy(&bytes);
                            let sealed = seal_markdown_document(&text);
                            if &sealed.doc_seal != expected_doc_seal {
                                issues.push(VaultIntegrityIssue {
                                    code: "SECTION_SEAL_MISMATCH".to_string(),
                                    target: format!("{}:{}", commit.commit_id, file.path),
                                    detail: format!(
                                        "Markdown section doc_seal mismatch: expected {}, got {}.",
                                        expected_doc_seal, sealed.doc_seal
                                    ),
                                });
                            }
                        }
                    }
                }
            }

            let expected_tree = compute_vault_tree_digest(&commit.files);
            if expected_tree != commit.tree_digest {
                issues.push(VaultIntegrityIssue {
                    code: "TREE_DIGEST_MISMATCH".to_string(),
                    target: commit.commit_id.clone(),
                    detail: format!(
                        "Commit {} treeDigest mismatch: expected {}, computed {}.",
                        commit.commit_id, commit.tree_digest, expected_tree
                    ),
                });
            }

            let expected_commit_id = compute_vault_commit_id(
                &commit.format,
                &commit.branch,
                &commit.parents,
                &commit.message,
                &commit.created_at,
                &commit.tree_digest,
                commit.ir_digest.as_deref(),
                &commit.provenance,
                &commit.tags,
            );
            if expected_commit_id != commit.commit_id {
                issues.push(VaultIntegrityIssue {
                    code: "COMMIT_ID_MISMATCH".to_string(),
                    target: commit.commit_id.clone(),
                    detail: format!(
                        "Commit {} header seal mismatch: computed {}.",
                        commit.commit_id, expected_commit_id
                    ),
                });
            }
        }

        Ok(VaultIntegrityReport {
            ok: issues.is_empty(),
            checked_commits: commits.len(),
            checked_blobs: checked_blobs.len(),
            checked_refs: refs.len(),
            issues,
        })
    }

    pub fn gc(&mut self, dry_run: bool) -> Result<VaultGcReport, VaultStoreError> {
        let refs = self.list_refs(None)?;
        let mut reachable_commits = BTreeSet::new();
        let mut live_blobs = BTreeSet::new();

        for r in &refs {
            for cid in self.get_ancestors(&r.commit_id)? {
                if !reachable_commits.insert(cid.clone()) {
                    continue;
                }
                if let Some(c) = self.get_commit(&cid)? {
                    if let Some(ir_digest) = c.ir_digest {
                        live_blobs.insert(ir_digest);
                    }
                    for f in c.files {
                        live_blobs.insert(f.digest);
                    }
                }
            }
        }

        if !dry_run {
            let all_commits = self.list_commits(None, 100_000)?;
            let unreachable: Vec<String> = all_commits
                .into_iter()
                .map(|c| c.commit_id)
                .filter(|id| !reachable_commits.contains(id))
                .collect();
            self.delete_commits(&unreachable)?;
        }

        let all_blobs = self.list_blob_digests()?;
        let mut pruned_digests = Vec::new();
        let mut reclaimed_bytes = 0u64;
        for digest in all_blobs {
            if live_blobs.contains(&digest) {
                continue;
            }
            reclaimed_bytes += self.stat_blob_size(&digest)?.unwrap_or(0);
            pruned_digests.push(digest.clone());
            if !dry_run {
                self.delete_blob(&digest)?;
            }
        }

        Ok(VaultGcReport {
            dry_run,
            kept_commits: reachable_commits.len(),
            kept_blobs: live_blobs.len(),
            pruned_blobs: pruned_digests.len(),
            reclaimed_bytes,
            pruned_digests,
        })
    }

    pub fn export_pack<P: AsRef<Path>>(
        &self,
        out_path: P,
    ) -> Result<VaultPackResult, VaultStoreError> {
        let commits = self.list_commits(None, 100_000)?;
        let refs = self.list_refs(None)?;
        let mut blob_digests = BTreeSet::new();
        for c in &commits {
            if let Some(ir_digest) = &c.ir_digest {
                blob_digests.insert(ir_digest.clone());
            }
            for f in &c.files {
                blob_digests.insert(f.digest.clone());
            }
        }

        let meta = VaultPackManifestMeta {
            format: "spec-vault-pack/v2-bin".to_string(),
            created_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            commits,
            refs,
        };
        let meta_json = serde_json::to_vec(&meta)?;
        let out_file = out_path.as_ref();
        if let Some(parent) = out_file.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = fs::File::create(out_file)?;
        let mut encoder = zstd::stream::Encoder::new(file, 3)?;

        // Compact binary frame: MAGIC(8) | meta_len(u32 LE) | meta_json | blob_count(u32 LE) | entries...
        encoder.write_all(PACK_MAGIC_V1)?;
        encoder.write_all(&(meta_json.len() as u32).to_le_bytes())?;
        encoder.write_all(&meta_json)?;

        let mut blob_entries = Vec::with_capacity(blob_digests.len());
        for digest in &blob_digests {
            if let Some(bytes) = self.get_blob(digest)? {
                blob_entries.push((digest.clone(), bytes));
            }
        }
        encoder.write_all(&(blob_entries.len() as u32).to_le_bytes())?;
        for (digest, bytes) in &blob_entries {
            let db = digest.as_bytes();
            encoder.write_all(&(db.len() as u16).to_le_bytes())?;
            encoder.write_all(db)?;
            encoder.write_all(&(bytes.len() as u64).to_le_bytes())?;
            encoder.write_all(bytes)?;
        }
        encoder.finish()?;

        let compressed_bytes = fs::metadata(out_file)?.len();
        Ok(VaultPackResult {
            pack_path: out_file.to_string_lossy().to_string(),
            commits: meta.commits.len(),
            blobs: blob_entries.len(),
            compressed_bytes,
        })
    }

    pub fn import_pack<P: AsRef<Path>>(
        &mut self,
        pack_path: P,
    ) -> Result<VaultUnpackResult, VaultStoreError> {
        let file = fs::File::open(pack_path.as_ref())?;
        let mut decoder = zstd::stream::Decoder::new(file)?;
        let mut magic = [0u8; 8];
        decoder.read_exact(&mut magic)?;
        if &magic != PACK_MAGIC_V1 {
            return Err(VaultStoreError::InvalidPack(
                "Invalid binary pack magic header (expected SVPK01)".to_string(),
            ));
        }

        let mut len4 = [0u8; 4];
        decoder.read_exact(&mut len4)?;
        let meta_len = u32::from_le_bytes(len4) as usize;
        if meta_len > MAX_PACK_META_BYTES {
            return Err(VaultStoreError::InvalidPack(format!(
                "Pack metadata size {} exceeds limit {}",
                meta_len, MAX_PACK_META_BYTES
            )));
        }
        let mut meta_json = vec![0u8; meta_len];
        decoder.read_exact(&mut meta_json)?;
        let meta: VaultPackManifestMeta = serde_json::from_slice(&meta_json)?;
        if meta.format != "spec-vault-pack/v2-bin" {
            return Err(VaultStoreError::InvalidPack(format!(
                "Unsupported pack format: {}",
                meta.format
            )));
        }

        decoder.read_exact(&mut len4)?;
        let blob_count = u32::from_le_bytes(len4) as usize;
        if blob_count > MAX_PACK_BLOBS {
            return Err(VaultStoreError::InvalidPack(format!(
                "Pack blob count {} exceeds limit {}",
                blob_count, MAX_PACK_BLOBS
            )));
        }
        let mut imported_blobs = 0usize;
        for _ in 0..blob_count {
            let mut len2 = [0u8; 2];
            decoder.read_exact(&mut len2)?;
            let dlen = u16::from_le_bytes(len2) as usize;
            if dlen == 0 || dlen > MAX_PACK_DIGEST_BYTES {
                return Err(VaultStoreError::InvalidPack(format!(
                    "Pack digest length {} out of bounds (1..={})",
                    dlen, MAX_PACK_DIGEST_BYTES
                )));
            }
            let mut dbytes = vec![0u8; dlen];
            decoder.read_exact(&mut dbytes)?;
            let digest = String::from_utf8(dbytes)
                .map_err(|_| VaultStoreError::InvalidPack("Non-UTF8 digest in pack".to_string()))?;

            let mut len8 = [0u8; 8];
            decoder.read_exact(&mut len8)?;
            let blen_u64 = u64::from_le_bytes(len8);
            let blen = usize::try_from(blen_u64).map_err(|_| {
                VaultStoreError::InvalidPack(format!(
                    "Pack blob length {} overflows usize",
                    blen_u64
                ))
            })?;
            if blen > MAX_PACK_BLOB_BYTES {
                return Err(VaultStoreError::InvalidPack(format!(
                    "Pack blob length {} exceeds limit {}",
                    blen, MAX_PACK_BLOB_BYTES
                )));
            }
            let mut bytes = vec![0u8; blen];
            decoder.read_exact(&mut bytes)?;

            if !self.has_blob(&digest)? {
                self.put_blob(&bytes, Some(&digest))?;
                imported_blobs += 1;
            }
        }

        let mut imported_commits = 0usize;
        for commit in &meta.commits {
            if self.get_commit(&commit.commit_id)?.is_none() {
                self.put_commit(commit)?;
                imported_commits += 1;
            }
        }

        let mut updated_refs = 0usize;
        for r in &meta.refs {
            let existing = self.get_ref(&r.name)?;
            let expected = existing.as_ref().map(|e| e.commit_id.as_str());
            if expected == Some(r.commit_id.as_str()) {
                continue;
            }
            let cas = self.update_ref_cas(&r.name, r.kind.clone(), &r.commit_id, expected)?;
            if cas.ok {
                updated_refs += 1;
            }
        }

        Ok(VaultUnpackResult {
            pack_path: pack_path.as_ref().to_string_lossy().to_string(),
            imported_commits,
            imported_blobs,
            updated_refs,
        })
    }
}
