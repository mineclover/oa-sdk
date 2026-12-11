use crate::auth::{
    authenticate_token, authorize_mcp_operation, extract_and_strip_jsonrpc_token, now_epoch_sec,
    AuthConfig, VerifiedPrincipal,
};
use crate::diff::diff_authoring_spec_ir;
use crate::manager::SpecVaultManager;
use crate::scanner::{
    load_scan_manifest, scan_workspace, verify_workspace_against_manifest, WorkspaceScanOptions,
};
use crate::types::AuthoringSpecIr;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::Path;

#[derive(Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "vault_status",
            "description": "Inspect Spec Vault active branch, HEAD commit, and dirty/added/modified/removed workspace files.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "branch": { "type": "string" }
                }
            }
        },
        {
            "name": "vault_log",
            "description": "List recent Spec Vault commit records in chronological reverse order.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "branch": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                }
            }
        },
        {
            "name": "vault_diff",
            "description": "Diff two Spec Vault commits or refs across BLAKE3 files, RapidHash V3 sections, and TypeSpec IR.",
            "inputSchema": {
                "type": "object",
                "required": ["baseRef"],
                "properties": {
                    "baseRef": { "type": "string" },
                    "targetRef": { "type": "string" }
                }
            }
        },
        {
            "name": "vault_verify",
            "description": "Verify BLAKE3 CAS blobs, parent commit links, ref targets, and Markdown section doc_seals.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "vault_find_section",
            "description": "Reverse lookup commits containing a Markdown section with a given RapidHash V3 digest (`rh3:...`).",
            "inputSchema": {
                "type": "object",
                "required": ["hash"],
                "properties": {
                    "hash": { "type": "string" }
                }
            }
        },
        {
            "name": "vault_ir_diff",
            "description": "Compare two compiled `authoring-tsp-ir/v1` JSON files and report breaking/additive/non-breaking changes.",
            "inputSchema": {
                "type": "object",
                "required": ["baseIrPath", "nextIrPath"],
                "properties": {
                    "baseIrPath": { "type": "string" },
                    "nextIrPath": { "type": "string" }
                }
            }
        },
        {
            "name": "vault_scan",
            "description": "Scan local workspace using hash-spec/v1 (BLAKE3 + RapidHash V3) or cryptographically verify against a baseline manifest, without requiring .spec-vault.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "baselinePath": { "type": "string" },
                    "allowExtra": { "type": "boolean" },
                    "include": { "type": "array", "items": { "type": "string" } },
                    "exclude": { "type": "array", "items": { "type": "string" } },
                    "noCache": { "type": "boolean" }
                }
            }
        }
    ])
}

fn handle_tool_call(
    workspace_dir: &Path,
    vault_dir: Option<&Path>,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    if name == "vault_ir_diff" {
        let base_path = args
            .get("baseIrPath")
            .and_then(|v| v.as_str())
            .ok_or("Missing baseIrPath")?;
        let next_path = args
            .get("nextIrPath")
            .and_then(|v| v.as_str())
            .ok_or("Missing nextIrPath")?;
        let base_ir: AuthoringSpecIr = serde_json::from_slice(
            &fs::read(base_path).map_err(|e| format!("Failed reading {}: {}", base_path, e))?,
        )
        .map_err(|e| format!("Invalid base IR JSON: {}", e))?;
        let next_ir: AuthoringSpecIr = serde_json::from_slice(
            &fs::read(next_path).map_err(|e| format!("Failed reading {}: {}", next_path, e))?,
        )
        .map_err(|e| format!("Invalid next IR JSON: {}", e))?;
        return Ok(json!(diff_authoring_spec_ir(
            Some(&base_ir),
            Some(&next_ir)
        )));
    }

    if name == "vault_scan" {
        let include: Vec<String> = args
            .get("include")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let exclude: Vec<String> = args
            .get("exclude")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        if let Some(baseline_path) = args.get("baselinePath").and_then(|v| v.as_str()) {
            let allow_extra = args
                .get("allowExtra")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let baseline = load_scan_manifest(Path::new(baseline_path))
                .map_err(|e| format!("Failed reading baseline {}: {}", baseline_path, e))?;
            let report = verify_workspace_against_manifest(
                workspace_dir,
                &baseline,
                allow_extra,
                &include,
                &exclude,
                true,
            )
            .map_err(|e| e.to_string())?;
            return Ok(json!(report));
        }

        let no_cache = args
            .get("noCache")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let out = scan_workspace(
            workspace_dir,
            &WorkspaceScanOptions {
                cache_path: None,
                no_cache,
                include,
                exclude,
                use_vault_ignore: true,
                include_bytes: false,
                ..Default::default()
            },
        )
        .map_err(|e| e.to_string())?;
        return Ok(json!(out.manifest));
    }

    let mgr = SpecVaultManager::open(workspace_dir, vault_dir).map_err(|e| e.to_string())?;
    match name {
        "vault_status" => {
            let branch = args.get("branch").and_then(|v| v.as_str());
            let status = mgr.status(branch).map_err(|e| e.to_string())?;
            Ok(json!(status))
        }
        "vault_log" => {
            let branch = args.get("branch").and_then(|v| v.as_str());
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(20) as usize;
            let commits = mgr.log(branch, limit).map_err(|e| e.to_string())?;
            Ok(json!({ "count": commits.len(), "commits": commits }))
        }
        "vault_diff" => {
            let base_ref = args
                .get("baseRef")
                .and_then(|v| v.as_str())
                .ok_or("Missing baseRef")?;
            let target_ref = args
                .get("targetRef")
                .and_then(|v| v.as_str())
                .unwrap_or("HEAD");
            let diff = mgr
                .diff_refs(base_ref, target_ref)
                .map_err(|e| e.to_string())?;
            Ok(json!(diff))
        }
        "vault_verify" => {
            let report = mgr.store.verify_integrity().map_err(|e| e.to_string())?;
            Ok(json!(report))
        }
        "vault_find_section" => {
            let hash = args
                .get("hash")
                .and_then(|v| v.as_str())
                .ok_or("Missing hash")?;
            let matches = mgr
                .store
                .find_sections_by_hash(hash)
                .map_err(|e| e.to_string())?;
            Ok(json!({ "matches": matches }))
        }
        _ => Err(format!("Unknown MCP tool '{}'", name)),
    }
}

