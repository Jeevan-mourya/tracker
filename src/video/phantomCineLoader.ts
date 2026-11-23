/**
 * Phantom Raw `.CINE` Zero-Copy Demuxer (`PhantomCineLoader`)
 *
 * Implements Vision Research Phantom `.cine` binary specification using zero-copy `File.slice()`:
 * - Detects magic bytes `0x43 0x49` (`"CI"`)
 * - Parses `CINEFILEHEADER`, `BITMAPINFOHEADER`, `SETUP`, and 64-bit `pImage` frame offset table
 * - Honors Windows DIB `biHeight` sign (`biHeight > 0` = bottom-up vertical flip; `biHeight < 0` = top-down)
 *   so aerospace +Z Down / pitch geometry is never inverted
 * - Disambiguates packed 10/12-bit (`P10`/`P12L`) vs 16-bit unpacked container frames via `biSizeImage` & `RealBPP`
 * - Parses Phantom Tagged Block chain (`BlockSize`, `Type === 1002` for `TIME64` IRIG-B timestamps)
 *   with fallback to legacy `OffSetup + SetupLength` table and TriggerTime synthesis
 * - Rejects unsupported compressed CineRaw/JPEG modes (`Compression === 1`) with a structured MIL-STD diagnostic
 * - Enforces 120-frame GPU ImageBitmap LRU cache with `bitmap.close()` and Plume-Safe Frame-0 Auto-Stretch Lock
 * - Preserves raw linear sensor intensities via `getRawLumaFrame()` for ZNCC sub-pixel correlation
 */

import {
  BayerPattern,
  buildToneMapLUT,
  computeAutoStretchToneMap,
  createLinearToneMap,
  createSafeImageData,
  demosaicBayerToRgb16,
  DisplayToneMapConfig,
  flipRowsVerticallyUint16,
  formatIrigTimecode,
  getMaxValueForBitDepth,
  imageDataToBitmap,
  mono16ToRawLuma,
  RawLumaFrame,
  rgb16ToRawLuma,
  sanitizeToneMapConfig,
  toneMapMono16ToRgba,
  toneMapRgb16ToRgba,
  unpack10BitPacked,
  unpack12BitLittleEndian,
} from './rawToneMapper';
import {
  buildFfmpegTranscodeCommand,
  CodecDiagnosticNotice,
  IrigTimingMetadata,
  UnifiedFrameMetadata,
  UnifiedFrameSource,
} from './unifiedFrameSource';

const MAX_LRU_FRAMES = 120;
const POW2_32 = 4294967296;

export class PhantomCineDiagnosticError extends Error {
  public readonly diagnostic: CodecDiagnosticNotice;

  constructor(diagnostic: CodecDiagnosticNotice) {
    super(diagnostic.reason);
    this.name = 'PhantomCineDiagnosticError';
    this.diagnostic = diagnostic;
  }
}

type CinePackingMode = '8bit' | 'p10' | 'p12l' | '16bit_le';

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
    reader.onerror = () => reject(reader.error || new Error('Failed to slice .cine file'));
    reader.readAsArrayBuffer(slice);
  });
}

function mapPhantomCfaCode(cfaCode: number): BayerPattern {
  const low = cfaCode & 0xff;
  switch (low) {
    case 3:
      return 'RGGB'; // Vision Research standard VRI Bayer
    case 4:
      return 'BGGR';
    case 5:
      return 'GBRG';
    case 6:
      return 'GRBG';
    default:
      return 'NONE';
  }
}

/**
 * Decodes a Vision Research 8-byte `TIME64` record (fractions: uint32 LE, seconds: uint32 LE)
 * into floating-point seconds since Unix epoch.
 */
export function decodePhantomTime64(fractions: number, seconds: number): number {
  return seconds + fractions / POW2_32;
}

export class PhantomCineLoader implements UnifiedFrameSource {
  public readonly sourceKind = 'cine' as const;
  public readonly supportsToneMapping = true;
  public metadata: UnifiedFrameMetadata | null = null;

  private readonly file: File | Blob;
  private readonly fileName: string;

