/**
 * High-Bit-Depth Raw Sensor Tone-Mapping, Bayer CFA Demosaic & Unpacking Engine
 *
 * Designed for 8/10/12/14/16-bit defense high-speed cameras (Phantom .CINE, Photron .MRAW,
 * and scientific .TIFF sequences):
 * - Plume-Safe Frame-0 Auto-Stretch Lock (1st–99th percentile computed once on Frame 0 and locked)
 * - Flat-Frame Guard (if whiteLevel <= blackLevel, safely falls back to [0, maxValue], zero NaN)
 * - LUT-accelerated 16-to-8-bit display mapping with Black Level, White Level, and Gamma
 * - Bilinear Bayer CFA demosaicing (RGGB / BGGR / GRBG / GBRG)
 * - Raw linear Float32 luminance extraction untouched by display tone-mapping for ZNCC tracking
 */

export type BayerPattern = 'NONE' | 'RGGB' | 'BGGR' | 'GRBG' | 'GBRG';

export interface DisplayToneMapConfig {
  /** Native sensor bit depth (8, 10, 12, 14, or 16) */
  bitDepth: number;
  /** Maximum representable digital number: (1 << bitDepth) - 1 */
  maxValue: number;
  /** Locked display black point in raw DN units [0 .. maxValue - 1] */
  blackLevel: number;
  /** Locked display white point in raw DN units [blackLevel + 1 .. maxValue] */
  whiteLevel: number;
  /** Display gamma exponent [0.20 .. 4.00], default 1.0 */
  gamma: number;
  /** True when levels were computed via Frame-0 Auto-Stretch (1st–99th percentile) */
  autoStretched: boolean;
}

export interface RawLumaFrame {
  width: number;
  height: number;
  bitDepth: number;
  maxValue: number;
  /** Unstretched linear sensor luminance values in raw DN precision for ZNCC sub-pixel correlation */
  data: Float32Array;
}

/**
 * Returns the maximum digital number (2^bitDepth - 1) for a given sensor bit depth.
 */
export function getMaxValueForBitDepth(bitDepth: number): number {
  const clamped = Math.max(8, Math.min(16, Math.round(bitDepth || 8)));
  return (1 << clamped) - 1;
}

/**
 * Creates a linear default DisplayToneMapConfig spanning [0, maxValue] with gamma 1.0.
 */
export function createLinearToneMap(bitDepth: number): DisplayToneMapConfig {
  const safeBitDepth = Math.max(8, Math.min(16, Math.round(bitDepth || 8)));
  const maxValue = getMaxValueForBitDepth(safeBitDepth);
  return {
    bitDepth: safeBitDepth,
    maxValue,
    blackLevel: 0,
    whiteLevel: maxValue,
    gamma: 1.0,
    autoStretched: false,
  };
}

/**
 * Sanitizes and clamps a tone-map configuration, strictly enforcing the Flat-Frame Guard
 * so `whiteLevel > blackLevel` is always guaranteed and LUT division never produces `NaN`.
 */
export function sanitizeToneMapConfig(
  base: DisplayToneMapConfig,
  updates?: Partial<DisplayToneMapConfig>
): DisplayToneMapConfig {
  const bitDepth = Math.max(8, Math.min(16, Math.round(updates?.bitDepth ?? base.bitDepth ?? 16)));
  const maxValue = getMaxValueForBitDepth(bitDepth);

  let blackLevel = updates?.blackLevel !== undefined ? updates.blackLevel : base.blackLevel;
  let whiteLevel = updates?.whiteLevel !== undefined ? updates.whiteLevel : base.whiteLevel;
  let gamma = updates?.gamma !== undefined ? updates.gamma : base.gamma;
  const autoStretched =
    updates?.autoStretched !== undefined ? updates.autoStretched : base.autoStretched;

  if (!Number.isFinite(blackLevel)) blackLevel = 0;
  if (!Number.isFinite(whiteLevel)) whiteLevel = maxValue;
  if (!Number.isFinite(gamma) || gamma <= 0) gamma = 1.0;

  blackLevel = Math.max(0, Math.min(maxValue, Math.round(blackLevel)));
  whiteLevel = Math.max(0, Math.min(maxValue, Math.round(whiteLevel)));
  gamma = Math.max(0.2, Math.min(4.0, Number(gamma.toFixed(3))));

  // Flat-Frame Guard: never allow whiteLevel <= blackLevel
  if (whiteLevel <= blackLevel) {
    blackLevel = 0;
    whiteLevel = maxValue;
  }

  return {
    bitDepth,
    maxValue,
    blackLevel,
    whiteLevel,
    gamma,
    autoStretched,
  };
}

