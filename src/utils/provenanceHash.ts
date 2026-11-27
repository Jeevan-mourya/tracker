/**
 * @module provenanceHash
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard FIPS 180-4 (Secure Hash Standard — SHA-256)
 * @req REQ-PRV-001
 * @determinism 100% Deterministic (Canonical Sorted-Key JSON; 4 MiB Chunked SHA-256 Streaming; Zero Math.random())
 * @units Bytes | Digest: 64-char Lowercase Hex SHA-256
 *
 * Deterministic Canonical JSON Serialization & Incremental FIPS 180-4 SHA-256 Provenance Engine
 *
 * Guarantees byte-identical canonical JSON across JS runtimes and streaming SHA-256 over
 * 4 MiB File.slice() chunks with AbortSignal cancellation — working identically offline in
 * Chromium/Electron and Node/Vitest without buffering gigabyte high-speed video files in RAM.
 */

export interface ProvenanceHashRecord {
  cam1VideoSha256?: string;
  cam1VideoFilename?: string;
  cam1VideoBytes?: number;
  cam2VideoSha256?: string;
  cam2VideoFilename?: string;
  cam2VideoBytes?: number;
  calibrationSurveySha256?: string;
  projectCanonicalSha256?: string;
  lastExportCsvSha256?: string;
  lastExportPdfSha256?: string;
}

export const DEFAULT_HASH_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Deterministic canonical JSON serialization:
 * - Recursively sorts object keys lexicographically (`a < b ? -1 : a > b ? 1 : 0`)
 * - Omits `undefined`, function, and symbol object properties
 * - Normalizes `-0` to `0`
 * - Serializes non-finite numbers (`NaN`, `+-Infinity`) cleanly to `null`
 * - Converts TypedArrays to plain numeric arrays and valid Dates to ISO-8601 strings
 */
export function canonicalJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();

  const serialize = (val: unknown): string | undefined => {
    if (val === null) return 'null';
    if (val === undefined) return undefined;

    const t = typeof val;
    if (t === 'boolean') return val ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(val);
    if (t === 'number') {
      if (!Number.isFinite(val as number)) return 'null';
      const normalized = Object.is(val, -0) ? 0 : (val as number);
      return JSON.stringify(normalized);
    }
    if (t === 'bigint') {
      return JSON.stringify(Number(val));
    }
    if (t === 'function' || t === 'symbol') {
      return undefined;
    }

    if (val instanceof Date) {
      return Number.isFinite(val.getTime()) ? JSON.stringify(val.toISOString()) : 'null';
    }

    if (ArrayBuffer.isView(val)) {
      if (val instanceof DataView) return 'null';
      const numericValues: number[] =
        val instanceof BigInt64Array || val instanceof BigUint64Array
          ? Array.from(val, (item) => Number(item))
          : Array.from(
              val as
                | Int8Array
                | Uint8Array
                | Uint8ClampedArray
                | Int16Array
                | Uint16Array
                | Int32Array
                | Uint32Array
                | Float32Array
                | Float64Array
            );
      const parts = numericValues.map((item) => {
        if (!Number.isFinite(item)) return 'null';
        return JSON.stringify(Object.is(item, -0) ? 0 : item);
      });
      return `[${parts.join(',')}]`;
    }

    const obj = val as object;
    if (seen.has(obj)) {
      return 'null';
    }
    seen.add(obj);

    try {
      if (Array.isArray(val)) {
        const parts: string[] = [];
        for (let i = 0; i < val.length; i++) {
          const itemStr = serialize(val[i]);
          parts.push(itemStr === undefined ? 'null' : itemStr);
        }
        return `[${parts.join(',')}]`;
      }

      const rec = val as Record<string, unknown>;
      const keys = Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const entries: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = rec[k];
        if (v === undefined) continue;
        const valStr = serialize(v);
        if (valStr !== undefined) {
          entries.push(`${JSON.stringify(k)}:${valStr}`);
        }
      }
      return `{${entries.join(',')}}`;
    } finally {
      seen.delete(obj);
    }
  };

  const result = serialize(value);
  return result === undefined ? 'null' : result;
}

// FIPS 180-4 SHA-256 Round Constants
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure incremental FIPS 180-4 SHA-256 streaming hasher.
 * Maintains 64-bit total byte counter so multi-GB video streams hash identically to Node crypto.
 */
