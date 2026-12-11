use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use spec_vault_rs::auth::AuthConfig;
use spec_vault_rs::diff::diff_authoring_spec_ir;
use spec_vault_rs::manager::{CommitWorkspaceInput, SpecVaultManager};
use spec_vault_rs::mcp::run_mcp_stdio_loop_with_auth;
use spec_vault_rs::scanner::{
    diff_workspace_scans, load_scan_manifest, save_scan_manifest, scan_workspace,
    verify_workspace_against_manifest, WorkspaceScanOptions,
};
use spec_vault_rs::server::start_vault_http_server_with_auth;
use spec_vault_rs::store::LocalSqliteVaultStore;
use spec_vault_rs::types::{
    AuthoringSpecIr, VaultProvenanceSource, VaultRemoteConfig, VaultRemoteKind, VaultRemoteSyncMode,
};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process;

#[derive(Parser)]
#[command(
    name = "spec-vault",
    version,
    about = "High-performance Rust Data-Plane for Spec Vault CAS, zstd packs, axum spec-vault-sync/v1, and STDIO MCP"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    Init {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long, default_value = "main")]
        branch: String,
        #[arg(long)]
        force: bool,
        #[arg(long)]
        json: bool,
    },
    Commit {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(short, long)]
        message: String,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        author: Option<String>,
        #[arg(long)]
        run_id: Option<String>,
        #[arg(long)]
        ir_json: Option<PathBuf>,
        #[arg(long)]
        reject_breaking: bool,
        #[arg(long)]
        tag: Option<String>,
        #[arg(long)]
        created_at: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Status {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Log {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    Diff {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        base: String,
        #[arg(long, default_value = "HEAD")]
        target: String,
        #[arg(long)]
        json: bool,
    },
    IrDiff {
        #[arg(long)]
        base: PathBuf,
        #[arg(long)]
        target: PathBuf,
        #[arg(long)]
        json: bool,
    },
    Branch {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        name: String,
        #[arg(long, default_value = "HEAD")]
        from: String,
        #[arg(long)]
        json: bool,
    },
    Tag {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        name: String,
        #[arg(long, default_value = "HEAD")]
        target: String,
        #[arg(long)]
        json: bool,
    },
    Restore {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long, default_value = "HEAD")]
        r#ref: String,
        #[arg(long)]
        file: Option<String>,
        #[arg(long)]
        section: Option<String>,
        #[arg(long)]
        clean: bool,
        #[arg(long)]
        json: bool,
    },
    Remote {
        #[command(subcommand)]
        action: RemoteCommands,
    },
    Push {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        remote: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Fetch {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        remote: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Pull {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        remote: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        no_restore: bool,
        #[arg(long)]
        json: bool,
    },
    Sync {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        remote: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        no_restore: bool,
        #[arg(long)]
        json: bool,
    },
    Pack {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        json: bool,
    },
    Unpack {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        json: bool,
    },
    Verify {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    Gc {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        apply: bool,
        #[arg(long)]
        json: bool,
    },
    Serve {
        #[arg(long)]
        vault_dir: PathBuf,
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 8788)]
        port: u16,
        #[arg(long)]
        auth_env: Option<String>,
        #[arg(long)]
        auth_secret_env: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Mcp {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        auth_env: Option<String>,
        #[arg(long)]
        auth_secret_env: Option<String>,
        #[arg(long, default_value = "OA_AUTH_TOKEN")]
        token_env: String,
    },
    Scan {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        out: Option<PathBuf>,
        #[arg(long)]
        cache: Option<PathBuf>,
        #[arg(long)]
        no_cache: bool,
        #[arg(long)]
        include: Vec<String>,
        #[arg(long)]
        exclude: Vec<String>,
        #[arg(long)]
        verify: Option<PathBuf>,
        #[arg(long)]
        allow_extra: bool,
        #[arg(long)]
        diff_base: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum RemoteCommands {
    Add {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        name: String,
        #[arg(long, default_value = "http")]
        kind: String,
        #[arg(long)]
        endpoint: String,
        #[arg(long, default_value = "manual")]
        sync_mode: String,
        #[arg(long)]
        auth_env: Option<String>,
        #[arg(long)]
        json: bool,
    },
    List {
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        vault_dir: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
}

fn read_required_env_opt(
    env_key: Option<&str>,
    flag_name: &str,
) -> Result<Option<String>, Box<dyn std::error::Error>> {
    match env_key {
        Some(key) => {
            let value = std::env::var(key).map_err(|_| {
                format!(
                    "Environment variable '{}' specified via {} is not set",
                    key, flag_name
                )
            })?;
            if value.trim().is_empty() {
                return Err(format!(
                    "Environment variable '{}' specified via {} is empty",
                    key, flag_name
                )
                .into());
            }
            Ok(Some(value))
        }
        None => Ok(None),
    }
}

fn emit_json(v: Value) {
    println!("{}", serde_json::to_string_pretty(&v).unwrap());
}

fn run() -> Result<i32, Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Init {
            workspace,
            vault_dir,
            branch,
            force,
            json,
        } => {
            let mgr =
                SpecVaultManager::init(&workspace, vault_dir.as_deref(), Some(&branch), force)?;
            if json {
                emit_json(json!({ "ok": true, "vaultDir": mgr.vault_dir, "config": mgr.config }));
            } else {
                println!(
                    "[VAULT INIT] {} branch={}",
                    mgr.vault_dir.display(),
                    mgr.config.default_branch
                );
            }
        }
        Commands::Commit {
            workspace,
            vault_dir,
            message,
            branch,
            author,
            run_id,
            ir_json,
            reject_breaking,
            tag,
            created_at,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let out = mgr.commit_workspace(CommitWorkspaceInput {
                message,
                branch,
                author,
                source: VaultProvenanceSource::Cli,
                run_id,
                model: None,
                langfuse_trace_id: None,
                ir_json_path: ir_json,
                reject_breaking,
                tags: tag.into_iter().collect(),
                created_at,
                skip_remote_sync: false,
            })?;
            if json {
                emit_json(json!({
                    "ok": true,
                    "commitId": out.commit.commit_id,
                    "branch": out.commit.branch,
                    "files": out.commit.files.len(),
                    "irDigest": out.commit.ir_digest,
                    "remoteOutcomes": out.remote_outcomes,
                }));
            } else {
                println!(
                    "[VAULT COMMIT] {} {} files={}",
                    out.commit.branch,
                    out.commit.commit_id,
                    out.commit.files.len()
                );
            }
        }
        Commands::Status {
            workspace,
            vault_dir,
            branch,
            json,
        } => {
            let mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let st = mgr.status(branch.as_deref())?;
            if json {
                let mut v = serde_json::to_value(&st)?;
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("ok".to_string(), json!(true));
                }
                emit_json(v);
            } else {
                println!(
                    "[VAULT STATUS] branch={} head={} dirty={} +{} ~{} -{}",
                    st.branch,
                    st.head_commit_id.as_deref().unwrap_or("<none>"),
                    st.workspace_dirty,
                    st.added.len(),
                    st.modified.len(),
                    st.removed.len()
                );
            }
        }
        Commands::Log {
            workspace,
            vault_dir,
            branch,
            limit,
            json,
        } => {
            let mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let commits = mgr.log(branch.as_deref(), limit)?;
            if json {
                emit_json(json!({ "ok": true, "count": commits.len(), "commits": commits }));
            } else {
                for c in commits {
                    println!(
                        "{} [{}] {} {}",
                        c.commit_id, c.branch, c.created_at, c.message
                    );
                }
            }
        }
        Commands::Diff {
            workspace,
            vault_dir,
            base,
            target,
            json,
        } => {
            let mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let report = mgr.diff_refs(&base, &target)?;
            if json {
                emit_json(json!({ "ok": true, "diff": report }));
            } else {
                println!(
                    "[VAULT DIFF] {} -> {} files={}",
                    report.base_ref,
                    report.target_ref,
                    report.file_diffs.len()
                );
            }
        }
        Commands::IrDiff { base, target, json } => {
            let base_ir: AuthoringSpecIr = serde_json::from_slice(&fs::read(&base)?)?;
            let next_ir: AuthoringSpecIr = serde_json::from_slice(&fs::read(&target)?)?;
            let report = diff_authoring_spec_ir(Some(&base_ir), Some(&next_ir));
            if json {
                emit_json(json!({ "ok": true, "irDiff": report }));
            } else {
                println!(
                    "[IR DIFF] breaking={} additive={} nonBreaking={} bump={}",
                    report.breaking_count,
                    report.additive_count,
                    report.non_breaking_count,
                    report.recommended_bump
                );
            }
        }
        Commands::Branch {
            workspace,
            vault_dir,
            name,
            from,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let r = mgr.create_branch(&name, &from)?;
            if json {
                emit_json(json!({ "ok": true, "ref": r }));
            } else {
                println!("[VAULT BRANCH] {} -> {}", r.name, r.commit_id);
            }
        }
        Commands::Tag {
            workspace,
            vault_dir,
            name,
            target,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let r = mgr.create_tag(&name, &target)?;
            if json {
                emit_json(json!({ "ok": true, "ref": r }));
            } else {
                println!("[VAULT TAG] {} -> {}", r.name, r.commit_id);
            }
        }
        Commands::Restore {
            workspace,
            vault_dir,
            r#ref,
            file,
            section,
            clean,
            json,
        } => {
            let mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let out = mgr.restore_snapshot(&r#ref, file.as_deref(), section.as_deref(), clean)?;
            if json {
                let mut v = serde_json::to_value(&out)?;
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("ok".to_string(), json!(true));
                }
                emit_json(v);
            } else {
                println!(
                    "[VAULT RESTORE] commit={} files={}",
                    out.commit_id,
                    out.restored_paths.len()
                );
            }
        }
        Commands::Remote { action } => match action {
            RemoteCommands::Add {
                workspace,
                vault_dir,
                name,
                kind,
                endpoint,
                sync_mode,
                auth_env,
                json,
            } => {
                let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
                let parsed_kind = match kind.as_str() {
                    "http" => VaultRemoteKind::Http,
                    "local-dir" => VaultRemoteKind::LocalDir,
                    other => {
                        return Err(format!(
                            "Invalid --kind '{}': expected 'http' or 'local-dir'",
                            other
                        )
                        .into());
                    }
                };
                let parsed_sync_mode = match sync_mode.as_str() {
                    "manual" => VaultRemoteSyncMode::Manual,
                    "push-on-commit" => VaultRemoteSyncMode::PushOnCommit,
                    "mirror" => VaultRemoteSyncMode::Mirror,
                    other => {
                        return Err(format!(
                            "Invalid --sync-mode '{}': expected 'manual', 'push-on-commit', or 'mirror'",
                            other
                        )
                        .into());
                    }
                };
                let remote = VaultRemoteConfig {
                    name,
                    kind: parsed_kind,
                    endpoint,
                    sync_mode: parsed_sync_mode,
                    auth_env_var: auth_env,
                    timeout_ms: None,
                };
                let cfg = mgr.add_remote(remote)?;
                if json {
                    emit_json(json!({ "ok": true, "remotes": cfg.remotes }));
                } else {
                    println!("[VAULT REMOTE] total={}", cfg.remotes.len());
                }
            }
            RemoteCommands::List {
                workspace,
                vault_dir,
                json,
            } => {
                let mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
                if json {
                    emit_json(json!({ "ok": true, "remotes": mgr.config.remotes }));
                } else {
                    for r in &mgr.config.remotes {
                        println!("{}\t{}", r.name, r.endpoint);
                    }
                }
            }
        },
        Commands::Push {
            workspace,
            vault_dir,
            remote,
            branch,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let outcome = mgr.push(remote.as_deref(), branch.as_deref())?;
            let ok = outcome.status != "conflict";
            if json {
                emit_json(json!({ "ok": ok, "outcome": outcome }));
            } else {
                println!("[VAULT PUSH] status={}", outcome.status);
            }
            if !ok {
                return Ok(1);
            }
        }
        Commands::Fetch {
            workspace,
            vault_dir,
            remote,
            branch,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let outcome = mgr.fetch(remote.as_deref(), branch.as_deref())?;
            if json {
                emit_json(json!({ "ok": true, "outcome": outcome }));
            } else {
                println!("[VAULT FETCH] status={}", outcome.status);
            }
        }
        Commands::Pull {
            workspace,
            vault_dir,
            remote,
            branch,
            no_restore,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let outcome = mgr.pull(remote.as_deref(), branch.as_deref(), !no_restore)?;
            let ok = outcome.status != "conflict";
            if json {
                emit_json(json!({ "ok": ok, "outcome": outcome }));
            } else {
                println!("[VAULT PULL] status={}", outcome.status);
            }
            if !ok {
                return Ok(1);
            }
        }
        Commands::Sync {
            workspace,
            vault_dir,
            remote,
            branch,
            no_restore,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let outcome = mgr.sync(remote.as_deref(), branch.as_deref(), !no_restore)?;
            let ok = outcome.status != "conflict";
            if json {
                emit_json(json!({ "ok": ok, "outcome": outcome }));
            } else {
                println!("[VAULT SYNC] status={}", outcome.status);
            }
            if !ok {
                return Ok(1);
            }
        }
        Commands::Pack {
            workspace,
            vault_dir,
            out,
            json,
        } => {
            let mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let res = mgr.store.export_pack(&out)?;
            if json {
                emit_json(json!({ "ok": true, "pack": res }));
            } else {
                println!(
                    "[VAULT PACK] {} ({} bytes)",
                    res.pack_path, res.compressed_bytes
                );
            }
        }
        Commands::Unpack {
            workspace,
            vault_dir,
            input,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let res = mgr.store.import_pack(&input)?;
            if json {
                emit_json(json!({ "ok": true, "unpack": res }));
            } else {
                println!(
                    "[VAULT UNPACK] commits={} blobs={}",
                    res.imported_commits, res.imported_blobs
                );
            }
        }
        Commands::Verify {
            workspace,
            vault_dir,
            json,
        } => {
            let mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let report = mgr.store.verify_integrity()?;
            if json {
                emit_json(serde_json::to_value(&report)?);
            } else {
                println!(
                    "[VAULT VERIFY] ok={} commits={} blobs={} refs={} issues={}",
                    report.ok,
                    report.checked_commits,
                    report.checked_blobs,
                    report.checked_refs,
                    report.issues.len()
                );
            }
            if !report.ok {
                return Ok(1);
            }
        }
        Commands::Gc {
            workspace,
            vault_dir,
            apply,
            json,
        } => {
            let mut mgr = SpecVaultManager::open(&workspace, vault_dir.as_deref())?;
            let report = mgr.store.gc(!apply)?;
            if json {
                let mut v = serde_json::to_value(&report)?;
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("ok".to_string(), json!(true));
                }
                emit_json(v);
            } else {
                println!(
                    "[VAULT GC] dryRun={} prunedBlobs={} reclaimedBytes={}",
                    report.dry_run, report.pruned_blobs, report.reclaimed_bytes
                );
            }
        }
        Commands::Serve {
            vault_dir,
            host,
            port,
            auth_env,
            auth_secret_env,
            json,
        } => {
            let auth_token = read_required_env_opt(auth_env.as_deref(), "--auth-env")?;
            let signing_secret =
                read_required_env_opt(auth_secret_env.as_deref(), "--auth-secret-env")?;
            let auth_config = AuthConfig::from_optional_secrets(auth_token, signing_secret);
            let rt = tokio::runtime::Runtime::new()?;
            rt.block_on(async move {
                let store = LocalSqliteVaultStore::open(&vault_dir)?;
                let (addr, _handle) =
                    start_vault_http_server_with_auth(store, &host, port, auth_config).await?;
                let url = format!("http://{}", addr);
                if json {
                    println!(
                        "{}",
                        serde_json::to_string(
                            &json!({ "ok": true, "url": url, "port": addr.port() })
                        )?
                    );
                } else {
                    println!("[VAULT SERVE] listening={}", url);
                }
                let _ = std::io::stdout().flush();
                tokio::signal::ctrl_c().await?;
                Ok::<(), Box<dyn std::error::Error>>(())
            })?;
        }
        Commands::Mcp {
            workspace,
            vault_dir,
            auth_env,
            auth_secret_env,
            token_env,
        } => {
            let auth_token = read_required_env_opt(auth_env.as_deref(), "--auth-env")?;
            let signing_secret =
                read_required_env_opt(auth_secret_env.as_deref(), "--auth-secret-env")?;
            let auth_config = AuthConfig::from_optional_secrets(auth_token, signing_secret);
            let session_token = std::env::var(&token_env)
                .ok()
                .filter(|v| !v.trim().is_empty());
            run_mcp_stdio_loop_with_auth(
                &workspace,
                vault_dir.as_deref(),
                auth_config.as_ref(),
                session_token.as_deref(),
            )?;
        }
        Commands::Scan {
            workspace,
            out,
            cache,
            no_cache,
            include,
            exclude,
            verify,
            allow_extra,
            diff_base,
            json,
        } => {
            let expand_globs = |items: Vec<String>| -> Vec<String> {
                items
                    .into_iter()
                    .flat_map(|s| {
                        s.split(',')
                            .map(|part| part.trim().to_string())
                            .filter(|p| !p.is_empty())
                            .collect::<Vec<_>>()
                    })
                    .collect()
            };
            let include_globs = expand_globs(include);
            let exclude_globs = expand_globs(exclude);

            if let Some(baseline_path) = verify {
                let baseline = load_scan_manifest(&baseline_path)?;
                let report = verify_workspace_against_manifest(
                    &workspace,
                    &baseline,
                    allow_extra,
                    &include_globs,
                    &exclude_globs,
                    true,
                )?;
                if json {
                    emit_json(serde_json::to_value(&report)?);
                } else {
                    println!(
                        "[SCAN VERIFY] ok={} files={} sections={} issues={} expected={} actual={}",
                        report.ok,
                        report.checked_files,
                        report.checked_sections,
                        report.issues.len(),
                        report.expected_tree_digest,
                        report.actual_tree_digest
                    );
                }
                if !report.ok {
                    return Ok(1);
                }
            } else if let Some(base_path) = diff_base {
                let base_manifest = load_scan_manifest(&base_path)?;
                let out_scan = scan_workspace(
                    &workspace,
                    &WorkspaceScanOptions {
                        cache_path: cache,
                        no_cache,
                        include: include_globs,
                        exclude: exclude_globs,
                        use_vault_ignore: true,
                        include_bytes: false,
                        ..Default::default()
                    },
                )?;
                let diff = diff_workspace_scans(Some(&base_manifest), &out_scan.manifest);
                if json {
                    emit_json(json!({ "ok": true, "diff": diff }));
                } else {
                    println!(
                        "[SCAN DIFF] changed={} +{} ~{} -{} changedSections={}",
                        diff.tree_changed,
                        diff.added.len(),
                        diff.modified.len(),
                        diff.removed.len(),
                        diff.changed_section_targets.len()
                    );
                }
            } else {
                let out_scan = scan_workspace(
                    &workspace,
                    &WorkspaceScanOptions {
                        cache_path: cache,
                        no_cache,
                        include: include_globs,
                        exclude: exclude_globs,
                        use_vault_ignore: true,
                        include_bytes: false,
                        ..Default::default()
                    },
                )?;
                if let Some(out_path) = &out {
                    save_scan_manifest(out_path, &out_scan.manifest)?;
                }
                if json {
                    emit_json(json!({ "ok": true, "manifest": out_scan.manifest }));
                } else {
                    let st = &out_scan.manifest.stats;
                    println!(
                        "[SCAN] tree={} files={} md={} sections={} cache={}/{}",
                        out_scan.manifest.tree_digest,
                        st.total_files,
                        st.markdown_files,
                        st.total_sections,
                        st.cache_hits,
                        st.cache_hits + st.cache_misses
                    );
                }
            }
        }
    }
    Ok(0)
}

fn main() {
    match run() {
        Ok(code) => {
            if code != 0 {
                process::exit(code);
            }
        }
        Err(err) => {
            eprintln!("{}", err);
            process::exit(1);
        }
    }
}
