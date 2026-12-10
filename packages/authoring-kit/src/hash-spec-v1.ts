import { readFileSync } from 'node:fs'
import { blake3Unkeyed, formatBlake3Seal } from './hash-spec-v1-core.js'

export * from './hash-spec-v1-core.js'

export function computeFileTransferSeal(filePathOrBytes: string | Uint8Array): `b3:${string}` {
  const bytes =
    typeof filePathOrBytes === 'string' ? readFileSync(filePathOrBytes) : filePathOrBytes
  return formatBlake3Seal(blake3Unkeyed(bytes))
}

export function verifyFileTransferSeal(
  filePathOrBytes: string | Uint8Array,
  expectedSeal: string,
): { ok: boolean; expected: string; actual: `b3:${string}` } {
  const actual = computeFileTransferSeal(filePathOrBytes)
  return {
    ok: actual === expectedSeal,
    expected: expectedSeal,
    actual,
  }
}
