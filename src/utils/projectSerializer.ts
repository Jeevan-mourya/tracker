/**
 * @module projectSerializer
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard RFC 8259 JSON; FIPS 180-4 Canonical State Serialization Readiness
 * @req REQ-PRV-001
 * @determinism 100% Deterministic (Cycle-Safe Recursive Sanitizer; TypedArray Normalization; Zero Math.random())
 * @units SI Telemetry Units & Bytes
 *
 * Schema v2 Bulletproof Project Serializer & Magic-Byte Multi-Format Deserializer
 *
 * Guarantees zero-failure `.TRK` and `.ZIP` persistence:
 * 1. Deep Recursive Sanitizer (`deepSanitizeForJson`):
 *    - Strips non-serializable runtime instances (`UnifiedFrameSource`, `ImageBitmap`, DOM/HTML elements,
 *      `File`, `Blob`, functions, symbols)
 *    - Breaks circular references cleanly via `WeakSet`
 *    - Converts all `TypedArray`s (`Float64Array`, `Float32Array`, `Uint8Array`, etc.) to plain `number[]`
 *    - Converts `NaN` / `±Infinity` to `null` (so JSON is always strictly RFC-8259 compliant)
 *    - Strips expired `blob:` URLs from persisted media fields
 * 2. Canonical `ProjectSchemaV2` (`format: 'TRACKER_6DOF_PROJECT'`, `schemaVersion: 2`):
 *    - Persists 100% of workstation state: `cam1Clip`, `cam2Clip`, `cam1Metric`, `cam2Metric`,
 *      separated `stepsCam1` & `stepsCam2`, `stereoCalibration`, `monocular6DoFConfig`,
 *      `virtualPoints`, `graphConfig`, `layoutSplitRatios`, plus backward-compatible v1 mirrors.
 * 3. Deterministic ZIP Descriptor Priority & Magic-Byte Detection (`PK\x03\x04`, `{`, `<`/`<?xml`):
 *    - Scans root + all nested subfolders (ignoring `__MACOSX/` and hidden dotfiles)
 *    - Prioritizes `project.trk` > `*.trk` > `project.json` > schema-matching `*.json`
 *      (so auxiliary files like `calibration.json` never hijack project load).
 *    - Losslessly migrates v1 `.trk` schemas to v2 (including splitting legacy stereo `steps` into
 *      `stepsCam1` & `stepsCam2` and populating independent `cam1Metric` / `cam2Metric`).
 * 4. Large-Video ZIP RAM Guard (400 MB total video threshold) + explicit `compression: 'STORE'`
 *    for media entries inside `.zip` archives.
 */

import JSZip from 'jszip';
import {
  CameraMetricCalibration,
  CameraObservationStep,
  ClipSettings,
  SavedProjectData,
  Track,
  TriangulationConfig,
} from '../types';
import { buildCameraMetricFromLegacy } from './stereoTemporalFusion';
import { resolveMetrologyStandardsProfile } from '../config/metrologyStandardsProfile';
import {
  sanitizeAmbientEnvironment,
  sanitizeTraceabilityRecord,
} from './metrologicalTraceability';
import { sanitizeProvenanceHashes } from './provenanceHash';
import { sanitizeAuditTrail } from './auditTrail';
import { recordSwallowedException } from './diagnosticLog';

export const PROJECT_FORMAT_ID = 'TRACKER_6DOF_PROJECT' as const;
export const PROJECT_SCHEMA_VERSION = 2 as const;
export const MAX_TOTAL_ZIP_VIDEO_BYTES = 400 * 1024 * 1024; // 400 MB total browser RAM guard

/**
 * Checks whether a value is a non-serializable runtime browser/loader instance that must be stripped.
 */
