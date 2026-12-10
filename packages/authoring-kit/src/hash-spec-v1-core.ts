/**
 * Pure Web Standard Section 6.4 Hash & Integrity Contract (`hash-spec/v1`) implementation:
 * Zero `node:*` imports and zero `Buffer` references — runs identically in Node, Browsers, and Edge Workers.
 * - `RapidHash V3` (seed `0n`, 64-bit) -> `rh3:<16-hex>` for per-section md-meta modification detection (`sections[].hash`)
 * - `BLAKE3` (unkeyed, 256-bit) -> `b3:<64-hex>` for logical document sealing (`doc_seal`) and CAS digests
 */

export const HASH_SPEC_ID = 'hash-spec/v1' as const

const TEXT_ENCODER = new TextEncoder()
const U64_MASK = 0xffffffffffffffffn
const RAPID_DEFAULT_SEED = 0n

const RAPID_SECRET: readonly bigint[] = [
  0x2d358dccaa6c78a5n,
  0x8bb84b93962eacc9n,
  0x4b33a62ed433d4a3n,
  0x4d5a2da51de1aa47n,
  0xa0761d6478bd642fn,
  0xe7037ed1a0b428dbn,
  0x90ed1765281c388cn,
  0xaaaaaaaaaaaaaaaan,
]