/**
 * Computes plume-safe 1st–99th percentile Auto-Stretch levels from a raw intensity buffer.
 * Includes the mandatory Flat-Frame Guard: if `p99 <= p01` (uniform or all-dark frame),
 * safely falls back to `[0, maxValue]` so tone-map division never yields `NaN`.
 */
export function computeAutoStretchToneMap(
  rawSamples: Uint16Array | Uint8Array | Float32Array,
  bitDepth: number,
  lowPercentile = 0.01,
  highPercentile = 0.99
): DisplayToneMapConfig {
  const safeBitDepth = Math.max(8, Math.min(16, Math.round(bitDepth || 8)));
  const maxValue = getMaxValueForBitDepth(safeBitDepth);
  const n = rawSamples.length;

  if (n === 0) {
    return createLinearToneMap(safeBitDepth);
  }

  // Build exact integer histogram (size <= 65536, ~256 KB temporary typed array)
  const hist = new Uint32Array(maxValue + 1);
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    const v = rawSamples[i];
    if (!Number.isFinite(v)) continue;
    const clamped = v < 0 ? 0 : v > maxValue ? maxValue : v | 0;
    hist[clamped]++;
    validCount++;
  }

  if (validCount === 0) {
    return createLinearToneMap(safeBitDepth);
  }

  const lowTarget = Math.floor(validCount * Math.max(0, Math.min(0.49, lowPercentile)));
  const highTarget = Math.max(
    lowTarget,
    Math.min(validCount - 1, Math.floor(validCount * Math.max(0.51, Math.min(1, highPercentile))))
  );

  let cumulative = 0;
  let blackLevel = 0;
  let whiteLevel = maxValue;
  let foundLow = false;

  for (let bin = 0; bin <= maxValue; bin++) {
    const count = hist[bin];
    if (count === 0) continue;
    cumulative += count;
    if (!foundLow && cumulative > lowTarget) {
      blackLevel = bin;
      foundLow = true;
    }
    if (cumulative > highTarget) {
      whiteLevel = bin;
      break;
    }
  }

  // Flat-Frame Guard: if whiteLevel <= blackLevel, fall back cleanly to full linear [0, maxValue]
  if (whiteLevel <= blackLevel) {
    return {
      bitDepth: safeBitDepth,
      maxValue,
      blackLevel: 0,
      whiteLevel: maxValue,
      gamma: 1.0,
      autoStretched: false,
    };
  }

  return {
    bitDepth: safeBitDepth,
    maxValue,
    blackLevel,
    whiteLevel,
    gamma: 1.0,
    autoStretched: true,
  };
}

/**
 * Precomputes an O(1) lookup table mapping raw digital numbers `[0 .. maxValue]` -> 8-bit display `[0 .. 255]`.
 */
export function buildToneMapLUT(config: DisplayToneMapConfig): Uint8Array {
  const safe = sanitizeToneMapConfig(config);
  const lut = new Uint8Array(safe.maxValue + 1);
  const black = safe.blackLevel;
  const span = Math.max(1, safe.whiteLevel - black);
  const invSpan = 1 / span;
  const invGamma = 1 / safe.gamma;
  const isLinearGamma = Math.abs(safe.gamma - 1.0) < 1e-4;

  for (let v = 0; v <= safe.maxValue; v++) {
    if (v <= black) {
      lut[v] = 0;
    } else if (v >= safe.whiteLevel) {
      lut[v] = 255;
    } else {
      const norm = (v - black) * invSpan;
      const mapped = isLinearGamma ? norm : Math.pow(norm, invGamma);
      const out = Math.round(mapped * 255);
      lut[v] = out < 0 ? 0 : out > 255 ? 255 : out;
    }
  }

  return lut;
}