  private frameOffsets: Float64Array = new Float64Array(0);
  private widthVal = 0;
  private heightVal = 0;
  private isBottomUp = true; // biHeight > 0 => bottom-up Windows DIB
  private bitDepth = 8;
  private biBitCount = 8;
  private biSizeImage = 0;
  private packingMode: CinePackingMode = '8bit';
  private bayerPattern: BayerPattern = 'NONE';
  private fpsVal = 30;
  private totalFramesVal = 0;
  private relativeTimestampsSec: Float64Array = new Float64Array(0);
  private irigTiming: IrigTimingMetadata | undefined = undefined;

  private toneMap: DisplayToneMapConfig = createLinearToneMap(8);
  private lut: Uint8Array = buildToneMapLUT(this.toneMap);

  private static readonly MAX_CACHE_BYTES = 128 * 1024 * 1024;
  private bitmapCache: Map<number, ImageBitmap> = new Map();
  private inFlightBitmaps: Map<number, Promise<ImageBitmap | null>> = new Map();
  private toneMapGeneration = 0;
  private disposed = false;

  constructor(file: File | Blob, fileName = 'phantom_capture.cine') {
    this.file = file;
    this.fileName = file instanceof File ? file.name : fileName;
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
    this.toneMapGeneration += 1;
    if (this.metadata) {
      this.metadata = { ...this.metadata, toneMap: { ...this.toneMap } };
    }
    this.clearBitmapCache();
    return { ...this.toneMap };
  }

  public async autoContrast(frameIndex = 0): Promise<DisplayToneMapConfig> {
    const raw = await this.decodeRawSensorFrame(frameIndex);
    if (!raw) return this.getToneMap();
    const stretched = computeAutoStretchToneMap(raw, this.bitDepth, 0.01, 0.99);
    return this.setToneMap(stretched);
  }

  public getFrameTimestampSec(frameIndex: number): number {
    if (this.relativeTimestampsSec.length === 0) return 0;
    const clamped = Math.max(0, Math.min(this.relativeTimestampsSec.length - 1, Math.round(frameIndex)));
    return this.relativeTimestampsSec[clamped];
  }

