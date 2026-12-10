use crate::hash::blake3_seal_bytes;
use crate::store::LocalSqliteVaultStore;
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

#[derive(Clone)]
pub struct VaultHttpServerState {
    pub store: Arc<Mutex<LocalSqliteVaultStore>>,
    pub objects_dir: PathBuf,
    pub auth_token: Option<String>,
}

fn is_valid_b3(digest: &str) -> bool {
    let Some(hex_part) = digest.strip_prefix("b3:") else {
        return false;
    };
    hex_part.len() == 64 && hex_part.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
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

async fn handle_vault_request(
    State(state): State<VaultHttpServerState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    if let Some(expected_token) = &state.auth_token {
        let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
        if auth != Some(format!("Bearer {}", expected_token).as_str()) {
            return json_resp(StatusCode::UNAUTHORIZED, json!({ "error": "UNAUTHORIZED" }));
        }
    }

    let pathname = uri.path();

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
                    StatusCode::BAD_REQUEST,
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
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                )
            }
        }
    }

    if let Some(encoded_ref) = pathname.strip_prefix("/v1/vault/refs/") {
        let ref_name = percent_decode_str(encoded_ref).decode_utf8_lossy().to_string();
        if ref_name.is_empty() {
            return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "INVALID_REF_NAME" }));
        }
        if method == Method::GET {
            let guard = state.store.lock().await;
            return match guard.get_ref(&ref_name) {
                Ok(Some(r)) => json_resp(StatusCode::OK, json!(r)),
                Ok(None) => json_resp(StatusCode::NOT_FOUND, json!({ "error": "REF_NOT_FOUND" })),
                Err(e) => json_resp(
                    StatusCode::BAD_REQUEST,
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
                return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "INVALID_COMMIT_ID" }));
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
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                ),
            };
        }
    }

    if method == Method::POST && pathname == "/v1/vault/objects/missing" {
        let parsed: MissingBlobsBody = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "INVALID_DIGESTS_LIST" }))
            }
        };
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
                        StatusCode::BAD_REQUEST,
                        json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                    )
                }
            }
        }
        return json_resp(StatusCode::OK, json!({ "missing": missing }));
    }

    if let Some(encoded_digest) = pathname.strip_prefix("/v1/vault/objects/") {
        let digest = percent_decode_str(encoded_digest).decode_utf8_lossy().to_string();
        if !is_valid_b3(&digest) {
            return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "INVALID_DIGEST" }));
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
                    StatusCode::BAD_REQUEST,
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
                            StatusCode::BAD_REQUEST,
                            json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                        );
                    }
                }
                let tmp_path = blob_path.with_extension(format!("tmp-{}", Uuid::new_v4()));
                if let Err(e) = tokio::fs::write(&tmp_path, &body).await {
                    return json_resp(
                        StatusCode::BAD_REQUEST,
                        json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                    );
                }
                if let Err(e) = tokio::fs::rename(&tmp_path, &blob_path).await {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return json_resp(
                        StatusCode::BAD_REQUEST,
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
            Err(e) => json_resp(
                StatusCode::BAD_REQUEST,
                json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
            ),
        };
    }

    if let Some(tail) = pathname.strip_prefix("/v1/vault/commits/") {
        if method == Method::GET {
            if let Some(encoded_id) = tail.strip_suffix("/ancestors") {
                let commit_id = percent_decode_str(encoded_id).decode_utf8_lossy().to_string();
                if !is_valid_b3(&commit_id) {
                    return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "INVALID_COMMIT_ID" }));
                }
                let guard = state.store.lock().await;
                return match guard.get_ancestors(&commit_id) {
                    Ok(ancestors) => json_resp(StatusCode::OK, json!({ "ancestors": ancestors })),
                    Err(e) => json_resp(
                        StatusCode::BAD_REQUEST,
                        json!({ "error": "INTERNAL_ERROR", "detail": e.to_string() }),
                    ),
                };
            }
            let commit_id = percent_decode_str(tail).decode_utf8_lossy().to_string();
            if !is_valid_b3(&commit_id) {
                return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "INVALID_COMMIT_ID" }));
            }
            let guard = state.store.lock().await;
            return match guard.get_commit(&commit_id) {
                Ok(Some(c)) => json_resp(StatusCode::OK, json!(c)),
                Ok(None) => json_resp(StatusCode::NOT_FOUND, json!({ "error": "COMMIT_NOT_FOUND" })),
                Err(e) => json_resp(
                    StatusCode::BAD_REQUEST,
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
                let bytes = axum::body::to_bytes(body, 128 * 1024 * 1024)
                    .await
                    .unwrap_or_default();
                handle_vault_request(
                    State(st),
                    parts.method,
                    parts.uri,
                    parts.headers,
                    bytes,
                )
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
    let listener = TcpListener::bind((host, port)).await?;
    let addr = listener.local_addr()?;
    let objects_dir = store.objects_dir.clone();
    let router = build_vault_router(VaultHttpServerState {
        store: Arc::new(Mutex::new(store)),
        objects_dir,
        auth_token,
    });
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok((addr, handle))
}
