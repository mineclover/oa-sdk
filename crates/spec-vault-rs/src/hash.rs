use crate::types::{VaultFileEntry, VaultProvenance, VaultSectionEntry};
use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

pub const HASH_SPEC_ID: &str = "hash-spec/v1";
const RAPID_DEFAULT_SEED: u64 = 0;

const RAPID_SECRET: [u64; 8] = [
    0x2d358dccaa6c78a5,
    0x8bb84b93962eacc9,
    0x4b33a62ed433d4a3,
    0x4d5a2da51de1aa47,
    0xa0761d6478bd642f,
    0xe7037ed1a0b428db,
    0x90ed1765281c388c,
    0xaaaaaaaaaaaaaaaa,
];

#[inline]
fn rapid_mum(a: u64, b: u64) -> (u64, u64) {
    let product = (a as u128).wrapping_mul(b as u128);
    (product as u64, (product >> 64) as u64)
}

#[inline]
fn rapid_mix(a: u64, b: u64) -> u64 {
    let (lo, hi) = rapid_mum(a, b);
    lo ^ hi
}

#[inline]
fn read_u32_le(bytes: &[u8], offset: usize) -> u64 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ]) as u64
}

#[inline]
fn read_u64_le(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7],
    ])
}

/// Bit-exact Rust implementation of `rapidHashV3` (`RAPIDHASH_FAST`, seed `0`).
pub fn rapid_hash_v3(bytes: &[u8], seed: u64) -> u64 {
    let len = bytes.len();
    let mut s = seed;
    s ^= rapid_mix(s ^ RAPID_SECRET[2], RAPID_SECRET[1]);

    let mut a: u64 = 0;
    let mut b: u64 = 0;
    let mut i = len;
    let mut p = 0;

    if len <= 16 {
        if len >= 4 {
            s ^= len as u64;
            if len >= 8 {
                a = read_u64_le(bytes, 0);
                b = read_u64_le(bytes, len - 8);
            } else {
                a = read_u32_le(bytes, 0);
                b = read_u32_le(bytes, len - 4);
            }
        } else if len > 0 {
            a = ((bytes[0] as u64) << 45) | (bytes[len - 1] as u64);
            b = bytes[len >> 1] as u64;
        }
    } else {
        if len > 112 {
            let mut see1 = s;
            let mut see2 = s;
            let mut see3 = s;
            let mut see4 = s;
            let mut see5 = s;
            let mut see6 = s;
            while i > 112 {
                s = rapid_mix(
                    read_u64_le(bytes, p) ^ RAPID_SECRET[0],
                    read_u64_le(bytes, p + 8) ^ s,
                );
                see1 = rapid_mix(
                    read_u64_le(bytes, p + 16) ^ RAPID_SECRET[1],
                    read_u64_le(bytes, p + 24) ^ see1,
                );
                see2 = rapid_mix(
                    read_u64_le(bytes, p + 32) ^ RAPID_SECRET[2],
                    read_u64_le(bytes, p + 40) ^ see2,
                );
                see3 = rapid_mix(
                    read_u64_le(bytes, p + 48) ^ RAPID_SECRET[3],
                    read_u64_le(bytes, p + 56) ^ see3,
                );
                see4 = rapid_mix(
                    read_u64_le(bytes, p + 64) ^ RAPID_SECRET[4],
                    read_u64_le(bytes, p + 72) ^ see4,
                );
                see5 = rapid_mix(
                    read_u64_le(bytes, p + 80) ^ RAPID_SECRET[5],
                    read_u64_le(bytes, p + 88) ^ see5,
                );
                see6 = rapid_mix(
                    read_u64_le(bytes, p + 96) ^ RAPID_SECRET[6],
                    read_u64_le(bytes, p + 104) ^ see6,
                );
                p += 112;
                i -= 112;
            }
            s ^= see1;
            see2 ^= see3;
            see4 ^= see5;
            s ^= see6;
            see2 ^= see4;
            s ^= see2;
        }

        if i > 16 {
            s = rapid_mix(
                read_u64_le(bytes, p) ^ RAPID_SECRET[2],
                read_u64_le(bytes, p + 8) ^ s,
            );
            if i > 32 {
                s = rapid_mix(
                    read_u64_le(bytes, p + 16) ^ RAPID_SECRET[2],
                    read_u64_le(bytes, p + 24) ^ s,
                );
                if i > 48 {
                    s = rapid_mix(
                        read_u64_le(bytes, p + 32) ^ RAPID_SECRET[1],
                        read_u64_le(bytes, p + 40) ^ s,
                    );
                    if i > 64 {
                        s = rapid_mix(
                            read_u64_le(bytes, p + 48) ^ RAPID_SECRET[1],
                            read_u64_le(bytes, p + 56) ^ s,
                        );
                        if i > 80 {
                            s = rapid_mix(
                                read_u64_le(bytes, p + 64) ^ RAPID_SECRET[2],
                                read_u64_le(bytes, p + 72) ^ s,
                            );
                            if i > 96 {
                                s = rapid_mix(
                                    read_u64_le(bytes, p + 80) ^ RAPID_SECRET[1],
                                    read_u64_le(bytes, p + 88) ^ s,
                                );
                            }
                        }
                    }
                }
            }
        }

        a = read_u64_le(bytes, p + i - 16) ^ (i as u64);
        b = read_u64_le(bytes, p + i - 8);
    }

    a ^= RAPID_SECRET[1];
    b ^= s;
    let (ma, mb) = rapid_mum(a, b);
    rapid_mix(ma ^ RAPID_SECRET[7], mb ^ RAPID_SECRET[1] ^ (i as u64))
}