  public async initialize(): Promise<UnifiedFrameMetadata> {
    if (this.file.size < 44) {
      throw new PhantomCineDiagnosticError({
        fileName: this.fileName,
        container: 'PHANTOM CINE',
        codecFourCC: 'CINE',
        reason: `File "${this.fileName}" is too small (${this.file.size} bytes) to contain a valid Phantom CINEFILEHEADER.`,
        ffmpegCommand: buildFfmpegTranscodeCommand(this.fileName),
        electronHint: 'Verify that the Phantom .cine file was not truncated during copy.',
      });
    }

    // 1. Parse CINEFILEHEADER (44 bytes)
    const headerBuf = await readSliceBuffer(this.file, 0, 44);
    const hv = new DataView(headerBuf);
    const magic0 = hv.getUint8(0);
    const magic1 = hv.getUint8(1);
    if (magic0 !== 0x43 || magic1 !== 0x49) {
      throw new PhantomCineDiagnosticError({
        fileName: this.fileName,
        container: 'PHANTOM CINE',
        codecFourCC: 'INVALID',
        reason: `Invalid Phantom .cine signature (expected "CI" / 0x43 0x49, got 0x${magic0.toString(16)} 0x${magic1.toString(16)}).`,
        ffmpegCommand: buildFfmpegTranscodeCommand(this.fileName),
        electronHint: 'Ensure the file is a valid Vision Research Phantom .cine recording.',
      });
    }

    const compression = hv.getUint16(4, true);
    const firstImageNo = hv.getInt32(16, true);
    const imageCount = hv.getUint32(20, true);
    const offImageHeader = hv.getUint32(24, true);
    const offSetup = hv.getUint32(28, true);
    const offImageOffsets = hv.getUint32(32, true);
    const triggerFractions = hv.getUint32(36, true);
    const triggerSeconds = hv.getUint32(40, true);
    const triggerEpochSec = decodePhantomTime64(triggerFractions, triggerSeconds);

    // Mandatory Mod #1: Reject unsupported compressed CineRaw/JPEG modes (Compression === 1) cleanly
    if (compression === 1) {
      throw new PhantomCineDiagnosticError({
        fileName: this.fileName,
        container: 'PHANTOM CINE',
        codecFourCC: 'CINE-JPEG (Compression=1)',
        reason: `Phantom .cine file "${this.fileName}" uses compressed CineRaw/JPEG storage (Compression = 1). Zero-copy uncompressed/CFA decoding supports Compression = 0 (Gray/Mono) and Compression = 2 (Raw CFA).`,
        ffmpegCommand: buildFfmpegTranscodeCommand(this.fileName),
        electronHint:
          'Export this recording from Phantom PCC as Uncompressed .CINE (Compression=0/2), 16-bit .TIFF sequence, or transcode to all-intra MP4.',
      });
    }

    if (imageCount === 0 || offImageHeader + 40 > this.file.size) {
      throw new PhantomCineDiagnosticError({
        fileName: this.fileName,
        container: 'PHANTOM CINE',
        codecFourCC: 'CINE',
        reason: `Phantom .cine header reports ${imageCount} frames or out-of-bounds BITMAPINFOHEADER offset (${offImageHeader}).`,
        ffmpegCommand: buildFfmpegTranscodeCommand(this.fileName),
        electronHint: 'Re-export from Phantom PCC software or inspect file integrity.',
      });
    }

    // 2. Parse BITMAPINFOHEADER (40 bytes at OffImageHeader)
    const bihBuf = await readSliceBuffer(this.file, offImageHeader, 40);
    const bv = new DataView(bihBuf);
    const biWidth = bv.getInt32(4, true);
    const biHeightRaw = bv.getInt32(8, true);
    const biBitCount = bv.getUint16(14, true);
    const biCompression = bv.getUint32(16, true);
    const biSizeImage = bv.getUint32(20, true);

    if (biWidth <= 0 || biHeightRaw === 0) {
      throw new PhantomCineDiagnosticError({
        fileName: this.fileName,
        container: 'PHANTOM CINE',
        codecFourCC: 'CINE',
        reason: `Invalid Phantom sensor geometry (${biWidth} x ${biHeightRaw}) in BITMAPINFOHEADER.`,
        ffmpegCommand: buildFfmpegTranscodeCommand(this.fileName),
        electronHint: 'Verify the .cine file header in Phantom PCC.',
      });
    }

    this.widthVal = biWidth;
    this.heightVal = Math.abs(biHeightRaw);
    // Mandatory Mod #1: Windows DIB orientation — positive biHeight is bottom-up and MUST be vertically flipped
    this.isBottomUp = biHeightRaw > 0;
    this.biBitCount = biBitCount || 8;
    this.biSizeImage = biSizeImage;
    this.totalFramesVal = imageCount;

    // 3. Parse SETUP block at OffSetup
    let setupLength = Math.max(0, offImageOffsets - offSetup);
    let parsedFps = 0;
    let parsedCfa = 0;
    let parsedRealBpp = 0;

    if (offSetup > 0 && offSetup + 4 <= this.file.size) {
      const setupProbeLen = Math.min(8192, Math.max(4, this.file.size - offSetup));
      const setupBuf = await readSliceBuffer(this.file, offSetup, setupProbeLen);
      const sv = new DataView(setupBuf);

      // Vision Research SETUP header starts with Mark "ST" (0x5453) and uint16 Length at +2
      const mark0 = sv.getUint8(0);
      const mark1 = sv.getUint8(1);
      if (mark0 === 0x53 && mark1 === 0x54 && setupBuf.byteLength >= 4) {
        const declaredLen = sv.getUint16(2, true);
        if (declaredLen >= 4 && offSetup + declaredLen <= offImageOffsets) {
          setupLength = declaredLen;
        }
      }

      // FrameRate16 at offset +20 (uint16)
      if (setupBuf.byteLength >= 22) {
        const fps16 = sv.getUint16(20, true);
        if (fps16 > 0) parsedFps = fps16;
      }
      // Modern 32-bit FrameRate at offset +768 (uint32)
      if (setupBuf.byteLength >= 772) {
        const fps32 = sv.getUint32(768, true);
        if (fps32 > 0 && fps32 <= 10_000_000) parsedFps = fps32;
      }
      // CFA Bayer pattern at offset +788 (uint32)
      if (setupBuf.byteLength >= 792) {
        parsedCfa = sv.getUint32(788, true);
      }
      // RealBPP at offset +944 (uint32)
      if (setupBuf.byteLength >= 948) {
        const bpp = sv.getUint32(944, true);
        if (bpp >= 8 && bpp <= 16) parsedRealBpp = bpp;
      }
    }

    this.fpsVal = parsedFps > 0 ? parsedFps : 30;
    this.bayerPattern = mapPhantomCfaCode(parsedCfa);
    // If compression === 2 (CFA raw) and SETUP didn't explicitly tag CFA, default to RGGB
    if (compression === 2 && this.bayerPattern === 'NONE') {
      this.bayerPattern = 'RGGB';
    }

    // 4. Parse 64-bit pImage offset table at OffImageOffsets (zero-copy index)
    const offsetTableBytes = imageCount * 8;
    if (offImageOffsets + offsetTableBytes > this.file.size) {
      throw new PhantomCineDiagnosticError({
        fileName: this.fileName,
        container: 'PHANTOM CINE',
        codecFourCC: 'CINE',
        reason: `Phantom 64-bit pImage offset table at byte ${offImageOffsets} (${offsetTableBytes} bytes) exceeds file size (${this.file.size} bytes).`,
        ffmpegCommand: buildFfmpegTranscodeCommand(this.fileName),
        electronHint: 'The .cine file appears truncated.',
      });
    }

    const pImageBuf = await readSliceBuffer(this.file, offImageOffsets, offsetTableBytes);
    const pv = new DataView(pImageBuf);
    this.frameOffsets = new Float64Array(imageCount);
    for (let i = 0; i < imageCount; i++) {
      const lo = pv.getUint32(i * 8, true);
      const hi = pv.getUint32(i * 8 + 4, true);
      this.frameOffsets[i] = hi * POW2_32 + lo;
    }

    // 5. Parse Tagged Block Chain (Type === 1002 for TIME64) + legacy fallback
    const taggedStart = offSetup + setupLength;
    let frameEpochSec: Float64Array | null = null;
    let irigSource = 'phantom_trigger_synth';

    if (taggedStart > 0 && taggedStart < offImageOffsets) {
      const regionLen = Math.min(offImageOffsets - taggedStart, 64 * 1024 * 1024);
      const regionBuf = await readSliceBuffer(this.file, taggedStart, regionLen);
      const rv = new DataView(regionBuf);

      // Walk Phantom Tagged Block chain: [BlockSize: uint32][Type: uint16][Reserved: uint16][Payload...]
      let pos = 0;
      let walkedValidBlock = false;
      while (pos + 8 <= regionBuf.byteLength) {
        const blockSize = rv.getUint32(pos, true);
        const blockType = rv.getUint16(pos + 4, true);
        const reserved = rv.getUint16(pos + 6, true);

        if (blockSize < 8 || pos + blockSize > regionBuf.byteLength) {
          break;
        }
        walkedValidBlock = true;

        if (blockType === 1002) {
          // TIME64 timestamp table
          const payloadBytes = blockSize - 8;
          const entries = Math.min(imageCount, Math.floor(payloadBytes / 8));
          if (entries > 0) {
            const epochs = new Float64Array(imageCount);
            for (let i = 0; i < entries; i++) {
              const frac = rv.getUint32(pos + 8 + i * 8, true);
              const sec = rv.getUint32(pos + 8 + i * 8 + 4, true);
              epochs[i] = decodePhantomTime64(frac, sec);
            }
            // Extrapolate any trailing frames if table was shorter than imageCount
            const dtFallback = 1 / Math.max(0.001, this.fpsVal);
            for (let i = entries; i < imageCount; i++) {
              epochs[i] = epochs[entries - 1] + (i - (entries - 1)) * dtFallback;
            }
            frameEpochSec = epochs;
            irigSource = 'phantom_time64_tagged';
            break;
          }
        }

        pos += blockSize;
        if ((reserved & 0x0001) === 0 && pos >= regionBuf.byteLength) {
          break;
        }
      }

      // Legacy fallback: raw TIME64 table directly at OffSetup + SetupLength when no Tagged Block matched
      if (!frameEpochSec && !walkedValidBlock && regionBuf.byteLength >= imageCount * 8) {
        const firstSec = rv.getUint32(4, true);
        if (firstSec > 946684800 && firstSec < 4102444800) {
          const epochs = new Float64Array(imageCount);
          for (let i = 0; i < imageCount; i++) {
            const frac = rv.getUint32(i * 8, true);
            const sec = rv.getUint32(i * 8 + 4, true);
            epochs[i] = decodePhantomTime64(frac, sec);
          }
          frameEpochSec = epochs;
          irigSource = 'phantom_time64_legacy';
        }
      }
    }

    // Derive refined FPS from TIME64 timestamps if SETUP didn't specify one
    if (frameEpochSec && frameEpochSec.length >= 2) {
      const span = frameEpochSec[frameEpochSec.length - 1] - frameEpochSec[0];
      if (span > 0 && parsedFps === 0) {
        this.fpsVal = Math.round(((frameEpochSec.length - 1) / span) * 1000) / 1000;
      }
    } else {
      // Synthesize monotonic IRIG timestamps from TriggerTime + FirstImageNo / fps
      const epochs = new Float64Array(imageCount);
      const baseTrigger = triggerEpochSec > 0 ? triggerEpochSec : 0;
      for (let i = 0; i < imageCount; i++) {
        epochs[i] = baseTrigger + (firstImageNo + i) / this.fpsVal;
      }
      frameEpochSec = epochs;
      irigSource = 'phantom_trigger_synth';
    }

    // Build strictly monotonic relative presentation timestamps starting at 0
    this.relativeTimestampsSec = new Float64Array(imageCount);
    const t0 = frameEpochSec[0] ?? 0;
    for (let i = 0; i < imageCount; i++) {
      const rel = frameEpochSec[i] - t0;
      this.relativeTimestampsSec[i] =
        i > 0 && rel <= this.relativeTimestampsSec[i - 1]
          ? this.relativeTimestampsSec[i - 1] + 1 / this.fpsVal
          : Math.max(0, rel);
    }

    const effectiveTriggerEpoch =
      triggerEpochSec > 0 ? triggerEpochSec : frameEpochSec[0] ?? 0;
    if (effectiveTriggerEpoch > 0 || irigSource !== 'phantom_trigger_synth') {
      this.irigTiming = {
        source: irigSource,
        triggerEpochSec: effectiveTriggerEpoch,
        triggerTimecode: formatIrigTimecode(effectiveTriggerEpoch),
        frameEpochSec,
        fps: this.fpsVal,
      };
    }

    // 6. Disambiguate packed 10/12-bit (P10/P12L) vs 16-bit unpacked container vs 8-bit
    //    using biSizeImage AND actual frame 0 payload size alongside RealBPP
    const frame0Info = await this.inspectFrameRecord(0);
    const pixelCount = this.widthVal * this.heightVal;
    const bytes8 = pixelCount;
    const bytes10 = Math.ceil((pixelCount * 10) / 8);
    const bytes12 = Math.ceil((pixelCount * 12) / 8);
    const bytes16 = pixelCount * 2;

    const observedBytes = frame0Info.pixelBytes || this.biSizeImage;

    if (observedBytes === bytes10 || (this.biSizeImage === bytes10 && parsedRealBpp === 10)) {
      this.packingMode = 'p10';
      this.bitDepth = 10;
    } else if (observedBytes === bytes12 || (this.biSizeImage === bytes12 && parsedRealBpp === 12)) {
      this.packingMode = 'p12l';
      this.bitDepth = 12;
    } else if (
      observedBytes >= bytes16 ||
      this.biSizeImage >= bytes16 ||
      this.biBitCount === 16
    ) {
      this.packingMode = '16bit_le';
      this.bitDepth =
        parsedRealBpp >= 9 && parsedRealBpp <= 16
          ? parsedRealBpp
          : this.biBitCount === 16
          ? 16
          : 12;
    } else if (observedBytes >= bytes8) {
      this.packingMode = '8bit';
      this.bitDepth = 8;
    } else {
      this.packingMode = '8bit';
      this.bitDepth = Math.max(8, Math.min(16, parsedRealBpp || this.biBitCount || 8));
    }

    // 7. Plume-Safe Frame-0 Auto-Stretch Lock (1st–99th percentile on Frame 0, locked for all frames)
    if (this.bitDepth > 8) {
      const frame0Raw = await this.decodeRawSensorFrame(0);
      if (frame0Raw) {
        this.toneMap = computeAutoStretchToneMap(frame0Raw, this.bitDepth, 0.01, 0.99);
      } else {
        this.toneMap = createLinearToneMap(this.bitDepth);
      }
    } else {
      this.toneMap = createLinearToneMap(8);
    }
    this.lut = buildToneMapLUT(this.toneMap);

    const codecLabel =
      this.bayerPattern !== 'NONE'
        ? `CINE-${this.bitDepth}b-${this.bayerPattern}`
        : `CINE-${this.bitDepth}b-MONO`;

    this.metadata = {
      fileName: this.fileName,
      fileSizeBytes: this.file.size,
      width: this.widthVal,
      height: this.heightVal,
      isTopDown: !this.isBottomUp,
      bitCount: this.bitDepth,
      compressionFourCC: codecLabel,
      compressionCode: biCompression || compression,
      fps: this.fpsVal,
      totalFrames: this.totalFramesVal,
      durationSec: this.durationSec,
      isOpenDML: true,
      indexType: 'cine_pimage',
      indexMemoryBytes: this.frameOffsets.byteLength + this.relativeTimestampsSec.byteLength,
      sourceKind: 'cine',
      timestampsSec: this.relativeTimestampsSec,
      isSingleFrame: this.totalFramesVal <= 1,
      bitDepth: this.bitDepth,
      bayerPattern: this.bayerPattern,
      toneMap: { ...this.toneMap },
      irigTiming: this.irigTiming,
      diskBacked: this.file.size > 250 * 1024 * 1024,
    };

    return this.metadata;
  }

