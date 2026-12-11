// C7: integrity helpers -- hash parsing and verification.
//
// Servers that send Content-MD5 or x-goog-hash let the downloader prove the
// bytes are the ones the server published, not merely the right number of
// bytes. Both headers carry MD5 as base64; they are normalised to hex here
// so callers compare one canonical form.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

// Returns { algorithm: 'md5', value: <hex> } or null when the server sent
// no usable hash. x-goog-hash may carry several hashes
// ("crc32c=...,md5=..."); only md5 is used. Unknown algorithms are ignored.
export function parseContentHash(headers = {}) {
  const md5Base64 = headers['content-md5'];
  if (typeof md5Base64 === 'string' && md5Base64.trim()) {
    const hex = base64ToHex(md5Base64.trim());
    if (hex) return { algorithm: 'md5', value: hex };
  }
  const goog = headers['x-goog-hash'];
  if (typeof goog === 'string') {
    for (const part of goog.split(',')) {
      const [name, value] = part.trim().split('=', 2);
      if (name?.trim().toLowerCase() === 'md5' && value) {
        const hex = base64ToHex(value.trim());
        if (hex) return { algorithm: 'md5', value: hex };
      }
    }
  }
  return null;
}

function base64ToHex(value) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== 16) return null; // MD5 is 16 bytes; anything else is not MD5.
  return buf.toString('hex');
}

export async function hashFile(filePath, algorithm = 'sha256') {
  const hash = createHash(algorithm);
  const stream = createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

// Throws when the file's hash does not match the expected value, so a
// corrupt download can never be published as complete.
export async function verifyFileHash(filePath, expected) {
  if (!expected || typeof expected.value !== 'string') return true;
  const actual = await hashFile(filePath, expected.algorithm || 'md5');
  if (actual.toLowerCase() !== expected.value.toLowerCase()) {
    throw new Error(`Integrity check failed: ${expected.algorithm || 'md5'} mismatch (expected ${expected.value}, got ${actual}). The downloaded file may be corrupt.`);
  }
  return true;
}
