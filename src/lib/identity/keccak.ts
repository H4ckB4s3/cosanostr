// Pure TypeScript Keccak-256 & ENS EIP-137 namehash implementation
// Works identically in Node.js (server.ts) and browser without external deps.

const RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const RHO: readonly number[] = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];

const MASK64 = 0xffffffffffffffffn;

function rotl64(x: bigint, n: number): bigint {
  if (n === 0) return x;
  return ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64;
}

function keccakF1600(state: bigint[]): void {
  const bc = new Array<bigint>(5);
  const t = new Array<bigint>(25).fill(0n);

  for (let round = 0; round < 24; round++) {
    // Theta
    for (let x = 0; x < 5; x++) {
      bc[x] =
        state[x] ^
        state[x + 5] ^
        state[x + 10] ^
        state[x + 15] ^
        state[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const d = bc[(x + 4) % 5] ^ rotl64(bc[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) {
        state[x + y] = (state[x + y] ^ d) & MASK64;
      }
    }
    // Rho and Pi
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        const srcIdx = x + 5 * y;
        const dstIdx = y + 5 * ((2 * x + 3 * y) % 5);
        t[dstIdx] = rotl64(state[srcIdx], RHO[srcIdx]);
      }
    }
    // Chi
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) {
        state[y + x] =
          (t[y + x] ^ ((~t[y + ((x + 1) % 5)] & MASK64) & t[y + ((x + 2) % 5)])) &
          MASK64;
      }
    }
    // Iota
    state[0] = (state[0] ^ RC[round]) & MASK64;
  }
}

export function keccak256Bytes(input: Uint8Array): Uint8Array {
  const rate = 136; // 1088 bits
  const state = new Array<bigint>(25).fill(0n);

  const paddedLen = Math.ceil((input.length + 1) / rate) * rate;
  const padded = new Uint8Array(paddedLen);
  padded.set(input, 0);
  padded[input.length] = 0x01;
  padded[paddedLen - 1] |= 0x80;

  for (let offset = 0; offset < paddedLen; offset += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) {
        lane |= BigInt(padded[offset + i * 8 + b]) << BigInt(8 * b);
      }
      state[i] ^= lane;
    }
    keccakF1600(state);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    const lane = state[i];
    for (let b = 0; b < 8; b++) {
      out[i * 8 + b] = Number((lane >> BigInt(8 * b)) & 0xffn);
    }
  }
  return out;
}

export function keccak256Hex(input: Uint8Array | string): string {
  const bytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;
  return Array.from(keccak256Bytes(bytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function ensNamehash(name: string): string {
  let node: Uint8Array = new Uint8Array(32);
  const clean = String(name || '').trim().toLowerCase().replace(/\.$/, '');
  if (!clean) {
    return '0x' + '00'.repeat(32);
  }
  const labels = clean.split('.');
  for (let i = labels.length - 1; i >= 0; i--) {
    const labelHash = keccak256Bytes(new TextEncoder().encode(labels[i]));
    const combined = new Uint8Array(64);
    combined.set(node, 0);
    combined.set(labelHash, 32);
    node = keccak256Bytes(combined);
  }
  return (
    '0x' +
    Array.from(node)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  );
}