  private async inspectFrameRecord(
    frameIndex: number
  ): Promise<{ pixelOffset: number; pixelBytes: number }> {
    const clamped = Math.max(0, Math.min(this.frameOffsets.length - 1, Math.round(frameIndex)));
    const recordStart = this.frameOffsets[clamped];
    if (!Number.isFinite(recordStart) || recordStart >= this.file.size) {
      return { pixelOffset: 0, pixelBytes: 0 };
    }

    const headBuf = await readSliceBuffer(this.file, recordStart, 8);
    if (headBuf.byteLength < 8) {
      return { pixelOffset: recordStart, pixelBytes: 0 };
    }
    const hv = new DataView(headBuf);
    const annotationSize = hv.getUint32(0, true);
    const safeAnnot = annotationSize >= 8 && annotationSize <= 65536 ? annotationSize : 8;

    let imageBytes = 0;
    if (safeAnnot === 8) {
      imageBytes = hv.getUint32(4, true);
    } else {
      const sizeBuf = await readSliceBuffer(this.file, recordStart + safeAnnot - 4, 4);
      if (sizeBuf.byteLength === 4) {
        imageBytes = new DataView(sizeBuf).getUint32(0, true);
      }
    }

    if (imageBytes <= 0) {
      const nextRecord =
        clamped + 1 < this.frameOffsets.length ? this.frameOffsets[clamped + 1] : this.file.size;
      imageBytes = Math.max(0, nextRecord - (recordStart + safeAnnot));
    }

    return {
      pixelOffset: recordStart + safeAnnot,
      pixelBytes: Math.min(imageBytes, Math.max(0, this.file.size - (recordStart + safeAnnot))),
    };
  }

