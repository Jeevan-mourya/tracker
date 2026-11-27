/**
 * @module stereoSync
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard IRIG-B Timecode Alignment; Deterministic Multi-Rate Stereo Clock Synchronization
 * @req REQ-SYNC-001, REQ-SYNC-002, REQ-SYNC-003, REQ-SYNC-004
 * @determinism 100% Deterministic (Preserves Pre-Trigger tau < 0; Piecewise Event Span Lock; Zero Math.random())
 * @units Time: s/ms | Frame Rate: fps (1/s) | Frame Index
 *
 * Tracker / Open Source Physics – Stereo Synchronization & Master Physical Clock Engine
 *
 * Implements authoritative physical test clock synchronization (t_test) for dual-camera
 * systems with mismatched frame rates, independent clip windows, and anchor pairs (n, m).
 *
 * Mathematical model:
 *   t_test(f_k) = (f_k - anchor_k) / fps_k
 *   f_k(t_test) = anchor_k + t_test * fps_k
 *   t_overlap_start = max(t_start_1, t_start_2)
 *   t_overlap_end   = min(t_end_1,   t_end_2)
 */

import { ClipSettings, StereoSyncConfig, StereoSyncMode, StereoSyncStatus, TriangulationConfig } from '../types';
import { recordSwallowedException } from './diagnosticLog';

export const DEFAULT_SYNC_TOLERANCE_SEC = 0.005; // 5 milliseconds default tolerance
export const DEFAULT_SEEK_WATCHDOG_MS = 450;
export const DEFAULT_BARRIER_WATCHDOG_MS = 500;

/**
 * One-way read migration from legacy mismatched syncConfig keys
 * (`anchorCam1Frame`, `anchorCam2Frame`, `syncToleranceSeconds`) into the
 * canonical `StereoSyncConfig` schema.
 */
export function normalizeStereoSyncConfig(
  raw: Partial<StereoSyncConfig> & {
    anchorCam1Frame?: number;
    anchorCam2Frame?: number;
    syncToleranceSeconds?: number;
  } | undefined | null,
  fallbackFpsCam1 = 30,
  fallbackFpsCam2 = 30
): StereoSyncConfig {
  const f1 = Math.max(0.001, Number(raw?.fpsCam1) || fallbackFpsCam1 || 30);
  const f2 = Math.max(0.001, Number(raw?.fpsCam2) || fallbackFpsCam2 || f1);
  const anchor1 = Math.max(
    0,
    Math.round(
      raw?.anchorFrameCam1 !== undefined
        ? Number(raw.anchorFrameCam1)
        : raw?.anchorCam1Frame !== undefined
        ? Number(raw.anchorCam1Frame)
        : 0
    ) || 0
  );
  const anchor2 = Math.max(
    0,
    Math.round(
      raw?.anchorFrameCam2 !== undefined
        ? Number(raw.anchorFrameCam2)
        : raw?.anchorCam2Frame !== undefined
        ? Number(raw.anchorCam2Frame)
        : 0
    ) || 0
  );
  const tolRaw =
    raw?.toleranceSec !== undefined
      ? Number(raw.toleranceSec)
      : raw?.syncToleranceSeconds !== undefined
      ? Number(raw.syncToleranceSeconds)
      : DEFAULT_SYNC_TOLERANCE_SEC;
  const toleranceSec = Math.max(0.0001, Number.isFinite(tolRaw) && tolRaw > 0 ? tolRaw : DEFAULT_SYNC_TOLERANCE_SEC);
  const playbackMaster: 'cam1' | 'cam2' | 'both' =
    raw?.playbackMaster === 'cam1' || raw?.playbackMaster === 'cam2' || raw?.playbackMaster === 'both'
      ? raw.playbackMaster
      : 'both';

  const subFrameResidualSec =
    raw?.subFrameResidualSec !== undefined && Number.isFinite(Number(raw.subFrameResidualSec))
      ? Number(raw.subFrameResidualSec)
      : undefined;
  const irigOriginIso =
    typeof raw?.irigOriginIso === 'string' && raw.irigOriginIso.trim().length > 0
      ? raw.irigOriginIso.trim()
      : undefined;
  const irigOriginEpochSec =
    raw?.irigOriginEpochSec !== undefined && Number.isFinite(Number(raw.irigOriginEpochSec))
      ? Number(raw.irigOriginEpochSec)
      : undefined;
  const irigSyncActive = Boolean(raw?.irigSyncActive);
  const syncMode: StereoSyncMode =
    raw?.syncMode === 'span-lock' || raw?.syncMode === 'exact-fps'
      ? raw.syncMode
      : 'exact-fps';
  const useLocalCadenceRecovery = Boolean(raw?.useLocalCadenceRecovery);

  return {
    anchorFrameCam1: anchor1,
    anchorFrameCam2: anchor2,
    fpsCam1: f1,
    fpsCam2: f2,
    toleranceSec,
    playbackMaster,
    syncMode,
    ...(useLocalCadenceRecovery ? { useLocalCadenceRecovery: true } : {}),
    ...(subFrameResidualSec !== undefined ? { subFrameResidualSec } : {}),
    ...(irigOriginIso ? { irigOriginIso } : {}),
    ...(irigOriginEpochSec !== undefined ? { irigOriginEpochSec } : {}),
    ...(irigSyncActive ? { irigSyncActive: true } : {}),
  };
}

/**
 * Resolves a complete, strictly typed `ClipSettings` object for Camera 2 from
 * `TriangulationConfig.clipCam2` without ever cloning Camera 1's fps, totalFrames, or trim bounds.
 */
export function resolveEffectiveClipCam2(
  triangulation: Pick<TriangulationConfig, 'clipCam2' | 'fpsCam2'> | undefined,
  _clipCam1?: ClipSettings
): ClipSettings {
  const existing = triangulation?.clipCam2;
  const fps2 = Math.max(0.001, existing?.fps || triangulation?.fpsCam2 || 30);
  const startFrame = Math.max(0, existing?.startFrame ?? 0);

  let totalFrames: number;
  if (existing?.totalFrames !== undefined && existing.totalFrames >= 1) {
    totalFrames = Math.max(1, Math.round(existing.totalFrames));
  } else if (existing?.endFrame !== undefined && existing.endFrame >= 0) {
    totalFrames = Math.max(1, Math.round(existing.endFrame) + 1);
  } else {
    totalFrames = 10000;
  }

  const endFrame =
    existing?.endFrame !== undefined
      ? Math.max(startFrame, Math.min(Math.max(startFrame, totalFrames - 1), Math.round(existing.endFrame)))
      : Math.max(startFrame, totalFrames - 1);

  const stepSize = Math.max(1, existing?.stepSize ?? 1);
  const dt = stepSize / fps2;

  return {
    startFrame,
    endFrame,
    stepSize,
    fps: fps2,
    startTime: existing?.startTime ?? 0,
    frameDt: existing?.frameDt ?? dt,
    dt: existing?.dt ?? dt,
    totalFrames: Math.max(totalFrames, endFrame + 1),
    playbackFps: existing?.playbackFps ?? (fps2 > 240 ? 30 : fps2),
    cameraModel: existing?.cameraModel,
    timeUnit: existing?.timeUnit,
    shutterSpeed: existing?.shutterSpeed,
    ...(existing?.userTrimmed !== undefined ? { userTrimmed: existing.userTrimmed } : {}),
    ...(existing?.initialized !== undefined ? { initialized: existing.initialized } : {}),
    ...(existing?.frameTimestampsSec ? { frameTimestampsSec: existing.frameTimestampsSec } : {}),
    ...(existing?.ptsSource ? { ptsSource: existing.ptsSource } : {}),
  };
}