/**
 * Unpacks big-endian 12-bit packed pairs (Photron .MRAW / TIFF 12-bit standard):
 *   P0 = (b0 << 4) | (b1 >> 4)
 *   P1 = ((b1 & 0x0F) << 8) | b2
 */
export function unpack12BitBigEndian(
  src: Uint8Array,
  sampleCount: number,
  byteOffset = 0
): Uint16Array {
  const out = new Uint16Array(sampleCount);
  let si = byteOffset;
  let di = 0;
  const srcLen = src.byteLength;

  while (di + 1 < sampleCount && si + 2 < srcLen) {
    const b0 = src[si];
    const b1 = src[si + 1];
    const b2 = src[si + 2];
    out[di] = (b0 << 4) | (b1 >> 4);
    out[di + 1] = ((b1 & 0x0f) << 8) | b2;
    si += 3;
    di += 2;
  }

  // Handle odd trailing sample
  if (di < sampleCount && si + 1 < srcLen) {
    out[di] = (src[si] << 4) | (src[si + 1] >> 4);
  }

  return out;
}

/**
 * Unpacks Phantom P12L little-endian packed 12-bit pixels (2 pixels per 3 bytes):
 *   P0 = b0 | ((b1 & 0x0F) << 8)
 *   P1 = (b1 >> 4) | (b2 << 4)
 */
export function unpack12BitLittleEndian(
  src: Uint8Array,
  sampleCount: number,
  byteOffset = 0
): Uint16Array {
  const out = new Uint16Array(sampleCount);
  let si = byteOffset;
  let di = 0;
  const srcLen = src.byteLength;

  while (di + 1 < sampleCount && si + 2 < srcLen) {
    const b0 = src[si];
    const b1 = src[si + 1];
    const b2 = src[si + 2];
    out[di] = b0 | ((b1 & 0x0f) << 8);
    out[di + 1] = (b1 >> 4) | (b2 << 4);
    si += 3;
    di += 2;
  }

  if (di < sampleCount && si + 1 < srcLen) {
    out[di] = src[si] | ((src[si + 1] & 0x0f) << 8);
  }

  return out;
}

/**
 * Unpacks Phantom P10 packed 10-bit pixels (4 pixels per 5 bytes, MSB-first Phantom P10 packing):
 *   P0 = (b0 << 2) | (b1 >> 6)
 *   P1 = ((b1 & 0x3F) << 4) | (b2 >> 4)
 *   P2 = ((b2 & 0x0F) << 6) | (b3 >> 2)
 *   P3 = ((b3 & 0x03) << 8) | b4
 */
export function unpack10BitPacked(
  src: Uint8Array,
  sampleCount: number,
  byteOffset = 0
): Uint16Array {
  const out = new Uint16Array(sampleCount);
  let si = byteOffset;
  let di = 0;
  const srcLen = src.byteLength;

  while (di + 3 < sampleCount && si + 4 < srcLen) {
    const b0 = src[si];
    const b1 = src[si + 1];
    const b2 = src[si + 2];
    const b3 = src[si + 3];
    const b4 = src[si + 4];
    out[di] = (b0 << 2) | (b1 >> 6);
    out[di + 1] = ((b1 & 0x3f) << 4) | (b2 >> 4);
    out[di + 2] = ((b2 & 0x0f) << 6) | (b3 >> 2);
    out[di + 3] = ((b3 & 0x03) << 8) | b4;
    si += 5;
    di += 4;
  }

  while (di < sampleCount && si + 1 < srcLen) {
    const bitPos = (di % 4) * 10;
    const byteIdx = si + (bitPos >> 3);
    const shift = bitPos & 7;
    if (byteIdx + 1 < srcLen) {
      const pair = (src[byteIdx] << 8) | src[byteIdx + 1];
      out[di] = (pair >> (6 - shift)) & 0x3ff;
    }
    di++;
  }

  return out;
}

/**
 * Bilinear Bayer CFA demosaic converting a single-channel 16-bit/12-bit/8-bit sensor mosaic
 * into an interleaved 3-channel Uint16Array `[R, G, B, R, G, B, ...]` preserving full bit precision.
 */