  /**
   * Reads and unpacks a single frame into raw linear Uint16Array (with bottom-up vertical flip applied
   * whenever `biHeight > 0`), without applying display tone-mapping.
   */
  private async decodeRawSensorFrame(frameIndex: number): Promise<Uint16Array | null> {
    if (this.disposed || this.totalFramesVal <= 0) return null;
    const { pixelOffset, pixelBytes } = await this.inspectFrameRecord(frameIndex);
    if (pixelBytes <= 0) return null;

    const rawBuf = await readSliceBuffer(this.file, pixelOffset, pixelBytes);
    const bytes = new Uint8Array(rawBuf);
    const pixelCount = this.widthVal * this.heightVal;
    const maxVal = getMaxValueForBitDepth(this.bitDepth);

    let unpacked: Uint16Array;
    if (this.packingMode === 'p10') {
      unpacked = unpack10BitPacked(bytes, pixelCount, 0);
    } else if (this.packingMode === 'p12l') {
      unpacked = unpack12BitLittleEndian(bytes, pixelCount, 0);
    } else if (this.packingMode === '16bit_le') {
      unpacked = new Uint16Array(pixelCount);
      const dv = new DataView(rawBuf);
      const count = Math.min(pixelCount, Math.floor(rawBuf.byteLength / 2));
      for (let i = 0; i < count; i++) {
        const val = dv.getUint16(i * 2, true);
        unpacked[i] = val > maxVal ? val & maxVal : val;
      }
    } else {
      unpacked = new Uint16Array(pixelCount);
      const count = Math.min(pixelCount, bytes.byteLength);
      for (let i = 0; i < count; i++) {
        unpacked[i] = bytes[i];
      }
    }

    // Mandatory Mod #1: Flip bottom-up rows vertically when biHeight > 0
    if (this.isBottomUp) {
      flipRowsVerticallyUint16(unpacked, this.widthVal, this.heightVal, 1);
    }

    return unpacked;
  }

