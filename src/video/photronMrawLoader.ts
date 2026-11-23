/**
 * Photron Raw `.MRAW` + `.CIH` / `.CIHX` Zero-Copy Demuxer (`PhotronMrawLoader`)
 *
 * Implements Photron FASTCAM `.mraw` + `.cih` (key-value text) / `.cihx` (XML) ingestion via `File.slice()`:
 * - Single-channel Color Bayer `.mraw` (`Color Type : Color` with `Color Bit` 8, 12, or 16) uses
 *   1 sample/pixel stride + bilinear Bayer CFA demosaicing; 3x RGB stride is applied ONLY for
 *   `Color Bit` 24, 36, or 48.
 * - Big-endian 12-bit packed pair unpacking:
 *     P0 = (b0 << 4) | (b1 >> 4)
 *     P1 = ((b1 & 0x0F) << 8) | b2
 * - 16-bit word alignment honoring `EffectiveBit Side`:
 *     Lower:  val & ((1 << effectiveBits) - 1)
 *     Higher: val >>> (16 - effectiveBits)
 * - Plume-Safe Frame-0 Auto-Stretch Lock (1st–99th percentile locked across all frames) + Flat-Frame Guard
 * - 120-frame GPU ImageBitmap LRU cache with `bitmap.close()` and raw linear luma path for ZNCC
 * - Supports manual geometry configuration (`PhotronMrawLoader.fromManualSpecs`) for standalone `.mraw` drops
 */

import {
  BayerPattern,
  buildToneMapLUT,
  computeAutoStretchToneMap,
  createLinearToneMap,
  createSafeImageData,
  demosaicBayerToRgb16,
  DisplayToneMapConfig,
  formatIrigTimecode,
  getMaxValueForBitDepth,
  imageDataToBitmap,
  mono16ToRawLuma,
  RawLumaFrame,
  rgb16ToRawLuma,
  sanitizeToneMapConfig,
  toneMapMono16ToRgba,
  toneMapRgb16ToRgba,
  unpack12BitBigEndian,
} from './rawToneMapper';
import {
  IrigTimingMetadata,
  UnifiedFrameMetadata,
  UnifiedFrameSource,
} from './unifiedFrameSource';

const MAX_LRU_FRAMES = 120;

export interface PhotronHeaderSpec {
  width: number;
  height: number;
  fps: number;
  totalFrames: number;
  /** Photron `Color Bit` (8, 12, 16 for 1-sample mono/Bayer; 24, 36, 48 for 3-sample RGB) */
  colorBit: number;
  /** Photron `EffectiveBit Depth` (e.g. 8, 10, 12, 16) */
  effectiveBitDepth: number;
  /** Photron `EffectiveBit Side`: 'Lower' | 'Higher' */
  effectiveBitSide: 'Lower' | 'Higher';
  /** Photron `Color Type`: 'Mono' | 'Color' */
  colorType: 'Mono' | 'Color';
  /** Bayer CFA pattern for single-channel Color .mraw (defaults to 'RGGB') */
  bayerPattern?: BayerPattern;
  /** Byte order for 16-bit container words ('Little' default for Photron .mraw) */
  byteOrder?: 'Little' | 'Big';
  /** Optional start frame index relative to trigger (e.g. -50 or 0) */
  startFrame?: number;
  /** Optional trigger/IRIG date string (e.g. '2026/05/12') */
  dateStr?: string;
  /** Optional trigger/IRIG time string (e.g. '14:22:05.125000' or '132:14:22:05.125000') */
  timeStr?: string;
  /** Camera model / comment string from .cih/.cihx */
  cameraModel?: string;
}

async function readSliceBuffer(file: File | Blob, offset: number, length: number): Promise<ArrayBuffer> {
  const safeStart = Math.max(0, Math.min(file.size, Math.floor(offset)));
  const safeEnd = Math.max(safeStart, Math.min(file.size, Math.floor(safeStart + length)));
  const slice = file.slice(safeStart, safeEnd);
  if (typeof slice.arrayBuffer === 'function') {
    return await slice.arrayBuffer();
  }
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error || new Error('Failed to slice .mraw file'));
    reader.readAsArrayBuffer(slice);
  });
}

