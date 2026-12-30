/**
 * @module autoTrackWorker
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard High-Speed Photogrammetry Off-Thread Tracking Worker
 * @req REQ-GEO-001
 * @determinism 100% Deterministic (Pure Typed-Array Math; Zero DOM Dependencies)
 *
 * Dedicated Web Worker executing heavy per-frame sub-pixel quadrant tracking
 * (dual-channel preprocessing, CLAHE, 2-level pyramid ZNCC + PSR, hyperbolic saddle-point
 * surface fit, dual-axis TLS line intersection, and 6-state Kalman prediction) off the React UI thread
 * using transferable ArrayBuffers so long high-speed sequences stay responsive and cancellable.
 */

import type {
  AutoTargetMode,
  AutoTrackStopReason,
  AutoTrackedPoint,
  AutoTrackerConfig,
  BackgroundSuppressionStatus,
  DetectedTargetKind,
  ExtractionRoiRect,
  FiducialCenterResult,
  RoiBox,
  SampledTrackingFrame,
  StatefulTrackerSession,
  StaticBackgroundModel,
} from '../math/autoTracker';
import {
  applyManualOverrideToSession,
  buildTemporalMedianBackground,
  computeNextExtractionRoi,
  detectAndSnapTargetInRoi,
  initializeTrackerSessionOnSeedFrame,
  measureTemplateChromaticityContrast,
  preprocessFrameToScalarField,
  refineQuadrantCenterHybrid,
  rgbaToLuminanceInto,
  stepTrackerSessionOnFrame,
  TrackerScratchBuffers,
} from '../math/autoTracker';
import type {
  SubPixelRefinementMethod,
  TrackingDiagnostics,
  TrackingQualityStatus,
} from '../types';

export interface WorkerFrameBufferPayload {
  width: number;
  height: number;
  rgbaBuffer?: ArrayBuffer | null;
  lumaBuffer?: ArrayBuffer | null;
  isRawLuma?: boolean;
  roiX?: number;
  roiY?: number;
  fullWidth?: number;
  fullHeight?: number;
}

export type AutoTrackWorkerRequest =
  | {
      id: number;
      type: 'snap_roi';
      frame: WorkerFrameBufferPayload;
      roi: RoiBox;
      targetMode: AutoTargetMode;
      preprocessingMode: 'auto' | 'luminance' | 'yellow_black_opponent';
      enableClahe: boolean;
    }
  | {
      id: number;
      type: 'build_background';
      width: number;
      height: number;
      samples: WorkerFrameBufferPayload[];
    }
  | {
      id: number;
      type: 'init_session';
      frame: WorkerFrameBufferPayload;
      seedFrameIndex: number;
      initialU: number;
      initialV: number;
      config: AutoTrackerConfig;
      nextFrameIndex?: number;
      useCachedBackground?: boolean;
    }
  | {
      id: number;
      type: 'step_frame';
      frame: WorkerFrameBufferPayload;
      frameIndex: number;
      nextFrameIndex?: number;
    }
  | {
      id: number;
      type: 'manual_override';
      frameIndex: number;
      u: number;
      v: number;
    }
  | {
      id: number;
      type: 'reset_to_seed';
      nextFrameIndex?: number;
    };

export interface WorkerSnapRoiResponse {
  id: number;
  type: 'snap_roi_result';
  result: FiducialCenterResult;
  saddleScore: number;
  subpixelMethod: SubPixelRefinementMethod;
  resolvedChannel: 'luminance' | 'yellow_black_opponent';
}

export interface WorkerBuildBackgroundResponse {
  id: number;
  type: 'build_background_result';
  ok: boolean;
  sampleCount: number;
  isCameraStatic: boolean;
  sampleMedianMad: number;
  buildMs: number;
}