pub fn format_rapid_hash_v3(digest: u64) -> String {
    format!("rh3:{:016x}", digest)
}

pub fn blake3_seal_bytes(bytes: &[u8]) -> String {
    let hash = blake3::hash(bytes);
    format!("b3:{}", hash.to_hex())
}

pub fn normalize_hash_spec_text(raw: &str) -> String {
    let nfc: String = raw.nfc().collect();
    let crlf = nfc.replace("\r\n", "\n").replace('\r', "\n");
    let stripped_lines: Vec<&str> = crlf
        .split('\n')
        .map(|line| line.trim_end_matches([' ', '\t']))
        .collect();
    stripped_lines
        .join("\n")
        .trim_matches(|c| c == ' ' || c == '\t' || c == '\n')
        .to_string()
}

#[derive(Debug, Clone)]
pub struct ParsedMarkdownSectionSpan {
    pub id: String,
    pub title: String,
    pub body: String,
    pub level: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub byte_length: usize,
}

fn parse_heading_line(line: &str) -> Option<(usize, &str)> {
    let bytes = line.as_bytes();
    let mut level = 0;
    while level < bytes.len() && level < 4 && bytes[level] == b'#' {
        level += 1;
    }
    if level == 0 {
        return None;
    }
    if level >= bytes.len() || !(bytes[level] as char).is_whitespace() {
        return None;
    }
    let rest = line[level..].trim();
    if rest.is_empty() {
        return None;
    }
    Some((level, rest))
}

