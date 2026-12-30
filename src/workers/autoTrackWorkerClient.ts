/**
 * @module autoTrackWorkerClient
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Off-Thread Web Worker Bridge (Electron ASAR / file:// Safe) + Duplicate-Frame Decoder Guard
 * @req REQ-GEO-001
 *
 * Bridges the React AutoTrackerModal UI with `autoTrackWorker.ts` using an inline Blob Worker
 * (`?worker&inline`, permitted under `worker-src 'self' blob:` in Electron's air-gapped CSP)
 * and zero-copy transferable RGBA/Luminance ArrayBuffers.
 *
 * If Web Worker instantiation or runtime execution fails in a restricted desktop/headless
 * environment, automatically downgrades to chunked main-thread execution with event-loop
 * yields (`setTimeout(0)`) so progress updates and cancellation remain instantaneously responsive.
 */

import AutoTrackWorkerCtor from './autoTrackWorker?worker&inline';
import type {
  AutoTargetMode,
  AutoTrackDirection,
  AutoTrackStopReason,
  AutoTrackedPoint,
  AutoTrackerConfig,
  AutoTrackerPerformanceTelemetry,
  AutoTrackerProgress,
  AutoTrackerRunOptions,
  AutoTrackerSequenceReport,
  BackgroundSuppressionStatus,
  DecodedStudioFrame,
  DetectedTargetKind,
  ExtractionRoiRect,
  FiducialCenterResult,
  RoiBox,
  SampledTrackingFrame,
  StatefulTrackerSession,
  StaticBackgroundModel,
  StaticBgSuppressionMode,
} from '../math/autoTracker';
import {
  applyManualOverrideToSession,
  auditTrackedTrajectoryKinematics,
  BG_SUPPRESSION_CONSTANTS,
  buildTemporalMedianBackground,
  computeNextExtractionRoi,
  detectAndSnapTargetInRoi,
  extractLuminanceBuffer,
  initializeTrackerSessionOnSeedFrame,
  measureTemplateChromaticityContrast,
  preprocessFrameToScalarField,
  refineQuadrantCenterHybrid,
  rgbaToLuminanceInto,
  sampleFrameLuminanceFromViewport,
  stepTrackerSessionOnFrame,
  TrackerScratchBuffers,
} from '../math/autoTracker';
import type { UnifiedFrameSource } from '../video/unifiedFrameSource';
import type {
  SubPixelRefinementMethod,
  TrackingDiagnostics,
  TrackingQualityStatus,
} from '../types';
import { recordSwallowedException } from '../utils/diagnosticLog';
import { performanceWatchdog } from '../utils/performanceWatchdog';
import { resolveFrameSeekTimeSec } from '../utils/videoFramerateProbe';
import type {
  AutoTrackWorkerRequest,
  AutoTrackWorkerResponse,
  WorkerBuildBackgroundResponse,
  WorkerFrameBufferPayload,
  WorkerInitSessionResponse,
  WorkerResetResponse,
  WorkerSnapRoiResponse,
  WorkerStepFrameResponse,
} from './autoTrackWorker';

interface PendingCall {
  resolve: (res: AutoTrackWorkerResponse) => void;
  reject: (err: Error) => void;
}

interface SeedInitCache {
  frame: SampledTrackingFrame;
  seedFrameIndex: number;
  initialU: number;
  initialV: number;
  config: AutoTrackerConfig;
  useCachedBackground: boolean;
}

const FINGERPRINT_GRID = 24;
const DUPLICATE_MAD_THRESHOLD = 0.08;

/**
 * Computes a deterministic 24x24 spatial luminance fingerprint (576 samples) across a decoded
 * frame buffer for lightweight O(1) duplicate-frame detection during HTML5 video seeking.
 */
export function computeFramePixelFingerprint(
  luminance: Float32Array,
  width: number,
  height: number
): Float32Array {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  const out = new Float32Array(FINGERPRINT_GRID * FINGERPRINT_GRID);
  if (luminance.length < safeW * safeH) {
    return out;
  }
  let k = 0;
  for (let gy = 0; gy < FINGERPRINT_GRID; gy++) {
    const py = Math.min(safeH - 1, Math.floor(((gy + 0.5) / FINGERPRINT_GRID) * safeH));
    const rowOff = py * safeW;
    for (let gx = 0; gx < FINGERPRINT_GRID; gx++) {
      const px = Math.min(safeW - 1, Math.floor(((gx + 0.5) / FINGERPRINT_GRID) * safeW));
      out[k++] = luminance[rowOff + px];
    }
  }
  return out;
}

/**
 * Computes a deterministic 24x24 spatial luminance fingerprint directly from RGBA pixels (576 samples),
 * avoiding full-frame luminance conversion on the React main thread before off-thread worker transfer.
 */
export function computeFramePixelFingerprintFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Float32Array {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  const out = new Float32Array(FINGERPRINT_GRID * FINGERPRINT_GRID);
  if (rgba.length < safeW * safeH * 4) {
    return out;
  }
  let k = 0;
  for (let gy = 0; gy < FINGERPRINT_GRID; gy++) {
    const py = Math.min(safeH - 1, Math.floor(((gy + 0.5) / FINGERPRINT_GRID) * safeH));
    const rowOff = py * safeW;
    for (let gx = 0; gx < FINGERPRINT_GRID; gx++) {
      const px = Math.min(safeW - 1, Math.floor(((gx + 0.5) / FINGERPRINT_GRID) * safeW));
      const p = (rowOff + px) * 4;
      out[k++] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }
  }
  return out;
}

function ensureFrameLuminanceHydrated(frame: SampledTrackingFrame): SampledTrackingFrame {
  const expected = Math.max(0, Math.floor(frame.width) * Math.floor(frame.height));
  if (frame.luminance.length >= expected || !frame.rgba || expected === 0) {
    return frame;
  }
  const luma = new Float32Array(expected);
  rgbaToLuminanceInto(frame.rgba, luma, expected);
  return {
    ...frame,
    luminance: luma,
  };
}

/**
 * Computes Mean Absolute Difference (MAD, in 0..255 luminance units) between two frame fingerprints.
 */
export function computeFrameFingerprintMad(fpA: Float32Array, fpB: Float32Array): number {
  const len = Math.min(fpA.length, fpB.length);
  if (len === 0) return Infinity;
  let sumAbs = 0;
  for (let i = 0; i < len; i++) {
    sumAbs += Math.abs(fpA[i] - fpB[i]);
  }
  return sumAbs / len;
}

/**
 * Returns true when two consecutive decoded frame fingerprints have near-zero pixel MAD,
 * indicating the HTML5 video decoder returned a repeated/stale frame buffer.
 */
export function areFramesPixelDuplicates(
  fpA: Float32Array | null,
  fpB: Float32Array | null,
  madThreshold: number = DUPLICATE_MAD_THRESHOLD
): boolean {
  if (!fpA || !fpB || fpA.length === 0 || fpA.length !== fpB.length) return false;
  return computeFrameFingerprintMad(fpA, fpB) <= madThreshold;
}

function yieldMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function nowPerfMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Prepares transferable cloned ArrayBuffers from a SampledTrackingFrame (full frame OR small ROI crop)
 * so the caller's cached ImageData/Float32Array in React preview state is never detached unexpectedly.
 */
function buildTransferableFramePayload(frame: SampledTrackingFrame): {
  payload: WorkerFrameBufferPayload;
  transferables: Transferable[];
  bytesTransferred: number;
} {
  const transferables: Transferable[] = [];
  let rgbaBuffer: ArrayBuffer | null = null;
  let lumaBuffer: ArrayBuffer | null = null;
  let bytesTransferred = 0;

  if (frame.rgba) {
    const copy = new Uint8ClampedArray(frame.rgba);
    rgbaBuffer = copy.buffer;
    bytesTransferred += rgbaBuffer.byteLength;
    transferables.push(rgbaBuffer);
  }
  if (frame.isRawLuma || !rgbaBuffer) {
    const copy = new Float32Array(frame.luminance);
    lumaBuffer = copy.buffer;
    bytesTransferred += lumaBuffer.byteLength;
    transferables.push(lumaBuffer);
  }

  return {
    payload: {
      width: frame.width,
      height: frame.height,
      rgbaBuffer,
      lumaBuffer,
      isRawLuma: Boolean(frame.isRawLuma),
      roiX: frame.roiX ?? 0,
      roiY: frame.roiY ?? 0,
      fullWidth: frame.fullWidth ?? frame.width,
      fullHeight: frame.fullHeight ?? frame.height,
    },
    transferables,
    bytesTransferred,
  };
}

