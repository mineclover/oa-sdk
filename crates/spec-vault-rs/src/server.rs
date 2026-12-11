use crate::auth::{
    authenticate_token, authorize_vault_operation, constant_time_eq, now_epoch_sec,
    parse_bearer_token, AuthConfig,
};
use crate::hash::blake3_seal_bytes;
use crate::store::{LocalSqliteVaultStore, VaultStoreError};
use crate::types::{VaultCommitRecord, VaultRefKind, SPEC_VAULT_SYNC_PROTOCOL};
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Router;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use uuid::Uuid;

const MAX_BODY_BYTES: usize = 128 * 1024 * 1024;
const MAX_MISSING_DIGESTS: usize = 10_000;

#[derive(Clone)]
pub struct VaultHttpServerState {
    pub store: Arc<Mutex<LocalSqliteVaultStore>>,
    pub objects_dir: PathBuf,
    pub auth_token: Option<String>,
    pub auth_config: Option<Arc<AuthConfig>>,
}

fn is_valid_ref_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 256 {
        return false;
    }
    if name.bytes().any(|b| b < 0x20 || b == 0x7f) || name.contains('\\') {
        return false;
    }
    if name.starts_with('/') || name.ends_with('/') {
        return false;
    }
    name.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn decode_path_segment(encoded: &str) -> Result<String, Response> {
    percent_decode_str(encoded)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|e| {
            json_resp(
                StatusCode::BAD_REQUEST,
                json!({ "error": "INVALID_PATH_ENCODING", "detail": e.to_string() }),
            )
        })
}