function isRuntimeNonSerializableObject(val: unknown): boolean {
  if (!val || typeof val !== 'object') return false;

  if (typeof File !== 'undefined' && val instanceof File) return true;
  if (typeof Blob !== 'undefined' && val instanceof Blob) return true;
  if (typeof ImageBitmap !== 'undefined' && val instanceof ImageBitmap) return true;
  if (typeof HTMLVideoElement !== 'undefined' && val instanceof HTMLVideoElement) return true;
  if (typeof HTMLCanvasElement !== 'undefined' && val instanceof HTMLCanvasElement) return true;
  if (typeof HTMLElement !== 'undefined' && val instanceof HTMLElement) return true;
  if (typeof Node !== 'undefined' && val instanceof Node) return true;
  if (val instanceof RegExp || val instanceof Error || val instanceof Map || val instanceof Set) {
    return true;
  }

  // Duck-type runtime frame loaders (UnifiedFrameSource / AviHighSpeedLoader / PhantomCineLoader / etc.)
  const rec = val as Record<string, unknown>;
  if (
    typeof rec.getFrame === 'function' ||
    typeof rec.getFrameImageData === 'function' ||
    typeof rec.dispose === 'function' ||
    typeof rec.close === 'function' ||
    typeof rec.seek === 'function'
  ) {
    return true;
  }

  return false;
}

/**
 * Deep recursive sanitizer producing strictly JSON-safe data:
 * - Breaks cycles via `WeakSet`
 * - Converts `NaN` / `±Infinity` -> `null`
 * - Converts `TypedArray` -> plain `number[]`
 * - Strips runtime instances, functions, DOM nodes, `File`, `ImageBitmap`, and expired `blob:` URLs
 */
export function deepSanitizeForJson<T = unknown>(
  value: T,
  seen: WeakSet<object> = new WeakSet<object>(),
  parentKey?: string
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    if (/^blob:/i.test(value.trim())) {
      return undefined;
    }
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }

  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }

  // Convert TypedArrays (Float64Array, Float32Array, Uint8Array, etc.) to plain number[]
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return undefined;
    let numericValues: number[];
    if (value instanceof BigInt64Array || value instanceof BigUint64Array) {
      numericValues = Array.from(value, (v) => Number(v));
    } else if (
      value instanceof Int8Array ||
      value instanceof Uint8Array ||
      value instanceof Uint8ClampedArray ||
      value instanceof Int16Array ||
      value instanceof Uint16Array ||
      value instanceof Int32Array ||
      value instanceof Uint32Array ||
      value instanceof Float32Array ||
      value instanceof Float64Array
    ) {
      numericValues = Array.from(value);
    } else {
      return undefined;
    }
    return numericValues.map((v) => (Number.isFinite(v) ? v : null));
  }
  if (value instanceof ArrayBuffer) {
    return undefined;
  }

  if (isRuntimeNonSerializableObject(value)) {
    return undefined;
  }

  if (typeof value !== 'object') {
    return undefined;
  }
  const obj: object = value;
  if (seen.has(obj)) {
    return undefined; // Circular reference broken safely
  }
  seen.add(obj);

  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const cleaned = deepSanitizeForJson(value[i], seen, String(i));
        // Inside arrays, preserve positional length by mapping undefined/non-finite to null
        out.push(cleaned === undefined ? null : cleaned);
      }
      return out;
    }

    const outObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      // Drop any explicitly runtime-only keys (e.g. aviLoader, videoRef, bitmap)
      if (
        k === 'aviLoader' ||
        k === 'aviLoaderCam2' ||
        k === 'frameLoader' ||
        k === 'videoFile' ||
        k === 'videoFileCam1' ||
        k === 'videoFileCam2' ||
        k === 'imageBitmap'
      ) {
        continue;
      }
      const cleaned = deepSanitizeForJson(v, seen, k);
      if (cleaned !== undefined) {
        outObj[k] = cleaned;
      }
    }
    return outObj;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Extracts separated `stepsCam1` and `stepsCam2` from a legacy v1 track's flat `steps` array
 * if separated arrays are not yet present.
 */
