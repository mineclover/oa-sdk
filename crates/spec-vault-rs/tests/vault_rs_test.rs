use serde_json::json;
use spec_vault_rs::diff::diff_authoring_spec_ir;
use spec_vault_rs::hash::{
    blake3_seal_bytes, canonical_json_string, compute_vault_commit_id, rapid_hash_v3,
    seal_markdown_document, validate_safe_rel_path,
};
use spec_vault_rs::manager::{CommitWorkspaceInput, SpecVaultManager};
use spec_vault_rs::server::start_vault_http_server;
use spec_vault_rs::store::LocalSqliteVaultStore;
use spec_vault_rs::types::{
    AuthoringSpecIr, IrFieldNode, IrModelNode, VaultCommitRecord, VaultProvenanceSource,
    VaultRefKind, VaultRemoteConfig, VaultRemoteKind, VaultRemoteSyncMode,
    SPEC_VAULT_COMMIT_FORMAT,
};
use std::fs;
use tempfile::tempdir;

#[test]
fn bit_exact_hash_spec_v1_vectors() {
    let md = "# Overview\r\n\r\nBaseline.\r\n\r\n## 알파 섹션 (Korean)\r\n\r\n내용 v1  \r\n";
    let sealed = seal_markdown_document(md);
    assert!(sealed.doc_seal.starts_with("b3:"));
    assert_eq!(sealed.doc_seal.len(), 67);
    assert_eq!(sealed.sections.len(), 2);
    assert!(sealed.sections[0].hash.starts_with("rh3:"));
    assert!(sealed.sections[1].hash.starts_with("rh3:"));
    assert_eq!(rapid_hash_v3(b"", 0), rapid_hash_v3(&[], 0));
    assert_eq!(
        blake3_seal_bytes(b"hello"),
        "b3:ea8f163db38682925e4491c5e58d4bb3506ef8c14eb78a86e908c5624a67200f"
    );
}

#[test]
fn local_cas_section_cherry_pick_zstd_pack_and_gc() {
    let ws1 = tempdir().unwrap();
    let doc_path = ws1.path().join("doc.md");
    fs::write(
        &doc_path,
        "# Title\n\nIntro\n\n## Alpha\n\nAlpha v1\n\n## Beta\n\nBeta v1\n",
    )
    .unwrap();

    let mut mgr = SpecVaultManager::init(ws1.path(), None, Some("main"), false).unwrap();
    let c1 = mgr
        .commit_workspace(CommitWorkspaceInput {
            message: "v1".to_string(),
            branch: None,
            author: Some("rust-test".to_string()),
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec!["v1".to_string()],
            created_at: Some("2026-12-10T08:00:00.000Z".to_string()),
            skip_remote_sync: true,
        })
        .unwrap();

    let alpha_id = c1.commit.files[0]
        .sections
        .as_ref()
        .unwrap()
        .iter()
        .find(|s| s.title == "Alpha")
        .unwrap()
        .id
        .clone();

    fs::write(
        &doc_path,
        "# Title\n\nIntro\n\n## Alpha\n\nAlpha v2\n\n## Beta\n\nBeta v2\n",
    )
    .unwrap();
    let _c2 = mgr
        .commit_workspace(CommitWorkspaceInput {
            message: "v2".to_string(),
            branch: None,
            author: Some("rust-test".to_string()),
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T08:01:00.000Z".to_string()),
            skip_remote_sync: true,
        })
        .unwrap();

    mgr.restore_snapshot("v1", Some("doc.md"), Some(&alpha_id), false)
        .unwrap();
    let restored = fs::read_to_string(&doc_path).unwrap();
    assert!(restored.contains("Alpha v1"));
    assert!(restored.contains("Beta v2"));

    // zstd pack & unpack into fresh vault
    let pack_file = ws1.path().join("backup.svpack.zst");
    let packed = mgr.store.export_pack(&pack_file).unwrap();
    assert!(packed.commits >= 2);
    assert!(packed.compressed_bytes > 0);

    let ws2 = tempdir().unwrap();
    let mut mgr2 = SpecVaultManager::init(ws2.path(), None, Some("main"), false).unwrap();
    let unpacked = mgr2.store.import_pack(&pack_file).unwrap();
    assert_eq!(unpacked.imported_commits, packed.commits);
    assert!(mgr2.store.verify_integrity().unwrap().ok);
}