fn is_valid_b3(digest: &str) -> bool {
    let Some(hex_part) = digest.strip_prefix("b3:") else {
        return false;
    };
    hex_part.len() == 64
        && hex_part
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn json_resp(status: StatusCode, payload: serde_json::Value) -> Response {
    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
    let mut res = Response::new(Body::from(body));
    *res.status_mut() = status;
    res.headers_mut().insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    res.headers_mut().insert(
        HeaderName::from_static("x-spec-vault-protocol"),
        HeaderValue::from_static(SPEC_VAULT_SYNC_PROTOCOL),
    );
    res
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateRefCasBody {
    kind: VaultRefKind,
    commit_id: String,
    #[serde(default)]
    expected_commit_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MissingBlobsBody {
    digests: Vec<String>,
}

#[derive(Serialize)]
struct RefsListResponse<T> {
    refs: T,
}

fn classify_vault_route(
    method: &Method,
    pathname: &str,
) -> (&'static str, &'static [&'static str], Option<String>) {
    if *method == Method::GET && pathname == "/v1/vault/health" {
        return ("health", &["vault:health", "vault:read"], None);
    }
    if let Some(encoded_ref) = pathname.strip_prefix("/v1/vault/refs/") {
        let ref_name = percent_decode_str(encoded_ref)
            .decode_utf8()
            .ok()
            .map(|s| s.into_owned());
        if *method == Method::POST {
            return ("cas-ref", &["vault:cas-ref", "vault:write"], ref_name);
        }
        return ("read", &["vault:read"], ref_name);
    }
    if (*method == Method::PUT && pathname.starts_with("/v1/vault/objects/"))
        || (*method == Method::POST && pathname == "/v1/vault/commits")
    {
        return ("write", &["vault:write"], None);
    }
    ("read", &["vault:read"], None)
}

fn extract_http_credential(headers: &HeaderMap) -> Option<String> {
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let api_key = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let (Some(b_raw), Some(k)) = (bearer, api_key) {
        let b_tok = parse_bearer_token(b_raw)?;
        if !constant_time_eq(b_tok.as_bytes(), k.as_bytes()) {
            return Some(String::new());
        }
        return Some(b_tok.to_string());
    }
    if let Some(b_raw) = bearer {
        return Some(parse_bearer_token(b_raw).unwrap_or("").to_string());
    }
    api_key.map(ToOwned::to_owned)
}

async fn handle_vault_request(
    State(state): State<VaultHttpServerState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    let pathname = uri.path();

    if let Some(auth_cfg) = &state.auth_config {
        let raw_token = extract_http_credential(&headers).unwrap_or_default();
        let principal = match authenticate_token(auth_cfg, &raw_token, now_epoch_sec()) {
            Ok(p) => p,
            Err(denial) => {
                let status =
                    StatusCode::from_u16(denial.status_code).unwrap_or(StatusCode::UNAUTHORIZED);
                let mut resp = json_resp(
                    status,
                    json!({
                        "error": denial.code,
                        "detail": denial.detail,
                        "surface": "vault",
                    }),
                );
                if status == StatusCode::UNAUTHORIZED {
                    resp.headers_mut().insert(
                        HeaderName::from_static("www-authenticate"),
                        HeaderValue::from_static("Bearer realm=\"spec-vault-rs\""),
                    );
                }
                return resp;
            }
        };
        let (operation, req_scopes, ref_name) = classify_vault_route(&method, pathname);
        let vault_key = headers
            .get("x-vault-key")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Err(denial) = authorize_vault_operation(
            &principal,
            operation,
            req_scopes,
            vault_key,
            ref_name.as_deref(),
        ) {
            let status = StatusCode::from_u16(denial.status_code).unwrap_or(StatusCode::FORBIDDEN);
            return json_resp(
                status,
                json!({
                    "error": denial.code,
                    "detail": denial.detail,
                    "surface": "vault",
                }),
            );
        }
    } else if let Some(expected_token) = &state.auth_token {
        if expected_token.trim().is_empty() {
            return json_resp(StatusCode::UNAUTHORIZED, json!({ "error": "UNAUTHORIZED" }));
        }
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let expected_header = format!("Bearer {}", expected_token);
        if !constant_time_eq(auth.as_bytes(), expected_header.as_bytes()) {
            return json_resp(StatusCode::UNAUTHORIZED, json!({ "error": "UNAUTHORIZED" }));
        }
    }

    if method == Method::GET && pathname == "/v1/vault/health" {
        let guard = state.store.lock().await;
        match guard.list_refs(None) {
            Ok(refs) => {
                return json_resp(
                    StatusCode::OK,
                    json!({
                        "ok": true,
                        "protocol": SPEC_VAULT_SYNC_PROTOCOL,
                        "refs": refs.len(),
                    }),
                )
            }
            Err(e) => {
                return json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                )
            }
        }
    }

    if method == Method::GET && pathname == "/v1/vault/refs" {
        let guard = state.store.lock().await;
        match guard.list_refs(None) {
            Ok(refs) => return json_resp(StatusCode::OK, json!(RefsListResponse { refs })),
            Err(e) => {
                return json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                )
            }
        }
    }

    if let Some(encoded_ref) = pathname.strip_prefix("/v1/vault/refs/") {
        let ref_name = match decode_path_segment(encoded_ref) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        if !is_valid_ref_name(&ref_name) {
            return json_resp(
                StatusCode::BAD_REQUEST,
                json!({ "error": "INVALID_REF_NAME" }),
            );
        }
        if method == Method::GET {
            let guard = state.store.lock().await;
            return match guard.get_ref(&ref_name) {
                Ok(Some(r)) => json_resp(StatusCode::OK, json!(r)),
                Ok(None) => json_resp(StatusCode::NOT_FOUND, json!({ "error": "REF_NOT_FOUND" })),
                Err(e) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                ),
            };
        }
        if method == Method::POST {
            let parsed: UpdateRefCasBody = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(e) => {
                    return json_resp(
                        StatusCode::BAD_REQUEST,
                        json!({ "error": "INVALID_JSON", "detail": e.to_string() }),
                    )
                }
            };
            if !is_valid_b3(&parsed.commit_id) {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "INVALID_COMMIT_ID" }),
                );
            }
            if let Some(exp) = &parsed.expected_commit_id {
                if !is_valid_b3(exp) {
                    return json_resp(
                        StatusCode::BAD_REQUEST,
                        json!({ "error": "INVALID_EXPECTED_COMMIT_ID" }),
                    );
                }
            }
            let mut guard = state.store.lock().await;
            return match guard.update_ref_cas(
                &ref_name,
                parsed.kind,
                &parsed.commit_id,
                parsed.expected_commit_id.as_deref(),
            ) {
                Ok(cas) => {
                    let status = if cas.ok {
                        StatusCode::OK
                    } else {
                        StatusCode::CONFLICT
                    };
                    json_resp(status, json!(cas))
                }
                Err(e) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                ),
            };
        }
    }

    if method == Method::POST && pathname == "/v1/vault/objects/missing" {
        let parsed: MissingBlobsBody = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "INVALID_DIGESTS_LIST" }),
                )
            }
        };
        if parsed.digests.len() > MAX_MISSING_DIGESTS {
            return json_resp(
                StatusCode::BAD_REQUEST,
                json!({
                    "error": "TOO_MANY_DIGESTS",
                    "detail": format!("digests length {} exceeds limit {}", parsed.digests.len(), MAX_MISSING_DIGESTS)
                }),
            );
        }
        let guard = state.store.lock().await;
        let mut missing = Vec::new();
        for digest in parsed.digests {
            if !is_valid_b3(&digest) {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": format!("INVALID_DIGEST:{}", digest) }),
                );
            }
            match guard.has_blob(&digest) {
                Ok(false) => missing.push(digest),
                Ok(true) => {}
                Err(e) => {
                    return json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                    )
                }
            }
        }
        return json_resp(StatusCode::OK, json!({ "missing": missing }));
    }

    if let Some(encoded_digest) = pathname.strip_prefix("/v1/vault/objects/") {
        let digest = match decode_path_segment(encoded_digest) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        if !is_valid_b3(&digest) {
            return json_resp(
                StatusCode::BAD_REQUEST,
                json!({ "error": "INVALID_DIGEST" }),
            );
        }
        if method == Method::GET {
            let hex_part = &digest[3..];
            let blob_path = state.objects_dir.join(&hex_part[0..2]).join(hex_part);
            return match tokio::fs::read(&blob_path).await {
                Ok(bytes) => {
                    let mut res = Response::new(Body::from(bytes));
                    *res.status_mut() = StatusCode::OK;
                    res.headers_mut().insert(
                        HeaderName::from_static("content-type"),
                        HeaderValue::from_static("application/octet-stream"),
                    );
                    res.headers_mut().insert(
                        HeaderName::from_static("x-spec-vault-protocol"),
                        HeaderValue::from_static(SPEC_VAULT_SYNC_PROTOCOL),
                    );
                    res
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    json_resp(StatusCode::NOT_FOUND, json!({ "error": "BLOB_NOT_FOUND" }))
                }
                Err(e) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                ),
            };
        }
        if method == Method::PUT {
            let computed = blake3_seal_bytes(&body);
            if computed != digest {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    json!({
                        "error": "BLOB_DIGEST_MISMATCH",
                        "detail": format!("Expected {}, got {}", digest, computed)
                    }),
                );
            }
            let hex_part = &digest[3..];
            let blob_path = state.objects_dir.join(&hex_part[0..2]).join(hex_part);
            if !tokio::fs::try_exists(&blob_path).await.unwrap_or(false) {
                if let Some(parent) = blob_path.parent() {
                    if let Err(e) = tokio::fs::create_dir_all(parent).await {
                        return json_resp(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                        );
                    }
                }
                let tmp_path = blob_path.with_extension(format!("tmp-{}", Uuid::new_v4()));
                if let Err(e) = tokio::fs::write(&tmp_path, &body).await {
                    return json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                    );
                }
                if let Err(e) = tokio::fs::rename(&tmp_path, &blob_path).await {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                    );
                }
            }
            return json_resp(StatusCode::CREATED, json!({ "ok": true, "digest": digest }));
        }
    }

    if method == Method::POST && pathname == "/v1/vault/commits" {
        let commit: VaultCommitRecord = match serde_json::from_slice(&body) {
            Ok(c) => c,
            Err(e) => {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "INVALID_COMMIT", "detail": e.to_string() }),
                )
            }
        };
        let mut guard = state.store.lock().await;
        return match guard.put_commit(&commit) {
            Ok(()) => json_resp(
                StatusCode::CREATED,
                json!({ "ok": true, "commitId": commit.commit_id }),
            ),
            Err(
                e @ (VaultStoreError::UnsafePath(_)
                | VaultStoreError::InvalidDigest(_)
                | VaultStoreError::InvalidPack(_)),
            ) => json_resp(
                StatusCode::BAD_REQUEST,
                json!({ "error": "INVALID_PAYLOAD", "detail": e.to_string() }),
            ),
            Err(e) => json_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
            ),
        };
    }

    if let Some(tail) = pathname.strip_prefix("/v1/vault/commits/") {
        if method == Method::GET {
            if let Some(encoded_id) = tail.strip_suffix("/ancestors") {
                let commit_id = match decode_path_segment(encoded_id) {
                    Ok(v) => v,
                    Err(resp) => return resp,
                };
                if !is_valid_b3(&commit_id) {
                    return json_resp(
                        StatusCode::BAD_REQUEST,
                        json!({ "error": "INVALID_COMMIT_ID" }),
                    );
                }
                let guard = state.store.lock().await;
                return match guard.get_ancestors(&commit_id) {
                    Ok(ancestors) => json_resp(StatusCode::OK, json!({ "ancestors": ancestors })),
                    Err(e) => json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                    ),
                };
            }
            let commit_id = match decode_path_segment(tail) {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            if !is_valid_b3(&commit_id) {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "INVALID_COMMIT_ID" }),
                );
            }
            let guard = state.store.lock().await;
            return match guard.get_commit(&commit_id) {
                Ok(Some(c)) => json_resp(StatusCode::OK, json!(c)),
                Ok(None) => json_resp(
                    StatusCode::NOT_FOUND,
                    json!({ "error": "COMMIT_NOT_FOUND" }),
                ),
                Err(e) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                ),
            };
        }
    }

    json_resp(StatusCode::NOT_FOUND, json!({ "error": "NOT_FOUND" }))
}