export class IncrementalSha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;

  private readonly block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytesLo = 0;
  private totalBytesHi = 0;
  private readonly w = new Uint32Array(64);
  private finalized = false;

  update(data: Uint8Array): this {
    if (this.finalized) {
      throw new Error('Cannot update IncrementalSha256 after digest()');
    }
    const len = data.length;
    if (len === 0) return this;

    // 64-bit byte counter (handles streams far beyond 4 GiB)
    const prevLo = this.totalBytesLo;
    this.totalBytesLo = (this.totalBytesLo + len) >>> 0;
    if (this.totalBytesLo < prevLo) {
      this.totalBytesHi = (this.totalBytesHi + 1) >>> 0;
    }

    let offset = 0;
    if (this.blockLen > 0) {
      const need = 64 - this.blockLen;
      if (len < need) {
        this.block.set(data, this.blockLen);
        this.blockLen += len;
        return this;
      }
      this.block.set(data.subarray(0, need), this.blockLen);
      this.compressBlock(this.block, 0);
      this.blockLen = 0;
      offset = need;
    }

    while (offset + 64 <= len) {
      this.compressBlock(data, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(data.subarray(offset), 0);
      this.blockLen = len - offset;
    }

    return this;
  }

  private compressBlock(buf: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + (i << 2);
      w[i] =
        ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0w = w[i - 15];
      const s0 = (((s0w >>> 7) | (s0w << 25)) ^ ((s0w >>> 18) | (s0w << 14)) ^ (s0w >>> 3)) >>> 0;
      const s1w = w[i - 2];
      const s1 = (((s1w >>> 17) | (s1w << 15)) ^ ((s1w >>> 19) | (s1w << 13)) ^ (s1w >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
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

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }

  digestHex(): string {
    if (!this.finalized) {
      this.finalized = true;
      // Bit length = totalBytes * 8 (64-bit big-endian)
      const bitLenLo = (this.totalBytesLo << 3) >>> 0;
      const bitLenHi = ((this.totalBytesHi << 3) | (this.totalBytesLo >>> 29)) >>> 0;

      // Append 0x80 byte
      this.block[this.blockLen++] = 0x80;
      if (this.blockLen > 56) {
        this.block.fill(0, this.blockLen, 64);
        this.compressBlock(this.block, 0);
        this.blockLen = 0;
      }
      this.block.fill(0, this.blockLen, 56);

      // Write 64-bit big-endian bit length
      this.block[56] = (bitLenHi >>> 24) & 0xff;
      this.block[57] = (bitLenHi >>> 16) & 0xff;
      this.block[58] = (bitLenHi >>> 8) & 0xff;
      this.block[59] = bitLenHi & 0xff;
      this.block[60] = (bitLenLo >>> 24) & 0xff;
      this.block[61] = (bitLenLo >>> 16) & 0xff;
      this.block[62] = (bitLenLo >>> 8) & 0xff;
      this.block[63] = bitLenLo & 0xff;

      this.compressBlock(this.block, 0);
    }

    const words = [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7];
    return words.map((w) => w.toString(16).padStart(8, '0')).join('');
  }
}

const utf8Encoder = new TextEncoder();

/**
 * Synchronous FIPS 180-4 SHA-256 hex digest for UTF-8 strings or binary byte arrays.
 */
export function computeSha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8Encoder.encode(input) : input;
  const hasher = new IncrementalSha256();
  hasher.update(bytes);
  return hasher.digestHex();
}

/**
 * Deterministic SHA-256 hex digest of any JS value after canonical sorted-key JSON serialization.
 */
export function computeCanonicalObjectSha256Hex(value: unknown): string {
  return computeSha256Hex(canonicalJsonStringify(value));
}

function createAbortError(): Error {
  const err = new Error('SHA-256 file hashing aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Non-blocking streaming SHA-256 over a File/Blob using 4 MiB File.slice() chunks.
 * Yields to the event loop between chunks and supports AbortSignal cancellation so replacing
 * a loaded video cancels any stale in-flight hash immediately.
 */
export async function computeFileSha256Hex(
  file: Blob,
  options?: {
    chunkSizeBytes?: number;
    onProgress?: (fraction: number) => void;
    signal?: AbortSignal;
  }
): Promise<string> {
  const chunkSize = Math.max(
    64 * 1024,
    options?.chunkSizeBytes ?? DEFAULT_HASH_CHUNK_BYTES
  );
  const signal = options?.signal;
  const onProgress = options?.onProgress;

  if (signal?.aborted) {
    throw createAbortError();
  }

  const hasher = new IncrementalSha256();
  const totalSize = file.size;

  if (totalSize === 0) {
    onProgress?.(1);
    return hasher.digestHex();
  }

  let offset = 0;
  onProgress?.(0);

  while (offset < totalSize) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const end = Math.min(offset + chunkSize, totalSize);
    const slice = file.slice(offset, end);
    const buffer = await slice.arrayBuffer();

    if (signal?.aborted) {
      throw createAbortError();
    }

    hasher.update(new Uint8Array(buffer));
    offset = end;
    onProgress?.(Math.min(1, offset / totalSize));

    // Yield to event loop so video scrubbing and UI input never stall
    if (offset < totalSize) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  if (signal?.aborted) {
    throw createAbortError();
  }

  return hasher.digestHex();
}

export function formatShortDigest(sha256?: string | null): string {
  if (!sha256 || sha256.length < 16) return sha256 || 'Not computed';
  return `${sha256.slice(0, 8)}...${sha256.slice(-8)}`;
}

export function sanitizeProvenanceHashes(
  raw?: Partial<ProvenanceHashRecord> | null
): ProvenanceHashRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cleanHex = (v: unknown): string | undefined =>
    typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v.trim()) ? v.trim().toLowerCase() : undefined;
  const cleanStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;
  const cleanNum = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;

  const out: ProvenanceHashRecord = {
    cam1VideoSha256: cleanHex(raw.cam1VideoSha256),
    cam1VideoFilename: cleanStr(raw.cam1VideoFilename),
    cam1VideoBytes: cleanNum(raw.cam1VideoBytes),
    cam2VideoSha256: cleanHex(raw.cam2VideoSha256),
    cam2VideoFilename: cleanStr(raw.cam2VideoFilename),
    cam2VideoBytes: cleanNum(raw.cam2VideoBytes),
    calibrationSurveySha256: cleanHex(raw.calibrationSurveySha256),
    projectCanonicalSha256: cleanHex(raw.projectCanonicalSha256),
    lastExportCsvSha256: cleanHex(raw.lastExportCsvSha256),
    lastExportPdfSha256: cleanHex(raw.lastExportPdfSha256),
  };

  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}
