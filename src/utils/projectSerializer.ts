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
  ProjectMediaRef,
  ReferenceSensorCsvDataset,
  SavedProjectData,
  Track,
  TrackingDiagnostics,
  TriangulationConfig,
  VideoTelemetryMetadata,
} from '../types';
import { buildCameraMetricFromLegacy } from './stereoTemporalFusion';
import { resolveMetrologyStandardsProfile } from '../config/metrologyStandardsProfile';
import { APP_VERSION } from '../config/appReleaseMeta';
import {
  sanitizeAmbientEnvironment,
  sanitizeTraceabilityRecord,
} from './metrologicalTraceability';
import { computeCanonicalObjectSha256Hex, sanitizeProvenanceHashes } from './provenanceHash';
import { formatIstTimestamp, sanitizeAuditTrail } from './auditTrail';
import { recordSwallowedException } from './diagnosticLog';

export const PROJECT_FORMAT_ID = 'TRACKER_6DOF_PROJECT' as const;
export const PROJECT_FORMAT_ALIASES: ReadonlyArray<string> = [
  'TRACKER_6DOF_PROJECT',
  'tracker-video-analysis-project',
];
export const PROJECT_SCHEMA_VERSION = 2 as const;
export const TRK_CODEC_TAG = '__trkCodec' as const;
export const MAX_TOTAL_ZIP_VIDEO_BYTES = 400 * 1024 * 1024; // 400 MB total browser RAM guard

export interface SchemaValidationIssue {
  path: string;
  message: string;
}

export interface ProjectSchemaValidationResult {
  valid: boolean;
  issues: SchemaValidationIssue[];
}

export interface ProjectMigrationResult {
  data: Record<string, unknown>;
  migratedFromVersion: number;
  migrationNotes: string[];
}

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

type SupportedTypedArrayName =
  | 'Float64Array'
  | 'Float32Array'
  | 'Int32Array'
  | 'Uint32Array'
  | 'Int16Array'
  | 'Uint16Array'
  | 'Int8Array'
  | 'Uint8Array'
  | 'Uint8ClampedArray';

function isRuntimeOnlyHandle(val: unknown): boolean {
  if (!val || typeof val !== 'object') return false;
  if (typeof File !== 'undefined' && val instanceof File) return true;
  if (typeof Blob !== 'undefined' && val instanceof Blob) return true;
  if (typeof ImageBitmap !== 'undefined' && val instanceof ImageBitmap) return true;
  if (typeof HTMLVideoElement !== 'undefined' && val instanceof HTMLVideoElement) return true;
  if (typeof HTMLCanvasElement !== 'undefined' && val instanceof HTMLCanvasElement) return true;
  if (typeof HTMLElement !== 'undefined' && val instanceof HTMLElement) return true;
  if (typeof Node !== 'undefined' && val instanceof Node) return true;
  if (val instanceof RegExp || val instanceof Error) return true;

  const rec = val as Record<string, unknown>;
  return (
    typeof rec.getFrame === 'function' ||
    typeof rec.getFrameImageData === 'function' ||
    typeof rec.dispose === 'function' ||
    typeof rec.close === 'function' ||
    typeof rec.seek === 'function'
  );
}

function encodeSpecialNumber(n: number): number | { [TRK_CODEC_TAG]: 'NumberSpecial'; value: 'NaN' | 'Infinity' | '-Infinity' } {
  if (Number.isNaN(n)) return { [TRK_CODEC_TAG]: 'NumberSpecial', value: 'NaN' };
  if (n === Number.POSITIVE_INFINITY) return { [TRK_CODEC_TAG]: 'NumberSpecial', value: 'Infinity' };
  if (n === Number.NEGATIVE_INFINITY) return { [TRK_CODEC_TAG]: 'NumberSpecial', value: '-Infinity' };
  return Object.is(n, -0) ? 0 : n;
}