pub fn build_vault_router(state: VaultHttpServerState) -> Router {
    Router::new()
        .fallback(
            |State(st): State<VaultHttpServerState>, req: Request<Body>| async move {
                let (parts, body) = req.into_parts();
                let bytes = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(e) => {
                        return json_resp(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            json!({
                                "error": "PAYLOAD_TOO_LARGE",
                                "detail": e.to_string(),
                            }),
                        );
                    }
                };
                handle_vault_request(State(st), parts.method, parts.uri, parts.headers, bytes)
                    .await
                    .into_response()
            },
        )
        .with_state(state)
}

pub async fn start_vault_http_server(
    store: LocalSqliteVaultStore,
    host: &str,
    port: u16,
    auth_token: Option<String>,
) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let auth_config = AuthConfig::from_optional_secrets(auth_token.clone(), None);
    start_vault_http_server_with_auth(store, host, port, auth_config).await
}

pub async fn start_vault_http_server_with_auth(
    store: LocalSqliteVaultStore,
    host: &str,
    port: u16,
    auth_config: Option<AuthConfig>,
) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind((host, port)).await?;
    let addr = listener.local_addr()?;
    let objects_dir = store.objects_dir.clone();
    let legacy_token = auth_config.as_ref().and_then(|c| c.static_token.clone());
    let router = build_vault_router(VaultHttpServerState {
        store: Arc::new(Mutex::new(store)),
        objects_dir,
        auth_token: legacy_token,
        auth_config: auth_config.map(Arc::new),
    });
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok((addr, handle))
}
