const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const INITIAL_HASH = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const SLICE_SIZE = 4 * 1024 * 1024;

/** Creates an incremental SHA-256 hasher that processes Uint8Array chunks in O(1) memory. */
export function createSha256() {
  const state = new Uint32Array(INITIAL_HASH);
  const block = new Uint8Array(64);
  const view = new DataView(block.buffer);
  const w = new Uint32Array(64);
  let blockLen = 0;
  let totalBytes = 0;

  const compress = (bytes, offset) => {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  };

  return {
    update(chunk) {
      let offset = 0;
      totalBytes += chunk.length;

      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, chunk.length);
        block.set(chunk.subarray(0, take), blockLen);
        blockLen += take;
        offset += take;
        if (blockLen === 64) {
          compress(block, 0);
          blockLen = 0;
        }
      }

      while (offset + 64 <= chunk.length) {
        compress(chunk, offset);
        offset += 64;
      }

      if (offset < chunk.length) {
        block.set(chunk.subarray(offset), 0);
        blockLen = chunk.length - offset;
      }
    },

    digestHex() {
      block[blockLen++] = 0x80;
      if (blockLen > 56) {
        block.fill(0, blockLen, 64);
        compress(block, 0);
        blockLen = 0;
      }
      block.fill(0, blockLen, 56);

      const totalBits = totalBytes * 8;
      const hi = Math.floor(totalBits / 0x100000000);
      const lo = totalBits >>> 0;
      view.setUint32(56, hi, false);
      view.setUint32(60, lo, false);
      compress(block, 0);

      let hex = "";
      for (let i = 0; i < 8; i++) {
        hex += state[i].toString(16).padStart(8, "0");
      }
      return hex;
    },
  };
}

/**
 * Computes the SHA-256 hex digest of a File or Blob by reading small slices via Blob.slice()
 * so the full file is never buffered into memory.
 */
export async function hashBlob(blob, { onProgress, signal } = {}) {
  const hasher = createSha256();
  const total = blob.size;
  let offset = 0;

  while (offset < total) {
    if (signal?.aborted) {
      throw new DOMException("Hashing aborted", "AbortError");
    }
    const end = Math.min(offset + SLICE_SIZE, total);
    const buffer = await blob.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    offset = end;
    onProgress?.(offset, total);
  }

  if (total === 0) {
    onProgress?.(0, 0);
  }

  return hasher.digestHex();
}