export class AutoTrackWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private fallbackBaseSession: StatefulTrackerSession | null = null;
  private fallbackSession: StatefulTrackerSession | null = null;
  private fallbackBgModel: StaticBackgroundModel | null = null;
  private lastSeedCache: SeedInitCache | null = null;
  private disposed = false;

  constructor() {
    if (typeof Worker !== 'undefined') {
      try {
        // Inline Blob Worker compiled as IIFE: works seamlessly under Electron file:// ASAR
        // and air-gapped CSP (`worker-src 'self' blob:`) with zero external network fetches.
        this.worker = new AutoTrackWorkerCtor();
        this.worker.onmessage = (ev: MessageEvent<AutoTrackWorkerResponse>) => {
          const msg = ev.data;
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.type === 'error') {
            entry.reject(new Error(msg.message));
          } else {
            entry.resolve(msg);
          }
        };
        this.worker.onerror = (err: ErrorEvent) => {
          const error = new Error(err.message || 'Auto-tracker worker runtime error');
          recordSwallowedException('autoTrackWorkerClient.workerOnError', error);
          this.downgradeToMainThread(error);
        };
        this.worker.onmessageerror = () => {
          const error = new Error('Auto-tracker worker message serialization error');
          recordSwallowedException('autoTrackWorkerClient.workerMessageError', error);
          this.downgradeToMainThread(error);
        };
        performanceWatchdog.setWorkerStatus(1, 'idle');
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.initWorkerFallback', err);
        this.worker = null;
        performanceWatchdog.setWorkerStatus(0, 'fallback');
      }
    } else {
      performanceWatchdog.setWorkerStatus(0, 'fallback');
    }
  }

  private downgradeToMainThread(reason: Error): void {
    const prevWorker = this.worker;
    this.worker = null;
    performanceWatchdog.setWorkerStatus(0, 'fallback');
    if (prevWorker) {
      try {
        prevWorker.terminate();
      } catch (termErr: unknown) {
        recordSwallowedException('autoTrackWorkerClient.downgradeTerminate', termErr);
      }
    }
    for (const [, p] of this.pending) {
      p.reject(reason);
    }
    this.pending.clear();
  }

  private ensureFallbackSessionInitialized(): void {
    if (this.fallbackSession || !this.lastSeedCache) return;
    const { frame, seedFrameIndex, initialU, initialV, config, useCachedBackground } = this.lastSeedCache;
    const hydrated = ensureFrameLuminanceHydrated(frame);
    const bgModel =
      useCachedBackground &&
      this.fallbackBgModel &&
      this.fallbackBgModel.width === hydrated.width &&
      this.fallbackBgModel.height === hydrated.height
        ? this.fallbackBgModel
        : null;
    const init = initializeTrackerSessionOnSeedFrame(
      hydrated,
      seedFrameIndex,
      initialU,
      initialV,
      config,
      bgModel
    );
    if (!('errorReason' in init)) {
      this.fallbackBaseSession = init.session;
      const runScratch = new TrackerScratchBuffers();
      let runPrev: Float32Array | null = null;
      if (init.session.prevField) {
        runPrev = runScratch.getPrevRoiCopy(init.session.prevField.length);
        runPrev.set(init.session.prevField);
      }
      const runPrevFieldRoi =
        runPrev && init.session.prevFieldRoi
          ? { ...init.session.prevFieldRoi, data: runPrev }
          : runPrev
            ? {
                width: init.session.prevFieldWidth,
                height: init.session.prevFieldHeight,
                roiX: init.session.prevFieldOriginX,
                roiY: init.session.prevFieldOriginY,
                data: runPrev,
              }
            : null;
      this.fallbackSession = {
        ...init.session,
        scratch: runScratch,
        prevField: runPrev,
        prevFieldRoi: runPrevFieldRoi,
        prevValidForFb: Boolean(runPrev && runPrevFieldRoi),
        kalman: {
          ...init.session.kalman,
          x: { ...init.session.kalman.x },
          y: { ...init.session.kalman.y },
        },
      };
    }
  }

  public get isOffThread(): boolean {
    return this.worker !== null && !this.disposed;
  }

  private postRequest(
    req: AutoTrackWorkerRequest,
    transferables: Transferable[] = []
  ): Promise<AutoTrackWorkerResponse> {
    if (!this.worker || this.disposed) {
      return Promise.reject(new Error('Worker unavailable'));
    }
    return new Promise<AutoTrackWorkerResponse>((resolve, reject) => {
      this.pending.set(req.id, { resolve, reject });
      try {
        this.worker?.postMessage(req, transferables);
      } catch (err: unknown) {
        this.pending.delete(req.id);
        const error = err instanceof Error ? err : new Error('Failed to post message to worker');
        this.downgradeToMainThread(error);
        reject(error);
      }
    });
  }

  private snapRoiOnMainThread(
    frame: DecodedStudioFrame,
    sampled: SampledTrackingFrame,
    roi: RoiBox,
    targetMode: AutoTargetMode,
    preprocessingMode: 'auto' | 'luminance' | 'yellow_black_opponent',
    enableClahe: boolean
  ): {
    result: FiducialCenterResult;
    saddleScore: number;
    subpixelMethod: SubPixelRefinementMethod;
    resolvedChannel: 'luminance' | 'yellow_black_opponent';
  } {
    const chroma = measureTemplateChromaticityContrast(sampled.rgba ?? null, frame.width, frame.height, roi);
    const field = preprocessFrameToScalarField(
      sampled.rgba ?? null,
      sampled.isRawLuma ? sampled.luminance : null,
      frame.width,
      frame.height,
      { mode: preprocessingMode, enableClahe },
      chroma
    );
    const snapped = detectAndSnapTargetInRoi(field, frame.width, frame.height, roi, targetMode);
    let saddleScore = 0;
    let subpixelMethod: SubPixelRefinementMethod =
      snapped.kind === 'circular-blob' ? 'circular_centroid' : 'zncc_parabolic';
    let finalRes = snapped;

    if (snapped.found && snapped.kind === 'quadrant-bowtie') {
      const hybrid = refineQuadrantCenterHybrid(
        field,
        frame.width,
        frame.height,
        snapped.u,
        snapped.v,
        snapped.estimatedRadiusPx,
        snapped.u,
        snapped.v
      );
      saddleScore = hybrid.saddleScore;
      subpixelMethod = hybrid.subpixelMethod;
      finalRes = {
        ...snapped,
        u: Number(hybrid.u.toFixed(5)),
        v: Number(hybrid.v.toFixed(5)),
        orientationRad: hybrid.angleRad,
        confidence: Math.max(snapped.confidence, hybrid.confidence),
      };
    }

    return {
      result: finalRes,
      saddleScore,
      subpixelMethod,
      resolvedChannel: chroma.resolvedMode,
    };
  }

  public async snapRoi(
    frame: DecodedStudioFrame,
    roi: RoiBox,
    targetMode: AutoTargetMode,
    preprocessingMode: 'auto' | 'luminance' | 'yellow_black_opponent',
    enableClahe: boolean
  ): Promise<{
    result: FiducialCenterResult;
    saddleScore: number;
    subpixelMethod: SubPixelRefinementMethod;
    resolvedChannel: 'luminance' | 'yellow_black_opponent';
  }> {
    const sampled: SampledTrackingFrame = {
      width: frame.width,
      height: frame.height,
      luminance: frame.luminance,
      rgba: frame.imageData.data,
      isRawLuma: Boolean(frame.isRawLuma),
    };

    if (this.worker && !this.disposed) {
      try {
        const { payload, transferables } = buildTransferableFramePayload(sampled);
        const id = this.nextId++;
        const res = (await this.postRequest(
          {
            id,
            type: 'snap_roi',
            frame: payload,
            roi,
            targetMode,
            preprocessingMode,
            enableClahe,
          },
          transferables
        )) as WorkerSnapRoiResponse;
        return {
          result: res.result,
          saddleScore: res.saddleScore,
          subpixelMethod: res.subpixelMethod,
          resolvedChannel: res.resolvedChannel,
        };
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.snapRoiFallback', err);
        this.downgradeToMainThread(err instanceof Error ? err : new Error(String(err)));
      }
    }

    return this.snapRoiOnMainThread(frame, sampled, roi, targetMode, preprocessingMode, enableClahe);
  }

  public async buildBackgroundModel(
    samples: SampledTrackingFrame[],
    width: number,
    height: number
  ): Promise<Omit<WorkerBuildBackgroundResponse, 'id' | 'type'>> {
    if (samples.length < 2 || width <= 0 || height <= 0) {
      this.fallbackBgModel = null;
      return { ok: false, sampleCount: 0, isCameraStatic: false, sampleMedianMad: 0, buildMs: 0 };
    }

    if (this.worker && !this.disposed) {
      try {
        const payloads: WorkerFrameBufferPayload[] = [];
        const transferables: Transferable[] = [];
        for (const s of samples) {
          const { payload, transferables: t } = buildTransferableFramePayload(s);
          payloads.push(payload);
          for (const buf of t) transferables.push(buf);
        }
        const id = this.nextId++;
        const res = (await this.postRequest(
          {
            id,
            type: 'build_background',
            width,
            height,
            samples: payloads,
          },
          transferables
        )) as WorkerBuildBackgroundResponse;
        return {
          ok: res.ok,
          sampleCount: res.sampleCount,
          isCameraStatic: res.isCameraStatic,
          sampleMedianMad: res.sampleMedianMad,
          buildMs: res.buildMs,
        };
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.buildBackgroundFallback', err);
        this.downgradeToMainThread(err instanceof Error ? err : new Error(String(err)));
      }
    }

    const t0 = nowPerfMs();
    const lums = samples.map((s) => ensureFrameLuminanceHydrated(s).luminance);
    this.fallbackBgModel = buildTemporalMedianBackground(lums, width, height);
    const buildMs = Number((nowPerfMs() - t0).toFixed(3));
    return {
      ok: this.fallbackBgModel !== null,
      sampleCount: this.fallbackBgModel?.sampleCount ?? 0,
      isCameraStatic: this.fallbackBgModel?.isCameraStatic ?? false,
      sampleMedianMad: this.fallbackBgModel?.sampleMedianMad ?? 0,
      buildMs,
    };
  }

  private initSessionOnMainThread(
    frame: SampledTrackingFrame,
    seedFrameIndex: number,
    initialU: number,
    initialV: number,
    config: AutoTrackerConfig,
    nextFrameIndex?: number,
    useCachedBackground: boolean = false
  ): Omit<WorkerInitSessionResponse, 'id' | 'type'> {
    const t0 = nowPerfMs();
    const hydrated = ensureFrameLuminanceHydrated(frame);
    const bgModel =
      useCachedBackground &&
      this.fallbackBgModel &&
      this.fallbackBgModel.width === hydrated.width &&
      this.fallbackBgModel.height === hydrated.height
        ? this.fallbackBgModel
        : null;
    if (!useCachedBackground) {
      this.fallbackBgModel = null;
    }
    const init = initializeTrackerSessionOnSeedFrame(
      hydrated,
      seedFrameIndex,
      initialU,
      initialV,
      config,
      bgModel
    );
    const cvMs = Number((nowPerfMs() - t0).toFixed(3));
    if ('errorReason' in init) {
      this.fallbackBaseSession = null;
      this.fallbackSession = null;
      return { ok: false, errorReason: init.errorReason, cvMs };
    }
    this.fallbackBaseSession = init.session;
    const runScratch = new TrackerScratchBuffers();
    let runPrev: Float32Array | null = null;
    if (init.session.prevField) {
      runPrev = runScratch.getPrevRoiCopy(init.session.prevField.length);
      runPrev.set(init.session.prevField);
    }
    const runPrevFieldRoi =
      runPrev && init.session.prevFieldRoi
        ? { ...init.session.prevFieldRoi, data: runPrev }
        : runPrev
          ? {
              width: init.session.prevFieldWidth,
              height: init.session.prevFieldHeight,
              roiX: init.session.prevFieldOriginX,
              roiY: init.session.prevFieldOriginY,
              data: runPrev,
            }
          : null;
    this.fallbackSession = {
      ...init.session,
      scratch: runScratch,
      prevField: runPrev,
      prevFieldRoi: runPrevFieldRoi,
      prevValidForFb: Boolean(runPrev && runPrevFieldRoi),
      kalman: {
        ...init.session.kalman,
        x: { ...init.session.kalman.x },
        y: { ...init.session.kalman.y },
      },
    };
    const nextExtractionRoi =
      typeof nextFrameIndex === 'number'
        ? computeNextExtractionRoi(this.fallbackSession, nextFrameIndex)
        : null;
    return {
      ok: true,
      seedPoint: init.seedPoint,
      detectedKind: init.session.detectedKind,
      resolvedChannel: init.session.chromaticity.resolvedMode,
      effectiveRadius: init.session.effectiveRadius,
      seedSaddleScore: init.session.seedSaddleScore,
      seedSubpixelMethod: init.session.seedSubpixelMethod,
      bgSubStatus: this.fallbackSession.bgSubStatus,
      nextExtractionRoi,
      cvMs,
    };
  }

  public async initSession(
    frame: SampledTrackingFrame,
    seedFrameIndex: number,
    initialU: number,
    initialV: number,
    config: AutoTrackerConfig,
    nextFrameIndex?: number,
    useCachedBackground: boolean = false
  ): Promise<Omit<WorkerInitSessionResponse, 'id' | 'type'>> {
    this.lastSeedCache = {
      frame,
      seedFrameIndex,
      initialU,
      initialV,
      config,
      useCachedBackground,
    };

    if (this.worker && !this.disposed) {
      try {
        const { payload, transferables } = buildTransferableFramePayload(frame);
        const id = this.nextId++;
        const res = (await this.postRequest(
          {
            id,
            type: 'init_session',
            frame: payload,
            seedFrameIndex,
            initialU,
            initialV,
            config,
            nextFrameIndex,
            useCachedBackground,
          },
          transferables
        )) as WorkerInitSessionResponse;
        return {
          ok: res.ok,
          errorReason: res.errorReason,
          seedPoint: res.seedPoint,
          detectedKind: res.detectedKind,
          resolvedChannel: res.resolvedChannel,
          effectiveRadius: res.effectiveRadius,
          seedSaddleScore: res.seedSaddleScore,
          seedSubpixelMethod: res.seedSubpixelMethod,
          bgSubStatus: res.bgSubStatus,
          nextExtractionRoi: res.nextExtractionRoi ?? null,
          cvMs: res.cvMs ?? 0,
        };
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.initSessionFallback', err);
        this.downgradeToMainThread(err instanceof Error ? err : new Error(String(err)));
      }
    }

    return this.initSessionOnMainThread(
      frame,
      seedFrameIndex,
      initialU,
      initialV,
      config,
      nextFrameIndex,
      useCachedBackground
    );
  }

  public async resetToSeed(
    nextFrameIndex?: number
  ): Promise<{ ok: boolean; nextExtractionRoi: ExtractionRoiRect | null }> {
    if (this.worker && !this.disposed) {
      try {
        const id = this.nextId++;
        const res = (await this.postRequest({
          id,
          type: 'reset_to_seed',
          nextFrameIndex,
        })) as WorkerResetResponse;
        return {
          ok: res.type === 'reset_to_seed_result' && res.ok,
          nextExtractionRoi: res.nextExtractionRoi ?? null,
        };
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.resetToSeedFallback', err);
        this.downgradeToMainThread(err instanceof Error ? err : new Error(String(err)));
      }
    }
    this.ensureFallbackSessionInitialized();
    if (!this.fallbackBaseSession) return { ok: false, nextExtractionRoi: null };
    const runScratch = new TrackerScratchBuffers();
    let runPrev: Float32Array | null = null;
    if (this.fallbackBaseSession.prevField) {
      runPrev = runScratch.getPrevRoiCopy(this.fallbackBaseSession.prevField.length);
      runPrev.set(this.fallbackBaseSession.prevField);
    }
    const runPrevFieldRoi =
      runPrev && this.fallbackBaseSession.prevFieldRoi
        ? { ...this.fallbackBaseSession.prevFieldRoi, data: runPrev }
        : runPrev
          ? {
              width: this.fallbackBaseSession.prevFieldWidth,
              height: this.fallbackBaseSession.prevFieldHeight,
              roiX: this.fallbackBaseSession.prevFieldOriginX,
              roiY: this.fallbackBaseSession.prevFieldOriginY,
              data: runPrev,
            }
          : null;
    this.fallbackSession = {
      ...this.fallbackBaseSession,
      adaptedQuadrant: null,
      evolvingPatch: this.fallbackBaseSession.anchorPatch,
      scratch: runScratch,
      prevField: runPrev,
      prevFieldRoi: runPrevFieldRoi,
      prevValidForFb: Boolean(runPrev && runPrevFieldRoi),
      kalman: {
        ...this.fallbackBaseSession.kalman,
        x: { ...this.fallbackBaseSession.kalman.x },
        y: { ...this.fallbackBaseSession.kalman.y },
      },
      prevU: this.fallbackBaseSession.seedU,
      prevV: this.fallbackBaseSession.seedV,
      prevAngleRad: this.fallbackBaseSession.seedOrientationRad,
      prevScale: 1.0,
      consecutiveMisses: 0,
    };
    const nextExtractionRoi =
      typeof nextFrameIndex === 'number'
        ? computeNextExtractionRoi(this.fallbackSession, nextFrameIndex)
        : null;
    return { ok: true, nextExtractionRoi };
  }

  public async stepFrame(
    frame: SampledTrackingFrame,
    frameIndex: number,
    nextFrameIndex?: number
  ): Promise<Omit<WorkerStepFrameResponse, 'id' | 'type'> & { bytesTransferred: number }> {
    if (this.worker && !this.disposed) {
      try {
        const { payload, transferables, bytesTransferred } = buildTransferableFramePayload(frame);
        const id = this.nextId++;
        const res = (await this.postRequest(
          {
            id,
            type: 'step_frame',
            frame: payload,
            frameIndex,
            nextFrameIndex,
          },
          transferables
        )) as WorkerStepFrameResponse;
        return {
          point: res.point,
          matched: res.matched,
          status: res.status,
          stopReason: res.stopReason,
          lastZncc: res.lastZncc,
          diagnostics: res.diagnostics,
          predictedU: res.predictedU,
          predictedV: res.predictedV,
          bgSubStatus: res.bgSubStatus,
          nextExtractionRoi: res.nextExtractionRoi ?? null,
          cvMs: res.cvMs ?? 0,
          bytesTransferred,
        };
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.stepFrameFallback', err);
        this.downgradeToMainThread(err instanceof Error ? err : new Error(String(err)));
      }
    }

    this.ensureFallbackSessionInitialized();
    if (!this.fallbackSession) {
      throw new Error('Tracker session not initialized.');
    }
    const t0 = nowPerfMs();
    const hydrated = ensureFrameLuminanceHydrated(frame);
    const step = stepTrackerSessionOnFrame(this.fallbackSession, hydrated, frameIndex);
    const nextExtractionRoi =
      typeof nextFrameIndex === 'number'
        ? computeNextExtractionRoi(this.fallbackSession, nextFrameIndex)
        : null;
    const cvMs = Number((nowPerfMs() - t0).toFixed(3));
    const bytesTransferred = (frame.rgba?.byteLength ?? 0) + frame.luminance.byteLength;
    return {
      point: step.point,
      matched: step.matched,
      status: step.status,
      stopReason: step.stopReason,
      lastZncc: step.lastZncc,
      diagnostics: step.diagnostics,
      predictedU: this.fallbackSession.prevU,
      predictedV: this.fallbackSession.prevV,
      bgSubStatus: this.fallbackSession.bgSubStatus,
      nextExtractionRoi,
      cvMs,
      bytesTransferred,
    };
  }

  public async manualOverride(
    frameIndex: number,
    u: number,
    v: number
  ): Promise<AutoTrackedPoint | null> {
    if (this.worker && !this.disposed) {
      try {
        const id = this.nextId++;
        const res = await this.postRequest({
          id,
          type: 'manual_override',
          frameIndex,
          u,
          v,
        });
        return res.type === 'manual_override_result' ? res.point : null;
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.manualOverrideFallback', err);
        this.downgradeToMainThread(err instanceof Error ? err : new Error(String(err)));
      }
    }
    this.ensureFallbackSessionInitialized();
    if (!this.fallbackSession) return null;
    return applyManualOverrideToSession(this.fallbackSession, frameIndex, u, v);
  }

  public dispose(): void {
    this.disposed = true;
    for (const [, p] of this.pending) {
      p.reject(new Error('Auto-tracker worker disposed'));
    }
    this.pending.clear();
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.terminate', err);
      }
      this.worker = null;
    }
    performanceWatchdog.setWorkerStatus(0, 'idle');
    this.fallbackBaseSession = null;
    this.fallbackSession = null;
    this.fallbackBgModel = null;
    this.lastSeedCache = null;
  }
}