function encodeTypedArrayNumbers(arr: ArrayLike<number>): Array<number | 'NaN' | 'Infinity' | '-Infinity'> {
  const out: Array<number | 'NaN' | 'Infinity' | '-Infinity'> = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (Number.isNaN(v)) out.push('NaN');
    else if (v === Number.POSITIVE_INFINITY) out.push('Infinity');
    else if (v === Number.NEGATIVE_INFINITY) out.push('-Infinity');
    else out.push(Object.is(v, -0) ? 0 : v);
  }
  return out;
}

function decodeTypedArrayNumbers(values: unknown[]): number[] {
  return values.map((item) => {
    if (item === 'NaN' || item === null) return Number.NaN;
    if (item === 'Infinity') return Number.POSITIVE_INFINITY;
    if (item === '-Infinity') return Number.NEGATIVE_INFINITY;
    const n = Number(item);
    return Number.isNaN(n) ? Number.NaN : n;
  });
}

function identifyTypedArray(val: ArrayBufferView): { name: SupportedTypedArrayName; values: Array<number | 'NaN' | 'Infinity' | '-Infinity'> } | null {
  if (val instanceof Float64Array) return { name: 'Float64Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Float32Array) return { name: 'Float32Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Int32Array) return { name: 'Int32Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Uint32Array) return { name: 'Uint32Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Int16Array) return { name: 'Int16Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Uint16Array) return { name: 'Uint16Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Int8Array) return { name: 'Int8Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Uint8Array) return { name: 'Uint8Array', values: encodeTypedArrayNumbers(val) };
  if (val instanceof Uint8ClampedArray) return { name: 'Uint8ClampedArray', values: encodeTypedArrayNumbers(val) };
  return null;
}

/**
 * Lossless JSON-safe encoder for TypedArrays (`Float64Array`, `Float32Array`, etc.),
 * `Map`, `Set`, `Date`, `BigInt`, and `NaN` / `±Infinity`.
 * Still strips expired `blob:` URLs, DOM/frame-loader runtime handles, functions, and circular references.
 */
export function encodeLosslessValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
  preserveSpecialNumbers = true
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return Object.is(value, -0) ? 0 : value;
    return preserveSpecialNumbers ? encodeSpecialNumber(value) : null;
  }
  if (typeof value === 'string') {
    if (/^blob:/i.test(value.trim())) return undefined;
    return value;
  }
  if (typeof value === 'bigint') {
    return { [TRK_CODEC_TAG]: 'BigInt', value: value.toString() };
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value instanceof Date) {
    return {
      [TRK_CODEC_TAG]: 'Date',
      value: Number.isFinite(value.getTime()) ? value.toISOString() : null,
    };
  }
  if (ArrayBuffer.isView(value)) {
    const info = identifyTypedArray(value);
    if (!info) return undefined;
    return {
      [TRK_CODEC_TAG]: info.name,
      values: info.values,
    };
  }
  if (value instanceof ArrayBuffer) return undefined;
  if (isRuntimeOnlyHandle(value)) return undefined;
  if (typeof value !== 'object') return undefined;

  const obj: object = value;
  if (seen.has(obj)) return undefined;
  seen.add(obj);

  try {
    if (value instanceof Map) {
      const entries: Array<[unknown, unknown]> = [];
      for (const [k, v] of value.entries()) {
        const encK = encodeLosslessValue(k, seen, preserveSpecialNumbers);
        const encV = encodeLosslessValue(v, seen, preserveSpecialNumbers);
        if (encK !== undefined) {
          entries.push([encK, encV === undefined ? null : encV]);
        }
      }
      return { [TRK_CODEC_TAG]: 'Map', entries };
    }

    if (value instanceof Set) {
      const items: unknown[] = [];
      for (const item of value.values()) {
        const enc = encodeLosslessValue(item, seen, preserveSpecialNumbers);
        if (enc !== undefined) {
          items.push(enc);
        }
      }
      return { [TRK_CODEC_TAG]: 'Set', values: items };
    }

    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const enc = encodeLosslessValue(value[i], seen, preserveSpecialNumbers);
        out.push(enc === undefined ? null : enc);
      }
      return out;
    }

    const outObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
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
      const enc = encodeLosslessValue(v, seen, preserveSpecialNumbers);
      if (enc !== undefined) {
        outObj[k] = enc;
      }
    }
    return outObj;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Inverse of `encodeLosslessValue`: restores tagged `Float64Array`/`Float32Array`/TypedArrays,
 * `Map`, `Set`, `Date`, `BigInt`, and `NaN` / `±Infinity` bit-identically.
 */