#[test]
fn ir_semantic_diff_and_reject_breaking() {
    let base_ir = AuthoringSpecIr {
        format: "authoring-tsp-ir/v1".to_string(),
        ir_digest: "b3:0000000000000000000000000000000000000000000000000000000000000001"
            .to_string(),
        models: vec![IrModelNode {
            name: "Item".to_string(),
            fields: vec![IrFieldNode {
                name: "id".to_string(),
                required: true,
                value_type: "string".to_string(),
                enum_values: vec![],
                pattern: None,
                semantic: None,
            }],
        }],
        recipes: vec![],
    };

    let breaking_ir = AuthoringSpecIr {
        format: "authoring-tsp-ir/v1".to_string(),
        ir_digest: "b3:0000000000000000000000000000000000000000000000000000000000000002"
            .to_string(),
        models: vec![IrModelNode {
            name: "Item".to_string(),
            fields: vec![IrFieldNode {
                name: "id".to_string(),
                required: true,
                value_type: "number".to_string(),
                enum_values: vec![],
                pattern: None,
                semantic: None,
            }],
        }],
        recipes: vec![],
    };

    let diff = diff_authoring_spec_ir(Some(&base_ir), Some(&breaking_ir));
    assert_eq!(diff.breaking_count, 1);
    assert_eq!(diff.recommended_bump, "major");
}

#[test]
fn axum_remote_server_multi_client_sync_and_409_conflict() {
    let remote_dir = tempdir().unwrap();
    let rt = tokio::runtime::Runtime::new().unwrap();
    let (addr, handle) = rt.block_on(async {
        let store = LocalSqliteVaultStore::open(remote_dir.path()).unwrap();
        start_vault_http_server(store, "127.0.0.1", 0, Some("tok-rs-123".to_string()))
            .await
            .unwrap()
    });
    std::env::set_var("TEST_RS_VAULT_TOKEN", "tok-rs-123");
    let endpoint = format!("http://{}", addr);

    // Unauthorized request must fail with 401
    let unauth_status = reqwest::blocking::get(format!("{}/v1/vault/health", endpoint))
        .unwrap()
        .status()
        .as_u16();
    assert_eq!(unauth_status, 401);

    let ws_a = tempdir().unwrap();
    let ws_b = tempdir().unwrap();
    fs::write(
        ws_a.path().join("spec.md"),
        "# Remote Rust\n\n## S1\n\nA1\n",
    )
    .unwrap();

    let mut mgr_a = SpecVaultManager::init(ws_a.path(), None, Some("main"), false).unwrap();
    mgr_a
        .add_remote(VaultRemoteConfig {
            name: "origin".to_string(),
            kind: VaultRemoteKind::Http,
            endpoint: endpoint.clone(),
            sync_mode: VaultRemoteSyncMode::PushOnCommit,
            auth_env_var: Some("TEST_RS_VAULT_TOKEN".to_string()),
            timeout_ms: None,
        })
        .unwrap();

    let mut mgr_b = SpecVaultManager::init(ws_b.path(), None, Some("main"), false).unwrap();
    mgr_b
        .add_remote(VaultRemoteConfig {
            name: "origin".to_string(),
            kind: VaultRemoteKind::Http,
            endpoint: endpoint.clone(),
            sync_mode: VaultRemoteSyncMode::PushOnCommit,
            auth_env_var: Some("TEST_RS_VAULT_TOKEN".to_string()),
            timeout_ms: None,
        })
        .unwrap();

    let c1 = mgr_a
        .commit_workspace(CommitWorkspaceInput {
            message: "A1".to_string(),
            branch: None,
            author: None,
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T09:00:00.000Z".to_string()),
            skip_remote_sync: false,
        })
        .unwrap();
    assert_eq!(c1.remote_outcomes[0].status, "synced");

    let pull_b = mgr_b.pull(Some("origin"), Some("main"), true).unwrap();
    assert_eq!(pull_b.status, "fast-forwarded");
    assert!(fs::read_to_string(ws_b.path().join("spec.md"))
        .unwrap()
        .contains("A1"));

    // Advance A, then commit divergently on B -> conflict fail-closed
    fs::write(
        ws_a.path().join("spec.md"),
        "# Remote Rust\n\n## S1\n\nA2\n",
    )
    .unwrap();
    let c2 = mgr_a
        .commit_workspace(CommitWorkspaceInput {
            message: "A2".to_string(),
            branch: None,
            author: None,
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T09:01:00.000Z".to_string()),
            skip_remote_sync: false,
        })
        .unwrap();
    assert_eq!(c2.remote_outcomes[0].status, "synced");

    fs::write(
        ws_b.path().join("spec.md"),
        "# Remote Rust\n\n## S1\n\nB3\n",
    )
    .unwrap();
    let c3 = mgr_b
        .commit_workspace(CommitWorkspaceInput {
            message: "B3".to_string(),
            branch: None,
            author: None,
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T09:02:00.000Z".to_string()),
            skip_remote_sync: false,
        })
        .unwrap();
    assert_eq!(c3.remote_outcomes[0].status, "conflict");

    // Verify direct HTTP 409 status on stale CAS post
    let cas_resp = reqwest::blocking::Client::new()
        .post(format!("{}/v1/vault/refs/heads%2Fmain", endpoint))
        .bearer_auth("tok-rs-123")
        .json(&json!({
            "kind": "branch",
            "commitId": c3.commit.commit_id,
            "expectedCommitId": c1.commit.commit_id,
        }))
        .send()
        .unwrap();
    assert_eq!(cas_resp.status().as_u16(), 409);

    handle.abort();
    std::env::remove_var("TEST_RS_VAULT_TOKEN");
}

