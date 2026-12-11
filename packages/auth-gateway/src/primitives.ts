/**
 * Pure Web-Standard cryptographic, encoding, and glob primitives for `@oa-sdk/auth-gateway`.
 * ZERO `node:*` imports, ZERO `Buffer` — safe for Cloudflare Workers, Browsers, Deno, Bun, Node.
 */

const TEXT_ENCODER = new TextEncoder()

// ============================================================================
// Constant-Time Comparisons & Hex / Base64URL (RFC 4648 §3.5 strict)
// ============================================================================

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  }
  return diff === 0
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  return constantTimeEqualBytes(TEXT_ENCODER.encode(a), TEXT_ENCODER.encode(b))
}

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

const BASE64URL_LOOKUP: Readonly<Record<string, number>> = (() => {
  const table: Record<string, number> = {}
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET[i]!] = i
  }
  return table
})()

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = ''
  const len = bytes.length
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!
    const hasB1 = i + 1 < len
    const hasB2 = i + 2 < len
    const b1 = hasB1 ? bytes[i + 1]! : 0
    const b2 = hasB2 ? bytes[i + 2]! : 0
    const triple = (b0 << 16) | (b1 << 8) | b2
    out += BASE64URL_ALPHABET[(triple >>> 18) & 0x3f]!
    out += BASE64URL_ALPHABET[(triple >>> 12) & 0x3f]!
    if (hasB1) out += BASE64URL_ALPHABET[(triple >>> 6) & 0x3f]!
    if (hasB2) out += BASE64URL_ALPHABET[triple & 0x3f]!
  }
  return out
}

export function decodeBase64Url(encoded: string): Uint8Array | null {
  if (!encoded || encoded.length % 4 === 1) return null
  const outLen = Math.floor((encoded.length * 3) / 4)
  const out = new Uint8Array(outLen)
  let outIdx = 0
  for (let i = 0; i < encoded.length; i += 4) {
    const c0 = BASE64URL_LOOKUP[encoded[i]!]
    const c1 = BASE64URL_LOOKUP[encoded[i + 1]!]
    if (c0 === undefined || c1 === undefined) return null
    const has2 = i + 2 < encoded.length
    const has3 = i + 3 < encoded.length
    const c2 = has2 ? BASE64URL_LOOKUP[encoded[i + 2]!] : 0
    const c3 = has3 ? BASE64URL_LOOKUP[encoded[i + 3]!] : 0
    if (c2 === undefined || c3 === undefined) return null
    // Enforce RFC 4648 §3.5 canonical non-zero trailing bit rejection (prevents signature malleability)
    if (!has2 && (c1 & 0x0f) !== 0) return null
    if (has2 && !has3 && (c2 & 0x03) !== 0) return null
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    out[outIdx++] = (triple >>> 16) & 0xff
    if (has2 && outIdx < outLen) out[outIdx++] = (triple >>> 8) & 0xff
    if (has3 && outIdx < outLen) out[outIdx++] = triple & 0xff
  }
  return out
}

// ============================================================================
// Pure WebCrypto SHA-256 & HMAC-SHA256
// ============================================================================

export async function webCryptoSha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? TEXT_ENCODER.encode(input) : input
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer)
  return bytesToHex(new Uint8Array(digest))
}

export async function webCryptoHmacSha256(
  secret: string | Uint8Array,
  message: string | Uint8Array,
): Promise<Uint8Array> {
  const keyBytes = typeof secret === 'string' ? TEXT_ENCODER.encode(secret) : secret
  if (keyBytes.byteLength === 0) {
    throw new Error('HMAC-SHA256 secret must be non-empty.')
  }
  const keyCopy = new Uint8Array(keyBytes.byteLength)
  keyCopy.set(keyBytes)
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    keyCopy.buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const msgBytes = typeof message === 'string' ? TEXT_ENCODER.encode(message) : message
  const msgCopy = new Uint8Array(msgBytes.byteLength)
  msgCopy.set(msgBytes)
  const sigBuf = await globalThis.crypto.subtle.sign('HMAC', cryptoKey, msgCopy.buffer)
  return new Uint8Array(sigBuf)
}