/**
 * Creates a strictly independent default `ClipSettings` instance for Camera 2
 * so Camera 2 never silently aliases or clones Camera 1's frame bounds.
 */
export function createIndependentDefaultClip(
  fps = 30,
  totalFrames = 100
): ClipSettings {
  const safeFps = Math.max(0.001, Number.isFinite(fps) ? fps : 30);
  const safeTotal = Math.max(1, Math.round(Number.isFinite(totalFrames) ? totalFrames : 100));
  const dt = 1 / safeFps;
  return {
    startFrame: 0,
    endFrame: Math.max(0, safeTotal - 1),
    stepSize: 1,
    fps: safeFps,
    startTime: 0,
    frameDt: dt,
    dt,
    totalFrames: safeTotal,
    playbackFps: safeFps > 240 ? 30 : safeFps,
  };
}

/**
 * Converts a camera frame index into Master Physical Test Time (seconds) relative to its anchor.
 */
export function frameToPhysicalTestTime(
  frame: number,
  anchorFrame: number,
  fps: number
): number {
  const safeFps = Math.max(0.001, fps || 30);
  return (frame - anchorFrame) / safeFps;
}

/**
 * Converts Master Physical Test Time (seconds) into a continuous floating-point frame index.
 */
export function physicalTestTimeToFrame(
  testTimeSec: number,
  anchorFrame: number,
  fps: number
): number {
  const safeFps = Math.max(0.001, fps || 30);
  return anchorFrame + testTimeSec * safeFps;
}

export interface StereoTimeWindow {
  tStartCam1: number;
  tEndCam1: number;
  tStartCam2: number;
  tEndCam2: number;
  overlapStartSec: number;
  overlapEndSec: number;
  hasOverlap: boolean;
  overlapDurationSec: number;
  unionStartSec: number;
  unionEndSec: number;
  unionDurationSec: number;
  isSingleFrameCam1: boolean;
  isSingleFrameCam2: boolean;
}

/**
 * Computes both the effective synchronized overlap window and the full union window
 * across Camera 1 and Camera 2 active clip trims. Safe for single-frame (`totalFrames === 1`)
 * calibration stills (zero NaN / zero-division).
 */
export function computeStereoTimeWindow(
  clipCam1: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  clipCam2: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  syncConfig: Pick<StereoSyncConfig, 'anchorFrameCam1' | 'anchorFrameCam2' | 'fpsCam1' | 'fpsCam2'>
): StereoTimeWindow {
  const f1 = Math.max(0.001, syncConfig.fpsCam1 || clipCam1.fps || 30);
  const f2 = Math.max(0.001, syncConfig.fpsCam2 || clipCam2.fps || 30);

  const isSingleFrameCam1 = clipCam1.totalFrames <= 1 || clipCam1.endFrame <= clipCam1.startFrame;
  const isSingleFrameCam2 = clipCam2.totalFrames <= 1 || clipCam2.endFrame <= clipCam2.startFrame;

  const s1 = Math.max(0, clipCam1.startFrame);
  const e1 = isSingleFrameCam1 ? s1 : Math.max(s1, clipCam1.endFrame);

  const s2 = Math.max(0, clipCam2.startFrame);
  const e2 = isSingleFrameCam2 ? s2 : Math.max(s2, clipCam2.endFrame);

  const tStartCam1 = frameToPhysicalTestTime(s1, syncConfig.anchorFrameCam1, f1);
  const tEndCam1 = frameToPhysicalTestTime(e1, syncConfig.anchorFrameCam1, f1);

  const tStartCam2 = frameToPhysicalTestTime(s2, syncConfig.anchorFrameCam2, f2);
  const tEndCam2 = frameToPhysicalTestTime(e2, syncConfig.anchorFrameCam2, f2);

  const overlapStartSec = Math.max(tStartCam1, tStartCam2);
  const overlapEndSec = Math.min(tEndCam1, tEndCam2);
  const hasOverlap = overlapStartSec <= overlapEndSec + 1e-9;
  const overlapDurationSec = hasOverlap ? Math.max(0, overlapEndSec - overlapStartSec) : 0;

  const unionStartSec = Math.min(tStartCam1, tStartCam2);
  const unionEndSec = Math.max(tEndCam1, tEndCam2);
  const unionDurationSec = Math.max(0, unionEndSec - unionStartSec);

  return {
    tStartCam1,
    tEndCam1,
    tStartCam2,
    tEndCam2,
    overlapStartSec,
    overlapEndSec,
    hasOverlap,
    overlapDurationSec,
    unionStartSec,
    unionEndSec,
    unionDurationSec,
    isSingleFrameCam1,
    isSingleFrameCam2,
  };
}

export interface CameraTestTimeEvaluation {
  rawFloatFrame: number;
  rawFrame: number;
  clampedFrame: number;
  inClipWindow: boolean;
  actualTestTimeSec: number;
  deltaTSyncSec: number;
}

/**
 * Evaluates a single camera's frame index and clip-window membership at Master Physical Test Time `tTestSec`.
 * Honors `[startFrame, endFrame]` strictly without corrupting out-of-window frames to 0.
 */
export function evaluateCameraAtTestTime(
  tTestSec: number,
  anchorFrame: number,
  fps: number,
  startFrame: number,
  endFrame: number,
  totalFrames?: number
): CameraTestTimeEvaluation {
  const safeFps = Math.max(0.001, fps || 30);
  const minBound = Math.max(0, Math.round(startFrame));
  const maxCandidate =
    totalFrames !== undefined && totalFrames >= 1
      ? Math.min(Math.round(endFrame), Math.max(minBound, Math.round(totalFrames) - 1))
      : Math.round(endFrame);
  const maxBound = Math.max(minBound, maxCandidate);

  const rawFloatFrame = anchorFrame + tTestSec * safeFps;
  const rawFrame = Math.round(rawFloatFrame);
  const inClipWindow = rawFrame >= minBound && rawFrame <= maxBound;
  const clampedFrame = Math.max(minBound, Math.min(maxBound, rawFrame));
  const actualTestTimeSec = (clampedFrame - anchorFrame) / safeFps;
  const deltaTSyncSec = Math.abs(actualTestTimeSec - tTestSec);

  return {
    rawFloatFrame,
    rawFrame,
    clampedFrame,
    inClipWindow,
    actualTestTimeSec,
    deltaTSyncSec,
  };
}

/**
 * Auto-adaptive Master Physical Clock increment:
 * - Standard rates (<= 60 fps): advances in true physical real time (`realDeltaSec * playbackSpeed`).
 * - High-speed cameras (> 60 fps): advances at a smooth 30 primary-frames/sec review cadence
 *   (`(realDeltaSec * 30 * playbackSpeed) / primaryFps`) so 1,000+ fps ballistic shots remain inspectable.
 */
export function computeAdaptiveClockStepSec(
  realDeltaSec: number,
  primaryFps: number,
  playbackSpeed: number
): number {
  const safeDt = Math.max(0, Math.min(0.25, Number.isFinite(realDeltaSec) ? realDeltaSec : 0));
  const safeSpeed = Math.max(0.01, Number.isFinite(playbackSpeed) ? playbackSpeed : 1);
  const safeFps = Math.max(0.001, primaryFps || 30);

  if (safeFps <= 60) {
    return safeDt * safeSpeed;
  }
  const reviewFramesPerSec = 30;
  return (safeDt * reviewFramesPerSec * safeSpeed) / safeFps;
}

/**
 * Maps Camera 1 frame `i` to corresponding Camera 2 frame `j` based on elapsed physical time
 * relative to the anchor pair (n, m), strictly honoring `[startFrameCam2, endFrameCam2]`.
 */