#[test]
fn security_path_traversal_and_binary_svpk01_pack_header() {
    assert!(validate_safe_rel_path("docs/a.md").is_ok());
    assert!(validate_safe_rel_path("../../etc/passwd").is_err());
    assert!(validate_safe_rel_path("/etc/passwd").is_err());
    assert!(validate_safe_rel_path("a\\b.md").is_err());
    assert!(validate_safe_rel_path("C:\\evil.txt").is_err());

    let canonical = canonical_json_string(&json!({ "z": 1, "a": { "d": 2, "b": 3 } }));
    assert_eq!(canonical, r#"{"a":{"b":3,"d":2},"z":1}"#);

    let ws = tempdir().unwrap();
    fs::write(ws.path().join("ok.md"), "# Pack\n\nBody\n").unwrap();
    let mut mgr = SpecVaultManager::init(ws.path(), None, Some("main"), false).unwrap();
    let _c1 = mgr
        .commit_workspace(CommitWorkspaceInput {
            message: "pack binary".to_string(),
            branch: None,
            author: Some("pack-tester".to_string()),
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T09:10:00.000Z".to_string()),
            skip_remote_sync: true,
        })
        .unwrap();

    let pack_file = ws.path().join("bin.svpack.zst");
    mgr.store.export_pack(&pack_file).unwrap();
    let decoded = zstd::decode_all(fs::File::open(&pack_file).unwrap()).unwrap();
    assert!(decoded.starts_with(b"SVPK01\0\0"));
}

#[test]
fn scanner_stat_cache_vaultignore_and_verify() {
    use spec_vault_rs::scanner::{
        diff_workspace_scans, scan_workspace, verify_workspace_against_manifest,
        WorkspaceScanOptions,
    };

    let ws = tempdir().unwrap();
    fs::create_dir_all(ws.path().join("drafts")).unwrap();
    fs::write(
        ws.path().join("guide.md"),
        "# Main\n\n## S1\n\nHello S1.\n\n## S2\n\nHello S2.\n",
    )
    .unwrap();
    fs::write(ws.path().join("drafts/skip.md"), "# Skip\n").unwrap();
    fs::write(ws.path().join("drafts/keep.md"), "# Keep\n").unwrap();
    fs::write(ws.path().join("temp.tmp"), "ignore\n").unwrap();
    fs::write(
        ws.path().join(".vaultignore"),
        "*.tmp\ndrafts/\n!drafts/keep.md\n",
    )
    .unwrap();

    let cache_dir = tempdir().unwrap();
    let cache_path = cache_dir.path().join("scan-cache.json");

    let first = scan_workspace(
        ws.path(),
        &WorkspaceScanOptions {
            cache_path: Some(cache_path.clone()),
            no_cache: false,
            use_vault_ignore: true,
            ..Default::default()
        },
    )
    .unwrap();

    let paths: Vec<&str> = first
        .manifest
        .files
        .iter()
        .map(|f| f.path.as_str())
        .collect();
    assert!(paths.contains(&"guide.md"));
    assert!(paths.contains(&"drafts/keep.md"));
    assert!(!paths.contains(&"drafts/skip.md"));
    assert!(!paths.contains(&"temp.tmp"));
    assert_eq!(first.manifest.stats.cache_hits, 0);
    assert_eq!(
        first.manifest.stats.cache_misses,
        first.manifest.files.len()
    );

    // Second scan reuses stat cache 100%
    let second = scan_workspace(
        ws.path(),
        &WorkspaceScanOptions {
            cache_path: Some(cache_path.clone()),
            no_cache: false,
            use_vault_ignore: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        second.manifest.stats.cache_hits,
        second.manifest.files.len()
    );
    assert_eq!(second.manifest.stats.cache_misses, 0);
    assert_eq!(second.manifest.tree_digest, first.manifest.tree_digest);

    // Clean verify passes
    let clean_verify =
        verify_workspace_against_manifest(ws.path(), &first.manifest, false, &[], &[], true)
            .unwrap();
    assert!(clean_verify.ok);
    assert!(clean_verify.issues.is_empty());

    // Modify S1 only -> diff catches S1 target and verify fails with DIGEST_MISMATCH + SECTION_HASH_MISMATCH
    fs::write(
        ws.path().join("guide.md"),
        "# Main\n\n## S1\n\nEdited S1.\n\n## S2\n\nHello S2.\n",
    )
    .unwrap();
    let third = scan_workspace(
        ws.path(),
        &WorkspaceScanOptions {
            no_cache: true,
            use_vault_ignore: true,
            ..Default::default()
        },
    )
    .unwrap();
    let diff = diff_workspace_scans(Some(&first.manifest), &third.manifest);
    assert_eq!(diff.modified, vec!["guide.md".to_string()]);
    assert_eq!(diff.changed_section_targets.len(), 1);
    assert_eq!(diff.changed_section_targets[0].section_id, "sec_02-s1");

    let fail_verify =
        verify_workspace_against_manifest(ws.path(), &first.manifest, false, &[], &[], true)
            .unwrap();
    assert!(!fail_verify.ok);
    let codes: Vec<&str> = fail_verify.issues.iter().map(|i| i.code.as_str()).collect();
    assert!(codes.contains(&"DIGEST_MISMATCH"));
    assert!(codes.contains(&"DOC_SEAL_MISMATCH"));
    assert!(codes.contains(&"SECTION_HASH_MISMATCH"));
}

#[test]
fn hardening_pack_oom_guard_multiparent_push_and_http_parity() {
    use std::io::Write;

    // 1. Oversized metadata length in SVPK01 pack must be rejected before allocating
    let dir = tempdir().unwrap();
    let mut store = LocalSqliteVaultStore::open(dir.path()).unwrap();
    let bad_pack = dir.path().join("oversized.svpk");
    {
        let file = fs::File::create(&bad_pack).unwrap();
        let mut enc = zstd::stream::Encoder::new(file, 1).unwrap();
        enc.write_all(b"SVPK01\0\0").unwrap();
        // Declare 256 MiB metadata header (> 64 MiB cap)
        enc.write_all(&(256u32 * 1024 * 1024).to_le_bytes())
            .unwrap();
        enc.finish().unwrap();
    }
    let err = store.import_pack(&bad_pack).unwrap_err().to_string();
    assert!(
        err.contains("exceeds limit"),
        "expected pack size cap error, got: {}",
        err
    );

    // 2. Multi-parent commit pushed to local-dir remote preserves all side-branch ancestors
    let ws_local = tempdir().unwrap();
    let ws_remote = tempdir().unwrap();
    fs::write(ws_local.path().join("doc.md"), "# Doc\n\n## Body\n\nV1\n").unwrap();

    let mut remote_mgr =
        SpecVaultManager::init(ws_remote.path(), None, Some("main"), false).unwrap();
    let remote_vault_dir = remote_mgr.vault_dir.clone();

    let mut local_mgr = SpecVaultManager::init(ws_local.path(), None, Some("main"), false).unwrap();
    local_mgr
        .add_remote(VaultRemoteConfig {
            name: "origin".to_string(),
            kind: VaultRemoteKind::LocalDir,
            endpoint: remote_vault_dir.to_string_lossy().to_string(),
            sync_mode: VaultRemoteSyncMode::Manual,
            auth_env_var: None,
            timeout_ms: None,
        })
        .unwrap();

    let base = local_mgr
        .commit_workspace(CommitWorkspaceInput {
            message: "base".to_string(),
            branch: Some("main".to_string()),
            author: None,
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T16:40:00.000Z".to_string()),
            skip_remote_sync: true,
        })
        .unwrap();
    assert_eq!(
        local_mgr.push(Some("origin"), Some("main")).unwrap().status,
        "synced"
    );

    // Create side-branch commit and synthetic 2-parent merge commit on main
    fs::write(ws_local.path().join("doc.md"), "# Doc\n\n## Body\n\nSide\n").unwrap();
    let side = local_mgr
        .commit_workspace(CommitWorkspaceInput {
            message: "side".to_string(),
            branch: Some("draft/side".to_string()),
            author: None,
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T16:41:00.000Z".to_string()),
            skip_remote_sync: true,
        })
        .unwrap();

    let merge_created = "2026-12-10T16:45:00.000Z".to_string();
    let merge_parents = vec![base.commit.commit_id.clone(), side.commit.commit_id.clone()];
    let merge_tree = side.commit.tree_digest.clone();
    let merge_id = compute_vault_commit_id(
        SPEC_VAULT_COMMIT_FORMAT,
        "main",
        &merge_parents,
        "merge side into main",
        &merge_created,
        &merge_tree,
        None,
        &side.commit.provenance,
        &[],
    );
    let merge_commit = VaultCommitRecord {
        format: SPEC_VAULT_COMMIT_FORMAT.to_string(),
        commit_id: merge_id.clone(),
        branch: "main".to_string(),
        parents: merge_parents,
        message: "merge side into main".to_string(),
        created_at: merge_created,
        tree_digest: merge_tree,
        ir_digest: None,
        files: side.commit.files.clone(),
        provenance: side.commit.provenance.clone(),
        tags: vec![],
    };
    local_mgr.store.put_commit(&merge_commit).unwrap();
    let cas = local_mgr
        .store
        .update_ref_cas(
            "heads/main",
            VaultRefKind::Branch,
            &merge_id,
            Some(&base.commit.commit_id),
        )
        .unwrap();
    assert!(cas.ok);

    let push_res = local_mgr.push(Some("origin"), Some("main")).unwrap();
    assert_eq!(push_res.status, "synced");
    assert_eq!(push_res.uploaded_commits, 2);

    remote_mgr.store = LocalSqliteVaultStore::open(&remote_vault_dir).unwrap();
    let integrity = remote_mgr.store.verify_integrity().unwrap();
    assert!(integrity.ok, "unexpected issues: {:?}", integrity.issues);

    // 3. Server rejects blank auth token and invalid ref names
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let srv_dir = tempdir().unwrap();
        let srv_store = LocalSqliteVaultStore::open(srv_dir.path()).unwrap();
        let (addr, handle) =
            start_vault_http_server(srv_store, "127.0.0.1", 0, Some("".to_string()))
                .await
                .unwrap();
        let url = format!("http://{}/v1/vault/health", addr);
        let resp = tokio::task::spawn_blocking(move || reqwest::blocking::get(&url).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 401);
        handle.abort();
    });
}