fn make_section_slug(title: &str) -> String {
    let lower = title.to_lowercase();
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in lower.chars() {
        let valid = ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-';
        if valid {
            slug.push(ch);
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug
}

pub fn parse_markdown_sections_with_spans(markdown: &str) -> Vec<ParsedMarkdownSectionSpan> {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut result = Vec::new();

    let mut current_id = "sec_preamble".to_string();
    let mut current_title = "Document Preamble".to_string();
    let mut current_level: usize = 1;
    let mut start_line: usize = 1;
    let mut buffer: Vec<&str> = Vec::new();
    let mut index: usize = 0;

    let flush = |result: &mut Vec<ParsedMarkdownSectionSpan>,
                 buffer: &mut Vec<&str>,
                 current_id: &str,
                 current_title: &str,
                 current_level: usize,
                 start_line: usize,
                 end_line: usize| {
        let body = buffer.join("\n").trim().to_string();
        if result.is_empty() && body.is_empty() && current_id == "sec_preamble" {
            buffer.clear();
            return;
        }
        let slice_end = end_line.min(lines.len());
        let slice_start = (start_line.saturating_sub(1)).min(slice_end);
        let raw_slice = lines[slice_start..slice_end].join("\n");
        result.push(ParsedMarkdownSectionSpan {
            id: current_id.to_string(),
            title: current_title.to_string(),
            body: if body.is_empty() {
                current_title.to_string()
            } else {
                body
            },
            level: current_level,
            start_line,
            end_line: end_line.max(start_line),
            byte_length: raw_slice.len(),
        });
        buffer.clear();
    };

    for (i, line) in lines.iter().enumerate() {
        let line_num = i + 1;
        if let Some((level, title)) = parse_heading_line(line) {
            flush(
                &mut result,
                &mut buffer,
                &current_id,
                &current_title,
                current_level,
                start_line,
                line_num.saturating_sub(1),
            );
            index += 1;
            let slug = make_section_slug(title);
            current_id = if slug.is_empty() {
                format!("sec_{:02}", index)
            } else {
                format!("sec_{:02}-{}", index, slug)
            };
            current_title = title.to_string();
            current_level = level;
            start_line = line_num;
        } else {
            buffer.push(line);
        }
    }

    flush(
        &mut result,
        &mut buffer,
        &current_id,
        &current_title,
        current_level,
        start_line,
        lines.len(),
    );

    if result.is_empty() {
        let body = normalized.trim();
        result.push(ParsedMarkdownSectionSpan {
            id: "sec_document".to_string(),
            title: "Document".to_string(),
            body: if body.is_empty() {
                "Document".to_string()
            } else {
                body.to_string()
            },
            level: 1,
            start_line: 1,
            end_line: lines.len().max(1),
            byte_length: normalized.len(),
        });
    }

    result
}

pub struct SealedMdMetaDoc {
    pub doc_seal: String,
    pub sections: Vec<VaultSectionEntry>,
}

pub fn seal_markdown_document(markdown: &str) -> SealedMdMetaDoc {
    let spans = parse_markdown_sections_with_spans(markdown);
    let mut frame = Vec::new();
    frame.extend_from_slice(format!("{}\0", HASH_SPEC_ID).as_bytes());
    let mut sealed_sections = Vec::with_capacity(spans.len());

    for span in &spans {
        let id = span.id.trim().to_string();
        let title = normalize_hash_spec_text(&span.title);
        let body = normalize_hash_spec_text(&span.body);

        let title_bytes = title.as_bytes();
        let body_bytes = body.as_bytes();
        let mut combined = Vec::with_capacity(title_bytes.len() + 1 + body_bytes.len());
        combined.extend_from_slice(title_bytes);
        combined.push(0);
        combined.extend_from_slice(body_bytes);

        let digest = rapid_hash_v3(&combined, RAPID_DEFAULT_SEED);
        frame.extend_from_slice(
            format!("{}\t{}\t{}\n", id, title_bytes.len(), body_bytes.len()).as_bytes(),
        );
        frame.extend_from_slice(title_bytes);
        frame.push(0);
        frame.extend_from_slice(body_bytes);
        frame.push(b'\n');

        sealed_sections.push(VaultSectionEntry {
            id,
            title,
            hash: format_rapid_hash_v3(digest),
            level: span.level,
            start_line: span.start_line,
            end_line: span.end_line,
            byte_length: span.byte_length,
        });
    }

    SealedMdMetaDoc {
        doc_seal: blake3_seal_bytes(&frame),
        sections: sealed_sections,
    }
}

pub fn validate_safe_rel_path(rel_path: &str) -> Result<(), String> {
    if rel_path.is_empty() || rel_path.contains('\0') {
        return Err(format!(
            "UNSAFE_FILE_PATH: empty or NUL path '{}'",
            rel_path
        ));
    }
    if rel_path.contains('\\') {
        return Err(format!(
            "UNSAFE_FILE_PATH: backslash not permitted in '{}'",
            rel_path
        ));
    }
    if rel_path.starts_with('/') {
        return Err(format!(
            "UNSAFE_FILE_PATH: absolute path not permitted in '{}'",
            rel_path
        ));
    }
    let bytes = rel_path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!(
            "UNSAFE_FILE_PATH: drive prefix not permitted in '{}'",
            rel_path
        ));
    }
    for seg in rel_path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!(
                "UNSAFE_FILE_PATH: unsafe segment '{}' in '{}'",
                seg, rel_path
            ));
        }
    }
    Ok(())
}

pub fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_json).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Map::new();
            for k in keys {
                out.insert(k.clone(), canonicalize_json(&map[k]));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn canonical_json_string(value: &Value) -> String {
    serde_json::to_string(&canonicalize_json(value)).unwrap_or_else(|_| "null".to_string())
}

pub fn compute_vault_tree_digest(files: &[VaultFileEntry]) -> String {
    let mut sorted: Vec<&VaultFileEntry> = files.iter().collect();
    sorted.sort_by(|a, b| a.path.cmp(&b.path));
    let items: Vec<Value> = sorted
        .into_iter()
        .map(|f| {
            serde_json::json!({
                "digest": f.digest,
                "docSeal": f.doc_seal,
                "kind": f.kind,
                "path": f.path,
                "size": f.size,
            })
        })
        .collect();
    let json_str = canonical_json_string(&Value::Array(items));
    blake3_seal_bytes(json_str.as_bytes())
}

#[allow(clippy::too_many_arguments)]
pub fn compute_vault_commit_id(
    format: &str,
    branch: &str,
    parents: &[String],
    message: &str,
    created_at: &str,
    tree_digest: &str,
    ir_digest: Option<&str>,
    provenance: &VaultProvenance,
    tags: &[String],
) -> String {
    let payload = serde_json::json!({
        "branch": branch,
        "createdAt": created_at,
        "format": format,
        "irDigest": ir_digest,
        "message": message,
        "parents": parents,
        "provenance": provenance,
        "tags": tags,
        "treeDigest": tree_digest,
    });
    let json_str = canonical_json_string(&payload);
    blake3_seal_bytes(json_str.as_bytes())
}