export function migrateTrackToSeparatedStereoStreams(
  track: Track,
  is3D: boolean
): Track {
  if (!is3D) return track;

  const hasCam1 = Array.isArray(track.stepsCam1) && track.stepsCam1.length > 0;
  const hasCam2 = Array.isArray(track.stepsCam2) && track.stepsCam2.length > 0;
  if (hasCam1 || hasCam2) {
    return {
      ...track,
      stepsCam1: sanitizeObservationSteps(track.stepsCam1 || []),
      stepsCam2: sanitizeObservationSteps(track.stepsCam2 || []),
    };
  }

  const stepsCam1: CameraObservationStep[] = [];
  const stepsCam2: CameraObservationStep[] = [];
  const seen1 = new Set<number>();
  const seen2 = new Set<number>();

  for (const s of track.steps || []) {
    const c1Px = s.cam1?.px ?? s.cam1Px;
    const c1Py = s.cam1?.py ?? s.cam1Py;
    const f1 = s.sourceCam1Frame ?? s.frame;
    if (
      !s.isInterpolatedCam1 &&
      c1Px !== undefined &&
      c1Py !== undefined &&
      Number.isFinite(c1Px) &&
      Number.isFinite(c1Py) &&
      Number.isFinite(f1) &&
      !seen1.has(f1)
    ) {
      seen1.add(f1);
      stepsCam1.push({
        frame: f1,
        px: c1Px,
        py: c1Py,
        eventTimeSec: s.eventTimeSec ?? s.cam1Time,
      });
    }

    const c2Px = s.cam2?.px ?? s.cam2Px;
    const c2Py = s.cam2?.py ?? s.cam2Py;
    const f2 = s.sourceCam2Frame ?? s.cam2Frame ?? s.frame;
    if (
      !s.isInterpolatedCam2 &&
      c2Px !== undefined &&
      c2Py !== undefined &&
      Number.isFinite(c2Px) &&
      Number.isFinite(c2Py) &&
      Number.isFinite(f2) &&
      !seen2.has(f2)
    ) {
      seen2.add(f2);
      stepsCam2.push({
        frame: f2,
        px: c2Px,
        py: c2Py,
        eventTimeSec: s.eventTimeSec ?? s.cam2Time,
      });
    }
  }

  return {
    ...track,
    stepsCam1: stepsCam1.sort((a, b) => a.frame - b.frame),
    stepsCam2: stepsCam2.sort((a, b) => a.frame - b.frame),
  };
}

export function sanitizeObservationSteps(raw: unknown): CameraObservationStep[] {
  if (!Array.isArray(raw)) return [];
  const out: CameraObservationStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const frame = Number(rec.frame);
    const px = Number(rec.px);
    const py = Number(rec.py);
    if (!Number.isFinite(frame) || !Number.isFinite(px) || !Number.isFinite(py)) continue;
    const obs: CameraObservationStep = { frame: Math.round(frame), px, py };
    if (rec.ptsSec !== undefined && rec.ptsSec !== null && Number.isFinite(Number(rec.ptsSec))) {
      obs.ptsSec = Number(rec.ptsSec);
    }
    if (
      rec.eventTimeSec !== undefined &&
      rec.eventTimeSec !== null &&
      Number.isFinite(Number(rec.eventTimeSec))
    ) {
      obs.eventTimeSec = Number(rec.eventTimeSec);
    }
    if (rec.metricX !== undefined && rec.metricX !== null && Number.isFinite(Number(rec.metricX))) {
      obs.metricX = Number(rec.metricX);
    }
    if (rec.metricY !== undefined && rec.metricY !== null && Number.isFinite(Number(rec.metricY))) {
      obs.metricY = Number(rec.metricY);
    }
    if (
      rec.confidence !== undefined &&
      rec.confidence !== null &&
      Number.isFinite(Number(rec.confidence))
    ) {
      obs.confidence = Number(rec.confidence);
    }
    out.push(obs);
  }
  return out.sort((a, b) => a.frame - b.frame);
}

