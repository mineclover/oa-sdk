use serde_json::{json, Value};
use spec_vault_rs::manager::{CommitWorkspaceInput, SpecVaultManager};
use spec_vault_rs::scanner::{scan_workspace, WorkspaceScanOptions};
use spec_vault_rs::server::start_vault_http_server;
use spec_vault_rs::store::LocalSqliteVaultStore;
use spec_vault_rs::types::{VaultProvenanceSource, SPEC_VAULT_SYNC_PROTOCOL};
use std::fs;
use std::sync::Arc;
use tempfile::tempdir;
use tokio::sync::Barrier;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_cas_race_on_authenticated_axum_server() {
    let remote_tmp = tempdir().expect("remote tempdir");
    let vault_dir = remote_tmp.path().join(".spec-vault");
    let store = LocalSqliteVaultStore::open(&vault_dir).expect("open remote store");
    let token = "rust-integration-cas-token".to_string();

    let (addr, server_handle) = start_vault_http_server(store, "127.0.0.1", 0, Some(token.clone()))
        .await
        .expect("start axum server on port 0");
    let base_url = format!("http://{}", addr);

    let client = reqwest::Client::new();

    // Unauthenticated /v1/vault/health must fail closed with 401
    let unauth = client
        .get(format!("{}/v1/vault/health", base_url))
        .send()
        .await
        .expect("unauth health req");
    assert_eq!(unauth.status().as_u16(), 401);

    // Authenticated /v1/vault/health must succeed with 200
    let auth = client
        .get(format!("{}/v1/vault/health", base_url))
        .bearer_auth(&token)
        .send()
        .await
        .expect("auth health req");
    assert_eq!(auth.status().as_u16(), 200);
    let auth_json: Value = auth.json().await.expect("parse health json");
    assert_eq!(auth_json["ok"], json!(true));
    assert_eq!(auth_json["protocol"], json!(SPEC_VAULT_SYNC_PROTOCOL));

    // Create 5 distinct local commits and pre-upload blobs + commit records
    let mut contenders = Vec::new();
    for idx in 0..5usize {
        let ws = tempdir().expect("client tempdir");
        fs::write(
            ws.path().join("doc.md"),
            format!("# Race\n\n## Body\n\nRust task contender {}\n", idx),
        )
        .expect("write doc");
        let mut mgr = SpecVaultManager::init(ws.path(), None, Some("main"), false).expect("init");
        let out = mgr
            .commit_workspace(CommitWorkspaceInput {
                message: format!("Contender {}", idx),
                branch: Some("main".to_string()),
                author: Some("rust-stress".to_string()),
                source: VaultProvenanceSource::Cli,
                run_id: None,
                model: None,
                langfuse_trace_id: None,
                ir_json_path: None,
                reject_breaking: false,
                tags: vec![],
                created_at: Some(format!("2026-12-10T15:00:0{}.000Z", idx)),
                skip_remote_sync: true,
            })
            .expect("commit");

        for f in &out.commit.files {
            let bytes = mgr
                .store
                .get_blob(&f.digest)
                .expect("read blob")
                .expect("blob exists");
            let put_blob = client
                .put(format!(
                    "{}/v1/vault/objects/{}",
                    base_url,
                    f.digest.replace(':', "%3A")
                ))
                .bearer_auth(&token)
                .header("content-type", "application/octet-stream")
                .body(bytes)
                .send()
                .await
                .expect("put blob");
            assert_eq!(put_blob.status().as_u16(), 201);
        }

        let put_commit = client
            .post(format!("{}/v1/vault/commits", base_url))
            .bearer_auth(&token)
            .json(&out.commit)
            .send()
            .await
            .expect("put commit");
        assert_eq!(put_commit.status().as_u16(), 201);

        contenders.push(out.commit.commit_id);
    }

    // Launch all 5 CAS updates simultaneously behind a Barrier
    let barrier = Arc::new(Barrier::new(contenders.len()));
    let mut handles = Vec::new();
    for commit_id in contenders {
        let b = Arc::clone(&barrier);
        let c = client.clone();
        let url = format!("{}/v1/vault/refs/heads%2Fmain", base_url);
        let tok = token.clone();
        handles.push(tokio::spawn(async move {
            b.wait().await;
            let resp = c
                .post(&url)
                .bearer_auth(&tok)
                .json(&json!({
                    "kind": "branch",
                    "commitId": commit_id,
                    "expectedCommitId": Value::Null,
                }))
                .send()
                .await
                .expect("cas post");
            let status = resp.status().as_u16();
            let body: Value = resp.json().await.expect("cas json");
            (status, commit_id, body)
        }));
    }

    let mut wins = 0usize;
    let mut conflicts = 0usize;
    let mut winner_id = String::new();
    for h in handles {
        let (status, commit_id, body) = h.await.expect("join task");
        if status == 200 {
            wins += 1;
            winner_id = commit_id;
            assert_eq!(body["ok"], json!(true));
        } else {
            assert_eq!(
                status, 409,
                "expected HTTP 409 CAS_MISMATCH, got {}",
                status
            );
            assert_eq!(body["ok"], json!(false));
            assert_eq!(body["errorCode"], json!("CAS_MISMATCH"));
            conflicts += 1;
        }
    }
    assert_eq!(wins, 1);
    assert_eq!(conflicts, 4);
    assert!(!winner_id.is_empty());

    server_handle.abort();

    // Verify on-disk integrity of the remote vault after concurrent writes
    let verify_store = LocalSqliteVaultStore::open(&vault_dir).expect("reopen remote store");
    let report = verify_store.verify_integrity().expect("verify integrity");
    assert!(report.ok, "unexpected issues: {:?}", report.issues);
    assert_eq!(report.checked_commits, 5);
    assert_eq!(
        verify_store
            .get_ref("heads/main")
            .expect("get ref")
            .expect("heads/main exists")
            .commit_id,
        winner_id
    );
}