export function demosaicBayerToRgb16(
  raw: Uint16Array,
  width: number,
  height: number,
  pattern: Exclude<BayerPattern, 'NONE'>
): Uint16Array {
  const rgb = new Uint16Array(width * height * 3);

  // Determine parity of Red pixel (rRow, rCol) for the chosen 2x2 Bayer cell
  let rRow = 0;
  let rCol = 0;
  if (pattern === 'RGGB') {
    rRow = 0;
    rCol = 0;
  } else if (pattern === 'GRBG') {
    rRow = 0;
    rCol = 1;
  } else if (pattern === 'GBRG') {
    rRow = 1;
    rCol = 0;
  } else {
    // BGGR
    rRow = 1;
    rCol = 1;
  }

  const bRow = 1 - rRow;
  const bCol = 1 - rCol;

  const at = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    return raw[cy * width + cx];
  };

  for (let y = 0; y < height; y++) {
    const rowParity = y & 1;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const colParity = x & 1;
      const center = raw[rowOff + x];
      let r: number;
      let g: number;
      let b: number;

      if (rowParity === rRow && colParity === rCol) {
        // On Red site
        r = center;
        g = (at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1) + 2) >> 2;
        b = (at(x - 1, y - 1) + at(x + 1, y - 1) + at(x - 1, y + 1) + at(x + 1, y + 1) + 2) >> 2;
      } else if (rowParity === bRow && colParity === bCol) {
        // On Blue site
        b = center;
        g = (at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1) + 2) >> 2;
        r = (at(x - 1, y - 1) + at(x + 1, y - 1) + at(x - 1, y + 1) + at(x + 1, y + 1) + 2) >> 2;
      } else if (rowParity === rRow) {
        // On Green site in Red row (R left/right, B up/down)
        g = center;
        r = (at(x - 1, y) + at(x + 1, y) + 1) >> 1;
        b = (at(x, y - 1) + at(x, y + 1) + 1) >> 1;
      } else {
        // On Green site in Blue row (B left/right, R up/down)
        g = center;
        b = (at(x - 1, y) + at(x + 1, y) + 1) >> 1;
        r = (at(x, y - 1) + at(x, y + 1) + 1) >> 1;
      }

      const dst = (rowOff + x) * 3;
      rgb[dst] = r;
      rgb[dst + 1] = g;
      rgb[dst + 2] = b;
    }
  }

  return rgb;
}

/**
 * Converts a monochrome Uint16Array into an 8-bit RGBA Uint8ClampedArray using the active LUT.
 */
export function toneMapMono16ToRgba(
  raw: Uint16Array,
  lut: Uint8Array,
  maxValue: number,
  invertPhotometric = false
): Uint8ClampedArray {
  const n = raw.length;
  const rgba = new Uint8ClampedArray(n * 4);
  const lutMax = lut.length - 1;

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let v = raw[i];
    if (invertPhotometric) {
      v = maxValue - v;
    }
    const idx = v < 0 ? 0 : v > lutMax ? lutMax : v;
    const mapped = lut[idx];
    rgba[p] = mapped;
    rgba[p + 1] = mapped;
    rgba[p + 2] = mapped;
    rgba[p + 3] = 255;
  }

  return rgba;
}

/**
 * Converts an interleaved RGB Uint16Array `[R, G, B, ...]` into an 8-bit RGBA Uint8ClampedArray using the active LUT.
 */
export function toneMapRgb16ToRgba(
  rgb: Uint16Array,
  lut: Uint8Array
): Uint8ClampedArray {
  const pixelCount = Math.floor(rgb.length / 3);
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  const lutMax = lut.length - 1;

  for (let i = 0, s = 0, d = 0; i < pixelCount; i++, s += 3, d += 4) {
    const r = rgb[s];
    const g = rgb[s + 1];
    const b = rgb[s + 2];
    rgba[d] = lut[r > lutMax ? lutMax : r];
    rgba[d + 1] = lut[g > lutMax ? lutMax : g];
    rgba[d + 2] = lut[b > lutMax ? lutMax : b];
    rgba[d + 3] = 255;
  }

  return rgba;
}