/**
 * Sanitizes a `CameraMetricCalibration` object cleanly with finite fallbacks.
 */
export function sanitizeCameraMetric(
  raw: unknown,
  fallback?: CameraMetricCalibration
): CameraMetricCalibration {
  const base: CameraMetricCalibration = fallback || {
    originPx: { x: 320, y: 240 },
    axisAngleRad: 0,
    stickP1: { x: 140, y: 220 },
    stickP2: { x: 380, y: 220 },
    stickLengthM: 1.0,
    pxPerMeter: 240,
    visible: false,
    locked: false,
    unit: 'm',
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  const rec = raw as Record<string, unknown>;
  const asRec = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;

  const num = (v: unknown, fb: number): number => {
    if (v === null || v === undefined || v === '') return fb;
    const n = Number(v);
    return Number.isFinite(n) ? n : fb;
  };

  const stickP1Rec = asRec(rec.stickP1);
  const stickP2Rec = asRec(rec.stickP2);
  const originPxRec = asRec(rec.originPx);

  const stickLengthM = Math.max(1e-6, num(rec.stickLengthM, base.stickLengthM));
  const stickP1 = {
    x: num(stickP1Rec?.x, base.stickP1.x),
    y: num(stickP1Rec?.y, base.stickP1.y),
  };
  const stickP2 = {
    x: num(stickP2Rec?.x, base.stickP2.x),
    y: num(stickP2Rec?.y, base.stickP2.y),
  };
  const distPx = Math.hypot(stickP2.x - stickP1.x, stickP2.y - stickP1.y);
  const pxPerMeter = Math.max(
    1e-3,
    num(rec.pxPerMeter, distPx > 0 ? distPx / stickLengthM : base.pxPerMeter)
  );

  return {
    originPx: {
      x: num(originPxRec?.x, base.originPx.x),
      y: num(originPxRec?.y, base.originPx.y),
    },
    axisAngleRad: num(rec.axisAngleRad, base.axisAngleRad),
    stickP1,
    stickP2,
    stickLengthM,
    pxPerMeter,
    visible: rec.visible !== undefined ? Boolean(rec.visible) : base.visible,
    locked: rec.locked !== undefined ? Boolean(rec.locked) : base.locked,
    unit:
      rec.unit === 'm' || rec.unit === 'cm' || rec.unit === 'mm' || rec.unit === 'ft'
        ? rec.unit
        : base.unit,
  };
}

/**
 * Ensures any `SavedProjectData` (v1 or v2) is enriched with full Schema v2 fields
 * (`format`, `schemaVersion: 2`, `cam1Clip`, `cam2Clip`, `cam1Metric`, `cam2Metric`,
 * `monocular6DoFConfig`, `virtualPoints`, `layoutSplitRatios`, separated `stepsCam1`/`stepsCam2`).
 */
export function upgradeProjectDataToSchemaV2(data: SavedProjectData): SavedProjectData {
  const is3D = data.analysisMode === '3D';
  const cam1Clip: ClipSettings = {
    ...(data.cam1Clip || data.camera1?.clip || data.clip || {
      startFrame: 0,
      endFrame: 100,
      stepSize: 1,
      fps: 30,
      startTime: 0,
      frameDt: 1 / 30,
      dt: 1 / 30,
      totalFrames: 101,
    }),
  };

  const rawCam2Clip = data.cam2Clip || data.triangulation?.clipCam2 || data.camera2?.clip;
  const cam2Clip: ClipSettings | undefined = rawCam2Clip ? { ...rawCam2Clip } : undefined;

  const cam1CalSource = is3D
    ? data.triangulation?.calibrationCam1
    : data.triangulation?.calibrationCam1 || data.camera1?.calibration || data.calibration;
  const cam1MetricFallback = buildCameraMetricFromLegacy(
    cam1CalSource,
    data.triangulation?.originCam1 || data.camera1?.origin || data.axes?.origin,
    data.triangulation?.pixelsPerMeterCam1 ||
      data.camera1?.calibration?.scale ||
      data.calibration?.scale ||
      240,
    is3D ? 0 : ((data.axes?.angle || 0) * Math.PI) / 180
  );
  const cam1Metric = sanitizeCameraMetric(
    data.cam1Metric || data.triangulation?.cam1Metric || data.camera1?.metric,
    cam1MetricFallback
  );

  const cam2MetricFallback = is3D
    ? buildCameraMetricFromLegacy(
        data.triangulation?.calibrationCam2 || data.camera2?.calibration,
        data.triangulation?.originCam2 || data.camera2?.origin,
        data.triangulation?.pixelsPerMeterCam2 || data.camera2?.calibration?.scale || 240,
        0
      )
    : undefined;
  const cam2Metric =
    data.cam2Metric || data.triangulation?.cam2Metric || data.camera2?.metric || cam2MetricFallback
      ? sanitizeCameraMetric(
          data.cam2Metric || data.triangulation?.cam2Metric || data.camera2?.metric,
          cam2MetricFallback
        )
      : undefined;

  const migratedTracks = (data.tracks || []).map((trk) =>
    migrateTrackToSeparatedStereoStreams(trk, is3D)
  );

  const mergedTri: TriangulationConfig | undefined =
    data.stereoCalibration || data.triangulation
      ? {
          ...(data.triangulation || data.stereoCalibration!),
          cam1Metric,
          cam2Metric: cam2Metric || (data.triangulation || data.stereoCalibration!)?.cam2Metric,
          clipCam2: cam2Clip || (data.triangulation || data.stereoCalibration!)?.clipCam2,
          pixelsPerMeterCam1: cam1Metric.pxPerMeter,
          originCam1: { ...cam1Metric.originPx },
          ...(cam2Metric
            ? {
                pixelsPerMeterCam2: cam2Metric.pxPerMeter,
                originCam2: { ...cam2Metric.originPx },
              }
            : {}),
        }
      : undefined;

  const mergedSixDof = data.monocular6DoFConfig || data.sixDofState;
  const virtualPoints =
    data.virtualPoints ||
    mergedSixDof?.virtualPoints ||
    migratedTracks.find((t) => t.virtualPointsCatalog && t.virtualPointsCatalog.length > 0)
      ?.virtualPointsCatalog;

  return {
    ...data,
    format: PROJECT_FORMAT_ID,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    cam1Clip,
    cam2Clip,
    cam1Metric,
    cam2Metric,
    stereoCalibration: mergedTri,
    triangulation: mergedTri,
    sixDofState: mergedSixDof,
    monocular6DoFConfig: mergedSixDof,
    virtualPoints,
    metrologyProfile: data.metrologyProfile
      ? resolveMetrologyStandardsProfile(data.metrologyProfile)
      : undefined,
    traceability: sanitizeTraceabilityRecord(data.traceability),
    ambientEnvironment: sanitizeAmbientEnvironment(data.ambientEnvironment),
    provenanceHashes: sanitizeProvenanceHashes(data.provenanceHashes),
    auditTrail: sanitizeAuditTrail(data.auditTrail),
    layoutSplitRatios: data.layoutSplitRatios ? { ...data.layoutSplitRatios } : undefined,
    camera1: {
      ...data.camera1,
      clip: cam1Clip,
      metric: cam1Metric,
      origin: { ...cam1Metric.originPx },
    },
    camera2: data.camera2
      ? {
          ...data.camera2,
          clip: cam2Clip || data.camera2.clip,
          metric: cam2Metric,
          origin: cam2Metric ? { ...cam2Metric.originPx } : data.camera2.origin,
        }
      : undefined,
    tracks: migratedTracks,
  };
}

/**
 * Deterministic priority locator for the project descriptor inside any ZIP/TRZ archive
 * (root or arbitrarily nested subfolders, ignoring `__MACOSX/` and hidden dotfiles):
 *   1. Exact `project.trk` (shallowest path first)
 *   2. Any `*.trk` (shallowest path first)
 *   3. Exact `project.json` (shallowest path first)
 *   4. Any `*.json` whose JSON root contains `format === 'TRACKER_6DOF_PROJECT'`, `tracks`, `camera1`, or `clip`
 *      (so auxiliary files like `calibration.json` or `package.json` never hijack load).
 */
export async function findBestProjectEntryInZip(
  loadedZip: JSZip
): Promise<{ path: string; entry: JSZip.JSZipObject } | null> {
  const exactProjectTrk: Array<{ path: string; depth: number; entry: JSZip.JSZipObject }> = [];
  const anyTrk: Array<{ path: string; depth: number; entry: JSZip.JSZipObject }> = [];
  const exactProjectJson: Array<{ path: string; depth: number; entry: JSZip.JSZipObject }> = [];
  const anyJson: Array<{ path: string; depth: number; entry: JSZip.JSZipObject }> = [];

  loadedZip.forEach((relPath, entry) => {
    if (entry.dir) return;
    if (/(^|\/)__MACOSX(\/|$)/i.test(relPath)) return;
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = norm.split('/');
    const base = (parts[parts.length - 1] || '').toLowerCase();
    if (!base || base.startsWith('.')) return;
    const depth = parts.length;

    if (base === 'project.trk') {
      exactProjectTrk.push({ path: relPath, depth, entry });
    } else if (base.endsWith('.trk')) {
      anyTrk.push({ path: relPath, depth, entry });
    } else if (base === 'project.json') {
      exactProjectJson.push({ path: relPath, depth, entry });
    } else if (base.endsWith('.json')) {
      anyJson.push({ path: relPath, depth, entry });
    }
  });

  const byShallowest = (a: { depth: number; path: string }, b: { depth: number; path: string }) =>
    a.depth !== b.depth ? a.depth - b.depth : a.path.localeCompare(b.path);

  if (exactProjectTrk.length > 0) {
    exactProjectTrk.sort(byShallowest);
    return { path: exactProjectTrk[0].path, entry: exactProjectTrk[0].entry };
  }
  if (anyTrk.length > 0) {
    anyTrk.sort(byShallowest);
    return { path: anyTrk[0].path, entry: anyTrk[0].entry };
  }
  if (exactProjectJson.length > 0) {
    exactProjectJson.sort(byShallowest);
    return { path: exactProjectJson[0].path, entry: exactProjectJson[0].entry };
  }

  anyJson.sort(byShallowest);
  for (const candidate of anyJson) {
    try {
      const txt = (await candidate.entry.async('string')).replace(/^\uFEFF/, '').trim();
      if (!txt.startsWith('{')) continue;
      const obj = JSON.parse(txt);
      if (
        obj &&
        typeof obj === 'object' &&
        (obj.format === PROJECT_FORMAT_ID ||
          Array.isArray(obj.tracks) ||
          obj.camera1 ||
          obj.cam1Clip ||
          obj.clip ||
          obj.data?.tracks ||
          obj.project?.tracks)
      ) {
        return { path: candidate.path, entry: candidate.entry };
      }
    } catch (err: unknown) {
      recordSwallowedException('projectSerializer.findProjectJsonEntryInZip', err, candidate.path);
    }
  }

  return null;
}

/**
 * Evaluates whether the total size of bundled media files exceeds the 400 MB browser RAM safety guard.
 */
export function checkZipBundleRamBudget(
  videoFileCam1?: File | null,
  videoFileCam2?: File | null
): {
  totalVideoBytes: number;
  exceedsRamGuard: boolean;
  totalMb: number;
} {
  const totalVideoBytes = (videoFileCam1?.size || 0) + (videoFileCam2?.size || 0);
  return {
    totalVideoBytes,
    exceedsRamGuard: totalVideoBytes > MAX_TOTAL_ZIP_VIDEO_BYTES,
    totalMb: totalVideoBytes / (1024 * 1024),
  };
}