export async function webCryptoHmacSha256Hex(
  secret: string | Uint8Array,
  message: string | Uint8Array,
): Promise<string> {
  return bytesToHex(await webCryptoHmacSha256(secret, message))
}

// ============================================================================
// Pure Web-Standard Unkeyed BLAKE3 (for `b3:<16-hex>` token fingerprints)
// ============================================================================

const BLAKE3_BLOCK_LEN = 64
const BLAKE3_CHUNK_LEN = 1024
const BLAKE3_CHUNK_START = 1 << 0
const BLAKE3_CHUNK_END = 1 << 1
const BLAKE3_PARENT = 1 << 2
const BLAKE3_ROOT = 1 << 3

const BLAKE3_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

const BLAKE3_MSG_PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8] as const

function rotr32(value: number, shift: number): number {
  return ((value >>> shift) | (value << (32 - shift))) >>> 0
}

function blake3G(
  state: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
  mx: number,
  my: number,
): void {
  state[a] = (state[a]! + state[b]! + mx) >>> 0
  state[d] = rotr32(state[d]! ^ state[a]!, 16)
  state[c] = (state[c]! + state[d]!) >>> 0
  state[b] = rotr32(state[b]! ^ state[c]!, 12)
  state[a] = (state[a]! + state[b]! + my) >>> 0
  state[d] = rotr32(state[d]! ^ state[a]!, 8)
  state[c] = (state[c]! + state[d]!) >>> 0
  state[b] = rotr32(state[b]! ^ state[c]!, 7)
}

function blake3Round(state: Uint32Array, m: Uint32Array): void {
  blake3G(state, 0, 4, 8, 12, m[0]!, m[1]!)
  blake3G(state, 1, 5, 9, 13, m[2]!, m[3]!)
  blake3G(state, 2, 6, 10, 14, m[4]!, m[5]!)
  blake3G(state, 3, 7, 11, 15, m[6]!, m[7]!)
  blake3G(state, 0, 5, 10, 15, m[8]!, m[9]!)
  blake3G(state, 1, 6, 11, 12, m[10]!, m[11]!)
  blake3G(state, 2, 7, 8, 13, m[12]!, m[13]!)
  blake3G(state, 3, 4, 9, 14, m[14]!, m[15]!)
}

function blake3Permute(m: Uint32Array): void {
  const next = new Uint32Array(16)
  for (let i = 0; i < 16; i += 1) {
    next[i] = m[BLAKE3_MSG_PERM[i]!]!
  }
  m.set(next)
}

function blake3Compress(
  chainingValue: Uint32Array,
  blockWords: Uint32Array,
  counter: bigint,
  blockLen: number,
  flags: number,
): Uint32Array {
  const m = new Uint32Array(blockWords)
  const state = new Uint32Array([
    chainingValue[0]!,
    chainingValue[1]!,
    chainingValue[2]!,
    chainingValue[3]!,
    chainingValue[4]!,
    chainingValue[5]!,
    chainingValue[6]!,
    chainingValue[7]!,
    BLAKE3_IV[0]!,
    BLAKE3_IV[1]!,
    BLAKE3_IV[2]!,
    BLAKE3_IV[3]!,
    Number(counter & 0xffffffffn) >>> 0,
    Number((counter >> 32n) & 0xffffffffn) >>> 0,
    blockLen >>> 0,
    flags >>> 0,
  ])

  for (let round = 0; round < 7; round += 1) {
    blake3Round(state, m)
    if (round < 6) {
      blake3Permute(m)
    }
  }

  for (let i = 0; i < 8; i += 1) {
    state[i] = (state[i]! ^ state[i + 8]!) >>> 0
    state[i + 8] = (state[i + 8]! ^ chainingValue[i]!) >>> 0
  }
  return state
}

