// Stellar StrKey for ed25519 public keys (G... addresses), implemented on
// node:crypto-free primitives so wallet linking needs no third-party code.
// Format: base32( versionByte(6 << 3) | 32-byte key | CRC16-XModem(LE) ).

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const VERSION_ACCOUNT_ID = 6 << 3;

function crc16xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function base32Decode(text: string): Uint8Array | null {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  // Canonical encoding: leftover bits must be zero.
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decode a G... address to its raw 32-byte ed25519 public key, or null if invalid. */
export function decodeStellarAddress(address: string): Uint8Array | null {
  if (typeof address !== 'string' || !/^G[A-Z2-7]{55}$/.test(address)) return null;
  const raw = base32Decode(address);
  if (!raw || raw.length !== 35 || raw[0] !== VERSION_ACCOUNT_ID) return null;
  const payload = raw.subarray(0, 33);
  const checksum = raw[33] | (raw[34] << 8);
  if (crc16xmodem(payload) !== checksum) return null;
  return raw.slice(1, 33);
}

/** Encode a raw 32-byte ed25519 public key as a G... address. */
export function encodeStellarAddress(key: Uint8Array): string {
  if (key.length !== 32) throw new Error('ed25519 public key must be 32 bytes');
  const payload = new Uint8Array(33);
  payload[0] = VERSION_ACCOUNT_ID;
  payload.set(key, 1);
  const crc = crc16xmodem(payload);
  const full = new Uint8Array(35);
  full.set(payload, 0);
  full[33] = crc & 0xff;
  full[34] = crc >> 8;
  return base32Encode(full);
}

export function isStellarAddress(address: string): boolean { return decodeStellarAddress(address) !== null; }