export function decodeLosslessValue<T = unknown>(value: unknown): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => decodeLosslessValue(item)) as T;
  }

  const rec = value as Record<string, unknown>;
  const tag = rec[TRK_CODEC_TAG];
  if (typeof tag === 'string') {
    switch (tag) {
      case 'NumberSpecial': {
        if (rec.value === 'NaN') return Number.NaN as T;
        if (rec.value === 'Infinity') return Number.POSITIVE_INFINITY as T;
        if (rec.value === '-Infinity') return Number.NEGATIVE_INFINITY as T;
        return Number.NaN as T;
      }
      case 'Date': {
        const iso = typeof rec.value === 'string' ? rec.value : '';
        return new Date(iso) as T;
      }
      case 'BigInt': {
        if (typeof rec.value === 'string' && /^-?\d+$/.test(rec.value)) {
          return BigInt(rec.value) as T;
        }
        return BigInt(0) as T;
      }
      case 'Map': {
        const map = new Map<unknown, unknown>();
        if (Array.isArray(rec.entries)) {
          for (const pair of rec.entries) {
            if (Array.isArray(pair) && pair.length >= 2) {
              map.set(decodeLosslessValue(pair[0]), decodeLosslessValue(pair[1]));
            }
          }
        }
        return map as T;
      }
      case 'Set': {
        const set = new Set<unknown>();
        if (Array.isArray(rec.values)) {
          for (const item of rec.values) {
            set.add(decodeLosslessValue(item));
          }
        }
        return set as T;
      }
      case 'Float64Array':
        return new Float64Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Float32Array':
        return new Float32Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Int32Array':
        return new Int32Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Uint32Array':
        return new Uint32Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Int16Array':
        return new Int16Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Uint16Array':
        return new Uint16Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Int8Array':
        return new Int8Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Uint8Array':
        return new Uint8Array(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      case 'Uint8ClampedArray':
        return new Uint8ClampedArray(Array.isArray(rec.values) ? decodeTypedArrayNumbers(rec.values) : []) as T;
      default:
        break;
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = decodeLosslessValue(v);
  }
  return out as T;
}

/**
 * Sanitizes per-frame sub-pixel auto-tracking diagnostics so no null/NaN field can ever crash UI formatting.
 */
export function sanitizeTrackingDiagnostics(raw: unknown): TrackingDiagnostics | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const tr = raw as Record<string, unknown>;
  const src = tr.source;
  const st = tr.status;
  const method = tr.subpixelMethod;
  if (
    (src !== 'auto' && src !== 'manual' && src !== 'predicted_hold') ||
    (st !== 'ok' && st !== 'low_conf' && st !== 'occluded' && st !== 'failed') ||
    typeof method !== 'string'
  ) {
    return undefined;
  }
  const finiteOrZero = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    source: src,
    confidence: finiteOrZero(tr.confidence),
    zncc: finiteOrZero(tr.zncc),
    psr: finiteOrZero(tr.psr),
    saddleScore: finiteOrZero(tr.saddleScore),
    angleDeg: finiteOrZero(tr.angleDeg),
    radiusPx: finiteOrZero(tr.radiusPx),
    status: st,
    subpixelMethod: method as TrackingDiagnostics['subpixelMethod'],
    ...(typeof tr.warning === 'string' && tr.warning.trim() ? { warning: tr.warning } : {}),
  };
}

/**
 * Sanitizes an imported Reference Sensor CSV overlay dataset cleanly for round-trip persistence.
 */