function bytesToBlockWordsLE(block: Uint8Array): Uint32Array {
  const words = new Uint32Array(16)
  const padded = new Uint8Array(BLAKE3_BLOCK_LEN)
  padded.set(block)
  for (let i = 0; i < 16; i += 1) {
    const o = i * 4
    words[i] =
      (padded[o]! | (padded[o + 1]! << 8) | (padded[o + 2]! << 16) | (padded[o + 3]! << 24)) >>> 0
  }
  return words
}

function wordsToBytesLE(words: Uint32Array): Uint8Array {
  const out = new Uint8Array(words.length * 4)
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!
    const o = i * 4
    out[o] = w & 0xff
    out[o + 1] = (w >>> 8) & 0xff
    out[o + 2] = (w >>> 16) & 0xff
    out[o + 3] = (w >>> 24) & 0xff
  }
  return out
}

interface Blake3Output {
  inputChainingValue: Uint32Array
  blockWords: Uint32Array
  counter: bigint
  blockLen: number
  flags: number
}

function compressChunk(chunk: Uint8Array, chunkCounter: bigint): Blake3Output {
  let cv = new Uint32Array(BLAKE3_IV)
  let offset = 0
  let blocksCompressed = 0

  while (true) {
    const end = Math.min(offset + BLAKE3_BLOCK_LEN, chunk.length)
    const slice = chunk.subarray(offset, end)
    const isFirst = blocksCompressed === 0
    const isLast = end === chunk.length

    if (!isLast) {
      const compressed = blake3Compress(
        cv,
        bytesToBlockWordsLE(slice),
        chunkCounter,
        slice.length,
        isFirst ? BLAKE3_CHUNK_START : 0,
      )
      cv = new Uint32Array(compressed.subarray(0, 8))
      offset = end
      blocksCompressed += 1
      continue
    }

    let flags = BLAKE3_CHUNK_END
    if (isFirst) flags |= BLAKE3_CHUNK_START
    return {
      inputChainingValue: cv,
      blockWords: bytesToBlockWordsLE(slice),
      counter: chunkCounter,
      blockLen: slice.length,
      flags,
    }
  }
}

export function blake3Digest256(input: Uint8Array | string): Uint8Array {
  const bytes = typeof input === 'string' ? TEXT_ENCODER.encode(input) : input
  const outputCv = (o: Blake3Output): Uint32Array =>
    new Uint32Array(
      blake3Compress(o.inputChainingValue, o.blockWords, o.counter, o.blockLen, o.flags).subarray(
        0,
        8,
      ),
    )
  const rootOut = (o: Blake3Output): Uint8Array =>
    wordsToBytesLE(
      blake3Compress(
        o.inputChainingValue,
        o.blockWords,
        0n,
        o.blockLen,
        o.flags | BLAKE3_ROOT,
      ).slice(0, 8),
    )
  const parentOut = (leftCv: Uint32Array, rightCv: Uint32Array): Blake3Output => {
    const blockWords = new Uint32Array(16)
    blockWords.set(leftCv, 0)
    blockWords.set(rightCv, 8)
    return {
      inputChainingValue: new Uint32Array(BLAKE3_IV),
      blockWords,
      counter: 0n,
      blockLen: BLAKE3_BLOCK_LEN,
      flags: BLAKE3_PARENT,
    }
  }

  if (bytes.length === 0) {
    return rootOut(compressChunk(bytes, 0n))
  }

  const cvStack: Uint32Array[] = []
  let chunkCounter = 0n
  let offset = 0

  while (bytes.length - offset > BLAKE3_CHUNK_LEN) {
    const chunk = bytes.subarray(offset, offset + BLAKE3_CHUNK_LEN)
    let newCv = outputCv(compressChunk(chunk, chunkCounter))
    chunkCounter += 1n

    let totalChunks = chunkCounter
    while ((totalChunks & 1n) === 0n) {
      const leftCv = cvStack.pop()!
      newCv = outputCv(parentOut(leftCv, newCv))
      totalChunks >>= 1n
    }
    cvStack.push(newCv)
    offset += BLAKE3_CHUNK_LEN
  }

  let output = compressChunk(bytes.subarray(offset), chunkCounter)
  while (cvStack.length > 0) {
    const leftCv = cvStack.pop()!
    output = parentOut(leftCv, outputCv(output))
  }
  return rootOut(output)
}