  public async getRawLumaFrame(frameIndex: number): Promise<RawLumaFrame | null> {
    const raw = await this.decodeRawSensorFrame(frameIndex);
    if (!raw) return null;
    const maxVal = getMaxValueForBitDepth(this.bitDepth);

    if (this.bayerPattern !== 'NONE') {
      const rgb16 = demosaicBayerToRgb16(raw, this.widthVal, this.heightVal, this.bayerPattern);
      return {
        width: this.widthVal,
        height: this.heightVal,
        bitDepth: this.bitDepth,
        maxValue: maxVal,
        data: rgb16ToRawLuma(rgb16),
      };
    }

    return {
      width: this.widthVal,
      height: this.heightVal,
      bitDepth: this.bitDepth,
      maxValue: maxVal,
      data: mono16ToRawLuma(raw, maxVal, false),
    };
  }

  public async getFrameImageData(frameIndex: number): Promise<ImageData | null> {
    const raw = await this.decodeRawSensorFrame(frameIndex);
    if (!raw) return null;
    const maxVal = getMaxValueForBitDepth(this.bitDepth);

    let rgba: Uint8ClampedArray;
    if (this.bayerPattern !== 'NONE') {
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

    const pending = this.inFlightBitmaps.get(clamped);
    if (pending) return pending;

    const myToneGen = this.toneMapGeneration;
    const decodePromise = (async (): Promise<ImageBitmap | null> => {
      const imgData = await this.getFrameImageData(clamped);
      if (!imgData || this.disposed) return null;
      const bitmap = await imageDataToBitmap(imgData);
      if (!bitmap) return null;

      if (this.disposed || myToneGen !== this.toneMapGeneration) {
        try {
          bitmap.close();
        } catch {
          // ignore
        }
        return null;
      }

      const prev = this.bitmapCache.get(clamped);
      if (prev && prev !== bitmap && typeof prev.close === 'function') {
        try {
          prev.close();
        } catch {
          // ignore
        }
      }
      this.bitmapCache.delete(clamped);
      this.bitmapCache.set(clamped, bitmap);

      const frameBytes = Math.max(4096, this.widthVal * this.heightVal * 4);
      const dynamicMaxFrames = Math.max(
        2,
        Math.min(MAX_LRU_FRAMES, Math.floor(PhantomCineLoader.MAX_CACHE_BYTES / frameBytes))
      );
      while (this.bitmapCache.size > dynamicMaxFrames) {
        const oldestKey = this.bitmapCache.keys().next().value;
        if (oldestKey === undefined) break;
        const old = this.bitmapCache.get(oldestKey);
        this.bitmapCache.delete(oldestKey);
        try {
          old?.close();
        } catch {
          // ignore
        }
      }
      return bitmap;
    })().finally(() => {
      if (this.inFlightBitmaps.get(clamped) === decodePromise) {
        this.inFlightBitmaps.delete(clamped);
      }
    });

    this.inFlightBitmaps.set(clamped, decodePromise);
    return decodePromise;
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
    this.inFlightBitmaps.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.clearBitmapCache();
    this.frameOffsets = new Float64Array(0);
    this.relativeTimestampsSec = new Float64Array(0);
  }
}