export interface WorkerInitSessionResponse {
  id: number;
  type: 'init_session_result';
  ok: boolean;
  errorReason?: 'flat_template';
  seedPoint?: AutoTrackedPoint;
  detectedKind?: DetectedTargetKind;
  resolvedChannel?: 'luminance' | 'yellow_black_opponent';
  effectiveRadius?: number;
  seedSaddleScore?: number;
  seedSubpixelMethod?: SubPixelRefinementMethod;
  bgSubStatus?: BackgroundSuppressionStatus;
  nextExtractionRoi?: ExtractionRoiRect | null;
  cvMs?: number;
}

export interface WorkerStepFrameResponse {
  id: number;
  type: 'step_frame_result';
  point: AutoTrackedPoint | null;
  matched: boolean;
  status: TrackingQualityStatus;
  stopReason: AutoTrackStopReason | null;
  lastZncc: number;
  diagnostics: TrackingDiagnostics;
  predictedU: number;
  predictedV: number;
  bgSubStatus: BackgroundSuppressionStatus;
  nextExtractionRoi: ExtractionRoiRect | null;
  cvMs: number;
}

export interface WorkerManualOverrideResponse {
  id: number;
  type: 'manual_override_result';
  point: AutoTrackedPoint | null;
}

export interface WorkerResetResponse {
  id: number;
  type: 'reset_to_seed_result';
  ok: boolean;
  nextExtractionRoi?: ExtractionRoiRect | null;
}

export interface WorkerErrorResponse {
  id: number;
  type: 'error';
  message: string;
}

export type AutoTrackWorkerResponse =
  | WorkerSnapRoiResponse
  | WorkerBuildBackgroundResponse
  | WorkerInitSessionResponse
  | WorkerStepFrameResponse
  | WorkerManualOverrideResponse
  | WorkerResetResponse
  | WorkerErrorResponse;

let activeBaseSession: StatefulTrackerSession | null = null;
let activeSession: StatefulTrackerSession | null = null;
let cachedBgModel: StaticBackgroundModel | null = null;
const workerScratch = new TrackerScratchBuffers();

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function hydrateFramePayload(
  payload: WorkerFrameBufferPayload,
  allocFreshLuminance: boolean = false
): SampledTrackingFrame {
  const { width, height, rgbaBuffer, lumaBuffer, isRawLuma, roiX, roiY, fullWidth, fullHeight } = payload;
  const pixelCount = Math.max(0, Math.floor(width) * Math.floor(height));
  const rgba = rgbaBuffer ? new Uint8ClampedArray(rgbaBuffer) : null;
  let luminance: Float32Array;
  if (lumaBuffer && lumaBuffer.byteLength >= pixelCount * 4) {
    luminance = new Float32Array(lumaBuffer);
  } else if (rgba) {
    const out = allocFreshLuminance
      ? new Float32Array(pixelCount)
      : workerScratch.getLuminance(pixelCount);
    luminance = rgbaToLuminanceInto(rgba, out, pixelCount);
  } else {
    luminance = allocFreshLuminance
      ? new Float32Array(pixelCount)
      : workerScratch.getLuminance(pixelCount);
    luminance.fill(0);
  }
  return {
    width,
    height,
    luminance,
    rgba,
    isRawLuma: Boolean(isRawLuma),
    roiX: roiX ?? 0,
    roiY: roiY ?? 0,
    fullWidth: fullWidth ?? width,
    fullHeight: fullHeight ?? height,
  };
}