export function formatBlake3Digest(digest: Uint8Array): `b3:${string}` {
  return `b3:${bytesToHex(digest)}`
}

// ============================================================================
// Pure Web-Standard Deterministic Glob Matcher
// ============================================================================

type GlobToken =
  | { readonly kind: 'star-star-slash' }
  | { readonly kind: 'star-star' }
  | { readonly kind: 'star' }
  | { readonly kind: 'question' }
  | { readonly kind: 'literal'; readonly ch: string }

function tokenizeGlob(pattern: string): GlobToken[] {
  const chars = Array.from(pattern)
  const tokens: GlobToken[] = []
  let i = 0
  while (i < chars.length) {
    if (chars[i] === '*' && chars[i + 1] === '*') {
      if (chars[i + 2] === '/') {
        tokens.push({ kind: 'star-star-slash' })
        i += 3
        continue
      }
      tokens.push({ kind: 'star-star' })
      i += 2
      continue
    }
    if (chars[i] === '*') {
      tokens.push({ kind: 'star' })
      i += 1
      continue
    }
    if (chars[i] === '?') {
      tokens.push({ kind: 'question' })
      i += 1
      continue
    }
    tokens.push({ kind: 'literal', ch: chars[i]! })
    i += 1
  }
  return tokens
}

export function matchGlobPattern(pattern: string, relPath: string): boolean {
  const cleanPattern = pattern.replace(/^\.\//, '')
  const cleanPath = relPath.replace(/^\.\//, '')
  const tokens = tokenizeGlob(cleanPattern)
  const chars = Array.from(cleanPath)
  const tLen = tokens.length
  const sLen = chars.length

  let dp = new Uint8Array(sLen + 1)
  dp[0] = 1

  for (let ti = 0; ti < tLen; ti += 1) {
    const tok = tokens[ti]!
    const next = new Uint8Array(sLen + 1)

    for (let si = 0; si <= sLen; si += 1) {
      if (dp[si] === 0) continue

      if (tok.kind === 'star-star-slash') {
        next[si] = 1
        for (let k = si; k < sLen; k += 1) {
          if (chars[k] === '/') {
            next[k + 1] = 1
          }
        }
      } else if (tok.kind === 'star-star') {
        for (let k = si; k <= sLen; k += 1) {
          next[k] = 1
        }
      } else if (tok.kind === 'star') {
        next[si] = 1
        for (let k = si; k < sLen; k += 1) {
          if (chars[k] === '/') break
          next[k + 1] = 1
        }
      } else if (tok.kind === 'question') {
        if (si < sLen && chars[si] !== '/') {
          next[si + 1] = 1
        }
      } else if (si < sLen && chars[si] === tok.ch) {
        next[si + 1] = 1
      }
    }

    dp = next
  }

  return dp[sLen] === 1
}

export function matchGlobAgainstRelPath(glob: string, relPath: string): boolean {
  const clean = glob.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (!clean) return false
  if (clean.includes('/')) {
    return matchGlobPattern(clean, relPath) || matchGlobPattern(`${clean}/**`, relPath)
  }
  const baseName = relPath.split('/').pop() ?? relPath
  return matchGlobPattern(clean, relPath) || matchGlobPattern(clean, baseName)
}