function encodeUtf8(value: string): Uint8Array {
  return TEXT_ENCODER.encode(value)
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) {
    total += chunk.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function rapidMum(a: bigint, b: bigint): [bigint, bigint] {
  const product = (a & U64_MASK) * (b & U64_MASK)
  return [product & U64_MASK, (product >> 64n) & U64_MASK]
}

function rapidMix(a: bigint, b: bigint): bigint {
  const [lo, hi] = rapidMum(a, b)
  return lo ^ hi
}

function readU32LE(bytes: Uint8Array, offset: number): bigint {
  return BigInt(
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
      0,
  )
}

function readU64LE(bytes: Uint8Array, offset: number): bigint {
  const lo = readU32LE(bytes, offset)
  const hi = readU32LE(bytes, offset + 4)
  return (hi << 32n) | lo
}

/**
 * Pure TypeScript bit-exact port of Nicoshev's `rapidhash` V3 (`RAPIDHASH_FAST`, default seed `0n`).
 */
export function rapidHashV3(
  input: Uint8Array | string,
  seed: bigint = RAPID_DEFAULT_SEED,
): bigint {
  const bytes = typeof input === 'string' ? encodeUtf8(input) : input
  const len = bytes.length
  let s = seed & U64_MASK
  s = (s ^ rapidMix(s ^ RAPID_SECRET[2]!, RAPID_SECRET[1]!)) & U64_MASK

  let a = 0n
  let b = 0n
  let i = len
  let p = 0

  if (len <= 16) {
    if (len >= 4) {
      s = (s ^ BigInt(len)) & U64_MASK
      if (len >= 8) {
        a = readU64LE(bytes, 0)
        b = readU64LE(bytes, len - 8)
      } else {
        a = readU32LE(bytes, 0)
        b = readU32LE(bytes, len - 4)
      }
    } else if (len > 0) {
      a = ((BigInt(bytes[0]!) << 45n) | BigInt(bytes[len - 1]!)) & U64_MASK
      b = BigInt(bytes[len >> 1]!)
    }
  } else {
    if (len > 112) {
      let see1 = s
      let see2 = s
      let see3 = s
      let see4 = s
      let see5 = s
      let see6 = s
      do {
        s = rapidMix(readU64LE(bytes, p) ^ RAPID_SECRET[0]!, readU64LE(bytes, p + 8) ^ s)
        see1 = rapidMix(readU64LE(bytes, p + 16) ^ RAPID_SECRET[1]!, readU64LE(bytes, p + 24) ^ see1)
        see2 = rapidMix(readU64LE(bytes, p + 32) ^ RAPID_SECRET[2]!, readU64LE(bytes, p + 40) ^ see2)
        see3 = rapidMix(readU64LE(bytes, p + 48) ^ RAPID_SECRET[3]!, readU64LE(bytes, p + 56) ^ see3)
        see4 = rapidMix(readU64LE(bytes, p + 64) ^ RAPID_SECRET[4]!, readU64LE(bytes, p + 72) ^ see4)
        see5 = rapidMix(readU64LE(bytes, p + 80) ^ RAPID_SECRET[5]!, readU64LE(bytes, p + 88) ^ see5)
        see6 = rapidMix(readU64LE(bytes, p + 96) ^ RAPID_SECRET[6]!, readU64LE(bytes, p + 104) ^ see6)
        p += 112
        i -= 112
      } while (i > 112)
      s = (s ^ see1) & U64_MASK
      see2 = (see2 ^ see3) & U64_MASK
      see4 = (see4 ^ see5) & U64_MASK
      s = (s ^ see6) & U64_MASK
      see2 = (see2 ^ see4) & U64_MASK
      s = (s ^ see2) & U64_MASK
    }

    if (i > 16) {
      s = rapidMix(readU64LE(bytes, p) ^ RAPID_SECRET[2]!, readU64LE(bytes, p + 8) ^ s)
      if (i > 32) {
        s = rapidMix(readU64LE(bytes, p + 16) ^ RAPID_SECRET[2]!, readU64LE(bytes, p + 24) ^ s)
        if (i > 48) {
          s = rapidMix(readU64LE(bytes, p + 32) ^ RAPID_SECRET[1]!, readU64LE(bytes, p + 40) ^ s)
          if (i > 64) {
            s = rapidMix(readU64LE(bytes, p + 48) ^ RAPID_SECRET[1]!, readU64LE(bytes, p + 56) ^ s)
            if (i > 80) {
              s = rapidMix(readU64LE(bytes, p + 64) ^ RAPID_SECRET[2]!, readU64LE(bytes, p + 72) ^ s)
              if (i > 96) {
                s = rapidMix(readU64LE(bytes, p + 80) ^ RAPID_SECRET[1]!, readU64LE(bytes, p + 88) ^ s)
              }
            }
          }
        }
      }
    }

    a = (readU64LE(bytes, p + i - 16) ^ BigInt(i)) & U64_MASK
    b = readU64LE(bytes, p + i - 8)
  }

  a = (a ^ RAPID_SECRET[1]!) & U64_MASK
  b = (b ^ s) & U64_MASK
  const [ma, mb] = rapidMum(a, b)
  return rapidMix(ma ^ RAPID_SECRET[7]!, mb ^ RAPID_SECRET[1]! ^ BigInt(i))
}

export function formatRapidHashV3(digest: bigint): `rh3:${string}` {
  return `rh3:${(digest & U64_MASK).toString(16).padStart(16, '0')}`
}

// ============================================================================
// Unkeyed BLAKE3 (256-bit) official specification implementation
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

function first8Words(compressed: Uint32Array): Uint32Array<ArrayBuffer> {
  return new Uint32Array(compressed.subarray(0, 8))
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

function outputChainingValue(output: Blake3Output): Uint32Array {
  return first8Words(
    blake3Compress(
      output.inputChainingValue,
      output.blockWords,
      output.counter,
      output.blockLen,
      output.flags,
    ),
  )
}

function rootOutput256(output: Blake3Output): Uint8Array {
  const compressed = blake3Compress(
    output.inputChainingValue,
    output.blockWords,
    0n,
    output.blockLen,
    output.flags | BLAKE3_ROOT,
  )
  return wordsToBytesLE(compressed.slice(0, 8))
}

function parentOutput(leftCv: Uint32Array, rightCv: Uint32Array): Blake3Output {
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
      cv = first8Words(compressed)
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

/**
 * Pure Web Standard unkeyed 256-bit BLAKE3 implementation matching official test vectors.
 */
export function blake3Unkeyed(input: Uint8Array | string): Uint8Array {
  const bytes = typeof input === 'string' ? encodeUtf8(input) : input
  if (bytes.length === 0) {
    return rootOutput256(compressChunk(bytes, 0n))
  }

  const cvStack: Uint32Array[] = []
  let chunkCounter = 0n
  let offset = 0

  while (bytes.length - offset > BLAKE3_CHUNK_LEN) {
    const chunk = bytes.subarray(offset, offset + BLAKE3_CHUNK_LEN)
    let newCv = outputChainingValue(compressChunk(chunk, chunkCounter))
    chunkCounter += 1n

    let totalChunks = chunkCounter
    while ((totalChunks & 1n) === 0n) {
      const leftCv = cvStack.pop()!
      newCv = outputChainingValue(parentOutput(leftCv, newCv))
      totalChunks >>= 1n
    }
    cvStack.push(newCv)
    offset += BLAKE3_CHUNK_LEN
  }

  let output = compressChunk(bytes.subarray(offset), chunkCounter)
  while (cvStack.length > 0) {
    const leftCv = cvStack.pop()!
    output = parentOutput(leftCv, outputChainingValue(output))
  }

  return rootOutput256(output)
}

export function formatBlake3Seal(digest: Uint8Array): `b3:${string}` {
  if (digest.length !== 32) {
    throw new Error(`Expected 32-byte BLAKE3 digest, got ${digest.length}`)
  }
  return `b3:${bytesToHex(digest)}`
}

export const HASH_SPEC_V1_PRIMITIVES = Object.freeze({
  rapidHashV3(bytes: Uint8Array, seed: bigint = 0n): bigint {
    return rapidHashV3(bytes, seed)
  },
  blake3Unkeyed(bytes: Uint8Array): Uint8Array {
    return blake3Unkeyed(bytes)
  },
})

export interface MdMetaSectionInput {
  id: string
  title: string
  body: string
}

export interface MdMetaSectionSeal {
  id: string
  title: string
  hash: `rh3:${string}`
}

export interface MdMetaDocumentSealResult {
  hashSpec: typeof HASH_SPEC_ID
  doc_seal: `b3:${string}`
  sections: MdMetaSectionSeal[]
}

function normalizeHashSpecText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+(?=\n|$)/gu, '')
    .replace(/^[ \t\n]+|[ \t\n]+$/gu, '')
}

/**
 * Seals an ordered list of logical md-meta sections per Section 6.4 (`hash-spec/v1`),
 * 100% bit-exact with `@spec-platform/md-meta-core` and `spec-vault-rs`.
 */
export function sealMdMetaDocument(sections: readonly MdMetaSectionInput[]): MdMetaDocumentSealResult {
  const frame: Uint8Array[] = [encodeUtf8(`${HASH_SPEC_ID}\0`)]
  const sealedSections: MdMetaSectionSeal[] = []
  const nul = new Uint8Array([0])
  const newline = new Uint8Array([0x0a])

  for (const section of sections) {
    const id = section.id.trim()
    const title = normalizeHashSpecText(section.title)
    const body = normalizeHashSpecText(section.body)

    const titleBuf = encodeUtf8(title)
    const bodyBuf = encodeUtf8(body)
    const digest = rapidHashV3(concatUint8Arrays([titleBuf, nul, bodyBuf]), RAPID_DEFAULT_SEED)

    sealedSections.push({
      id,
      title,
      hash: formatRapidHashV3(digest),
    })

    frame.push(
      encodeUtf8(`${id}\t${titleBuf.byteLength}\t${bodyBuf.byteLength}\n`),
      titleBuf,
      nul,
      bodyBuf,
      newline,
    )
  }

  return {
    hashSpec: HASH_SPEC_ID,
    doc_seal: formatBlake3Seal(blake3Unkeyed(concatUint8Arrays(frame))),
    sections: sealedSections,
  }
}

export function extractMarkdownSectionsForSealing(markdown: string): MdMetaSectionInput[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const sections: MdMetaSectionInput[] = []
  let currentId = 'sec_preamble'
  let currentTitle = 'Document Preamble'
  let buffer: string[] = []
  let index = 0

  const flush = () => {
    const body = buffer.join('\n').trim()
    if (sections.length === 0 && !body && currentId === 'sec_preamble') {
      buffer = []
      return
    }
    sections.push({
      id: currentId,
      title: currentTitle,
      body: body || currentTitle,
    })
    buffer = []
  }

  for (const line of lines) {
    const headingMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(line)
    if (headingMatch) {
      flush()
      index += 1
      const title = headingMatch[2]!.trim()
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
      currentId = `sec_${String(index).padStart(2, '0')}${slug ? `-${slug}` : ''}`
      currentTitle = title
    } else {
      buffer.push(line)
    }
  }
  flush()

  if (sections.length === 0) {
    sections.push({
      id: 'sec_document',
      title: 'Document',
      body: markdown.trim() || 'Document',
    })
  }
  return sections
}

export interface SectionHashDiffReport {
  unchanged: string[]
  modified: string[]
  added: string[]
  removed: string[]
}

export function diffSectionHashes(
  previous: readonly MdMetaSectionSeal[],
  current: readonly MdMetaSectionSeal[],
): SectionHashDiffReport {
  const prevMap = new Map(previous.map((item) => [item.id, item.hash]))
  const currMap = new Map(current.map((item) => [item.id, item.hash]))

  const unchanged: string[] = []
  const modified: string[] = []
  const added: string[] = []
  const removed: string[] = []

  for (const [id, hash] of currMap) {
    const prevHash = prevMap.get(id)
    if (!prevHash) {
      added.push(id)
    } else if (prevHash === hash) {
      unchanged.push(id)
    } else {
      modified.push(id)
    }
  }
  for (const id of prevMap.keys()) {
    if (!currMap.has(id)) {
      removed.push(id)
    }
  }

  return { unchanged, modified, added, removed }
}