function handleWorkerMessage(msg: AutoTrackWorkerRequest): AutoTrackWorkerResponse {
  if (msg.type === 'snap_roi') {
    const frame = hydrateFramePayload(msg.frame);
    const chroma = measureTemplateChromaticityContrast(
      frame.rgba ?? null,
      frame.width,
      frame.height,
      msg.roi
    );
    const scalar = preprocessFrameToScalarField(
      frame.rgba ?? null,
      frame.isRawLuma ? frame.luminance : null,
      frame.width,
      frame.height,
      { mode: msg.preprocessingMode, enableClahe: msg.enableClahe },
      chroma
    );
    const effectiveField =
      frame.rgba || frame.isRawLuma
        ? scalar
        : msg.enableClahe
          ? preprocessFrameToScalarField(
              null,
              frame.luminance,
              frame.width,
              frame.height,
              { mode: msg.preprocessingMode, enableClahe: true },
              chroma
            )
          : frame.luminance;

    const snapped = detectAndSnapTargetInRoi(
      effectiveField,
      frame.width,
      frame.height,
      msg.roi,
      msg.targetMode
    );

    let saddleScore = 0;
    let subpixelMethod: SubPixelRefinementMethod =
      snapped.kind === 'circular-blob' ? 'circular_centroid' : 'zncc_parabolic';
    let finalResult: FiducialCenterResult = snapped;

    if (snapped.found && snapped.kind === 'quadrant-bowtie') {
      const hybrid = refineQuadrantCenterHybrid(
        effectiveField,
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
      finalResult = {
        ...snapped,
        u: Number(hybrid.u.toFixed(5)),
        v: Number(hybrid.v.toFixed(5)),
        orientationRad: hybrid.angleRad,
        confidence: Math.max(snapped.confidence, hybrid.confidence),
      };
    }

    return {
      id: msg.id,
      type: 'snap_roi_result',
      result: finalResult,
      saddleScore,
      subpixelMethod,
      resolvedChannel: chroma.resolvedMode,
    };
  }

  if (msg.type === 'build_background') {
    const t0 = nowMs();
    const lumSamples: Float32Array[] = [];
    for (const s of msg.samples) {
      if (s.width !== msg.width || s.height !== msg.height) continue;
      const hydrated = hydrateFramePayload(s, true);
      lumSamples.push(hydrated.luminance);
    }
    cachedBgModel = buildTemporalMedianBackground(lumSamples, msg.width, msg.height);
    const buildMs = Number((nowMs() - t0).toFixed(3));
    return {
      id: msg.id,
      type: 'build_background_result',
      ok: cachedBgModel !== null,
      sampleCount: cachedBgModel?.sampleCount ?? 0,
      isCameraStatic: cachedBgModel?.isCameraStatic ?? false,
      sampleMedianMad: cachedBgModel?.sampleMedianMad ?? 0,
      buildMs,
    };
  }

  if (msg.type === 'init_session') {
    const t0 = nowMs();
    const frame = hydrateFramePayload(msg.frame, true);
    const bgForInit =
      msg.useCachedBackground &&
      cachedBgModel &&
      cachedBgModel.width === frame.width &&
      cachedBgModel.height === frame.height
        ? cachedBgModel
        : null;
    if (!msg.useCachedBackground) {
      cachedBgModel = null;
    }

    const init = initializeTrackerSessionOnSeedFrame(
      frame,
      msg.seedFrameIndex,
      msg.initialU,
      msg.initialV,
      msg.config,
      bgForInit
    );
    const cvMs = Number((nowMs() - t0).toFixed(3));
    if ('errorReason' in init) {
      activeBaseSession = null;
      activeSession = null;
      return {
        id: msg.id,
        type: 'init_session_result',
        ok: false,
        errorReason: init.errorReason,
        cvMs,
      };
    }
    activeBaseSession = init.session;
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
    activeSession = {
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
    const nextRoi =
      typeof msg.nextFrameIndex === 'number'
        ? computeNextExtractionRoi(activeSession, msg.nextFrameIndex)
        : null;

    return {
      id: msg.id,
      type: 'init_session_result',
      ok: true,
      seedPoint: init.seedPoint,
      detectedKind: init.session.detectedKind,
      resolvedChannel: init.session.chromaticity.resolvedMode,
      effectiveRadius: init.session.effectiveRadius,
      seedSaddleScore: init.session.seedSaddleScore,
      seedSubpixelMethod: init.session.seedSubpixelMethod,
      bgSubStatus: activeSession.bgSubStatus,
      nextExtractionRoi: nextRoi,
      cvMs,
    };
  }

  if (msg.type === 'reset_to_seed') {
    if (!activeBaseSession) {
      return { id: msg.id, type: 'reset_to_seed_result', ok: false };
    }
    const runScratch = new TrackerScratchBuffers();
    let runPrev: Float32Array | null = null;
    if (activeBaseSession.prevField) {
      runPrev = runScratch.getPrevRoiCopy(activeBaseSession.prevField.length);
      runPrev.set(activeBaseSession.prevField);
    }
    const runPrevFieldRoi =
      runPrev && activeBaseSession.prevFieldRoi
        ? { ...activeBaseSession.prevFieldRoi, data: runPrev }
        : runPrev
          ? {
              width: activeBaseSession.prevFieldWidth,
              height: activeBaseSession.prevFieldHeight,
              roiX: activeBaseSession.prevFieldOriginX,
              roiY: activeBaseSession.prevFieldOriginY,
              data: runPrev,
            }
          : null;
    activeSession = {
      ...activeBaseSession,
      adaptedQuadrant: null,
      evolvingPatch: activeBaseSession.anchorPatch,
      scratch: runScratch,
      prevField: runPrev,
      prevFieldRoi: runPrevFieldRoi,
      prevValidForFb: Boolean(runPrev && runPrevFieldRoi),
      kalman: {
        ...activeBaseSession.kalman,
        x: { ...activeBaseSession.kalman.x },
        y: { ...activeBaseSession.kalman.y },
      },
      prevU: activeBaseSession.seedU,
      prevV: activeBaseSession.seedV,
      prevAngleRad: activeBaseSession.seedOrientationRad,
      prevScale: 1.0,
      consecutiveMisses: 0,
    };
    const nextRoi =
      typeof msg.nextFrameIndex === 'number'
        ? computeNextExtractionRoi(activeSession, msg.nextFrameIndex)
        : null;
    return { id: msg.id, type: 'reset_to_seed_result', ok: true, nextExtractionRoi: nextRoi };
  }

  if (msg.type === 'manual_override') {
    if (!activeSession) {
      return { id: msg.id, type: 'manual_override_result', point: null };
    }
    const pt = applyManualOverrideToSession(activeSession, msg.frameIndex, msg.u, msg.v);
    return {
      id: msg.id,
      type: 'manual_override_result',
      point: pt,
    };
  }

  if (msg.type === 'step_frame') {
    if (!activeSession) {
      return {
        id: msg.id,
        type: 'error',
        message: 'Tracker worker session not initialized.',
      };
    }
    const t0 = nowMs();
    const frame = hydrateFramePayload(msg.frame, false);
    const step = stepTrackerSessionOnFrame(activeSession, frame, msg.frameIndex);
    const nextRoi =
      typeof msg.nextFrameIndex === 'number'
        ? computeNextExtractionRoi(activeSession, msg.nextFrameIndex)
        : null;
    const cvMs = Number((nowMs() - t0).toFixed(3));
    return {
      id: msg.id,
      type: 'step_frame_result',
      point: step.point,
      matched: step.matched,
      status: step.status,
      stopReason: step.stopReason,
      lastZncc: step.lastZncc,
      diagnostics: step.diagnostics,
      predictedU: activeSession.prevU,
      predictedV: activeSession.prevV,
      bgSubStatus: activeSession.bgSubStatus,
      nextExtractionRoi: nextRoi,
      cvMs,
    };
  }

  return {
    id: 0,
    type: 'error',
    message: 'Unknown worker request type.',
  };
}

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<AutoTrackWorkerRequest>) => void) | null;
  postMessage: (msg: AutoTrackWorkerResponse) => void;
};

workerScope.onmessage = (ev: MessageEvent<AutoTrackWorkerRequest>): void => {
  const req = ev.data;
  try {
    const response = handleWorkerMessage(req);
    workerScope.postMessage(response);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Worker processing failed';
    workerScope.postMessage({
      id: req?.id ?? 0,
      type: 'error',
      message,
    });
  }
};