export function mapCam1ToCam2(
  frameCam1: number,
  anchorCam1: number, // n
  anchorCam2: number, // m
  fpsCam1: number,    // f1
  fpsCam2: number,    // f2
  totalFramesCam2?: number,
  startFrameCam2 = 0,
  endFrameCam2?: number
): {
  frameCam2: number;
  rawFrameCam2: number;
  inClipWindow: boolean;
  deltaT: number;
  deltaTSyncSec: number;
} {
  const f1 = Math.max(0.001, fpsCam1 || 30);
  const f2 = Math.max(0.001, fpsCam2 || 30);

  // Elapsed physical time relative to Camera 1 anchor n
  const deltaT = (frameCam1 - anchorCam1) / f1;

  // Closest Camera 2 frame j matching t2(m) + deltaT
  const rawFrameCam2 = anchorCam2 + Math.round(deltaT * f2);

  const minBound = Math.max(0, Math.round(startFrameCam2));
  const hasUpperBound = endFrameCam2 !== undefined || totalFramesCam2 !== undefined;
  let maxBound = Number.POSITIVE_INFINITY;
  if (endFrameCam2 !== undefined && totalFramesCam2 !== undefined) {
    maxBound = Math.max(minBound, Math.min(Math.round(endFrameCam2), Math.max(0, Math.round(totalFramesCam2) - 1)));
  } else if (endFrameCam2 !== undefined) {
    maxBound = Math.max(minBound, Math.round(endFrameCam2));
  } else if (totalFramesCam2 !== undefined) {
    maxBound = Math.max(minBound, Math.round(totalFramesCam2) - 1);
  }

  const inClipWindow = rawFrameCam2 >= minBound && (!hasUpperBound || rawFrameCam2 <= maxBound);
  const frameCam2 = hasUpperBound
    ? Math.max(minBound, Math.min(maxBound, rawFrameCam2))
    : Math.max(minBound, rawFrameCam2);

  // Time difference between actual Cam 2 presentation time and ideal synchronization time
  const idealT2 = deltaT;
  const actualT2 = (frameCam2 - anchorCam2) / f2;
  const deltaTSyncSec = Math.abs(actualT2 - idealT2);

  return { frameCam2, rawFrameCam2, inClipWindow, deltaT, deltaTSyncSec };
}

/**
 * Maps Camera 2 frame `j` back to Camera 1 frame `i` relative to anchor pair (n, m),
 * honoring `[startFrameCam1, endFrameCam1]`.
 */
export function mapCam2ToCam1(
  frameCam2: number,
  anchorCam1: number, // n
  anchorCam2: number, // m
  fpsCam1: number,    // f1
  fpsCam2: number,    // f2
  totalFramesCam1?: number,
  startFrameCam1 = 0,
  endFrameCam1?: number
): {
  frameCam1: number;
  rawFrameCam1: number;
  inClipWindow: boolean;
  deltaT: number;
  deltaTSyncSec: number;
} {
  const f1 = Math.max(0.001, fpsCam1 || 30);
  const f2 = Math.max(0.001, fpsCam2 || 30);

  const deltaT = (frameCam2 - anchorCam2) / f2;
  const rawFrameCam1 = anchorCam1 + Math.round(deltaT * f1);

  const minBound = Math.max(0, Math.round(startFrameCam1));
  const hasUpperBound = endFrameCam1 !== undefined || totalFramesCam1 !== undefined;
  let maxBound = Number.POSITIVE_INFINITY;
  if (endFrameCam1 !== undefined && totalFramesCam1 !== undefined) {
    maxBound = Math.max(minBound, Math.min(Math.round(endFrameCam1), Math.max(0, Math.round(totalFramesCam1) - 1)));
  } else if (endFrameCam1 !== undefined) {
    maxBound = Math.max(minBound, Math.round(endFrameCam1));
  } else if (totalFramesCam1 !== undefined) {
    maxBound = Math.max(minBound, Math.round(totalFramesCam1) - 1);
  }

  const inClipWindow = rawFrameCam1 >= minBound && (!hasUpperBound || rawFrameCam1 <= maxBound);
  const frameCam1 = hasUpperBound
    ? Math.max(minBound, Math.min(maxBound, rawFrameCam1))
    : Math.max(minBound, rawFrameCam1);

  const idealT1 = deltaT;
  const actualT1 = (frameCam1 - anchorCam1) / f1;
  const deltaTSyncSec = Math.abs(actualT1 - idealT1);

  return { frameCam1, rawFrameCam1, inClipWindow, deltaT, deltaTSyncSec };
}

/**
 * Computes the full synchronization status between the current Camera 1 and Camera 2 frames.
 */
export function evaluateStereoSync(
  frameCam1: number,
  frameCam2: number,
  config: StereoSyncConfig
): StereoSyncStatus {
  const f1 = Math.max(0.001, config.fpsCam1 || 30);
  const f2 = Math.max(0.001, config.fpsCam2 || 30);
  const n = config.anchorFrameCam1;
  const m = config.anchorFrameCam2;
  const tol = Math.max(0.0001, config.toleranceSec || DEFAULT_SYNC_TOLERANCE_SEC);

  const timeCam1 = frameCam1 / f1;
  const timeCam2 = frameCam2 / f2;

  // Elapsed time relative to respective anchors (honoring signed subFrameResidualSec = t_cam2(m) - t_cam1(n))
  const residualOffset = Number.isFinite(config.subFrameResidualSec) ? Number(config.subFrameResidualSec) : 0;
  const elapsed1 = (frameCam1 - n) / f1;
  const elapsed2 = (frameCam2 - m) / f2 + residualOffset;

  const deltaTimeSyncSec = Math.abs(elapsed2 - elapsed1);
  const deltaTimeSyncMs = deltaTimeSyncSec * 1000;

  let status: 'synchronized' | 'within_tolerance' | 'outside_tolerance';
  let message: string;

  if (deltaTimeSyncSec < 1e-6) {
    status = 'synchronized';
    message = `Exact synchronization (Δt = 0.00 ms)`;
  } else if (deltaTimeSyncSec <= tol) {
    status = 'within_tolerance';
    message = `Synchronized within tolerance (Δt = ${deltaTimeSyncMs.toFixed(2)} ms ≤ ${(tol * 1000).toFixed(1)} ms)`;
  } else {
    status = 'outside_tolerance';
    message = `Outside tolerance (Δt = ${deltaTimeSyncMs.toFixed(2)} ms > ${(tol * 1000).toFixed(1)} ms). Unsuitable for synchronous triangulation without sub-frame interpolation.`;
  }

  return {
    frameCam1,
    frameCam2,
    timeCam1,
    timeCam2,
    deltaTimeSyncSec,
    deltaTimeSyncMs,
    isSynchronized: deltaTimeSyncSec <= tol,
    status,
    message,
  };
}

export interface IrigAutoSyncResult {
  valid: boolean;
  reason?: string;
  anchorFrameCam1: number;
  anchorFrameCam2: number;
  fpsCam1: number;
  fpsCam2: number;
  /** Signed sub-frame residual (t_cam2(m) - t_cam1(n)) in seconds; applied to timeOffsetCam2Sec */
  residualSec: number;
  /** Absolute alignment residual |t_cam2(m) - t_cam1(n)| in seconds */
  absResidualSec: number;
  /** Overlapping physical duration in seconds */
  overlapDurationSec: number;
  /** IRIG-B epoch timestamp (seconds) at t = 0 (first overlapping timestamp, Cam 1 anchor) */
  irigOriginEpochSec: number;
  /** Formatted range-standard WinAnsi-safe ASCII timecode (DDD:HH:MM:SS.mmmmmm) */
  irigOriginIso: string;
}

/**
 * Formats an IRIG-B epoch timestamp (seconds since Unix epoch) into range-standard
 * WinAnsi-safe ASCII `DDD:HH:MM:SS.mmmmmm`.
 */
