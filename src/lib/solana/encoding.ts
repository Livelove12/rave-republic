/** Legacy practice-ledger identifiers. These are NOT Solana PDAs or signatures. */

export const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const size = ((((bytes.length - zeros) * 138) / 100) | 0) + 1;
  const buf = new Uint8Array(size);
  let length = 0;
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    let j = 0;
    for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k--, j++) {
      carry += 256 * buf[k]!;
      buf[k] = carry % 58;
      carry = (carry / 58) | 0;
    }
    length = j;
  }
  let it = size - length;
  while (it < size && buf[it] === 0) it += 1;
  let str = "1".repeat(zeros);
  for (; it < size; it++) str += B58[buf[it]!]!;
  return str;
}

/** Expand a seed into 32 bytes. Deterministic PDA-style hasher (not ed25519). */
export function hash32(input: string): Uint8Array {
  const out = new Uint8Array(32);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 2246822519);
    h2 ^= h2 >>> 13;
  }
  for (let i = 0; i < 32; i++) {
    h1 = Math.imul(h1 ^ h2 ^ (i * 2654435761), 1597334677) >>> 0;
    h2 = Math.imul(h2 + h1 + input.charCodeAt(i % Math.max(1, input.length)), 2246822519) >>> 0;
    out[i] = (h1 ^ (h2 >>> ((i % 4) * 8))) & 0xff;
  }
  if (out[0] === 0) out[0] = 1;
  return out;
}

export function pubkeyFromSeed(seed: string): string {
  return encodeBase58(hash32(seed));
}

export function signatureFrom(parts: string): string {
  const a = hash32(`sig-a:${parts}`);
  const b = hash32(`sig-b:${parts}`);
  const out = new Uint8Array(64);
  out.set(a, 0);
  out.set(b, 32);
  return encodeBase58(out);
}

export function isBase58Pubkey(s: string): boolean {
  if (s.length < 32 || s.length > 44) return false;
  for (const ch of s) if (!B58.includes(ch)) return false;
  return true;
}

export function shortKey(addr: string): string {
  if (addr.length <= 10) return addr;
  return `${addr.slice(0, 4)}…${addr.slice(-4)}`;
}

export const PROGRAM_ID = pubkeyFromSeed("rave-republic-program-v1");
export const GC_MINT = pubkeyFromSeed("rave-republic-gc-mint-v1");
export const TREASURY_PDA = pubkeyFromSeed("rave-republic-treasury-v1");
export const CLUSTER = "rave-local";

export function playerPda(userId: string): string {
  return pubkeyFromSeed(`player:${userId}`);
}

export function roomPda(roomId: string): string {
  return pubkeyFromSeed(`room:${roomId}`);
}

export function botPda(roomId: string, seat: number): string {
  return pubkeyFromSeed(`bot:${roomId}:${seat}`);
}