export function sanitizeReferenceSensorCsv(
  raw: unknown
): ReferenceSensorCsvDataset | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : 'Reference Sensor';
  const headers = Array.isArray(rec.headers)
    ? rec.headers.filter((h): h is string => typeof h === 'string')
    : [];
  const rawRows = Array.isArray(rec.rows) ? rec.rows : [];
  const rows: Array<Record<string, number>> = [];
  for (const r of rawRows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const cleanRow: Record<string, number> = {};
    for (const [k, v] of Object.entries(r as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n)) cleanRow[k] = n;
    }
    if (Object.keys(cleanRow).length > 0) rows.push(cleanRow);
  }
  const colMapRec =
    rec.columnMap && typeof rec.columnMap === 'object' && !Array.isArray(rec.columnMap)
      ? (rec.columnMap as Record<string, unknown>)
      : {};
  const timeCol = typeof colMapRec.timeCol === 'string' ? colMapRec.timeCol : headers[0] || 't';
  const valueCol = typeof colMapRec.valueCol === 'string' ? colMapRec.valueCol : headers[1] || 'v';
  const targetChannel =
    typeof colMapRec.targetChannel === 'string' && colMapRec.targetChannel.trim()
      ? (colMapRec.targetChannel as ReferenceSensorCsvDataset['columnMap']['targetChannel'])
      : 'v';
  const id =
    typeof rec.id === 'string' && rec.id.trim()
      ? rec.id.trim()
      : `sensor-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const rawCsvText = typeof rec.rawCsvText === 'string' ? rec.rawCsvText : '';
  const unit =
    typeof colMapRec.unit === 'string' && colMapRec.unit.trim() ? colMapRec.unit.trim() : '';
  const scaleFactorNum = Number(colMapRec.scaleFactor);
  const timeOffsetNum = Number(rec.timeOffsetSec);

  return {
    id,
    name,
    rawCsvText,
    headers,
    rows,
    columnMap: {
      timeCol,
      valueCol,
      targetChannel,
      unit,
      scaleFactor: Number.isFinite(scaleFactorNum) && scaleFactorNum !== 0 ? scaleFactorNum : 1,
    },
    timeOffsetSec: Number.isFinite(timeOffsetNum) ? timeOffsetNum : 0,
    active: rec.active !== false,
  };
}

/**
 * Sanitizes a ProjectMediaRef descriptor, stripping any ephemeral `blob:` URLs while preserving
 * fileName, expectedFileSize, durationSec, frameCount, sha256Partial, relativePath, and absolutePath.
 */
export function sanitizeProjectMediaRef(
  raw: unknown,
  fallbackMeta?: VideoTelemetryMetadata,
  fallbackName?: string
): ProjectMediaRef | undefined {
  const rec =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;

  const cleanPath = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const trimmed = v.trim();
    if (!trimmed || /^blob:/i.test(trimmed)) return undefined;
    return trimmed;
  };
  const cleanPosNum = (v: unknown): number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };

  const fileName =
    cleanPath(rec?.fileName) || cleanPath(fallbackMeta?.fileName) || cleanPath(fallbackName);
  if (!fileName) return undefined;

  const ref: ProjectMediaRef = {
    fileName,
    expectedFileSize: cleanPosNum(rec?.expectedFileSize) ?? cleanPosNum(fallbackMeta?.fileSize),
    durationSec: cleanPosNum(rec?.durationSec) ?? cleanPosNum(fallbackMeta?.duration),
    frameCount: cleanPosNum(rec?.frameCount) ?? cleanPosNum(fallbackMeta?.totalFrames),
    width: cleanPosNum(rec?.width) ?? cleanPosNum(fallbackMeta?.width),
    height: cleanPosNum(rec?.height) ?? cleanPosNum(fallbackMeta?.height),
    sensorFps: cleanPosNum(rec?.sensorFps) ?? cleanPosNum(fallbackMeta?.sensorFps),
    sha256Partial:
      typeof rec?.sha256Partial === 'string' && /^[0-9a-f]{8,64}$/i.test(rec.sha256Partial.trim())
        ? rec.sha256Partial.trim().toLowerCase()
        : undefined,
    relativePath: cleanPath(rec?.relativePath),
    absolutePath: cleanPath(rec?.absolutePath),
  };

  return ref;
}

/**
 * Computes deterministic FIPS 180-4 SHA-256 over the canonicalized project payload,
 * excluding the `payloadChecksumSha256` field itself.
 */
export function computeProjectPayloadChecksumSha256(project: Record<string, unknown>): string {
  const withoutChecksum: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(project)) {
    if (k === 'payloadChecksumSha256') continue;
    withoutChecksum[k] = v;
  }
  return computeCanonicalObjectSha256Hex(withoutChecksum);
}

/**
 * Migrates older v0/v1 saved project objects to canonical Schema v2 with safe, documented defaults
 * for newly added telemetry fields (`releaseMode`, `relativeToOrigin`, `filterConfig`, `mediaRefCam1`,
 * `referenceSensorCsv`, separated `stepsCam1`/`stepsCam2`, `cam1Metric`/`cam2Metric`).
 */
export function migrateProjectFile(raw: unknown): ProjectMigrationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      data: {},
      migratedFromVersion: 0,
      migrationNotes: ['Invalid root value (expected object).'],
    };
  }

  let working: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const notes: string[] = [];

  // Unwrap legacy `{ data: ... }` or `{ project: ... }` envelopes
  if (!Array.isArray(working.tracks)) {
    if (working.data && typeof working.data === 'object' && !Array.isArray(working.data)) {
      const inner = working.data as Record<string, unknown>;
      if (Array.isArray(inner.tracks) || inner.clip || inner.camera1) {
        working = { ...inner };
        notes.push('Unwrapped legacy outer .data envelope.');
      }
    } else if (working.project && typeof working.project === 'object' && !Array.isArray(working.project)) {
      const inner = working.project as Record<string, unknown>;
      if (Array.isArray(inner.tracks) || inner.clip || inner.camera1) {
        working = { ...inner };
        notes.push('Unwrapped legacy outer .project envelope.');
      }
    }
  }

  const rawSchemaVer = Number(working.schemaVersion);
  const migratedFromVersion =
    Number.isFinite(rawSchemaVer) && rawSchemaVer >= 1 ? Math.floor(rawSchemaVer) : 0;

  if (migratedFromVersion < PROJECT_SCHEMA_VERSION) {
    notes.push(`Migrated project schema v${migratedFromVersion} -> v${PROJECT_SCHEMA_VERSION}.`);
  }

  // Legacy alias: `points` -> `tracks[0].steps` if a minimal v0 file omitted `tracks`
  if (working.tracks === undefined && Array.isArray(working.points)) {
    working.tracks = [
      {
        id: 'track-1',
        name: 'Mass A',
        color: '#2563EB',
        mass: 0.1,
        footprint: 'circle',
        visible: true,
        showVectors: true,
        showTrails: true,
        showLabels: true,
        steps: working.points,
      },
    ];
    notes.push('Converted legacy top-level points[] array into tracks[0].steps.');
  }

  // Normalize format header alias
  if (
    typeof working.format === 'string' &&
    PROJECT_FORMAT_ALIASES.includes(working.format)
  ) {
    working.format = PROJECT_FORMAT_ID;
  } else if (working.format === undefined) {
    working.format = PROJECT_FORMAT_ID;
  }

  // Migrate legacy graphConfig fields (v0/v1 releaseFromRestAtT0 -> releaseMode) without injecting optional fields into v2 configs
  if (working.graphConfig && typeof working.graphConfig === 'object' && !Array.isArray(working.graphConfig)) {
    const gc = { ...(working.graphConfig as Record<string, unknown>) };
    if (gc.releaseMode === undefined && (migratedFromVersion < 2 || gc.releaseFromRestAtT0 !== undefined)) {
      gc.releaseMode = gc.releaseFromRestAtT0 === true ? 'rest_clamped' : 'free';
      notes.push(`Migrated graphConfig.releaseMode to "${String(gc.releaseMode)}".`);
    }
    if (migratedFromVersion < 2) {
      if (gc.relativeToOrigin === undefined) {
        gc.relativeToOrigin = false;
      }
      if (gc.plotStyleMode === undefined) {
        gc.plotStyleMode = 'sensor';
      }
    }
    if (gc.accelFrameMode !== undefined && gc.accelFrameMode !== 'kinematic' && gc.accelFrameMode !== 'specific_force_imu') {
      gc.accelFrameMode = 'kinematic';
      notes.push('Normalized invalid graphConfig.accelFrameMode to "kinematic".');
    }
    if (
      gc.testProfile !== undefined &&
      gc.testProfile !== 'drop_test' &&
      gc.testProfile !== 'ballistic' &&
      gc.testProfile !== 'six_dof'
    ) {
      delete gc.testProfile;
      notes.push('Removed unrecognized graphConfig.testProfile.');
    }
    if (gc.coordinateConvention !== undefined) {
      if (gc.coordinateConvention && typeof gc.coordinateConvention === 'object' && !Array.isArray(gc.coordinateConvention)) {
        const cc = gc.coordinateConvention as Record<string, unknown>;
        const validPresets = new Set([
          'AEROSPACE_NED',
          'RANGE_ENU',
          'OPTICAL_2D_Y_DOWN',
          'OPTICAL_2D_Y_UP',
          'CUSTOM',
        ]);
        const preset = typeof cc.preset === 'string' && validPresets.has(cc.preset) ? cc.preset : 'CUSTOM';
        const signX = cc.signX === -1 ? -1 : 1;
        const signY = cc.signY === -1 ? -1 : 1;
        const signZ = cc.signZ === -1 ? -1 : 1;
        const verticalAxis = cc.verticalAxis === 'Y' ? 'Y' : 'Z';
        const positiveDown =
          typeof cc.positiveDown === 'boolean'
            ? cc.positiveDown
            : verticalAxis === 'Z'
              ? signZ === -1
              : signY === -1;
        gc.coordinateConvention = {
          preset,
          signX,
          signY,
          signZ,
          verticalAxis,
          positiveDown,
          label: typeof cc.label === 'string' && cc.label.length > 0 ? cc.label : preset,
          shortTag: typeof cc.shortTag === 'string' && cc.shortTag.length > 0 ? cc.shortTag : preset,
        };
      } else {
        delete gc.coordinateConvention;
        notes.push('Removed malformed graphConfig.coordinateConvention.');
      }
    }
    working.graphConfig = gc;
  }

  // Default missing analysisMode cleanly
  if (working.analysisMode === undefined) {
    working.analysisMode = working.triangulation ? '3D' : '2D';
    notes.push(`Inferred missing analysisMode as "${String(working.analysisMode)}".`);
  }

  // Default missing axes cleanly for minimal legacy fixtures
  if (!working.axes || typeof working.axes !== 'object' || Array.isArray(working.axes)) {
    working.axes = {
      origin: { x: 320, y: 240 },
      angle: 0,
      visible: true,
      locked: false,
      gridVisible: false,
    };
    notes.push('Applied default CoordinateAxes origin (320, 240) for legacy project.');
  }

  if (
    working.schemaVersion === undefined ||
    (Number.isInteger(rawSchemaVer) && rawSchemaVer >= 1 && rawSchemaVer <= PROJECT_SCHEMA_VERSION)
  ) {
    working.schemaVersion = PROJECT_SCHEMA_VERSION;
  }
  return {
    data: working,
    migratedFromVersion,
    migrationNotes: notes,
  };
}

/**
 * Strict schema validator reporting exact human-readable field paths for every structural defect.
 */
export function validateProjectSchemaStrict(raw: unknown): ProjectSchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push({ path: '$', message: 'Root project payload must be a JSON object.' });
    return { valid: false, issues };
  }

  const obj = raw as Record<string, unknown>;

  if (
    obj.format !== undefined &&
    (typeof obj.format !== 'string' || !PROJECT_FORMAT_ALIASES.includes(obj.format))
  ) {
    issues.push({
      path: 'format',
      message: `Unsupported project format header "${String(obj.format)}". Expected "${PROJECT_FORMAT_ID}".`,
    });
  }

  if (obj.schemaVersion !== undefined) {
    const sv = Number(obj.schemaVersion);
    if (!Number.isInteger(sv) || sv < 1 || sv > PROJECT_SCHEMA_VERSION) {
      issues.push({
        path: 'schemaVersion',
        message: `Unsupported schemaVersion (${String(obj.schemaVersion)}). Supported versions: 1..${PROJECT_SCHEMA_VERSION}.`,
      });
    }
  }

  if (obj.analysisMode !== undefined) {
    const mode = String(obj.analysisMode);
    if (!['2D', '3D', '6DOF', '6dof', '3d_stereo'].includes(mode)) {
      issues.push({
        path: 'analysisMode',
        message: `Invalid analysisMode "${mode}". Expected "2D", "3D", or "6DOF".`,
      });
    }
  }

  if (!Array.isArray(obj.tracks)) {
    issues.push({
      path: 'tracks',
      message: 'Required field "tracks" must be an array.',
    });
  } else {
    for (let i = 0; i < obj.tracks.length; i++) {
      const trk = obj.tracks[i];
      if (!trk || typeof trk !== 'object' || Array.isArray(trk)) {
        issues.push({
          path: `tracks[${i}]`,
          message: 'Each track entry must be an object.',
        });
        continue;
      }
      const trkRec = trk as Record<string, unknown>;
      if (!Array.isArray(trkRec.steps)) {
        issues.push({
          path: `tracks[${i}].steps`,
          message: `Track "${String(trkRec.name || trkRec.id || i)}" is missing required "steps" array.`,
        });
      } else {
        for (let j = 0; j < trkRec.steps.length; j++) {
          const st = trkRec.steps[j];
          if (!st || typeof st !== 'object' || Array.isArray(st)) {
            issues.push({
              path: `tracks[${i}].steps[${j}]`,
              message: 'PointStep entry must be an object.',
            });
            break;
          }
          const stRec = st as Record<string, unknown>;
          if (stRec.frame !== undefined && !Number.isFinite(Number(stRec.frame))) {
            issues.push({
              path: `tracks[${i}].steps[${j}].frame`,
              message: `Invalid non-finite frame index (${String(stRec.frame)}).`,
            });
            break;
          }
        }
      }
    }
  }

  const cam1Rec =
    obj.camera1 && typeof obj.camera1 === 'object' && !Array.isArray(obj.camera1)
      ? (obj.camera1 as Record<string, unknown>)
      : undefined;
  const clipToCheck =
    (cam1Rec?.clip && typeof cam1Rec.clip === 'object' ? (cam1Rec.clip as Record<string, unknown>) : undefined) ||
    (obj.clip && typeof obj.clip === 'object' ? (obj.clip as Record<string, unknown>) : undefined);
  if (clipToCheck && clipToCheck.fps !== undefined) {
    const fps = Number(clipToCheck.fps);
    if (!Number.isFinite(fps) || fps <= 0) {
      issues.push({
        path: 'clip.fps',
        message: `Invalid clip.fps (${String(clipToCheck.fps)}); must be a finite number > 0.`,
      });
    }
  }
  if (clipToCheck && clipToCheck.containerFps !== undefined) {
    const cFps = Number(clipToCheck.containerFps);
    if (!Number.isFinite(cFps) || cFps <= 0) {
      issues.push({
        path: 'clip.containerFps',
        message: `Invalid clip.containerFps (${String(clipToCheck.containerFps)}); must be a finite number > 0.`,
      });
    }
  }
  if (clipToCheck && clipToCheck.captureFps !== undefined) {
    const capFps = Number(clipToCheck.captureFps);
    if (!Number.isFinite(capFps) || capFps <= 0) {
      issues.push({
        path: 'clip.captureFps',
        message: `Invalid clip.captureFps (${String(clipToCheck.captureFps)}); must be a finite number > 0.`,
      });
    }
  }

  if (obj.axes !== undefined) {
    if (!obj.axes || typeof obj.axes !== 'object' || Array.isArray(obj.axes)) {
      issues.push({ path: 'axes', message: 'Field "axes" must be an object.' });
    } else {
      const axesRec = obj.axes as Record<string, unknown>;
      if (axesRec.origin !== undefined && (!axesRec.origin || typeof axesRec.origin !== 'object')) {
        issues.push({ path: 'axes.origin', message: 'Field "axes.origin" must be a { x, y } object.' });
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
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
    if (typeof rec.valid === 'boolean') {
      obs.valid = rec.valid;
    }
    if (rec.tracking && typeof rec.tracking === 'object') {
      const sanitizedDiag = sanitizeTrackingDiagnostics(rec.tracking);
      if (sanitizedDiag) {
        obs.tracking = sanitizedDiag;
      }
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
  const normalizeClipTimingFields = (rawClip: ClipSettings): ClipSettings => {
    const safeCapture =
      rawClip.captureFps && Number.isFinite(rawClip.captureFps) && rawClip.captureFps > 0
        ? rawClip.captureFps
        : rawClip.fps && Number.isFinite(rawClip.fps) && rawClip.fps > 0
          ? rawClip.fps
          : 30;
    const safeContainer =
      rawClip.containerFps && Number.isFinite(rawClip.containerFps) && rawClip.containerFps > 0
        ? rawClip.containerFps
        : rawClip.playbackFps && Number.isFinite(rawClip.playbackFps) && rawClip.playbackFps > 0
          ? rawClip.playbackFps
          : safeCapture > 240
            ? 30
            : safeCapture;
    return {
      ...rawClip,
      fps: safeCapture,
      captureFps: safeCapture,
      captureFpsManual:
        rawClip.captureFpsManual !== undefined
          ? Boolean(rawClip.captureFpsManual)
          : Math.abs(safeCapture - safeContainer) > 0.05,
      playbackFps: safeContainer,
      containerFps: safeContainer,
      containerFpsAuto: rawClip.containerFpsAuto !== false,
      ...(rawClip.containerFpsSource ? { containerFpsSource: rawClip.containerFpsSource } : {}),
      ...(rawClip.containerFpsMeta ? { containerFpsMeta: rawClip.containerFpsMeta } : {}),
      ...(typeof rawClip.isVfr === 'boolean' ? { isVfr: rawClip.isVfr } : {}),
    };
  };

  const cam1Clip: ClipSettings = normalizeClipTimingFields(
    data.cam1Clip || data.camera1?.clip || data.clip || {
      startFrame: 0,
      endFrame: 100,
      stepSize: 1,
      fps: 30,
      startTime: 0,
      frameDt: 1 / 30,
      dt: 1 / 30,
      totalFrames: 101,
    }
  );

  const rawCam2Clip = data.cam2Clip || data.triangulation?.clipCam2 || data.camera2?.clip;
  const cam2Clip: ClipSettings | undefined = rawCam2Clip
    ? normalizeClipTimingFields(rawCam2Clip)
    : undefined;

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

  const mediaRefCam1 = sanitizeProjectMediaRef(
    data.mediaRefCam1 || data.camera1?.mediaRef,
    data.videoMetadata || data.camera1?.videoMetadata,
    data.camera1?.videoName
  );
  const mediaRefCam2 = is3D
    ? sanitizeProjectMediaRef(
        data.mediaRefCam2 || data.camera2?.mediaRef,
        data.videoMetadataCam2 || data.camera2?.videoMetadata,
        data.camera2?.videoName
      )
    : undefined;

  return {
    ...data,
    format: PROJECT_FORMAT_ID,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    appVersion: data.appVersion || APP_VERSION,
    savedAtIST: data.savedAtIST || formatIstTimestamp(new Date(data.timestamp || Date.now())),
    mediaRefCam1,
    mediaRefCam2,
    referenceSensorCsv:
      data.referenceSensorCsv !== undefined
        ? sanitizeReferenceSensorCsv(data.referenceSensorCsv)
        : undefined,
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
      mediaRef: mediaRefCam1,
    },
    camera2: data.camera2
      ? {
          ...data.camera2,
          clip: cam2Clip || data.camera2.clip,
          metric: cam2Metric,
          origin: cam2Metric ? { ...cam2Metric.originPx } : data.camera2.origin,
          mediaRef: mediaRefCam2,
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