export function formatIrigEpochTimecode(epochSec: number): string {
  if (!Number.isFinite(epochSec)) return '001:00:00:00.000000';
  const wholeSec = Math.floor(epochSec);
  const fracSec = Math.max(0, epochSec - wholeSec);
  const micros = Math.min(999999, Math.round(fracSec * 1_000_000));
  const dt = new Date(wholeSec * 1000);
  const yearStartUtc = Date.UTC(dt.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.max(
    1,
    Math.min(
      366,
      Math.floor(
        (Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()) - yearStartUtc) / 86400000
      ) + 1
    )
  );
  const ddd = dayOfYear.toString().padStart(3, '0');
  const hh = dt.getUTCHours().toString().padStart(2, '0');
  const mm = dt.getUTCMinutes().toString().padStart(2, '0');
  const ss = dt.getUTCSeconds().toString().padStart(2, '0');
  const us = micros.toString().padStart(6, '0');
  return `${ddd}:${hh}:${mm}:${ss}.${us}`;
}

/**
 * Computes exact sub-millisecond IRIG-B 3D Stereo synchronization between Cam 1 and Cam 2.
 *
 * Confirmed design decision: anchors `t = 0` on the **first overlapping IRIG-B timestamp**
 * (`t_overlap = max(t_start_1, t_start_2)`), finding integer `(anchorFrameCam1, anchorFrameCam2)`
 * minimizing `|t_1(n) - t_2(m)|`, and returns the exact signed sub-frame residual
 * `residualSec = t_2(m) - t_1(n)` for cubic-spline triangulation (`timeOffsetCam2Sec`).
 */
export function computeIrigStereoAutoSync(
  irigCam1: { frameEpochSec: Float64Array | number[]; fps?: number } | undefined | null,
  irigCam2: { frameEpochSec: Float64Array | number[]; fps?: number } | undefined | null,
  fallbackFpsCam1 = 30,
  fallbackFpsCam2 = 30
): IrigAutoSyncResult {
  const f1 = Math.max(0.001, irigCam1?.fps || fallbackFpsCam1 || 30);
  const f2 = Math.max(0.001, irigCam2?.fps || fallbackFpsCam2 || 30);

  if (!irigCam1 || !irigCam2 || irigCam1.frameEpochSec.length === 0 || irigCam2.frameEpochSec.length === 0) {
    return {
      valid: false,
      reason: 'Both Camera 1 and Camera 2 must have valid IRIG-B timestamp tables (.cine TIME64 or .cih/.cihx IRIG).',
      anchorFrameCam1: 0,
      anchorFrameCam2: 0,
      fpsCam1: f1,
      fpsCam2: f2,
      residualSec: 0,
      absResidualSec: 0,
      overlapDurationSec: 0,
      irigOriginEpochSec: 0,
      irigOriginIso: '001:00:00:00.000000',
    };
  }

  const t1 = irigCam1.frameEpochSec;
  const t2 = irigCam2.frameEpochSec;
  const n1 = t1.length;
  const n2 = t2.length;

  const tStart1 = t1[0];
  const tEnd1 = t1[n1 - 1];
  const tStart2 = t2[0];
  const tEnd2 = t2[n2 - 1];

  const halfFrameTol = 0.5 / Math.min(f1, f2);
  const tOverlapStart = Math.max(tStart1, tStart2);
  const tOverlapEnd = Math.min(tEnd1, tEnd2);

  if (tOverlapStart > tOverlapEnd + halfFrameTol) {
    const gapSec = tOverlapStart - tOverlapEnd;
    return {
      valid: false,
      reason: `Disjoint IRIG-B capture windows (no temporal overlap; gap = ${gapSec.toFixed(6)} s). Cam 1 ends at ${formatIrigEpochTimecode(tEnd1)}, Cam 2 starts at ${formatIrigEpochTimecode(tStart2)}.`,
      anchorFrameCam1: 0,
      anchorFrameCam2: 0,
      fpsCam1: f1,
      fpsCam2: f2,
      residualSec: 0,
      absResidualSec: gapSec,
      overlapDurationSec: 0,
      irigOriginEpochSec: tOverlapStart,
      irigOriginIso: formatIrigEpochTimecode(tOverlapStart),
    };
  }

  // Binary search for first frame index at or near target epoch
  const findNearestIndex = (arr: Float64Array | number[], target: number): number => {
    let lo = 0;
    let hi = arr.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(arr[lo - 1] - target) < Math.abs(arr[lo] - target)) {
      return lo - 1;
    }
    return lo;
  };

  // Start at first overlapping IRIG-B timestamp and refine locally (+/- 2 frames) to minimize |t1(n) - t2(m)|
  const baseIdx1 = findNearestIndex(t1, tOverlapStart);
  const baseIdx2 = findNearestIndex(t2, tOverlapStart);

  let bestN = baseIdx1;
  let bestM = baseIdx2;
  let bestAbsErr = Math.abs(t2[bestM] - t1[bestN]);

  const cand1Start = Math.max(0, baseIdx1 - 1);
  const cand1End = Math.min(n1 - 1, baseIdx1 + 2);
  for (let i = cand1Start; i <= cand1End; i++) {
    if (t1[i] < tOverlapStart - halfFrameTol) continue;
    const jNear = findNearestIndex(t2, t1[i]);
    const err = Math.abs(t2[jNear] - t1[i]);
    if (err < bestAbsErr - 1e-12) {
      bestAbsErr = err;
      bestN = i;
      bestM = jNear;
    }
  }

  const residualSec = t2[bestM] - t1[bestN];
  const irigOriginEpochSec = t1[bestN];
  const overlapDurationSec = Math.max(0, tOverlapEnd - tOverlapStart);

  return {
    valid: true,
    anchorFrameCam1: bestN,
    anchorFrameCam2: bestM,
    fpsCam1: f1,
    fpsCam2: f2,
    residualSec,
    absResidualSec: Math.abs(residualSec),
    overlapDurationSec,
    irigOriginEpochSec,
    irigOriginIso: formatIrigEpochTimecode(irigOriginEpochSec),
  };
}

/**
 * Minimal video-element contract required by `SeekController` (enables deterministic
 * Vitest unit testing alongside real `HTMLVideoElement` instances).
 */