async function readTextFromBlob(file: File | Blob): Promise<string> {
  if (typeof file.text === 'function') {
    return await file.text();
  }
  const buf = await readSliceBuffer(file, 0, file.size);
  return new TextDecoder('utf-8').decode(buf);
}

function normalizeBayerFromString(val: string | undefined): BayerPattern {
  const upper = (val || '').trim().toUpperCase();
  if (upper.includes('BGGR')) return 'BGGR';
  if (upper.includes('GRBG')) return 'GRBG';
  if (upper.includes('GBRG')) return 'GBRG';
  if (upper.includes('RGGB')) return 'RGGB';
  return 'RGGB';
}

/**
 * Parses an IRIG-B or Photron date/time string into Unix epoch seconds if possible.
 */
function parsePhotronTriggerEpochSec(dateStr?: string, timeStr?: string): number | null {
  const cleanTime = (timeStr || '').trim();
  const cleanDate = (dateStr || '').trim();

  // Check DDD:HH:MM:SS.ffffff format
  const irigMatch = cleanTime.match(/^(\d{1,3}):(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
  if (irigMatch) {
    const dayOfYear = Math.max(1, Math.min(366, parseInt(irigMatch[1], 10)));
    const hh = parseInt(irigMatch[2], 10);
    const mm = parseInt(irigMatch[3], 10);
    const ss = parseInt(irigMatch[4], 10);
    const frac = irigMatch[5] ? parseFloat(`0.${irigMatch[5]}`) : 0;
    const yearMatch = cleanDate.match(/(\d{4})/);
    const year = yearMatch ? parseInt(yearMatch[1], 10) : 2026;
    const yearStartSec = Date.UTC(year, 0, 1) / 1000;
    return yearStartSec + (dayOfYear - 1) * 86400 + hh * 3600 + mm * 60 + ss + frac;
  }

  // Standard Date + Time (YYYY/MM/DD + HH:MM:SS.ffffff)
  if (cleanDate && cleanTime) {
    const dMatch = cleanDate.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
    const tMatch = cleanTime.match(/(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.(\d+))?/);
    if (dMatch && tMatch) {
      const year = parseInt(dMatch[1], 10);
      const month = parseInt(dMatch[2], 10) - 1;
      const day = parseInt(dMatch[3], 10);
      const hh = parseInt(tMatch[1], 10);
      const mm = parseInt(tMatch[2], 10);
      const ss = parseInt(tMatch[3], 10);
      const frac = tMatch[4] ? parseFloat(`0.${tMatch[4]}`) : 0;
      return Date.UTC(year, month, day, hh, mm, ss) / 1000 + frac;
    }
  }

  return null;
}

/**
 * Parses a Photron `.cih` key-value text header.
 */
export function parsePhotronCihText(text: string): PhotronHeaderSpec {
  const kv = new Map<string, string>();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (key) kv.set(key, val);
  }

  const getNum = (keys: string[], fallback: number): number => {
    for (const k of keys) {
      const raw = kv.get(k);
      if (raw !== undefined) {
        const parsed = parseFloat(raw);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
    return fallback;
  };

  const getSignedInt = (keys: string[], fallback: number): number => {
    for (const k of keys) {
      const raw = kv.get(k);
      if (raw !== undefined) {
        const parsed = parseInt(raw, 10);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return fallback;
  };

  const width = Math.round(getNum(['image width', 'width'], 640));
  const height = Math.round(getNum(['image height', 'height'], 480));
  const fps = getNum(['record rate(fps)', 'record rate', 'frame rate', 'fps'], 1000);
  const totalFrames = Math.round(getNum(['total frame', 'total frames', 'frame count'], 1));
  const colorBit = Math.round(getNum(['color bit', 'bit depth'], 12));
  const colorTypeRaw = (kv.get('color type') || 'Mono').toLowerCase();
  const colorType: 'Mono' | 'Color' = colorTypeRaw.includes('color') ? 'Color' : 'Mono';

  const defaultEffBits = colorBit === 24 || colorBit === 36 || colorBit === 48 ? colorBit / 3 : colorBit;
  const effectiveBitDepth = Math.round(
    getNum(['effectivebit depth', 'effective bit depth', 'effectivebit'], defaultEffBits)
  );
  const sideRaw = (kv.get('effectivebit side') || kv.get('effective bit side') || 'Lower').toLowerCase();
  const effectiveBitSide: 'Lower' | 'Higher' = sideRaw.includes('high') ? 'Higher' : 'Lower';

  const filterRaw = kv.get('color filter') || kv.get('bayer pattern') || kv.get('cfa');
  const bayerPattern = colorType === 'Color' && colorBit <= 16 ? normalizeBayerFromString(filterRaw) : 'NONE';

  const byteOrderRaw = (kv.get('byte order') || kv.get('endian') || 'Little').toLowerCase();
  const byteOrder: 'Little' | 'Big' = byteOrderRaw.includes('big') ? 'Big' : 'Little';

  const dateStr = kv.get('date');
  const timeStr = kv.get('irig') || kv.get('irig time') || kv.get('trigger time') || kv.get('time');
  const startFrame = getSignedInt(['start frame'], 0);
  const cameraModel = kv.get('camera type') || kv.get('device name');

  return {
    width,
    height,
    fps,
    totalFrames,
    colorBit,
    effectiveBitDepth,
    effectiveBitSide,
    colorType,
    bayerPattern,
    byteOrder,
    startFrame,
    dateStr,
    timeStr,
    cameraModel,
  };
}

/**
 * Parses a Photron `.cihx` XML sidecar header (works cleanly in both browser and Node/Vitest without DOMParser dependency).
 */
export function parsePhotronCihxXml(xmlText: string): PhotronHeaderSpec {
  const readTag = (tagNames: string[]): string | undefined => {
    for (const tag of tagNames) {
      const re = new RegExp(`<${tag}[^>]*>\\s*([^<]+?)\\s*</${tag}>`, 'i');
      const m = xmlText.match(re);
      if (m && m[1] !== undefined) return m[1].trim();
    }
    return undefined;
  };

  const readNestedTag = (parentTag: string, childTag: string): string | undefined => {
    const parentRe = new RegExp(`<${parentTag}[^>]*>([\\s\\S]*?)</${parentTag}>`, 'i');
    const pm = xmlText.match(parentRe);
    if (!pm) return undefined;
    const childRe = new RegExp(`<${childTag}[^>]*>\\s*([^<]+?)\\s*</${childTag}>`, 'i');
    const cm = pm[1].match(childRe);
    return cm ? cm[1].trim() : undefined;
  };

  const parsePosNum = (val: string | undefined, fallback: number): number => {
    if (!val) return fallback;
    const n = parseFloat(val);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  const width = Math.round(parsePosNum(readTag(['width', 'imageWidth']), 640));
  const height = Math.round(parsePosNum(readTag(['height', 'imageHeight']), 480));
  const fps = parsePosNum(readTag(['recordRate', 'frameRate']), 1000);
  const totalFrames = Math.round(parsePosNum(readTag(['totalFrame', 'totalFrames']), 1));

  const colorBitStr = readNestedTag('colorInfo', 'bit') || readTag(['colorBit', 'bit']);
  const colorBit = Math.round(parsePosNum(colorBitStr, 12));

  const colorTypeStr = (readNestedTag('colorInfo', 'type') || readTag(['colorType']) || 'Mono').toLowerCase();
  const colorType: 'Mono' | 'Color' = colorTypeStr.includes('color') ? 'Color' : 'Mono';

  const defaultEffBits = colorBit === 24 || colorBit === 36 || colorBit === 48 ? colorBit / 3 : colorBit;
  const effDepthStr = readNestedTag('effectiveBit', 'depth') || readTag(['effectiveBitDepth']);
  const effectiveBitDepth = Math.round(parsePosNum(effDepthStr, defaultEffBits));

  const effSideStr = (readNestedTag('effectiveBit', 'side') || readTag(['effectiveBitSide']) || 'Lower').toLowerCase();
  const effectiveBitSide: 'Lower' | 'Higher' = effSideStr.includes('high') ? 'Higher' : 'Lower';

  const filterRaw = readTag(['colorFilter', 'bayerPattern', 'cfa']);
  const bayerPattern = colorType === 'Color' && colorBit <= 16 ? normalizeBayerFromString(filterRaw) : 'NONE';

  const byteOrderRaw = (readTag(['byteOrder', 'endian']) || 'Little').toLowerCase();
  const byteOrder: 'Little' | 'Big' = byteOrderRaw.includes('big') ? 'Big' : 'Little';

  const startFrameStr = readTag(['startFrame']);
  const startFrame = startFrameStr !== undefined && Number.isFinite(parseInt(startFrameStr, 10))
    ? parseInt(startFrameStr, 10)
    : 0;

  const dateStr = readTag(['date']);
  const timeStr = readTag(['irig', 'irigTime', 'triggerTime', 'time']);
  const cameraModel = readTag(['deviceName', 'cameraType']);

  return {
    width,
    height,
    fps,
    totalFrames,
    colorBit,
    effectiveBitDepth,
    effectiveBitSide,
    colorType,
    bayerPattern,
    byteOrder,
    startFrame,
    dateStr,
    timeStr,
    cameraModel,
  };
}

/**
 * Computes Photron `.mraw` sample layout & exact byte stride per frame.
 * Mandatory Mod #2:
 * - Single-channel Color Bayer `.mraw` (`Color Type : Color` with `Color Bit` 8, 12, or 16)
 *   has 1 sample/pixel + Bayer demosaicing.
 * - Only applies 3x RGB byte stride when `Color Bit` is 24, 36, or 48.
 */
export function resolvePhotronFrameLayout(spec: PhotronHeaderSpec): {
  samplesPerPixel: 1 | 3;
  storageBitsPerSample: 8 | 12 | 16;
  effectiveBitDepth: number;
  bayerPattern: BayerPattern;
  frameByteSize: number;
} {
  const isTrueRgb3Channel =
    spec.colorBit === 24 || spec.colorBit === 36 || spec.colorBit === 48;
  const samplesPerPixel: 1 | 3 = isTrueRgb3Channel ? 3 : 1;
  const rawBitsPerSample = isTrueRgb3Channel ? spec.colorBit / 3 : spec.colorBit;

  let storageBitsPerSample: 8 | 12 | 16;
  if (rawBitsPerSample <= 8) {
    storageBitsPerSample = 8;
  } else if (rawBitsPerSample === 12) {
    storageBitsPerSample = 12;
  } else {
    storageBitsPerSample = 16;
  }

  const effectiveBitDepth = Math.max(
    8,
    Math.min(storageBitsPerSample, Math.round(spec.effectiveBitDepth || storageBitsPerSample))
  );

  const bayerPattern: BayerPattern =
    spec.colorType === 'Color' && samplesPerPixel === 1
      ? spec.bayerPattern && spec.bayerPattern !== 'NONE'
        ? spec.bayerPattern
        : 'RGGB'
      : 'NONE';

  const totalSamples = spec.width * spec.height * samplesPerPixel;
  let frameByteSize: number;
  if (storageBitsPerSample === 8) {
    frameByteSize = totalSamples;
  } else if (storageBitsPerSample === 12) {
    frameByteSize = Math.ceil((totalSamples * 12) / 8);
  } else {
    frameByteSize = totalSamples * 2;
  }

  return {
    samplesPerPixel,
    storageBitsPerSample,
    effectiveBitDepth,
    bayerPattern,
    frameByteSize,
  };
}

export class PhotronMrawLoader implements UnifiedFrameSource {
  public readonly sourceKind = 'mraw' as const;
  public readonly supportsToneMapping = true;
  public metadata: UnifiedFrameMetadata | null = null;

  private readonly mrawFile: File | Blob;
  private readonly sidecarFile: File | Blob | null;
  private readonly fileName: string;
  private spec: PhotronHeaderSpec | null;

  private widthVal = 0;
  private heightVal = 0;
  private fpsVal = 1000;
  private totalFramesVal = 0;
  private samplesPerPixel: 1 | 3 = 1;
  private storageBitsPerSample: 8 | 12 | 16 = 12;
  private effectiveBitDepth = 12;
  private effectiveBitSide: 'Lower' | 'Higher' = 'Lower';
  private byteOrder: 'Little' | 'Big' = 'Little';
  private bayerPattern: BayerPattern = 'NONE';
  private frameByteSize = 0;

  private relativeTimestampsSec: Float64Array = new Float64Array(0);
  private irigTiming: IrigTimingMetadata | undefined = undefined;

  private toneMap: DisplayToneMapConfig = createLinearToneMap(12);
  private lut: Uint8Array = buildToneMapLUT(this.toneMap);

  private bitmapCache: Map<number, ImageBitmap> = new Map();
  private disposed = false;

  constructor(
    mrawFile: File | Blob,
    sidecarFile: File | Blob | null,
    fileName = 'photron_capture.mraw',
    manualSpec?: PhotronHeaderSpec
  ) {
    this.mrawFile = mrawFile;
    this.sidecarFile = sidecarFile;
    this.fileName = mrawFile instanceof File ? mrawFile.name : fileName;
    this.spec = manualSpec ?? null;
  }

  public static fromManualSpecs(
    mrawFile: File | Blob,
    specs: PhotronHeaderSpec
  ): PhotronMrawLoader {
    const name = mrawFile instanceof File ? mrawFile.name : 'photron_capture.mraw';
    return new PhotronMrawLoader(mrawFile, null, name, specs);
  }

  public get width(): number {
    return this.widthVal;
  }
  public get height(): number {
    return this.heightVal;
  }
  public get totalFrames(): number {
    return this.totalFramesVal;
  }
  public get fps(): number {
    return this.fpsVal;
  }
  public get durationSec(): number {
    return this.totalFramesVal / Math.max(0.001, this.fpsVal);
  }

  public getToneMap(): DisplayToneMapConfig {
    return { ...this.toneMap };
  }

  public setToneMap(updates: Partial<DisplayToneMapConfig>): DisplayToneMapConfig {
    this.toneMap = sanitizeToneMapConfig(this.toneMap, updates);
    this.lut = buildToneMapLUT(this.toneMap);
    if (this.metadata) {
      this.metadata = { ...this.metadata, toneMap: { ...this.toneMap } };
    }
    this.clearBitmapCache();
    return { ...this.toneMap };
  }

  public async autoContrast(frameIndex = 0): Promise<DisplayToneMapConfig> {
    const raw = await this.decodeRawSamples(frameIndex);
    if (!raw) return this.getToneMap();
    const stretched = computeAutoStretchToneMap(raw, this.effectiveBitDepth, 0.01, 0.99);
    return this.setToneMap(stretched);
  }

  public getFrameTimestampSec(frameIndex: number): number {
    if (this.relativeTimestampsSec.length === 0) return 0;
    const clamped = Math.max(0, Math.min(this.relativeTimestampsSec.length - 1, Math.round(frameIndex)));
    return this.relativeTimestampsSec[clamped];
  }

  public async initialize(): Promise<UnifiedFrameMetadata> {
    if (!this.spec) {
      if (!this.sidecarFile) {
        throw new Error(`Photron .mraw "${this.fileName}" requires a .cih/.cihx sidecar or manual geometry specs.`);
      }
      const text = await readTextFromBlob(this.sidecarFile);
      const isXml =
        text.trimStart().startsWith('<?xml') ||
        text.trimStart().startsWith('<cih') ||
        (this.sidecarFile instanceof File && this.sidecarFile.name.toLowerCase().endsWith('.cihx'));
      this.spec = isXml ? parsePhotronCihxXml(text) : parsePhotronCihText(text);
    }

    const spec = this.spec;
    this.widthVal = Math.max(1, Math.round(spec.width));
    this.heightVal = Math.max(1, Math.round(spec.height));
    this.fpsVal = Math.max(0.001, spec.fps || 1000);
    this.effectiveBitSide = spec.effectiveBitSide || 'Lower';
    this.byteOrder = spec.byteOrder || 'Little';

    const layout = resolvePhotronFrameLayout(spec);
    this.samplesPerPixel = layout.samplesPerPixel;
    this.storageBitsPerSample = layout.storageBitsPerSample;
    this.effectiveBitDepth = layout.effectiveBitDepth;
    this.bayerPattern = layout.bayerPattern;
    this.frameByteSize = layout.frameByteSize;

    const maxFramesInFile =
      this.frameByteSize > 0 ? Math.floor(this.mrawFile.size / this.frameByteSize) : 0;
    const declaredFrames = Math.max(1, Math.round(spec.totalFrames || maxFramesInFile || 1));
    this.totalFramesVal =
      maxFramesInFile > 0 ? Math.min(declaredFrames, maxFramesInFile) : declaredFrames;

    // Build relative timestamps & optional IRIG timing
    this.relativeTimestampsSec = new Float64Array(this.totalFramesVal);
    for (let i = 0; i < this.totalFramesVal; i++) {
      this.relativeTimestampsSec[i] = i / this.fpsVal;
    }

    const parsedEpoch = parsePhotronTriggerEpochSec(spec.dateStr, spec.timeStr);
    if (parsedEpoch !== null) {
      const startFrameOffset = spec.startFrame || 0;
      const frameEpochSec = new Float64Array(this.totalFramesVal);
      for (let i = 0; i < this.totalFramesVal; i++) {
        frameEpochSec[i] = parsedEpoch + (startFrameOffset + i) / this.fpsVal;
      }
      this.irigTiming = {
        source: 'photron_cih',
        triggerEpochSec: parsedEpoch,
        triggerTimecode: formatIrigTimecode(parsedEpoch),
        frameEpochSec,
        fps: this.fpsVal,
      };
    }

    // Plume-Safe Frame-0 Auto-Stretch Lock for >8-bit raw Photron streams
    if (this.effectiveBitDepth > 8) {
      const frame0Raw = await this.decodeRawSamples(0);
      if (frame0Raw) {
        this.toneMap = computeAutoStretchToneMap(frame0Raw, this.effectiveBitDepth, 0.01, 0.99);
      } else {
        this.toneMap = createLinearToneMap(this.effectiveBitDepth);
      }
    } else {
      this.toneMap = createLinearToneMap(8);
    }
    this.lut = buildToneMapLUT(this.toneMap);

    const codecLabel =
      this.samplesPerPixel === 3
        ? `MRAW-${this.effectiveBitDepth}b-RGB`
        : this.bayerPattern !== 'NONE'
        ? `MRAW-${this.effectiveBitDepth}b-${this.bayerPattern}`
        : `MRAW-${this.effectiveBitDepth}b-MONO`;

    this.metadata = {
      fileName: this.fileName,
      fileSizeBytes: this.mrawFile.size,
      width: this.widthVal,
      height: this.heightVal,
      isTopDown: true,
      bitCount: this.effectiveBitDepth,
      compressionFourCC: codecLabel,
      compressionCode: 0,
      fps: this.fpsVal,
      totalFrames: this.totalFramesVal,
      durationSec: this.durationSec,
      isOpenDML: true,
      indexType: 'photron_mraw',
      indexMemoryBytes: this.relativeTimestampsSec.byteLength,
      sourceKind: 'mraw',
      timestampsSec: this.relativeTimestampsSec,
      isSingleFrame: this.totalFramesVal <= 1,
      bitDepth: this.effectiveBitDepth,
      bayerPattern: this.bayerPattern,
      toneMap: { ...this.toneMap },
      irigTiming: this.irigTiming,
      diskBacked: this.mrawFile.size > 250 * 1024 * 1024,
    };

    return this.metadata;
  }

  /**
   * Reads a single frame via zero-copy `File.slice()` and unpacks to linear Uint16Array samples
   * (1 sample/pixel for Mono or Color Bayer; 3 samples/pixel for 24/36/48-bit RGB).
   */
  private async decodeRawSamples(frameIndex: number): Promise<Uint16Array | null> {
    if (this.disposed || this.totalFramesVal <= 0 || this.frameByteSize <= 0) return null;
    const clamped = Math.max(0, Math.min(this.totalFramesVal - 1, Math.round(frameIndex)));
    const offset = clamped * this.frameByteSize;
    if (offset + this.frameByteSize > this.mrawFile.size) return null;

    const buf = await readSliceBuffer(this.mrawFile, offset, this.frameByteSize);
    const bytes = new Uint8Array(buf);
    const totalSamples = this.widthVal * this.heightVal * this.samplesPerPixel;

    if (this.storageBitsPerSample === 8) {
      const out = new Uint16Array(totalSamples);
      const count = Math.min(totalSamples, bytes.byteLength);
      for (let i = 0; i < count; i++) {
        out[i] = bytes[i];
      }
      return out;
    }

    // Mandatory Mod #2: Big-endian 12-bit packed pair unpacking
    if (this.storageBitsPerSample === 12) {
      return unpack12BitBigEndian(bytes, totalSamples, 0);
    }

    // Mandatory Mod #2: 16-bit container words honoring EffectiveBit Side (Lower vs Higher)
    const out = new Uint16Array(totalSamples);
    const dv = new DataView(buf);
    const littleEndian = this.byteOrder === 'Little';
    const effBits = Math.max(8, Math.min(16, this.effectiveBitDepth));
    const lowerMask = (1 << effBits) - 1;
    const higherShift = 16 - effBits;
    const count = Math.min(totalSamples, Math.floor(buf.byteLength / 2));

    if (this.effectiveBitSide === 'Higher' && higherShift > 0) {
      for (let i = 0; i < count; i++) {
        out[i] = dv.getUint16(i * 2, littleEndian) >>> higherShift;
      }
    } else {
      for (let i = 0; i < count; i++) {
        out[i] = dv.getUint16(i * 2, littleEndian) & lowerMask;
      }
    }

    return out;
  }

  public async getRawLumaFrame(frameIndex: number): Promise<RawLumaFrame | null> {
    const raw = await this.decodeRawSamples(frameIndex);
    if (!raw) return null;
    const maxVal = getMaxValueForBitDepth(this.effectiveBitDepth);

    if (this.samplesPerPixel === 3) {
      return {
        width: this.widthVal,
        height: this.heightVal,
        bitDepth: this.effectiveBitDepth,
        maxValue: maxVal,
        data: rgb16ToRawLuma(raw),
      };
    }

    if (this.bayerPattern !== 'NONE') {
      const rgb16 = demosaicBayerToRgb16(raw, this.widthVal, this.heightVal, this.bayerPattern);
      return {
        width: this.widthVal,
        height: this.heightVal,
        bitDepth: this.effectiveBitDepth,
        maxValue: maxVal,
        data: rgb16ToRawLuma(rgb16),
      };
    }

    return {
      width: this.widthVal,
      height: this.heightVal,
      bitDepth: this.effectiveBitDepth,
      maxValue: maxVal,
      data: mono16ToRawLuma(raw, maxVal, false),
    };
  }

  public async getFrameImageData(frameIndex: number): Promise<ImageData | null> {
    const raw = await this.decodeRawSamples(frameIndex);
    if (!raw) return null;
    const maxVal = getMaxValueForBitDepth(this.effectiveBitDepth);

    let rgba: Uint8ClampedArray;
    if (this.samplesPerPixel === 3) {
      rgba = toneMapRgb16ToRgba(raw, this.lut);
    } else if (this.bayerPattern !== 'NONE') {
      const rgb16 = demosaicBayerToRgb16(raw, this.widthVal, this.heightVal, this.bayerPattern);
      rgba = toneMapRgb16ToRgba(rgb16, this.lut);
    } else {
      rgba = toneMapMono16ToRgba(raw, this.lut, maxVal, false);
    }

    return createSafeImageData(rgba, this.widthVal, this.heightVal);
  }

  public async getFrame(frameIndex: number): Promise<ImageBitmap | null> {
    if (this.disposed || this.totalFramesVal <= 0) return null;
    const clamped = Math.max(0, Math.min(this.totalFramesVal - 1, Math.round(frameIndex)));

    const cached = this.bitmapCache.get(clamped);
    if (cached) {
      this.bitmapCache.delete(clamped);
      this.bitmapCache.set(clamped, cached);
      return cached;
    }

    const imgData = await this.getFrameImageData(clamped);
    if (!imgData) return null;
    const bitmap = await imageDataToBitmap(imgData);
    if (!bitmap) return null;

    if (this.disposed) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
      return null;
    }

    this.bitmapCache.set(clamped, bitmap);
    if (this.bitmapCache.size > MAX_LRU_FRAMES) {
      const oldestKey = this.bitmapCache.keys().next().value;
      if (oldestKey !== undefined) {
        const old = this.bitmapCache.get(oldestKey);
        this.bitmapCache.delete(oldestKey);
        try {
          old?.close();
        } catch {
          // ignore
        }
      }
    }

    return bitmap;
  }

  public async getFrameBitmap(frameIndex: number): Promise<ImageBitmap | null> {
    return this.getFrame(frameIndex);
  }

  private clearBitmapCache(): void {
    for (const bmp of this.bitmapCache.values()) {
      try {
        bmp.close();
      } catch {
        // ignore
      }
    }
    this.bitmapCache.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.clearBitmapCache();
    this.relativeTimestampsSec = new Float64Array(0);
  }
}