#[test]
fn zstd_pack_unpack_preserves_bit_exact_tree_digest() {
    let src = tempdir().expect("src tempdir");
    fs::create_dir_all(src.path().join("docs")).expect("mkdir docs");
    fs::write(
        src.path().join("docs/guide.md"),
        "# 한글 가이드\r\n\r\n## 개요\r\n\r\n비트 일치 검증.\r\n",
    )
    .expect("write guide");

    let mut src_mgr = SpecVaultManager::init(src.path(), None, Some("main"), false).expect("init");
    let committed = src_mgr
        .commit_workspace(CommitWorkspaceInput {
            message: "Pack test".to_string(),
            branch: Some("main".to_string()),
            author: Some("pack-test".to_string()),
            source: VaultProvenanceSource::Cli,
            run_id: None,
            model: None,
            langfuse_trace_id: None,
            ir_json_path: None,
            reject_breaking: false,
            tags: vec![],
            created_at: Some("2026-12-10T15:10:00.000Z".to_string()),
            skip_remote_sync: true,
        })
        .expect("commit");

    let pack_dir = tempdir().expect("pack tempdir");
    let pack_file = pack_dir.path().join("snapshot.svpack.zst");
    let pack_res = src_mgr.store.export_pack(&pack_file).expect("export pack");
    assert_eq!(pack_res.commits, 1);
    assert!(pack_res.compressed_bytes > 0);

    let dst = tempdir().expect("dst tempdir");
    let mut dst_mgr =
        SpecVaultManager::init(dst.path(), None, Some("main"), false).expect("init dst");
    let unpack_res = dst_mgr.store.import_pack(&pack_file).expect("import pack");
    assert_eq!(unpack_res.imported_commits, 1);
    assert!(unpack_res.imported_blobs >= 1);

    dst_mgr
        .restore_snapshot("HEAD", None, None, true)
        .expect("restore HEAD");
    let scan_out = scan_workspace(
        dst.path(),
        &WorkspaceScanOptions {
            no_cache: true,
            use_vault_ignore: true,
            ..Default::default()
        },
    )
    .expect("scan restored workspace");

    assert_eq!(scan_out.manifest.tree_digest, committed.commit.tree_digest);
    let verify = dst_mgr.store.verify_integrity().expect("verify dst");
    assert!(verify.ok);
}