export interface SeekableVideoLike {
  currentTime: number;
  readonly readyState: number;
  readonly duration: number;
  readonly seeking?: boolean;
  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions | boolean): void;
  removeEventListener(type: string, listener: () => void): void;
  requestVideoFrameCallback?: (cb: (now: number, metadata?: { mediaTime?: number }) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

export type SeekOutcome = 'seeked' | 'skipped' | 'coalesced' | 'watchdog' | 'cancelled' | 'error';

/**
 * Cancelable, latest-request-wins HTML5 `<video>` Seek Queue with a watchdog timer.
 *
 * Guarantees that rapid timeline scrubbing or high-rate RAF playback NEVER piles up
 * overlapping `video.currentTime` assignments or deadlocks Chromium's media decoder.
 */
export class SeekController {
  private video: SeekableVideoLike | null = null;
  private readonly watchdogMs: number;
  private readonly epsilonSec: number;

  private inFlight = false;
  private disposed = false;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private activeCleanup: (() => void) | null = null;
  private activeResolve: ((outcome: SeekOutcome) => void) | null = null;

  private pendingTargetSec: number | null = null;
  private pendingResolve: ((outcome: SeekOutcome) => void) | null = null;
  private totalDispatchedSeeks = 0;

  constructor(watchdogMs = DEFAULT_SEEK_WATCHDOG_MS, epsilonSec = 0.0015) {
    this.watchdogMs = Math.max(10, watchdogMs);
    this.epsilonSec = Math.max(1e-5, epsilonSec);
  }

  public attach(video: SeekableVideoLike | null): void {
    if (this.video !== video) {
      this.cancel();
      this.video = video;
      this.disposed = false;
    }
  }

  public get dispatchedCount(): number {
    return this.totalDispatchedSeeks;
  }

  public get isBusy(): boolean {
    return this.inFlight;
  }

  /**
   * Requests a seek to `targetTimeSec`.
   * If a seek is already in flight, supersedes any earlier queued request (resolving the
   * superseded request immediately with `'coalesced'`) and dispatches only the latest target
   * once the active seek finishes or triggers its watchdog.
   */
  public seek(targetTimeSec: number): Promise<SeekOutcome> {
    if (this.disposed || !this.video) {
      return Promise.resolve('cancelled');
    }

    const clampedTarget = this.clampTime(targetTimeSec);

    if (this.inFlight) {
      // Latest-request-wins coalescing: resolve any previously queued promise immediately
      if (this.pendingResolve) {
        const superseded = this.pendingResolve;
        this.pendingResolve = null;
        superseded('coalesced');
      }
      this.pendingTargetSec = clampedTarget;
      return new Promise<SeekOutcome>((resolve) => {
        this.pendingResolve = resolve;
      });
    }

    // Require readyState >= 2 (HAVE_CURRENT_DATA): await loadeddata/canplay bounded by watchdog
    // instead of returning 'skipped' in 0 ms and allowing the barrier to race ahead on a blank frame.
    if (this.video.readyState < 2) {
      return this.awaitCurrentDataAndSeek(targetTimeSec);
    }

    // Skip redundant seeks when already within tolerance (except at exact 0 where initial decode may be needed)
    if (
      Math.abs(this.video.currentTime - clampedTarget) <= this.epsilonSec &&
      !(this.video.currentTime === 0 && clampedTarget > 0)
    ) {
      return Promise.resolve('skipped');
    }

    return this.dispatchSeek(clampedTarget);
  }

  private awaitCurrentDataAndSeek(rawTargetSec: number): Promise<SeekOutcome> {
    const video = this.video;
    if (!video || this.disposed) {
      return Promise.resolve('cancelled');
    }

    this.inFlight = true;

    return new Promise<SeekOutcome>((resolve) => {
      let settled = false;

      const clearWait = () => {
        if (this.activeTimer !== null) {
          clearTimeout(this.activeTimer);
          this.activeTimer = null;
        }
        if (this.activeCleanup) {
          const fn = this.activeCleanup;
          this.activeCleanup = null;
          fn();
        }
        this.activeResolve = null;
      };

      const finish = (outcome: SeekOutcome) => {
        if (settled) return;
        settled = true;
        clearWait();
        this.inFlight = false;
        resolve(outcome);
        this.drainPendingSeek();
      };

      const onReady = () => {
        if (settled) return;
        if (video.readyState < 2) return;
        settled = true;
        clearWait();
        this.inFlight = false;

        if (this.disposed || this.video !== video) {
          resolve('cancelled');
          return;
        }

        const latestTarget =
          this.pendingTargetSec !== null ? this.pendingTargetSec : this.clampTime(rawTargetSec);
        if (this.pendingTargetSec !== null) {
          const pendingRes = this.pendingResolve;
          this.pendingTargetSec = null;
          this.pendingResolve = null;
          this.dispatchSeek(latestTarget).then((out) => {
            resolve('coalesced');
            pendingRes?.(out);
          });
          return;
        }

        if (
          Math.abs(video.currentTime - latestTarget) <= this.epsilonSec &&
          !(video.currentTime === 0 && latestTarget > 0)
        ) {
          resolve('skipped');
          this.drainPendingSeek();
          return;
        }

        this.dispatchSeek(latestTarget).then(resolve);
      };

      const onError = () => finish('error');

      this.activeCleanup = () => {
        try {
          video.removeEventListener('loadeddata', onReady);
          video.removeEventListener('canplay', onReady);
          video.removeEventListener('error', onError);
        } catch (err: unknown) {
          recordSwallowedException('stereoSync.waitForReady.cleanup', err);
        }
      };
      this.activeResolve = finish;

      video.addEventListener('loadeddata', onReady);
      video.addEventListener('canplay', onReady);
      video.addEventListener('error', onError, { once: true });

      this.activeTimer = setTimeout(() => {
        finish('watchdog');
      }, this.watchdogMs);
    });
  }

  private drainPendingSeek(): void {
    if (!this.disposed && this.pendingTargetSec !== null) {
      const nextTarget = this.pendingTargetSec;
      const nextResolve = this.pendingResolve;
      this.pendingTargetSec = null;
      this.pendingResolve = null;

      this.seek(nextTarget).then((nextOutcome) => {
        nextResolve?.(nextOutcome);
      });
    }
  }

  private clampTime(rawSec: number): number {
    const safe = Number.isFinite(rawSec) ? Math.max(0.0005, rawSec) : 0.0005;
    if (this.video && Number.isFinite(this.video.duration) && this.video.duration > 0) {
      return Math.min(Math.max(0.0005, this.video.duration - 0.001), safe);
    }
    return safe;
  }

  private dispatchSeek(targetSec: number): Promise<SeekOutcome> {
    const video = this.video;
    if (!video || this.disposed) {
      return Promise.resolve('cancelled');
    }

    this.inFlight = true;
    this.totalDispatchedSeeks += 1;

    return new Promise<SeekOutcome>((resolve) => {
      let settled = false;
      let rvfcHandle: number | null = null;

      const finish = (outcome: SeekOutcome) => {
        if (settled) return;
        settled = true;

        if (this.activeTimer !== null) {
          clearTimeout(this.activeTimer);
          this.activeTimer = null;
        }
        if (this.activeCleanup) {
          const fn = this.activeCleanup;
          this.activeCleanup = null;
          fn();
        }
        this.activeResolve = null;
        this.inFlight = false;
        resolve(outcome);

        // Immediately drain the latest coalesced request if one arrived while in flight
        this.drainPendingSeek();
      };

      const onSeeked = () => finish('seeked');
      const onError = () => finish('error');

      this.activeCleanup = () => {
        try {
          video.removeEventListener('seeked', onSeeked);
          video.removeEventListener('error', onError);
          if (rvfcHandle !== null && typeof video.cancelVideoFrameCallback === 'function') {
            video.cancelVideoFrameCallback(rvfcHandle);
          }
        } catch (err: unknown) {
          recordSwallowedException('stereoSync.dispatchSeek.cleanup', err);
        }
        rvfcHandle = null;
      };
      this.activeResolve = finish;

      video.addEventListener('seeked', onSeeked, { once: true });
      video.addEventListener('error', onError, { once: true });

      this.activeTimer = setTimeout(() => {
        finish('watchdog');
      }, this.watchdogMs);

      const beforeTime = video.currentTime;
      try {
        video.currentTime = targetSec;
      } catch {
        finish('error');
        return;
      }

      // Sparse-GOP / VFR no-op snap detection: if Chromium snaps currentTime back to the
      // identical media sample (or clamps at duration) and leaves seeking === false, Chromium
      // will never dispatch 'seeked'; settle immediately instead of stalling until watchdog.
      if (!settled && video.seeking === false) {
        const afterTime = video.currentTime;
        const didNotMove = Math.abs(afterTime - beforeTime) < 1e-6;
        const alreadyAtTarget = Math.abs(afterTime - targetSec) <= this.epsilonSec;
        if (didNotMove || alreadyAtTarget) {
          finish('skipped');
          return;
        }
      }

      // When supported, register requestVideoFrameCallback so frame presentation confirms
      // seek completion even if a sparse-GOP container skips or delays the 'seeked' event.
      if (!settled && typeof video.requestVideoFrameCallback === 'function') {
        try {
          rvfcHandle = video.requestVideoFrameCallback((_now, metadata) => {
            rvfcHandle = null;
            if (settled) return;
            const mt = metadata?.mediaTime;
            if (
              mt === undefined ||
              Math.abs(mt - targetSec) <= Math.max(0.05, this.epsilonSec * 4) ||
              video.seeking === false
            ) {
              finish('seeked');
            }
          });
        } catch {
          rvfcHandle = null;
        }
      }
    });
  }

  /** Cancels any active or queued seek without detaching the video element. */
  public cancel(): void {
    if (this.pendingResolve) {
      const fn = this.pendingResolve;
      this.pendingResolve = null;
      this.pendingTargetSec = null;
      fn('cancelled');
    }
    if (this.activeResolve) {
      const fn = this.activeResolve;
      this.activeResolve = null;
      fn('cancelled');
    }
    this.inFlight = false;
  }

  /** Permanently disposes timers and listeners on unmount. */
  public dispose(): void {
    this.disposed = true;
    this.cancel();
    this.video = null;
  }
}

/**
 * Format stereo presentation timestamp into mm:ss.fff or seconds with frame count.
 */
export function formatStereoTime(seconds: number, fps?: number): string {
  const neg = seconds < 0;
  const s = Math.abs(Number.isFinite(seconds) ? seconds : 0);
  const min = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.floor((s % 1) * 1000);
  const sign = neg ? '-' : '';
  const formatted = `${sign}${min.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
  if (fps !== undefined && fps > 0) {
    const frame = Math.round(seconds * fps);
    return `${formatted} (f#${frame})`;
  }
  return formatted;
}

// ============================================================================
// Master Event-Time Clock (tau) Mapping & Lockstep DualFrameDecodeBarrier
// ============================================================================

export interface EventTimeAnchorPair {
  anchorFrameCam1?: number;
  anchorFrameCam2?: number;
  irigSyncActive?: boolean;
}

export interface EventTimeSpanInfo {
  syncMode: StereoSyncMode;
  durationCam1Sec: number;
  durationCam2Sec: number;
  /** Minimum signed event time (<= 0; negative for pre-trigger frames before anchor) */
  minTauSec: number;
  /** Maximum signed event time (>= 0; positive post-trigger span after anchor) */
  maxTauSec: number;
  /** Total span width (maxTauSec - minTauSec) in Event-Time tau */
  masterDurationSec: number;
  /** Overlapping active duration in Exact FPS Lock mode */
  overlapDurationSec: number;
  startFrameCam1: number;
  endFrameCam1: number;
  startFrameCam2: number;
  endFrameCam2: number;
  anchorFrameCam1: number;
  anchorFrameCam2: number;
  hasExplicitAnchor: boolean;
  fpsCam1: number;
  fpsCam2: number;
}

export interface StereoSpanMismatchInfo {
  hasMismatch: boolean;
  durationCam1Sec: number;
  durationCam2Sec: number;
  diffSec: number;
  thresholdSec: number;
}

/**
 * Resolves the authoritative (anchorFrameCam1, anchorFrameCam2) pair that defines tau = 0.
 * Defaults to `(cam1Clip.startFrame, cam2Clip.startFrame)` when no explicit anchor is supplied
 * or when syncConfig carries an unedited (0, 0) default on trimmed clips (startFrame > 0).
 */
export function resolveEffectiveAnchorPair(
  cam1Clip: Pick<ClipSettings, 'startFrame' | 'endFrame'>,
  cam2Clip: Pick<ClipSettings, 'startFrame' | 'endFrame'>,
  anchorsOrSync?: EventTimeAnchorPair | null
): { anchorFrameCam1: number; anchorFrameCam2: number; hasExplicitAnchor: boolean } {
  const s1 = Math.max(0, Math.round(cam1Clip.startFrame ?? 0));
  const s2 = Math.max(0, Math.round(cam2Clip.startFrame ?? 0));
  if (!anchorsOrSync) {
    return { anchorFrameCam1: s1, anchorFrameCam2: s2, hasExplicitAnchor: false };
  }

  const rawA1 = anchorsOrSync.anchorFrameCam1;
  const rawA2 = anchorsOrSync.anchorFrameCam2;
  const hasAny =
    (rawA1 !== undefined && Number.isFinite(rawA1)) ||
    (rawA2 !== undefined && Number.isFinite(rawA2));
  if (!hasAny) {
    return { anchorFrameCam1: s1, anchorFrameCam2: s2, hasExplicitAnchor: false };
  }

  const a1 = rawA1 !== undefined && Number.isFinite(rawA1) ? Math.max(0, Math.round(rawA1)) : s1;
  const a2 = rawA2 !== undefined && Number.isFinite(rawA2) ? Math.max(0, Math.round(rawA2)) : s2;

  const isUneditedZeroWithTrimmedStart =
    a1 === 0 && a2 === 0 && (s1 > 0 || s2 > 0) && !anchorsOrSync.irigSyncActive;
  if (isUneditedZeroWithTrimmedStart) {
    return { anchorFrameCam1: s1, anchorFrameCam2: s2, hasExplicitAnchor: false };
  }

  return {
    anchorFrameCam1: a1,
    anchorFrameCam2: a2,
    hasExplicitAnchor: a1 !== s1 || a2 !== s2,
  };
}

/**
 * Computes independent clip durations and the Master Event-Time span `[minTauSec, maxTauSec]`
 * anchored at `(anchorFrameCam1 <-> anchorFrameCam2)` at `tau = 0`.
 * Frames preceding the anchor preserve full clip bounds with negative pre-trigger times `tau < 0`.
 */
export function computeEventTimeSpanInfo(
  cam1Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  cam2Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  syncMode: StereoSyncMode = 'exact-fps',
  anchors?: EventTimeAnchorPair | null,
  subFrameResidualSec = 0
): EventTimeSpanInfo {
  const fpsCam1 = Math.max(0.001, cam1Clip.fps || 30);
  const fpsCam2 = Math.max(0.001, cam2Clip.fps || 30);

  const s1 = Math.max(0, Math.round(cam1Clip.startFrame));
  const max1 =
    cam1Clip.totalFrames > 0
      ? Math.max(s1, Math.round(cam1Clip.totalFrames) - 1)
      : Math.max(s1, Math.round(cam1Clip.endFrame));
  const e1 = Math.max(s1, Math.min(max1, Math.round(cam1Clip.endFrame)));

  const s2 = Math.max(0, Math.round(cam2Clip.startFrame));
  const max2 =
    cam2Clip.totalFrames > 0
      ? Math.max(s2, Math.round(cam2Clip.totalFrames) - 1)
      : Math.max(s2, Math.round(cam2Clip.endFrame));
  const e2 = Math.max(s2, Math.min(max2, Math.round(cam2Clip.endFrame)));

  const resolvedAnchors = resolveEffectiveAnchorPair({ startFrame: s1, endFrame: e1 }, { startFrame: s2, endFrame: e2 }, anchors);
  const a1 = resolvedAnchors.anchorFrameCam1;
  const a2 = resolvedAnchors.anchorFrameCam2;

  const durationCam1Sec = Math.max(0, (e1 - s1) / fpsCam1);
  const durationCam2Sec = Math.max(0, (e2 - s2) / fpsCam2);

  let minTauSec: number;
  let maxTauSec: number;
  let overlapDurationSec: number;

  if (syncMode === 'span-lock') {
    const a1In = Math.max(s1, Math.min(e1, a1));
    const a2In = Math.max(s2, Math.min(e2, a2));
    const pre1 = (a1In - s1) / fpsCam1;
    const pre2 = (a2In - s2) / fpsCam2;
    const post1 = (e1 - a1In) / fpsCam1;
    const post2 = (e2 - a2In) / fpsCam2;
    minTauSec = -Math.max(pre1, pre2);
    maxTauSec = Math.max(post1, post2);
    overlapDurationSec = Math.min(durationCam1Sec, durationCam2Sec);
  } else {
    const residual = Number.isFinite(subFrameResidualSec) ? subFrameResidualSec : 0;
    const t1Start = (s1 - a1) / fpsCam1;
    const t1End = (e1 - a1) / fpsCam1;
    const t2Start = (s2 - a2) / fpsCam2 - residual;
    const t2End = (e2 - a2) / fpsCam2 - residual;
    minTauSec = Math.min(t1Start, t2Start);
    maxTauSec = Math.max(t1End, t2End);
    const ovStart = Math.max(t1Start, t2Start);
    const ovEnd = Math.min(t1End, t2End);
    overlapDurationSec = ovEnd >= ovStart ? ovEnd - ovStart : 0;
  }

  // Normalize -0 to 0
  if (Math.abs(minTauSec) < 1e-12) minTauSec = 0;
  if (Math.abs(maxTauSec) < 1e-12) maxTauSec = 0;
  const masterDurationSec = Math.max(0, maxTauSec - minTauSec);

  return {
    syncMode,
    durationCam1Sec,
    durationCam2Sec,
    minTauSec,
    maxTauSec,
    masterDurationSec,
    overlapDurationSec,
    startFrameCam1: s1,
    endFrameCam1: e1,
    startFrameCam2: s2,
    endFrameCam2: e2,
    anchorFrameCam1: a1,
    anchorFrameCam2: a2,
    hasExplicitAnchor: resolvedAnchors.hasExplicitAnchor,
    fpsCam1,
    fpsCam2,
  };
}

/**
 * Revision #5: Detects when Camera 1 and Camera 2 trimmed physical clip durations
 * differ by more than 1 frame of the slower camera under default `Exact FPS Lock`,
 * so the UI can surface a subtle 1-click hint to toggle to `Event Span Lock`.
 */
export function detectStereoSpanMismatch(
  cam1Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  cam2Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  syncMode: StereoSyncMode = 'exact-fps',
  anchors?: EventTimeAnchorPair | null
): StereoSpanMismatchInfo {
  const info = computeEventTimeSpanInfo(cam1Clip, cam2Clip, syncMode, anchors);
  const diffSec = Math.abs(info.durationCam1Sec - info.durationCam2Sec);
  const minFps = Math.min(info.fpsCam1, info.fpsCam2);
  const thresholdSec = 1 / Math.max(0.001, minFps);
  const hasMismatch =
    syncMode === 'exact-fps' &&
    info.durationCam1Sec > 0 &&
    info.durationCam2Sec > 0 &&
    diffSec > thresholdSec + 1e-9;

  return {
    hasMismatch,
    durationCam1Sec: info.durationCam1Sec,
    durationCam2Sec: info.durationCam2Sec,
    diffSec,
    thresholdSec,
  };
}

export interface EventTimeFrameMapping {
  tauSec: number;
  normalizedProgress: number;
  rawFrameCam1: number;
  frameCam1: number;
  inClipWindowCam1: boolean;
  rawFrameCam2: number;
  frameCam2: number;
  inClipWindowCam2: boolean;
  isEndOfEvent: boolean;
}

/**
 * Deterministically maps Master Event-Time `tauSec` (anchored at `anchorFrameCam1 <-> anchorFrameCam2`
 * at `tau = 0`, preserving full clip bounds with negative pre-trigger times `tau < 0`) to both
 * Camera 1 and Camera 2 frame indices.
 *
 * - `'exact-fps'` (default):
 *     `f1(tau) = a1 + round(tau * fps1)`
 *     `f2(tau) = a2 + round((tau + subFrameResidualSec) * fps2)`
 * - `'span-lock'` (piecewise linear around active interior anchor):
 *     `[start..anchor] <-> [minTauSec, 0]` and `[anchor..end] <-> [0, maxTauSec]`
 *     so interior anchors stay pinned strictly at `tau = 0`.
 */
export function mapEventTimeToCameraFrames(
  tauSec: number,
  cam1Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  cam2Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  syncMode: StereoSyncMode = 'exact-fps',
  subFrameResidualSec = 0,
  anchors?: EventTimeAnchorPair | null
): EventTimeFrameMapping {
  const residual = Number.isFinite(subFrameResidualSec) ? subFrameResidualSec : 0;
  const span = computeEventTimeSpanInfo(cam1Clip, cam2Clip, syncMode, anchors, residual);
  const safeTau = Number.isFinite(tauSec) ? tauSec : 0;
  const clampedTau =
    span.masterDurationSec > 0
      ? Math.max(span.minTauSec, Math.min(span.maxTauSec, safeTau))
      : span.minTauSec;
  const normalizedProgress =
    span.masterDurationSec > 1e-9
      ? Math.max(0, Math.min(1, (clampedTau - span.minTauSec) / span.masterDurationSec))
      : 0;

  let rawFrameCam1: number;
  let rawFrameCam2: number;

  if (syncMode === 'span-lock') {
    const a1In = Math.max(span.startFrameCam1, Math.min(span.endFrameCam1, span.anchorFrameCam1));
    const a2In = Math.max(span.startFrameCam2, Math.min(span.endFrameCam2, span.anchorFrameCam2));
    if (clampedTau < 0 && span.minTauSec < -1e-9) {
      const uPre = Math.max(0, Math.min(1, clampedTau / span.minTauSec));
      rawFrameCam1 = a1In - Math.round(uPre * (a1In - span.startFrameCam1));
      rawFrameCam2 = a2In - Math.round(uPre * (a2In - span.startFrameCam2));
    } else {
      const uPost = span.maxTauSec > 1e-9 ? Math.max(0, Math.min(1, clampedTau / span.maxTauSec)) : 0;
      rawFrameCam1 = a1In + Math.round(uPost * (span.endFrameCam1 - a1In));
      rawFrameCam2 = a2In + Math.round(uPost * (span.endFrameCam2 - a2In));
    }
  } else {
    rawFrameCam1 = span.anchorFrameCam1 + Math.round(clampedTau * span.fpsCam1);
    rawFrameCam2 = span.anchorFrameCam2 + Math.round((clampedTau + residual) * span.fpsCam2);
  }

  const inClipWindowCam1 = rawFrameCam1 >= span.startFrameCam1 && rawFrameCam1 <= span.endFrameCam1;
  const inClipWindowCam2 = rawFrameCam2 >= span.startFrameCam2 && rawFrameCam2 <= span.endFrameCam2;

  const frameCam1 = Math.max(span.startFrameCam1, Math.min(span.endFrameCam1, rawFrameCam1));
  const frameCam2 = Math.max(span.startFrameCam2, Math.min(span.endFrameCam2, rawFrameCam2));

  const isEndOfEvent =
    span.masterDurationSec <= 1e-9 ||
    clampedTau >= span.maxTauSec - 1e-6 ||
    (frameCam1 >= span.endFrameCam1 && frameCam2 >= span.endFrameCam2);

  return {
    tauSec: Math.abs(clampedTau) < 1e-12 ? 0 : clampedTau,
    normalizedProgress,
    rawFrameCam1,
    frameCam1,
    inClipWindowCam1,
    rawFrameCam2,
    frameCam2,
    inClipWindowCam2,
    isEndOfEvent,
  };
}

/**
 * Inverse mapping from a single camera's frame index to Master Event-Time `tauSec`
 * (anchored at `anchorFrameCam1 <-> anchorFrameCam2` at `tau = 0`, returning negative
 * pre-trigger times for frames before the active anchor).
 */
export function cameraFrameToEventTime(
  camId: 'cam1' | 'cam2',
  frame: number,
  cam1Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  cam2Clip: Pick<ClipSettings, 'startFrame' | 'endFrame' | 'totalFrames' | 'fps'>,
  syncMode: StereoSyncMode = 'exact-fps',
  subFrameResidualSec = 0,
  anchors?: EventTimeAnchorPair | null
): number {
  const residual = Number.isFinite(subFrameResidualSec) ? subFrameResidualSec : 0;
  const span = computeEventTimeSpanInfo(cam1Clip, cam2Clip, syncMode, anchors, residual);

  if (syncMode === 'span-lock') {
    if (camId === 'cam1') {
      const a1In = Math.max(span.startFrameCam1, Math.min(span.endFrameCam1, span.anchorFrameCam1));
      if (frame < a1In && a1In > span.startFrameCam1) {
        const uPre = Math.max(0, Math.min(1, (a1In - frame) / (a1In - span.startFrameCam1)));
        return uPre * span.minTauSec;
      }
      if (frame > a1In && span.endFrameCam1 > a1In) {
        const uPost = Math.max(0, Math.min(1, (frame - a1In) / (span.endFrameCam1 - a1In)));
        return uPost * span.maxTauSec;
      }
      return 0;
    } else {
      const a2In = Math.max(span.startFrameCam2, Math.min(span.endFrameCam2, span.anchorFrameCam2));
      if (frame < a2In && a2In > span.startFrameCam2) {
        const uPre = Math.max(0, Math.min(1, (a2In - frame) / (a2In - span.startFrameCam2)));
        return uPre * span.minTauSec;
      }
      if (frame > a2In && span.endFrameCam2 > a2In) {
        const uPost = Math.max(0, Math.min(1, (frame - a2In) / (span.endFrameCam2 - a2In)));
        return uPost * span.maxTauSec;
      }
      return 0;
    }
  }

  let tau: number;
  if (camId === 'cam1') {
    tau = (frame - span.anchorFrameCam1) / span.fpsCam1;
  } else {
    tau = (frame - span.anchorFrameCam2) / span.fpsCam2 - residual;
  }
  return Math.abs(tau) < 1e-12 ? 0 : tau;
}

export interface DualDecodeBarrierResult {
  aborted: boolean;
  generation: number;
  frameCam1: number;
  frameCam2: number;
  cam1Outcome: 'decoded' | 'watchdog' | 'skipped' | 'error';
  cam2Outcome: 'decoded' | 'watchdog' | 'skipped' | 'error';
  elapsedMs: number;
}

/**
 * Lockstep Dual-Camera Frame Decode Barrier.
 *
 * Prevents Chromium's media decoder from freezing one camera during synchronized dual
 * playback when Camera 1 and Camera 2 have different codecs, keyframe intervals, or
 * container frame rates. The playback loop NEVER advances Master Event-Time `tau`
 * until BOTH Camera 1 and Camera 2 settle (via `seeked` / `UnifiedFrameSource` decode
 * or the per-frame watchdog). Calling `abort()` immediately invalidates any in-flight
 * decode cycle (e.g., on Pause, Scrub, or Project Open).
 */
export class DualFrameDecodeBarrier {
  private generation = 0;
  private activeResolvers: Set<() => void> = new Set();
  private readonly watchdogMs: number;
  private seekControllerCam1: SeekController | null = null;
  private seekControllerCam2: SeekController | null = null;

  constructor(
    watchdogMs = DEFAULT_BARRIER_WATCHDOG_MS,
    seekControllersOrCam1?:
      | SeekController
      | null
      | { cam1?: SeekController | null; cam2?: SeekController | null },
    cam2Controller?: SeekController | null
  ) {
    this.watchdogMs = Math.max(20, watchdogMs);
    if (seekControllersOrCam1 instanceof SeekController) {
      this.seekControllerCam1 = seekControllersOrCam1;
      this.seekControllerCam2 = cam2Controller ?? null;
    } else if (seekControllersOrCam1 && typeof seekControllersOrCam1 === 'object') {
      this.seekControllerCam1 = seekControllersOrCam1.cam1 ?? null;
      this.seekControllerCam2 = seekControllersOrCam1.cam2 ?? null;
    } else {
      this.seekControllerCam1 = null;
      this.seekControllerCam2 = cam2Controller ?? null;
    }
  }

  public attachSeekControllers(
    cam1: SeekController | null,
    cam2: SeekController | null
  ): void {
    this.seekControllerCam1 = cam1;
    this.seekControllerCam2 = cam2;
  }

  public get currentGeneration(): number {
    return this.generation;
  }

  /**
   * Immediately cancels any in-flight barrier wait, cancels both attached SeekControllers,
   * and bumps the generation counter. Safe to call repeatedly on pause, scrub, or unmount.
   */
  public abort(): void {
    this.generation += 1;
    try {
      this.seekControllerCam1?.cancel();
    } catch (err: unknown) {
      recordSwallowedException('stereoSync.abort.cam1Cancel', err);
    }
    try {
      this.seekControllerCam2?.cancel();
    } catch (err: unknown) {
      recordSwallowedException('stereoSync.abort.cam2Cancel', err);
    }
    const resolvers = Array.from(this.activeResolvers);
    this.activeResolvers.clear();
    for (const resolve of resolvers) {
      try {
        resolve();
      } catch (err: unknown) {
        recordSwallowedException('stereoSync.abort.resolver', err);
      }
    }
  }

  /**
   * Awaits BOTH Camera 1 and Camera 2 decode promises under a single generation barrier
   * with an independent per-camera watchdog timer so neither camera can freeze the other.
   * On per-camera watchdog expiry, explicitly cancels the corresponding SeekController
   * so in-flight seeks never leak into the next barrier cycle.
   */
  public async acquireAndDecode(
    frameCam1: number,
    frameCam2: number,
    decodeCam1: ((frame: number) => Promise<'decoded' | 'skipped' | 'error'>) | null,
    decodeCam2: ((frame: number) => Promise<'decoded' | 'skipped' | 'error'>) | null
  ): Promise<DualDecodeBarrierResult> {
    const myGen = this.generation;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

    const runWithWatchdog = (
      fn: ((frame: number) => Promise<'decoded' | 'skipped' | 'error'>) | null,
      frame: number,
      onTimeoutCancel?: () => void
    ): Promise<'decoded' | 'watchdog' | 'skipped' | 'error'> => {
      if (!fn) return Promise.resolve('skipped');
      return new Promise((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = (outcome: 'decoded' | 'watchdog' | 'skipped' | 'error') => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          this.activeResolvers.delete(onAbort);
          resolve(outcome);
        };

        const onAbort = () => finish('skipped');
        this.activeResolvers.add(onAbort);

        timer = setTimeout(() => {
          try {
            onTimeoutCancel?.();
          } catch (err: unknown) {
            recordSwallowedException('stereoSync.acquireAndDecode.watchdogCancel', err);
          }
          finish('watchdog');
        }, this.watchdogMs);

        Promise.resolve()
          .then(() => fn(frame))
          .then((res) => finish(res))
          .catch(() => finish('error'));
      });
    };

    const [cam1Outcome, cam2Outcome] = await Promise.all([
      runWithWatchdog(decodeCam1, frameCam1, () => this.seekControllerCam1?.cancel()),
      runWithWatchdog(decodeCam2, frameCam2, () => this.seekControllerCam2?.cancel()),
    ]);

    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const aborted = myGen !== this.generation;

    return {
      aborted,
      generation: myGen,
      frameCam1,
      frameCam2,
      cam1Outcome,
      cam2Outcome,
      elapsedMs: Math.max(0, t1 - t0),
    };
  }
}