/**
 * Runs a full multi-frame tracking sequence off-thread inside `AutoTrackWorkerClient` using
 * transferable ArrayBuffers from either a `UnifiedFrameSource` or an HTML5 `<video>` URL.
 * Supports Forward, Backward, Bidirectional, Pause-on-Low-Confidence, duplicate-frame detection
 * with micro-nudge seek retries, chunked main-thread fallback yielding, and instant cancellation.
 */
export async function runAutoTrackSequenceInWorker(params: {
  workerClient: AutoTrackWorkerClient;
  frameSource: UnifiedFrameSource | null;
  videoUrl: string;
  playbackFps: number;
  frameTimestampsSec?: number[];
  startFrame: number;
  endFrame: number;
  stepSize: number;
  initialU: number;
  initialV: number;
  config: AutoTrackerConfig;
  options?: AutoTrackerRunOptions;
}): Promise<AutoTrackerSequenceReport> {
  const {
    workerClient,
    frameSource,
    videoUrl,
    playbackFps,
    frameTimestampsSec,
    startFrame,
    endFrame,
    stepSize,
    initialU,
    initialV,
    config,
    options,
  } = params;

  const safeStep = Math.max(1, Math.floor(stepSize));
  const safeSeedFrame = Math.max(0, Math.floor(startFrame));
  const safeEndFrame = Math.max(safeSeedFrame, Math.floor(endFrame));
  const safeLowerFrame = Math.max(0, Math.min(safeSeedFrame, Math.floor(config.rangeStartFrame ?? 0)));
  const direction: AutoTrackDirection = config.trackDirection ?? 'forward';

  const forwardFrames: number[] = [];
  if (direction === 'forward' || direction === 'bidirectional') {
    for (let f = safeSeedFrame + safeStep; f <= safeEndFrame; f += safeStep) {
      forwardFrames.push(f);
    }
  }
  const backwardFrames: number[] = [];
  if (direction === 'backward' || direction === 'bidirectional') {
    for (let f = safeSeedFrame - safeStep; f >= safeLowerFrame; f -= safeStep) {
      backwardFrames.push(f);
    }
  }

  const totalExpectedFrames = 1 + forwardFrames.length + backwardFrames.length;
  const displayStart = direction === 'forward' ? safeSeedFrame : safeLowerFrame;
  const displayEnd = direction === 'backward' ? safeSeedFrame : safeEndFrame;

  if (options?.signal?.aborted) {
    return {
      points: [],
      stoppedReason: 'aborted',
      lastZnccScore: 0,
      framesProcessed: 0,
      nativeWidth: 0,
      nativeHeight: 0,
    };
  }

  // Create reusable offscreen video decoder when tracking an HTML5 video URL
  let detachedVideo: HTMLVideoElement | null = null;
  let offscreenCanvas: HTMLCanvasElement | null = null;
  let offscreenCtx: CanvasRenderingContext2D | null = null;
  const safePlaybackFps = Math.max(1, Number.isFinite(playbackFps) ? playbackFps : 30);

  const initDetachedVideo = async (): Promise<boolean> => {
    if (!videoUrl || typeof document === 'undefined') return false;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    video.src = videoUrl;
    detachedVideo = video;

    const ok = await new Promise<boolean>((resolve) => {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (v: boolean): void => {
        if (settled) return;
        settled = true;
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('error', onErr);
        options?.signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(v);
      };
      const onReady = (): void => done(video.videoWidth > 0 && video.videoHeight > 0);
      const onErr = (): void => done(false);
      const onAbort = (): void => done(false);
      const timer = setTimeout(() => done(video.videoWidth > 0 && video.videoHeight > 0), 10000);
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('error', onErr);
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      video.load();
    });

    if (!ok || options?.signal?.aborted) return false;
    offscreenCanvas = document.createElement('canvas');
    offscreenCanvas.width = video.videoWidth;
    offscreenCanvas.height = video.videoHeight;
    offscreenCtx = offscreenCanvas.getContext('2d', { willReadFrequently: true });
    return offscreenCtx !== null;
  };

  const seekAndCaptureVideoAtTime = async (
    video: HTMLVideoElement,
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    targetSec: number,
    roiRect: ExtractionRoiRect | null = null
  ): Promise<{ frame: SampledTrackingFrame; mediaTime: number } | null> => {
    const duration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetSec + 1;
    const clamped = Math.max(0, Math.min(Math.max(0, duration - 1e-4), targetSec));

    const sought = await new Promise<boolean>((resolve) => {
      if (Math.abs(video.currentTime - clamped) < 0.0002 && video.readyState >= 2) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (v: boolean): void => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onErr);
        options?.signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(v);
      };
      const onSeeked = (): void => done(true);
      const onErr = (): void => done(false);
      const onAbort = (): void => done(false);
      const timer = setTimeout(() => done(video.readyState >= 2), 4000);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onErr);
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      video.currentTime = clamped;
    });

    if (!sought || options?.signal?.aborted) return null;

    // Fast deterministic capture: 'seeked' on HTMLVideoElement fires only after the decoded
    // frame at the seek target is ready for drawImage(). Do NOT stall 90ms waiting on
    // requestVideoFrameCallback for a paused off-DOM video element (Chromium does not fire
    // RVFC while paused/detached, which previously inflated decode latency to ~250ms/frame).
    const decodedMediaTime = Number.isFinite(video.currentTime) ? video.currentTime : clamped;

    // ROI-Only Pixel Extraction: draw & read ONLY the clamped search ROI
    let sx = 0;
    let sy = 0;
    let sw = canvas.width;
    let sh = canvas.height;
    if (roiRect && roiRect.width >= 32 && roiRect.height >= 32) {
      sx = Math.max(0, Math.min(canvas.width - 1, Math.floor(roiRect.x)));
      sy = Math.max(0, Math.min(canvas.height - 1, Math.floor(roiRect.y)));
      sw = Math.max(1, Math.min(canvas.width - sx, Math.floor(roiRect.width)));
      sh = Math.max(1, Math.min(canvas.height - sy, Math.floor(roiRect.height)));
    }

    ctx.drawImage(video, sx, sy, sw, sh, sx, sy, sw, sh);
    const imgData = ctx.getImageData(sx, sy, sw, sh);
    // Avoid luminance conversion on the main thread when the Web Worker is active
    const luma = workerClient.isOffThread
      ? new Float32Array(0)
      : extractLuminanceBuffer(imgData);
    return {
      frame: {
        width: imgData.width,
        height: imgData.height,
        luminance: luma,
        rgba: imgData.data,
        isRawLuma: false,
        roiX: sx,
        roiY: sy,
        fullWidth: canvas.width,
        fullHeight: canvas.height,
      },
      mediaTime: decodedMediaTime,
    };
  };

  const computeQuickFingerprint = (frame: SampledTrackingFrame): Float32Array => {
    if (frame.luminance.length >= frame.width * frame.height) {
      return computeFramePixelFingerprint(frame.luminance, frame.width, frame.height);
    }
    if (frame.rgba) {
      return computeFramePixelFingerprintFromRgba(frame.rgba, frame.width, frame.height);
    }
    return new Float32Array(FINGERPRINT_GRID * FINGERPRINT_GRID);
  };

  const duplicateFrames: number[] = [];

  const fetchFrame = async (
    frameIndex: number,
    prevFingerprint: Float32Array | null,
    stepDir: 1 | -1 = 1,
    roiRect: ExtractionRoiRect | null = null,
    prevRoiKey: string | null = null,
    prevMediaTime: number | null = null
  ): Promise<{
    frame: SampledTrackingFrame;
    fingerprint: Float32Array;
    roiKey: string;
    mediaTime: number | null;
    isDuplicate: boolean;
    decodeMs: number;
  } | null> => {
    if (options?.signal?.aborted) return null;
    const tDecode0 = nowPerfMs();

    if (frameSource) {
      const f = await sampleFrameLuminanceFromViewport(frameSource, null, frameIndex);
      if (!f) return null;
      const fp = computeQuickFingerprint(f);
      const roiKey = `full:${f.width}x${f.height}`;
      const isDup = prevRoiKey === roiKey && areFramesPixelDuplicates(prevFingerprint, fp);
      if (isDup) duplicateFrames.push(frameIndex);
      return {
        frame: f,
        fingerprint: fp,
        roiKey,
        mediaTime: null,
        isDuplicate: isDup,
        decodeMs: nowPerfMs() - tDecode0,
      };
    }
    if (!detachedVideo || !offscreenCanvas || !offscreenCtx) return null;

    const baseTargetSec = resolveFrameSeekTimeSec(frameIndex, safePlaybackFps, frameTimestampsSec);

    const firstDecoded = await seekAndCaptureVideoAtTime(
      detachedVideo,
      offscreenCanvas,
      offscreenCtx,
      baseTargetSec,
      roiRect
    );
    if (!firstDecoded) return null;

    let chosenFrame = firstDecoded.frame;
    let chosenMediaTime = firstDecoded.mediaTime;
    const roiKey = `${chosenFrame.roiX ?? 0},${chosenFrame.roiY ?? 0},${chosenFrame.width}x${chosenFrame.height}`;
    const minMediaAdvanceSec = 0.4 / safePlaybackFps;

    // Trigger micro-nudge seek retry ONLY when decoded mediaTime failed to advance by >= 0.4 / containerFps.
    // Never mistake static background pixels inside a large ROI (e.g. 350x350 around a small ball) for a
    // duplicate decoded video frame!
    let isDup =
      prevMediaTime !== null &&
      Math.abs(chosenMediaTime - prevMediaTime) < minMediaAdvanceSec;

    if (isDup) {
      const nudgeFractions = [0.25, 0.45];
      for (const frac of nudgeFractions) {
        if (options?.signal?.aborted) return null;
        const nudgedSec = Math.max(0, baseTargetSec + (stepDir * frac) / safePlaybackFps);
        const retryDecoded = await seekAndCaptureVideoAtTime(
          detachedVideo,
          offscreenCanvas,
          offscreenCtx,
          nudgedSec,
          roiRect
        );
        if (!retryDecoded) break;
        if (
          prevMediaTime === null ||
          Math.abs(retryDecoded.mediaTime - prevMediaTime) >= minMediaAdvanceSec
        ) {
          chosenFrame = retryDecoded.frame;
          chosenMediaTime = retryDecoded.mediaTime;
          isDup = false;
          break;
        }
      }
    }

    if (isDup) {
      duplicateFrames.push(frameIndex);
    }

    return {
      frame: chosenFrame,
      fingerprint: prevFingerprint ?? new Float32Array(0),
      roiKey,
      mediaTime: chosenMediaTime,
      isDuplicate: isDup,
      decodeMs: nowPerfMs() - tDecode0,
    };
  };

  try {
    performanceWatchdog.setWorkerStatus(
      workerClient.isOffThread ? 1 : 0,
      workerClient.isOffThread ? 'active' : 'fallback'
    );
    const runStartWallMs = nowPerfMs();

    if (!frameSource) {
      const ok = await initDetachedVideo();
      if (!ok) {
        return {
          points: [],
          stoppedReason: options?.signal?.aborted ? 'aborted' : 'no_media',
          lastZnccScore: 0,
          framesProcessed: 0,
          nativeWidth: 0,
          nativeHeight: 0,
        };
      }
    }

    const firstFetched = await fetchFrame(safeSeedFrame, null, 1, null, null);
    if (!firstFetched) {
      return {
        points: [],
        stoppedReason: options?.signal?.aborted ? 'aborted' : 'frame_decode_failed',
        lastZnccScore: 0,
        framesProcessed: 0,
        nativeWidth: 0,
        nativeHeight: 0,
      };
    }
    const firstFrame = firstFetched.frame;
    const seedFingerprint = firstFetched.fingerprint;
    const seedRoiKey = firstFetched.roiKey;
    const seedMediaTime = firstFetched.mediaTime;

    // Build Static-Camera Temporal Median Background inside the Worker (5-7 evenly spaced frames)
    let useCachedBackground = false;
    const bgMode: StaticBgSuppressionMode = config.staticBackgroundSuppression ?? 'auto';
    const spanLen = displayEnd - displayStart;
    const minBgSpan = bgMode === 'on' ? 4 : 8;
    if (
      bgMode !== 'off' &&
      (bgMode === 'on' || config.targetMode !== 'quadrant-bowtie') &&
      spanLen >= minBgSpan
    ) {
      const sampleCount = Math.min(BG_SUPPRESSION_CONSTANTS.SAMPLE_FRAME_COUNT, spanLen + 1);
      const sampleIndices = new Set<number>([safeSeedFrame]);
      for (let s = 0; s < sampleCount; s++) {
        const fIdx = Math.round(displayStart + (s / Math.max(1, sampleCount - 1)) * spanLen);
        sampleIndices.add(fIdx);
      }
      const bgSamples: SampledTrackingFrame[] = [firstFrame];
      for (const fIdx of sampleIndices) {
        if (fIdx === safeSeedFrame) continue;
        if (options?.signal?.aborted) break;
        const sf = await fetchFrame(fIdx, null, 1, null, null);
        if (sf && sf.frame.width === firstFrame.width && sf.frame.height === firstFrame.height) {
          bgSamples.push(sf.frame);
        }
      }
      if (bgSamples.length >= 3 && !options?.signal?.aborted) {
        const bgRes = await workerClient.buildBackgroundModel(
          bgSamples,
          firstFrame.width,
          firstFrame.height
        );
        useCachedBackground = bgRes.ok;
      }
    }

    const firstForwardFrame = forwardFrames.length > 0 ? forwardFrames[0] : undefined;
    const initRes = await workerClient.initSession(
      firstFrame,
      safeSeedFrame,
      initialU,
      initialV,
      config,
      firstForwardFrame,
      useCachedBackground
    );
    if (!initRes.ok || !initRes.seedPoint) {
      return {
        points: [],
        stoppedReason: initRes.errorReason ?? 'flat_template',
        lastZnccScore: 0,
        framesProcessed: 1,
        nativeWidth: firstFrame.width,
        nativeHeight: firstFrame.height,
      };
    }

    const detectedKind: DetectedTargetKind = initRes.detectedKind ?? 'general-texture';
    const resolvedChannel = initRes.resolvedChannel ?? 'luminance';
    let activeBgSubStatus: BackgroundSuppressionStatus = initRes.bgSubStatus ?? 'off';
    let framesProcessed = 1;
    let lastZnccScore = 1.0;
    let stoppedReason: AutoTrackStopReason = 'completed';
    let pausedAtFrame: number | undefined;
    let pausedReason: string | undefined;

    // Live real performance telemetry accumulators
    let totalDecodeMs = firstFetched.decodeMs;
    let totalCvMs = initRes.cvMs ?? 0;
    let totalBytesTransferred = 0;
    let roiExtractionUsedCount = 0;
    let fbErrorSum = 0;
    let fbErrorCount = 0;
    let psrSum = initRes.seedPoint.tracking?.psr ?? 25;
    let psrCount = 1;

    const buildPerfTelemetry = (): AutoTrackerPerformanceTelemetry => {
      const wallMs = Math.max(0.1, nowPerfMs() - runStartWallMs);
      const count = Math.max(1, framesProcessed);
      return {
        avgTotalMsPerFrame: Number((wallMs / count).toFixed(2)),
        avgDecodeMsPerFrame: Number((totalDecodeMs / count).toFixed(2)),
        avgCvMsPerFrame: Number((totalCvMs / count).toFixed(2)),
        throughputFps: Number(((count * 1000) / wallMs).toFixed(1)),
        meanFbErrorPx: fbErrorCount > 0 ? Number((fbErrorSum / fbErrorCount).toFixed(3)) : 0,
        meanPsr: psrCount > 0 ? Number((psrSum / psrCount).toFixed(2)) : 0,
        bgSubStatus: activeBgSubStatus,
        roiExtractionActive: roiExtractionUsedCount > 0,
        avgBytesTransferredPerFrame: Math.round(totalBytesTransferred / Math.max(1, count - 1)),
      };
    };

    const buildDuplicateWarning = (): string | undefined =>
      duplicateFrames.length > 0
        ? `${duplicateFrames.length} duplicate decoded frame(s) detected (e.g. F#${duplicateFrames.slice(0, 4).join(', #')}). Verify container playback FPS or import exact image sequence to prevent sawtooth velocity artifacts.`
        : undefined;

    // Coalesce React HUD progress callbacks to display refresh rate (requestAnimationFrame)
    let queuedProgress: AutoTrackerProgress | null = null;
    let progressRafId: number | null = null;
    const flushProgressNow = (): void => {
      if (progressRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(progressRafId);
        progressRafId = null;
      }
      if (queuedProgress) {
        const latest = queuedProgress;
        queuedProgress = null;
        options?.onProgress?.(latest);
      }
    };
    const emitProgressThrottled = (payload: AutoTrackerProgress, immediate: boolean = false): void => {
      if (!options?.onProgress) return;
      if (immediate || typeof requestAnimationFrame !== 'function') {
        queuedProgress = payload;
        flushProgressNow();
        return;
      }
      queuedProgress = payload;
      if (progressRafId === null) {
        progressRafId = requestAnimationFrame(() => {
          progressRafId = null;
          if (queuedProgress) {
            const latest = queuedProgress;
            queuedProgress = null;
            options.onProgress?.(latest);
          }
        });
      }
    };

    emitProgressThrottled(
      {
        currentFrame: safeSeedFrame,
        startFrame: displayStart,
        endFrame: displayEnd,
        processedFrames: 1,
        totalExpectedFrames,
        matchedCount: 1,
        lastZnccScore: 1.0,
        lastU: initRes.seedPoint.u,
        lastV: initRes.seedPoint.v,
        detectedTargetKind: detectedKind,
        lastOrientationDeg: initRes.seedPoint.orientationDeg,
        lastPsr: initRes.seedPoint.tracking?.psr,
        lastSaddleScore: initRes.seedPoint.tracking?.saddleScore,
        lastFbErrorPx: 0,
        lastStatus: 'ok',
        lastSubpixelMethod: initRes.seedPoint.tracking?.subpixelMethod,
        resolvedChannel,
        bgSubStatus: activeBgSubStatus,
        perfTelemetry: buildPerfTelemetry(),
        duplicateFrameCount: 0,
      },
      true
    );

    const runPass = async (
      frameList: number[],
      existingCount: number,
      resetFirst: boolean,
      stepDir: 1 | -1,
      initialNextRoi: ExtractionRoiRect | null
    ): Promise<{
      points: AutoTrackedPoint[];
      stop: AutoTrackStopReason;
      pauseFrame?: number;
      pauseMsg?: string;
    }> => {
      let nextRoi: ExtractionRoiRect | null = initialNextRoi;
      if (resetFirst) {
        const resetRes = await workerClient.resetToSeed(frameList[0]);
        nextRoi = resetRes.nextExtractionRoi;
      }
      const passPoints: AutoTrackedPoint[] = [];
      let passStop: AutoTrackStopReason = 'completed';
      let passPauseFrame: number | undefined;
      let passPauseMsg: string | undefined;
      let prevFp: Float32Array | null = seedFingerprint;
      let prevRoiKey: string | null = seedRoiKey;
      let prevMediaTime: number | null = seedMediaTime;
      const yieldInterval = Math.max(1, options?.yieldEveryFrames ?? 1);

      for (let i = 0; i < frameList.length; i++) {
        const f = frameList[i];
        if (options?.signal?.aborted) {
          passStop = 'aborted';
          break;
        }
        const useRoi = !frameSource ? nextRoi : null;
        if (useRoi) roiExtractionUsedCount += 1;

        const fetched = await fetchFrame(f, prevFp, stepDir, useRoi, prevRoiKey, prevMediaTime);
        if (!fetched) {
          passStop = options?.signal?.aborted ? 'aborted' : 'frame_decode_failed';
          break;
        }
        prevFp = fetched.fingerprint;
        prevRoiKey = fetched.roiKey;
        prevMediaTime = fetched.mediaTime;
        totalDecodeMs += fetched.decodeMs;

        const upcomingFrame = i + 1 < frameList.length ? frameList[i + 1] : undefined;
        const stepRes = await workerClient.stepFrame(fetched.frame, f, upcomingFrame);
        framesProcessed += 1;
        lastZnccScore = stepRes.lastZncc;
        totalCvMs += stepRes.cvMs;
        totalBytesTransferred += stepRes.bytesTransferred;
        activeBgSubStatus = stepRes.bgSubStatus;
        nextRoi = stepRes.nextExtractionRoi;

        if (stepRes.point) {
          passPoints.push(stepRes.point);
        }

        const diag: TrackingDiagnostics = stepRes.diagnostics;
        if (typeof diag.fbErrorPx === 'number' && Number.isFinite(diag.fbErrorPx)) {
          fbErrorSum += diag.fbErrorPx;
          fbErrorCount += 1;
        }
        if (typeof diag.psr === 'number' && Number.isFinite(diag.psr)) {
          psrSum += diag.psr;
          psrCount += 1;
        }

        const st: TrackingQualityStatus = stepRes.status;
        const dupWarning = buildDuplicateWarning();
        emitProgressThrottled(
          {
            currentFrame: f,
            startFrame: displayStart,
            endFrame: displayEnd,
            processedFrames: framesProcessed,
            totalExpectedFrames,
            matchedCount: existingCount + passPoints.filter((p) => p.valid !== false).length,
            lastZnccScore: stepRes.lastZncc,
            lastU: stepRes.point ? stepRes.point.u : stepRes.predictedU,
            lastV: stepRes.point ? stepRes.point.v : stepRes.predictedV,
            detectedTargetKind: detectedKind,
            lastOrientationDeg: diag.angleDeg,
            lastPsr: diag.psr,
            lastSaddleScore: diag.saddleScore,
            lastFbErrorPx: diag.fbErrorPx,
            lastStatus: st,
            lastSubpixelMethod: diag.subpixelMethod,
            lastWarning: diag.warning,
            resolvedChannel,
            bgSubStatus: activeBgSubStatus,
            perfTelemetry: buildPerfTelemetry(),
            duplicateFrameCount: duplicateFrames.length,
            ...(dupWarning ? { duplicateFrameWarning: dupWarning } : {}),
          },
          Boolean(stepRes.stopReason) || i === frameList.length - 1
        );

        if (stepRes.stopReason) {
          passStop = stepRes.stopReason;
          if (stepRes.stopReason === 'paused_low_confidence') {
            passPauseFrame = f;
            passPauseMsg = diag.warning ?? `Low confidence on frame #${f}`;
          }
          break;
        }

        if (!workerClient.isOffThread && (i + 1) % yieldInterval === 0) {
          await yieldMainThread();
        }
      }

      return {
        points: passPoints,
        stop: passStop,
        pauseFrame: passPauseFrame,
        pauseMsg: passPauseMsg,
      };
    };

    let allPoints: AutoTrackedPoint[] = [initRes.seedPoint];

    if (forwardFrames.length > 0) {
      const fwd = await runPass(
        forwardFrames,
        allPoints.length,
        false,
        1,
        initRes.nextExtractionRoi ?? null
      );
      allPoints = allPoints.concat(fwd.points);
      stoppedReason = fwd.stop;
      if (fwd.pauseFrame !== undefined) {
        pausedAtFrame = fwd.pauseFrame;
        pausedReason = fwd.pauseMsg;
      }
    }

    if (
      backwardFrames.length > 0 &&
      stoppedReason !== 'aborted' &&
      stoppedReason !== 'paused_low_confidence'
    ) {
      const bwd = await runPass(backwardFrames, allPoints.length, true, -1, null);
      allPoints = bwd.points.reverse().concat(allPoints);
      if (stoppedReason === 'completed') {
        stoppedReason = bwd.stop;
      }
      if (bwd.pauseFrame !== undefined && pausedAtFrame === undefined) {
        pausedAtFrame = bwd.pauseFrame;
        pausedReason = bwd.pauseMsg;
      }
    }

    allPoints.sort((a, b) => a.frame - b.frame);
    const audited = auditTrackedTrajectoryKinematics(allPoints);
    const finalPerfTelemetry = buildPerfTelemetry();
    flushProgressNow();
    const finalDupWarning = buildDuplicateWarning();

    return {
      points: audited.points,
      stoppedReason,
      lastZnccScore,
      framesProcessed,
      nativeWidth: firstFrame.width,
      nativeHeight: firstFrame.height,
      detectedTargetKind: detectedKind,
      resolvedChannel,
      bgSubStatus: activeBgSubStatus,
      perfTelemetry: finalPerfTelemetry,
      kinematicAudit: audited.summary,
      ...(duplicateFrames.length > 0
        ? {
            duplicateFrameCount: duplicateFrames.length,
            duplicateFrames: [...duplicateFrames],
            duplicateFrameWarning: finalDupWarning,
          }
        : { duplicateFrameCount: 0 }),
      ...(pausedAtFrame !== undefined ? { pausedAtFrame, pausedReason } : {}),
      snappedSeed: {
        u: initRes.seedPoint.u,
        v: initRes.seedPoint.v,
        confidence: initRes.seedPoint.tracking?.confidence ?? 1.0,
        orientationDeg: initRes.seedPoint.orientationDeg ?? 0,
        estimatedRadiusPx: initRes.effectiveRadius ?? config.templateRadius,
        saddleScore: initRes.seedSaddleScore,
        subpixelMethod: initRes.seedSubpixelMethod,
      },
    };
  } finally {
    performanceWatchdog.setWorkerStatus(
      workerClient.isOffThread ? 1 : 0,
      workerClient.isOffThread ? 'idle' : 'fallback'
    );
    if (detachedVideo) {
      const v = detachedVideo as HTMLVideoElement;
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch (err: unknown) {
        recordSwallowedException('autoTrackWorkerClient.cleanupDetachedVideo', err);
      }
    }
  }
}