/**
 * Computes raw linear BT.601 luminance Float32Array directly from RGB16 samples
 * (preserving full 12/16-bit dynamic range untouched by display tone-mapping for ZNCC).
 */
export function rgb16ToRawLuma(rgb: Uint16Array): Float32Array {
  const pixelCount = Math.floor(rgb.length / 3);
  const luma = new Float32Array(pixelCount);
  for (let i = 0, s = 0; i < pixelCount; i++, s += 3) {
    luma[i] = 0.299 * rgb[s] + 0.587 * rgb[s + 1] + 0.114 * rgb[s + 2];
  }
  return luma;
}

/**
 * Computes raw linear luminance Float32Array directly from Mono16 samples
 * (preserving full 12/16-bit dynamic range untouched by display tone-mapping for ZNCC).
 */
export function mono16ToRawLuma(
  raw: Uint16Array,
  maxValue: number,
  invertPhotometric = false
): Float32Array {
  const n = raw.length;
  const luma = new Float32Array(n);
  if (invertPhotometric) {
    for (let i = 0; i < n; i++) {
      luma[i] = maxValue - raw[i];
    }
  } else {
    for (let i = 0; i < n; i++) {
      luma[i] = raw[i];
    }
  }
  return luma;
}

/**
 * Flips rows vertically in-place for a 1-channel or N-channel typed array
 * (used for bottom-up Windows DIB orientation when `biHeight > 0` in Phantom `.cine`).
 */
export function flipRowsVerticallyUint16(
  buf: Uint16Array,
  width: number,
  height: number,
  channels = 1
): void {
  const rowStride = width * channels;
  const half = height >> 1;
  const tmp = new Uint16Array(rowStride);
  for (let y = 0; y < half; y++) {
    const topOff = y * rowStride;
    const botOff = (height - 1 - y) * rowStride;
    tmp.set(buf.subarray(topOff, topOff + rowStride));
    buf.copyWithin(topOff, botOff, botOff + rowStride);
    buf.set(tmp, botOff);
  }
}

/**
 * Constructs an ImageData instance safely in both Browser and Node/Vitest environments.
 */
export function createSafeImageData(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): ImageData {
  if (typeof ImageData !== 'undefined') {
    const ab = new ArrayBuffer(rgba.byteLength);
    const safeBuf = new Uint8ClampedArray(ab);
    safeBuf.set(rgba);
    return new ImageData(safeBuf, width, height);
  }
  return {
    data: rgba,
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

/**
 * Creates an ImageBitmap from RGBA ImageData in browser environments, returning null in headless Node.
 */
export async function imageDataToBitmap(imageData: ImageData): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== 'function') return null;
  try {
    return await createImageBitmap(imageData);
  } catch {
    return null;
  }
}

/**
 * Formats an IRIG-B epoch timestamp (seconds since start of year / Unix epoch) into
 * range-standard WinAnsi-safe ASCII `DDD:HH:MM:SS.mmmmmm`.
 */
export function formatIrigTimecode(epochSec: number): string {
  if (!Number.isFinite(epochSec)) return '001:00:00:00.000000';
  const wholeSec = Math.floor(epochSec);
  const fracSec = Math.max(0, epochSec - wholeSec);
  const micros = Math.min(999999, Math.round(fracSec * 1_000_000));

  // Derive UTC day-of-year (1..366) + HH:MM:SS cleanly from Unix seconds
  const dt = new Date(wholeSec * 1000);
  const yearStartUtc = Date.UTC(dt.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.max(
    1,
    Math.min(366, Math.floor((Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()) - yearStartUtc) / 86400000) + 1)
  );
  const hh = dt.getUTCHours().toString().padStart(2, '0');
  const mm = dt.getUTCMinutes().toString().padStart(2, '0');
  const ss = dt.getUTCSeconds().toString().padStart(2, '0');
  const ddd = dayOfYear.toString().padStart(3, '0');
  const usStr = micros.toString().padStart(6, '0');
  return `${ddd}:${hh}:${mm}:${ss}.${usStr}`;
}