pub fn run_mcp_stdio_loop(workspace_dir: &Path, vault_dir: Option<&Path>) -> io::Result<()> {
    run_mcp_stdio_loop_with_auth(workspace_dir, vault_dir, None, None)
}

pub fn run_mcp_stdio_loop_with_auth(
    workspace_dir: &Path,
    vault_dir: Option<&Path>,
    auth_config: Option<&AuthConfig>,
    session_token: Option<&str>,
) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut session_principal: Option<VerifiedPrincipal> = None;

    for line_res in stdin.lock().lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let err_resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id: Value::Null,
                    result: None,
                    error: Some(
                        json!({ "code": -32700, "message": format!("Parse error: {}", e) }),
                    ),
                };
                writeln!(out, "{}", serde_json::to_string(&err_resp).unwrap())?;
                out.flush()?;
                continue;
            }
        };

        let rpc_token = extract_and_strip_jsonrpc_token(&mut req.params);

        let Some(req_id) = req.id else {
            // Notification (e.g. `notifications/initialized`) requires no response
            continue;
        };

        let resolved_principal: Option<VerifiedPrincipal> = if let Some(cfg) = auth_config {
            let effective_token = rpc_token.as_deref().or(session_token);
            let verified = if let Some(tok) = effective_token {
                authenticate_token(cfg, tok, now_epoch_sec())
            } else if let Some(existing) = &session_principal {
                Ok(existing.clone())
            } else {
                authenticate_token(cfg, "", now_epoch_sec())
            };
            match verified {
                Ok(p) => {
                    if req.method == "initialize" {
                        session_principal = Some(p.clone());
                    }
                    Some(p)
                }
                Err(denial) => {
                    let err_resp = JsonRpcResponse {
                        jsonrpc: "2.0",
                        id: req_id,
                        result: None,
                        error: Some(json!({
                            "code": denial.json_rpc_code,
                            "message": denial.detail,
                            "data": { "code": denial.code, "surface": "mcp" }
                        })),
                    };
                    writeln!(out, "{}", serde_json::to_string(&err_resp).unwrap())?;
                    out.flush()?;
                    continue;
                }
            }
        } else {
            None
        };

        let resp = match req.method.as_str() {
            "initialize" => {
                if let Some(p) = &resolved_principal {
                    if let Err(denial) =
                        authorize_mcp_operation(p, "connect", "mcp:connect", "spec-vault-rs", None)
                    {
                        JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: req_id,
                            result: None,
                            error: Some(json!({
                                "code": denial.json_rpc_code,
                                "message": denial.detail,
                                "data": { "code": denial.code, "surface": "mcp" }
                            })),
                        }
                    } else {
                        JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: req_id,
                            result: Some(json!({
                                "protocolVersion": "2026-07-28",
                                "capabilities": { "tools": {} },
                                "serverInfo": {
                                    "name": "spec-vault-rs",
                                    "version": env!("CARGO_PKG_VERSION"),
                                }
                            })),
                            error: None,
                        }
                    }
                } else {
                    JsonRpcResponse {
                        jsonrpc: "2.0",
                        id: req_id,
                        result: Some(json!({
                            "protocolVersion": "2026-07-28",
                            "capabilities": { "tools": {} },
                            "serverInfo": {
                                "name": "spec-vault-rs",
                                "version": env!("CARGO_PKG_VERSION"),
                            }
                        })),
                        error: None,
                    }
                }
            }
            "tools/list" => {
                if let Some(p) = &resolved_principal {
                    if let Err(denial) = authorize_mcp_operation(
                        p,
                        "tools-list",
                        "mcp:tools:list",
                        "spec-vault-rs",
                        None,
                    ) {
                        JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: req_id,
                            result: None,
                            error: Some(json!({
                                "code": denial.json_rpc_code,
                                "message": denial.detail,
                                "data": { "code": denial.code, "surface": "mcp" }
                            })),
                        }
                    } else {
                        let filtered_tools: Vec<Value> = tool_definitions()
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .into_iter()
                            .filter(|tool| {
                                let tname = tool.get("name").and_then(|v| v.as_str()).unwrap_or("");
                                let scope = format!("mcp:tools:call:{}", tname);
                                authorize_mcp_operation(
                                    p,
                                    "tools-call",
                                    &scope,
                                    "spec-vault-rs",
                                    Some(tname),
                                )
                                .is_ok()
                            })
                            .collect();
                        JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: req_id,
                            result: Some(json!({ "tools": filtered_tools })),
                            error: None,
                        }
                    }
                } else {
                    JsonRpcResponse {
                        jsonrpc: "2.0",
                        id: req_id,
                        result: Some(json!({ "tools": tool_definitions() })),
                        error: None,
                    }
                }
            }
            "tools/call" => {
                let name = req
                    .params
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if let Some(p) = &resolved_principal {
                    let scope = format!("mcp:tools:call:{}", name);
                    if let Err(denial) = authorize_mcp_operation(
                        p,
                        "tools-call",
                        &scope,
                        "spec-vault-rs",
                        Some(name),
                    ) {
                        JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: req_id,
                            result: None,
                            error: Some(json!({
                                "code": denial.json_rpc_code,
                                "message": denial.detail,
                                "data": { "code": denial.code, "surface": "mcp", "toolName": name }
                            })),
                        }
                    } else {
                        let args = req
                            .params
                            .get("arguments")
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        match handle_tool_call(workspace_dir, vault_dir, name, &args) {
                            Ok(payload) => JsonRpcResponse {
                                jsonrpc: "2.0",
                                id: req_id,
                                result: Some(json!({
                                    "content": [
                                        {
                                            "type": "text",
                                            "text": serde_json::to_string_pretty(&payload).unwrap()
                                        }
                                    ],
                                    "structuredContent": payload
                                })),
                                error: None,
                            },
                            Err(msg) => JsonRpcResponse {
                                jsonrpc: "2.0",
                                id: req_id,
                                result: Some(json!({
                                    "isError": true,
                                    "content": [{ "type": "text", "text": msg }]
                                })),
                                error: None,
                            },
                        }
                    }
                } else {
                    let args = req
                        .params
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    match handle_tool_call(workspace_dir, vault_dir, name, &args) {
                        Ok(payload) => JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: req_id,
                            result: Some(json!({
                                "content": [
                                    {
                                        "type": "text",
                                        "text": serde_json::to_string_pretty(&payload).unwrap()
                                    }
                                ],
                                "structuredContent": payload
                            })),
                            error: None,
                        },
                        Err(msg) => JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: req_id,
                            result: Some(json!({
                                "isError": true,
                                "content": [{ "type": "text", "text": msg }]
                            })),
                            error: None,
                        },
                    }
                }
            }
            _ => JsonRpcResponse {
                jsonrpc: "2.0",
                id: req_id,
                result: None,
                error: Some(
                    json!({ "code": -32601, "message": format!("Method '{}' not found", req.method) }),
                ),
            },
        };

        writeln!(out, "{}", serde_json::to_string(&resp).unwrap())?;
        out.flush()?;
    }

    Ok(())
}
