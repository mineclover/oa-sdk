use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

pub const SIGNED_TOKEN_PREFIX: &str = "oa1";
pub const DEFAULT_CLOCK_SKEW_SEC: i64 = 30;

// ============================================================================
// Zero-Dependency FIPS 180-4 SHA-256 & RFC 2104 HMAC-SHA256
// ============================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block_key = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        block_key[..32].copy_from_slice(&hashed);
    } else {
        block_key[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= block_key[i];
        opad[i] ^= block_key[i];
    }

    let mut inner = Vec::with_capacity(64 + message.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(message);
    let inner_hash = sha256(&inner);

    let mut outer = Vec::with_capacity(64 + 32);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff: usize = a.len() ^ b.len();
    for i in 0..max_len {
        let ab = *a.get(i).unwrap_or(&0) as usize;
        let bb = *b.get(i).unwrap_or(&0) as usize;
        diff |= ab ^ bb;
    }
    diff == 0
}

// ============================================================================
// Base64URL (RFC 4648 without padding)
// ============================================================================

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn encode_base64url(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 4).div_ceil(3));
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i] as u32;
        let has1 = i + 1 < bytes.len();
        let has2 = i + 2 < bytes.len();
        let b1 = if has1 { bytes[i + 1] as u32 } else { 0 };
        let b2 = if has2 { bytes[i + 2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64URL_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if has1 {
            out.push(B64URL_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        }
        if has2 {
            out.push(B64URL_ALPHABET[(triple & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

fn b64url_val(b: u8) -> Option<u32> {
    match b {
        b'A'..=b'Z' => Some((b - b'A') as u32),
        b'a'..=b'z' => Some((b - b'a' + 26) as u32),
        b'0'..=b'9' => Some((b - b'0' + 52) as u32),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

pub fn decode_base64url(encoded: &str) -> Option<Vec<u8>> {
    let bytes = encoded.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 == 1 {
        return None;
    }
    let out_len = (bytes.len() * 3) / 4;
    let mut out = Vec::with_capacity(out_len);
    let mut i = 0;
    while i < bytes.len() {
        let c0 = b64url_val(bytes[i])?;
        let c1 = b64url_val(bytes[i + 1])?;
        let has2 = i + 2 < bytes.len();
        let has3 = i + 3 < bytes.len();
        let c2 = if has2 { b64url_val(bytes[i + 2])? } else { 0 };
        let c3 = if has3 { b64url_val(bytes[i + 3])? } else { 0 };
        // Enforce RFC 4648 §3.5 canonical non-zero trailing bit rejection (prevents signature malleability)
        if !has2 && (c1 & 0x0f) != 0 {
            return None;
        }
        if has2 && !has3 && (c2 & 0x03) != 0 {
            return None;
        }
        let triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        out.push(((triple >> 16) & 0xff) as u8);
        if has2 && out.len() < out_len {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if has3 && out.len() < out_len {
            out.push((triple & 0xff) as u8);
        }
        i += 4;
    }
    Some(out)
}

// ============================================================================
// Wire-Compatible `oa1.<payload>.<sig>` Claims & Authorization Engine
// ============================================================================

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthVaultPolicy {
    pub allow_vault_keys: Option<Vec<String>>,
    pub allow_refs: Option<Vec<String>>,
    pub deny_refs: Option<Vec<String>>,
    pub operations: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthMcpPolicy {
    pub allow_servers: Option<Vec<String>>,
    pub allow_tools: Option<Vec<String>>,
    pub deny_tools: Option<Vec<String>>,
    pub allow_resources: Option<Vec<String>>,
    pub operations: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedAuthTokenClaims {
    pub v: u32,
    pub sub: String,
    pub scopes: Vec<String>,
    pub surfaces: Option<Vec<String>>,
    pub tenants: Option<Vec<String>>,
    pub vault: Option<AuthVaultPolicy>,
    pub mcp: Option<AuthMcpPolicy>,
    pub iat: i64,
    pub exp: i64,
    pub nbf: Option<i64>,
    pub jti: String,
    pub kid: Option<String>,
    pub iss: Option<String>,
    pub aud: Option<String>,
}

#[derive(Debug, Clone)]
pub struct VerifiedPrincipal {
    pub id: String,
    pub scopes: Vec<String>,
    pub surfaces: Option<Vec<String>>,
    pub tenants: Option<Vec<String>>,
    pub vault: Option<AuthVaultPolicy>,
    pub mcp: Option<AuthMcpPolicy>,
}

#[derive(Debug, Clone, Default)]
pub struct AuthConfig {
    pub static_token: Option<String>,
    pub signing_keys: HashMap<String, String>,
    pub clock_skew_sec: i64,
}

impl AuthConfig {
    pub fn is_enabled(&self) -> bool {
        self.static_token.is_some() || !self.signing_keys.is_empty()
    }

    pub fn from_optional_secrets(
        static_token: Option<String>,
        signing_secret: Option<String>,
    ) -> Option<Self> {
        let mut signing_keys = HashMap::new();
        if let Some(secret) = signing_secret {
            signing_keys.insert("default".to_string(), secret);
        }
        if static_token.is_none() && signing_keys.is_empty() {
            return None;
        }
        Some(Self {
            static_token,
            signing_keys,
            clock_skew_sec: DEFAULT_CLOCK_SKEW_SEC,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthDenial {
    pub status_code: u16,
    pub json_rpc_code: i64,
    pub code: &'static str,
    pub detail: String,
}

fn unauth(code: &'static str, detail: impl Into<String>) -> AuthDenial {
    AuthDenial {
        status_code: 401,
        json_rpc_code: -32001,
        code,
        detail: detail.into(),
    }
}

fn forbidden(code: &'static str, detail: impl Into<String>) -> AuthDenial {
    AuthDenial {
        status_code: 403,
        json_rpc_code: -32003,
        code,
        detail: detail.into(),
    }
}

pub fn now_epoch_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn issue_signed_token(claims: &SignedAuthTokenClaims, secret: &str) -> Result<String, String> {
    if secret.trim().is_empty() {
        return Err("Signing secret is empty".to_string());
    }
    let payload_json = serde_json::to_vec(claims).map_err(|e| e.to_string())?;
    let payload_b64 = encode_base64url(&payload_json);
    let signing_input = format!("{}.{}", SIGNED_TOKEN_PREFIX, payload_b64);
    let sig = hmac_sha256(secret.as_bytes(), signing_input.as_bytes());
    let sig_b64 = encode_base64url(&sig);
    Ok(format!("{}.{}", signing_input, sig_b64))
}

pub fn parse_bearer_token(header_val: &str) -> Option<&str> {
    let trimmed = header_val.trim();
    let rest = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))?;
    let token = rest.trim();
    if token.is_empty() || token.contains(char::is_whitespace) {
        None
    } else {
        Some(token)
    }
}

pub fn scope_satisfies(granted: &str, required: &str) -> bool {
    let g = granted.trim();
    let r = required.trim();
    if g.is_empty() || r.is_empty() {
        return false;
    }
    if g == "*" || g == r {
        return true;
    }
    if let Some(prefix) = g.strip_suffix(":*") {
        return r == prefix || r.starts_with(&format!("{}:", prefix));
    }
    r.starts_with(&format!("{}:", g))
}

pub fn has_any_scope(granted_scopes: &[String], required_any: &[&str]) -> bool {
    required_any
        .iter()
        .any(|req| granted_scopes.iter().any(|g| scope_satisfies(g, req)))
}

fn match_wildcard_pattern(value: &str, pattern: &str) -> bool {
    let p = pattern.trim();
    if p.is_empty() {
        return false;
    }
    if p == "*" || p == "**" || p == value {
        return true;
    }
    // Simple deterministic '*' and '?' wildcard matcher
    let v_chars: Vec<char> = value.chars().collect();
    let p_chars: Vec<char> = p.chars().collect();
    let (mut vi, mut pi) = (0usize, 0usize);
    let (mut star_pi, mut star_vi) = (None::<usize>, 0usize);
    while vi < v_chars.len() {
        if pi < p_chars.len() && (p_chars[pi] == '?' || p_chars[pi] == v_chars[vi]) {
            vi += 1;
            pi += 1;
        } else if pi < p_chars.len() && p_chars[pi] == '*' {
            star_pi = Some(pi);
            star_vi = vi;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_vi += 1;
            vi = star_vi;
        } else {
            return false;
        }
    }
    while pi < p_chars.len() && p_chars[pi] == '*' {
        pi += 1;
    }
    pi == p_chars.len()
}

fn matches_any(value: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| match_wildcard_pattern(value, p))
}

pub fn authenticate_token(
    config: &AuthConfig,
    raw_token: &str,
    now_sec: i64,
) -> Result<VerifiedPrincipal, AuthDenial> {
    let token = raw_token.trim();
    if token.is_empty() {
        return Err(unauth("UNAUTHORIZED", "Missing authentication token."));
    }

    if token.starts_with("oa1.") {
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() != 3
            || parts[0] != SIGNED_TOKEN_PREFIX
            || parts[1].is_empty()
            || parts[2].is_empty()
        {
            return Err(unauth("INVALID_CREDENTIAL", "Malformed oa1 token format."));
        }
        let payload_bytes = decode_base64url(parts[1])
            .ok_or_else(|| unauth("INVALID_CREDENTIAL", "Invalid base64url token payload."))?;
        let claims: SignedAuthTokenClaims = serde_json::from_slice(&payload_bytes)
            .map_err(|_| unauth("INVALID_CREDENTIAL", "Invalid oa1 token JSON claims."))?;
        if claims.v != 1 || claims.sub.trim().is_empty() || claims.jti.trim().is_empty() {
            return Err(unauth(
                "INVALID_CREDENTIAL",
                "Invalid oa1 token version or claims.",
            ));
        }
        let provided_sig = decode_base64url(parts[2])
            .filter(|s| s.len() == 32)
            .ok_or_else(|| unauth("INVALID_SIGNATURE", "Invalid oa1 signature encoding."))?;

        let mut candidates: Vec<&str> = Vec::new();
        if let Some(kid) = &claims.kid {
            match config.signing_keys.get(kid) {
                Some(sec) if !sec.trim().is_empty() => candidates.push(sec.as_str()),
                _ => {
                    return Err(unauth(
                        "UNKNOWN_SIGNING_KEY",
                        format!("Unknown signing key id '{}'.", kid),
                    ));
                }
            }
        } else {
            for sec in config.signing_keys.values() {
                if !sec.trim().is_empty() {
                    candidates.push(sec.as_str());
                }
            }
        }

        if candidates.is_empty() {
            return Err(unauth(
                "UNKNOWN_SIGNING_KEY",
                "No HMAC-SHA256 signing keys configured.",
            ));
        }

        let signing_input = format!("{}.{}", SIGNED_TOKEN_PREFIX, parts[1]);
        let mut sig_ok = false;
        for secret in candidates {
            let expected = hmac_sha256(secret.as_bytes(), signing_input.as_bytes());
            if constant_time_eq(&provided_sig, &expected) {
                sig_ok = true;
                break;
            }
        }
        if !sig_ok {
            return Err(unauth(
                "INVALID_SIGNATURE",
                "Signed token signature verification failed.",
            ));
        }

        let skew = config.clock_skew_sec;
        if now_sec - skew >= claims.exp {
            return Err(unauth(
                "TOKEN_EXPIRED",
                format!("Signed token expired at {}.", claims.exp),
            ));
        }
        if let Some(nbf) = claims.nbf {
            if now_sec + skew < nbf {
                return Err(unauth(
                    "TOKEN_NOT_YET_VALID",
                    format!("Signed token not valid before {}.", nbf),
                ));
            }
        }

        return Ok(VerifiedPrincipal {
            id: claims.sub,
            scopes: claims.scopes,
            surfaces: claims.surfaces,
            tenants: claims.tenants,
            vault: claims.vault,
            mcp: claims.mcp,
        });
    }

    if let Some(expected) = &config.static_token {
        if expected.trim().is_empty() {
            return Err(unauth("UNAUTHORIZED", "Static auth token is empty."));
        }
        if constant_time_eq(token.as_bytes(), expected.as_bytes()) {
            return Ok(VerifiedPrincipal {
                id: "static-bearer".to_string(),
                scopes: vec!["*".to_string()],
                surfaces: None,
                tenants: None,
                vault: None,
                mcp: None,
            });
        }
    }

    Err(unauth("UNAUTHORIZED", "Invalid authentication credential."))
}

pub fn authorize_vault_operation(
    principal: &VerifiedPrincipal,
    operation: &str,
    required_any_scopes: &[&str],
    vault_key: Option<&str>,
    ref_name: Option<&str>,
) -> Result<(), AuthDenial> {
    if let Some(surfaces) = &principal.surfaces {
        if !surfaces.is_empty() && !surfaces.iter().any(|s| s == "vault") {
            return Err(forbidden(
                "SURFACE_FORBIDDEN",
                format!(
                    "Principal '{}' is not permitted on surface 'vault'.",
                    principal.id
                ),
            ));
        }
    }
    if let (Some(vk), Some(tenants)) = (vault_key, &principal.tenants) {
        if !tenants.is_empty() && !matches_any(vk, tenants) {
            return Err(forbidden(
                "TENANT_FORBIDDEN",
                format!(
                    "Principal '{}' is not permitted for tenant '{}'.",
                    principal.id, vk
                ),
            ));
        }
    }
    if !required_any_scopes.is_empty() && !has_any_scope(&principal.scopes, required_any_scopes) {
        return Err(forbidden(
            "SCOPE_DENIED",
            format!(
                "Principal '{}' lacks required vault scope ({:?}).",
                principal.id, required_any_scopes
            ),
        ));
    }
    if let Some(vp) = &principal.vault {
        if let Some(ops) = &vp.operations {
            if !ops.is_empty() && !ops.iter().any(|o| o == operation) {
                return Err(forbidden(
                    "OPERATION_DENIED",
                    format!("Vault operation '{}' is denied.", operation),
                ));
            }
        }
        if let (Some(vk), Some(allow_keys)) = (vault_key, &vp.allow_vault_keys) {
            if !allow_keys.is_empty() && !matches_any(vk, allow_keys) {
                return Err(forbidden(
                    "VAULT_KEY_DENIED",
                    format!("Vault key '{}' is not permitted.", vk),
                ));
            }
        }
        if let Some(rn) = ref_name {
            if let Some(deny_refs) = &vp.deny_refs {
                if !deny_refs.is_empty() && matches_any(rn, deny_refs) {
                    return Err(forbidden(
                        "REF_DENIED",
                        format!("Vault ref '{}' is explicitly denied.", rn),
                    ));
                }
            }
            if let Some(allow_refs) = &vp.allow_refs {
                if !allow_refs.is_empty() && !matches_any(rn, allow_refs) {
                    return Err(forbidden(
                        "REF_DENIED",
                        format!("Vault ref '{}' is not in allowRefs.", rn),
                    ));
                }
            }
        }
    }
    Ok(())
}

pub fn authorize_mcp_operation(
    principal: &VerifiedPrincipal,
    operation: &str,
    required_scope: &str,
    server_id: &str,
    tool_name: Option<&str>,
) -> Result<(), AuthDenial> {
    if let Some(surfaces) = &principal.surfaces {
        if !surfaces.is_empty() && !surfaces.iter().any(|s| s == "mcp") {
            return Err(forbidden(
                "SURFACE_FORBIDDEN",
                format!(
                    "Principal '{}' is not permitted on surface 'mcp'.",
                    principal.id
                ),
            ));
        }
    }
    if !has_any_scope(&principal.scopes, &[required_scope]) {
        return Err(forbidden(
            "SCOPE_DENIED",
            format!(
                "Principal '{}' lacks required MCP scope '{}'.",
                principal.id, required_scope
            ),
        ));
    }
    if let Some(mp) = &principal.mcp {
        if let Some(ops) = &mp.operations {
            if !ops.is_empty() && !ops.iter().any(|o| o == operation) {
                return Err(forbidden(
                    "OPERATION_DENIED",
                    format!("MCP operation '{}' is denied.", operation),
                ));
            }
        }
        if let Some(allow_servers) = &mp.allow_servers {
            if !allow_servers.is_empty() && !matches_any(server_id, allow_servers) {
                return Err(forbidden(
                    "SERVER_DENIED",
                    format!("MCP server '{}' is not permitted.", server_id),
                ));
            }
        }
        if let Some(tn) = tool_name {
            if let Some(deny_tools) = &mp.deny_tools {
                if !deny_tools.is_empty() && matches_any(tn, deny_tools) {
                    return Err(forbidden(
                        "TOOL_DENIED",
                        format!("MCP tool '{}' is explicitly denied.", tn),
                    ));
                }
            }
            if let Some(allow_tools) = &mp.allow_tools {
                if !allow_tools.is_empty() && !matches_any(tn, allow_tools) {
                    return Err(forbidden(
                        "TOOL_DENIED",
                        format!("MCP tool '{}' is not in allowTools.", tn),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Extracts optional credential from JSON-RPC `params._meta.authorization` or `params._auth`
/// and strips it from `params` so tool handlers never observe raw tokens.
pub fn extract_and_strip_jsonrpc_token(params: &mut Value) -> Option<String> {
    let obj = params.as_object_mut()?;
    let mut found: Option<String> = None;

    if let Some(meta_val) = obj.get_mut("_meta") {
        if let Some(meta_obj) = meta_val.as_object_mut() {
            if let Some(auth_val) = meta_obj.remove("authorization") {
                if let Some(s) = auth_val.as_str() {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        found = Some(parse_bearer_token(trimmed).unwrap_or(trimmed).to_string());
                    }
                }
            } else if let Some(tok_val) = meta_obj.remove("authToken") {
                if let Some(s) = tok_val.as_str() {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        found = Some(parse_bearer_token(trimmed).unwrap_or(trimmed).to_string());
                    }
                }
            }
            if meta_obj.is_empty() {
                obj.remove("_meta");
            }
        }
    }

    if let Some(auth_val) = obj.remove("_auth") {
        if found.is_none() {
            if let Some(s) = auth_val.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    found = Some(parse_bearer_token(trimmed).unwrap_or(trimmed).to_string());
                }
            }
        }
    }

    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{:02x}", b)).collect()
    }

    #[test]
    fn rfc4231_hmac_sha256_test_vectors() {
        // RFC 4231 Test Case 2: Key = "Jefe", Data = "what do ya want for nothing?"
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            to_hex(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // RFC 4231 Test Case 1: Key = 20 bytes of 0x0b, Data = "Hi There"
        let mac1 = hmac_sha256(&[0x0bu8; 20], b"Hi There");
        assert_eq!(
            to_hex(&mac1),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn signed_token_issue_verify_expiry_and_scope_acl() {
        let now = 1_800_000_000i64;
        let claims = SignedAuthTokenClaims {
            v: 1,
            sub: "agent:reviewer".to_string(),
            scopes: vec![
                "vault:read".to_string(),
                "mcp:tools:call:vault_scan".to_string(),
            ],
            surfaces: Some(vec!["vault".to_string(), "mcp".to_string()]),
            tenants: Some(vec!["tenant-a".to_string()]),
            vault: Some(AuthVaultPolicy {
                allow_vault_keys: Some(vec!["tenant-a".to_string()]),
                allow_refs: Some(vec!["main".to_string(), "draft/*".to_string()]),
                deny_refs: Some(vec!["draft/secret*".to_string()]),
                operations: Some(vec!["health".to_string(), "read".to_string()]),
            }),
            mcp: Some(AuthMcpPolicy {
                allow_servers: Some(vec!["spec-vault-rs".to_string()]),
                allow_tools: Some(vec!["vault_scan".to_string(), "vault_status".to_string()]),
                deny_tools: Some(vec!["vault_status".to_string()]),
                allow_resources: None,
                operations: Some(vec![
                    "connect".to_string(),
                    "tools-list".to_string(),
                    "tools-call".to_string(),
                ]),
            }),
            iat: now,
            exp: now + 300,
            nbf: None,
            jti: "jti-rust-1".to_string(),
            kid: Some("default".to_string()),
            iss: Some("oa-auth".to_string()),
            aud: None,
        };
        let secret = "super-secret-signing-key-2026";
        let token = issue_signed_token(&claims, secret).unwrap();
        let cfg = AuthConfig::from_optional_secrets(None, Some(secret.to_string())).unwrap();

        let principal = authenticate_token(&cfg, &token, now + 10).unwrap();
        assert_eq!(principal.id, "agent:reviewer");

        // Vault read allowed on tenant-a & main, denied on tenant-b, denied on write, denied on draft/secret-1
        assert!(authorize_vault_operation(
            &principal,
            "read",
            &["vault:read"],
            Some("tenant-a"),
            Some("main")
        )
        .is_ok());
        assert_eq!(
            authorize_vault_operation(
                &principal,
                "read",
                &["vault:read"],
                Some("tenant-b"),
                Some("main")
            )
            .unwrap_err()
            .code,
            "TENANT_FORBIDDEN"
        );
        assert_eq!(
            authorize_vault_operation(
                &principal,
                "write",
                &["vault:write"],
                Some("tenant-a"),
                None
            )
            .unwrap_err()
            .code,
            "SCOPE_DENIED"
        );
        assert_eq!(
            authorize_vault_operation(
                &principal,
                "read",
                &["vault:read"],
                Some("tenant-a"),
                Some("draft/secret-1")
            )
            .unwrap_err()
            .code,
            "REF_DENIED"
        );

        // MCP tool allow/deny precedence
        assert!(authorize_mcp_operation(
            &principal,
            "tools-call",
            "mcp:tools:call:vault_scan",
            "spec-vault-rs",
            Some("vault_scan")
        )
        .is_ok());
        assert_eq!(
            authorize_mcp_operation(
                &principal,
                "tools-call",
                "mcp:tools:call:vault_status",
                "spec-vault-rs",
                Some("vault_status")
            )
            .unwrap_err()
            .code,
            "SCOPE_DENIED"
        );

        // Expired token rejected
        assert_eq!(
            authenticate_token(&cfg, &token, now + 400)
                .unwrap_err()
                .code,
            "TOKEN_EXPIRED"
        );

        // Tampered token rejected
        let tampered = format!("{}X", &token[..token.len() - 1]);
        assert_eq!(
            authenticate_token(&cfg, &tampered, now + 10)
                .unwrap_err()
                .code,
            "INVALID_SIGNATURE"
        );
    }
}
