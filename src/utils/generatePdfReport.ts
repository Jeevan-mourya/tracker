/**
 * @module generatePdfReport
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard IS/ISO/IEC 17025:2017 Cl. 7.8.2.1 & 7.8.6; NABL-141 Issue 04; FIPS 180-4
 * @req REQ-MET-006, REQ-PRV-003
 * @determinism 100% Deterministic (Injectable Clock; UTC+05:30 IST Stamps; Live Audit Chain Verification)
 * @units SI Telemetry Units (m, s, m/s, m/s^2, deg, mm) | Layout: pt (A4)
 */
import {
  AnalysisMode,
  AmbientRangeEnvironment,
  AuditTrailEntry,
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  MetrologicalTraceabilityRecord,
  ProvenanceHashRecord,
  ReferenceSensorCsvDataset,
  Track,
  TriangulationConfig,
} from '../types';
import type { UnifiedFrameMetadata } from '../video/unifiedFrameSource';
import type { MetrologyStandardsProfile } from '../config/metrologyStandardsProfile';
import {
  APP_VERSION,
  CLEAN_ROOM_DECLARATION,
  SOFTWARE_CLASSIFICATION,
} from '../config/appReleaseMeta';
import { formatIstTimestamp } from './auditTrail';
import { recordSwallowedException } from './diagnosticLog';
import { resolveSoundSpeedMps } from './metrologicalTraceability';
import {
  CONTENT_WIDTH_PT,
  WordFigureInput,
  WordPdfDocumentEngine,
  WordTableColumn,
  sanitizeWinAnsiAscii,
} from './pdfLayoutEngine';
import {
  CustomReportGraphSpec,
  DefenseReportConfig,
  ReportCustomSection,
  ReportGraphPresetId,
  ReportMediaSummary,
  ReportNarrativePackage,
  ReportSnapshotItem,
  ReportSnapshotLayout,
  Spatial3DViewPreset,
  buildReportNarrativePackage,
  computeSixDofAngularRates,
  createDefaultDefenseReportConfig,
  getSnapshotKindLabel,
  isValidKinematicsStep,
  resolvePhysicalGravityAxis,
  resolveStepEventTimeSec,
  resolveVirtualPointClearanceM,
  selectTelemetryTableRows,
} from './reportNarrativeBuilder';
import {
  DECISION_RULE_17025_STATEMENT,
  SOFTWARE_CLASSIFICATION_STATEMENT,
  formatMetrologyGradeDisplay,
  resolveStepReprojPx,
} from './metrologyErrorEngine';
import {
  DEFAULT_GRAPH_CONFIG,
  deriveSixChannelSeries,
  resolveReleaseBoundaryMode,
} from './sixChannelGraphing';
import { buildTelemetrySnapshot, TelemetryRunSnapshot } from './telemetrySnapshot';
import {
  buildCustomTelemetryChartModel,
  buildReportPresetChartModel,
  buildTelemetryChartModel,
  renderTelemetryChartCanvasDataUrl,
} from './telemetryChartRenderer';

export type ReportTheme =
  | 'defense-navy'
  | 'stealth-dark'
  | 'lab-classic'
  | 'monochrome'
  | 'publication-light';

export type ReportGraphType =
  | 'trajectory-yx'
  | 'velocity-time'
  | 'vy-time'
  | 'vx-time'
  | 'accel-time'
  | 'trajectory-3d';

export interface ReportMetadata {
  investigator?: string;
  facility?: string;
  testRunId?: string;
  notes?: string;
  experimentTitle: string;
}

export interface ReportCustomOptions {
  theme?: ReportTheme;
  customAccentColor?: string;
  forceZeroOrigin?: boolean;
  velocityPositiveUpward?: boolean;
  primaryGraphType?: ReportGraphType | 'none';
  secondaryGraphType?: ReportGraphType | 'none';
  videoSnapFrame?: number;
  // 3D Options
  is3D?: boolean;
  stereoBaselineMeters?: number;
  stereoConvergenceDeg?: number;
  dltMethod?: string;
  dltResidualMeters?: number;
  camera1Name?: string;
  camera2Name?: string;
  camera1Fps?: number;
  camera2Fps?: number;
  include3DPlot?: boolean;
  /** Optional IRIG-B t=0 epoch (DDD:HH:MM:SS.mmmmmm, WinAnsi-safe ASCII) */
  irigOriginIso?: string;
  /** Optional IRIG-B sub-frame alignment residual in seconds */
  irigResidualSec?: number;
}

export interface ReportKinematicsSummary {
  stepCount: number;
  validStepCount?: number;
  rejectedStepCount?: number;
  monocularStepCount?: number;
  initialPos: { x: number; y: number; z?: number };
  finalPos: { x: number; y: number; z?: number };
  displacementX: number;
  displacementY: number;
  displacementZ?: number;
  totalDisplacement: number; // 2D hypot(dx,dy) or 3D hypot(dx,dy,dz)
  pathLength?: number; // Cumulative arc length along trajectory
  dropHeight?: number; // Vertical excursion magnitude
  deltaTime: number;
  meanVx: number;
  meanVy: number;
  meanVz?: number;
  meanVelocity: number;
  maxVelocity: number;
  releaseVelocity?: number;
  terminalVelocity?: number;
  meanAx: number;
  meanAy: number;
  meanAz?: number;
  meanAcceleration: number;
  maxAcceleration: number;
  effectiveVerticalAccelMps2?: number;
  maxGForce: number;
  kineticEnergy: number;
  peakKineticEnergy?: number;
  terminalKineticEnergy?: number;
  potentialEnergyChange?: number;
  peakMomentum?: number;
  initialAngleDeg: number;
  impactAngleDeg?: number;
  machNumber?: number;
  maxAltitudeZ?: number;
  slantRange?: number;
}

export interface DefenseTechnicalPdfParams {
  config: DefenseReportConfig;
  track: Track;
  allTracks?: Track[];
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  analysisMode: AnalysisMode;
  triangulation?: TriangulationConfig;
  graphConfig?: GraphConfig;
  media?: ReportMediaSummary;
  frameMetaCam1?: UnifiedFrameMetadata | null;
  frameMetaCam2?: UnifiedFrameMetadata | null;
  snapshots?: ReportSnapshotItem[];
  /** Auto-generated Publication-Light plots to place in Section 4.3 when user didn't curate graph snaps */
  autoGraphSnapshots?: ReportSnapshotItem[];
  /** Active versioned metrology standards profile */
  metrologyProfile?: MetrologyStandardsProfile | null;
  /** CSIR-NPL / NABL calibration artifact traceability */
  traceability?: MetrologicalTraceabilityRecord | null;
  /** Local ambient range conditions for Cramer (1993) speed of sound & thermal expansion */
  ambientEnvironment?: AmbientRangeEnvironment | null;
  /** Cryptographic SHA-256 provenance digests for input media & project state */
  provenanceHashes?: ProvenanceHashRecord | null;
  /** Append-only hash-chained IST audit trail */
  auditTrail?: AuditTrailEntry[] | null;
  /** Optional Reference Sensor CSV overlay dataset */
  referenceSensor?: ReferenceSensorCsvDataset | null;
  /** Optional precomputed Single-Source-of-Truth telemetry snapshot */
  telemetrySnapshot?: TelemetryRunSnapshot | null;
  /** Optional injectable clock for deterministic ISO 17025 +05:30 (IST) report issue timestamping */
  now?: () => Date;
}

export interface DefenseTechnicalPdfResult {
  pdfBytes: Uint8Array;
  pageCount: number;
  narrative: ReportNarrativePackage;
  selectedRowCount: number;
  includedSnapshotCount: number;
  section4FigureCount: number;
  section5FigureCount: number;
}

/**
 * Safe helper to create an offscreen 2D canvas at high-DPI pixel density (default 3x = 300+ DPI print).
 * Returns null cleanly in headless Node test environments.
 */
function createSafeCanvas2D(
  width: number,
  height: number,
  pixelRatio: number = 3
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  try {
    const dpr = Math.max(1, Math.min(4, Math.round(pixelRatio)));
    const canvas = document.createElement('canvas');
    if (!canvas) return null;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return null;
    if (dpr !== 1 && typeof ctx.scale === 'function') {
      ctx.scale(dpr, dpr);
    }
    return { canvas, ctx };
  } catch (err: unknown) {
    recordSwallowedException('generatePdfReport.createSafeCanvas2D', err);
    return null;
  }
}

/**
 * Computes kinematics summary metrics for a given track (2D, 3D & 6-DOF).
 * Guards strictly against rejected DLT (NaN), 6-DOF occlusions (valid: false),
 * and monocular-only depth gaps (isMonocularOnly: true), and uses canonical eventTimeSec.
 */
export function computeTrackSummary(
  track: Track,
  _fps: number,
  is3D: boolean = false,
  gravityAxis?: 'Y' | 'Z',
  soundSpeedMps?: number
): ReportKinematicsSummary | null {
  if (!track.steps || track.steps.length === 0) return null;

  const allSteps = track.steps;
  const steps = allSteps.filter(isValidKinematicsStep);
  if (steps.length === 0) return null;

  const rejectedStepCount = allSteps.length - steps.length;
  const monocularStepCount = steps.filter((s) => s.isMonocularOnly === true).length;

  const initial = steps[0];
  const final = steps[steps.length - 1];

  const valid3DSteps = is3D
    ? steps.filter((s) => !s.isMonocularOnly && s.z !== undefined && Number.isFinite(s.z))
    : [];
  const first3D = valid3DSteps[0];
  const last3D = valid3DSteps[valid3DSteps.length - 1];

  const dx = final.x - initial.x;
  const dy = final.y - initial.y;
  const dz =
    is3D && first3D && last3D && first3D.z !== undefined && last3D.z !== undefined
      ? last3D.z - first3D.z
      : 0;

  const totalDisplacement = is3D && valid3DSteps.length >= 2 ? Math.hypot(dx, dy, dz) : Math.hypot(dx, dy);
  const deltaTime = Math.max(0.000001, resolveStepEventTimeSec(final) - resolveStepEventTimeSec(initial));

  // Cumulative 2D/3D trajectory path length
  let pathLength = 0;
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1];
    const curr = steps[i];
    const segDx = curr.x - prev.x;
    const segDy = curr.y - prev.y;
    const useSegZ =
      is3D &&
      !prev.isMonocularOnly &&
      !curr.isMonocularOnly &&
      prev.z !== undefined &&
      curr.z !== undefined &&
      Number.isFinite(prev.z) &&
      Number.isFinite(curr.z);
    const segDz = useSegZ ? (curr.z as number) - (prev.z as number) : 0;
    pathLength += Math.hypot(segDx, segDy, segDz);
  }

  const validV = steps.filter(
    (s) => s.v !== undefined && s.v !== null && Number.isFinite(s.v)
  );
  const validVzSteps = is3D
    ? steps.filter(
        (s) => !s.isMonocularOnly && s.vz !== undefined && s.vz !== null && Number.isFinite(s.vz)
      )
    : [];

  let meanVx = 0;
  let meanVy = 0;
  let meanVz = 0;
  let meanV = 0;
  let maxV = 0;

  if (validV.length > 0) {
    meanVx = validV.reduce((acc, s) => acc + (Number.isFinite(s.vx) ? (s.vx as number) : 0), 0) / validV.length;
    meanVy = validV.reduce((acc, s) => acc + (Number.isFinite(s.vy) ? (s.vy as number) : 0), 0) / validV.length;
    if (is3D && validVzSteps.length > 0) {
      meanVz = validVzSteps.reduce((acc, s) => acc + (s.vz as number), 0) / validVzSteps.length;
    }
    meanV = validV.reduce((acc, s) => acc + (s.v as number), 0) / validV.length;
    maxV = Math.max(...validV.map((s) => Math.abs(s.v as number)));
  } else if (deltaTime > 0) {
    meanVx = dx / deltaTime;
    meanVy = dy / deltaTime;
    meanVz = dz / deltaTime;
    meanV = totalDisplacement / deltaTime;
    maxV = meanV;
  }

  const releaseVelocity =
    validV.length > 0 ? Math.abs(validV[0].v as number) : Math.hypot(meanVx, meanVy, is3D ? meanVz : 0);
  const terminalVelocity =
    validV.length > 0 ? Math.abs(validV[validV.length - 1].v as number) : meanV;

  const validA = steps.filter(
    (s) => s.a !== undefined && s.a !== null && Number.isFinite(s.a)
  );
  const validAzSteps = is3D
    ? steps.filter(
        (s) => !s.isMonocularOnly && s.az !== undefined && s.az !== null && Number.isFinite(s.az)
      )
    : [];

  let meanAx = 0;
  let meanAy = 0;
  let meanAz = 0;
  let meanA = 0;
  let maxA = 0;

  if (validA.length > 0) {
    meanAx = validA.reduce((acc, s) => acc + (Number.isFinite(s.ax) ? (s.ax as number) : 0), 0) / validA.length;
    meanAy = validA.reduce((acc, s) => acc + (Number.isFinite(s.ay) ? (s.ay as number) : 0), 0) / validA.length;
    if (is3D && validAzSteps.length > 0) {
      meanAz = validAzSteps.reduce((acc, s) => acc + (s.az as number), 0) / validAzSteps.length;
    }
    meanA = validA.reduce((acc, s) => acc + Math.abs(s.a as number), 0) / validA.length;
    maxA = Math.max(...validA.map((s) => Math.abs(s.a as number)));
  }

  const massKg = Number.isFinite(track.mass) && track.mass > 0 ? track.mass : 1.0;
  const maxGForce = maxA / 9.80665;
  const kineticEnergy = 0.5 * massKg * Math.pow(meanV, 2);
  const peakKineticEnergy = 0.5 * massKg * Math.pow(maxV, 2);
  const terminalKineticEnergy = 0.5 * massKg * Math.pow(terminalVelocity, 2);
  const peakMomentum = massKg * maxV;

  // Vertical drop height & gravity axis: bind strictly to caller-resolved rig gravity axis when provided
  // (preventing Cartesian Y gravity from being mixed with NED Z depth on front+side orthogonal rigs).
  const useZAsGravity =
    gravityAxis === 'Z'
      ? is3D && valid3DSteps.length >= 2
      : gravityAxis === 'Y'
      ? false
      : is3D && valid3DSteps.length >= 2 && Math.abs(dz) > Math.abs(dy);
  const dropHeight = useZAsGravity ? Math.abs(dz) : Math.abs(dy);
  const effectiveVerticalAccelMps2 = useZAsGravity
    ? validAzSteps.length > 0
      ? meanAz
      : meanAy
    : meanAy;
  const potentialEnergyChange = massKg * 9.80665 * dropHeight;

  let initialAngleDeg = 0;
  let impactAngleDeg = 0;
  if (steps.length >= 2) {
    const s0 = steps[0];
    const s1 = steps[1];
    initialAngleDeg = (Math.atan2(s1.y - s0.y, s1.x - s0.x) * 180) / Math.PI;
    const sPrev = steps[steps.length - 2];
    const sLast = steps[steps.length - 1];
    impactAngleDeg = (Math.atan2(sLast.y - sPrev.y, sLast.x - sPrev.x) * 180) / Math.PI;
  }

  const speedOfSound = resolveSoundSpeedMps(soundSpeedMps);
  const machNumber = maxV > 0 ? Number((maxV / speedOfSound).toFixed(3)) : undefined;

  let maxAltitudeZ: number | undefined;
  let slantRange: number | undefined;
  if (is3D && valid3DSteps.length > 0) {
    const zs = valid3DSteps.map((s) => s.z as number);
    maxAltitudeZ = Math.max(...zs);
    const refZ = last3D?.z ?? 0;
    slantRange = Math.hypot(final.x, final.y, refZ);
  }

  return {
    stepCount: allSteps.length,
    validStepCount: steps.length,
    rejectedStepCount,
    monocularStepCount,
    initialPos: { x: initial.x, y: initial.y, z: first3D?.z },
    finalPos: { x: final.x, y: final.y, z: last3D?.z },
    displacementX: dx,
    displacementY: dy,
    displacementZ: is3D && valid3DSteps.length >= 2 ? dz : undefined,
    totalDisplacement,
    pathLength,
    dropHeight,
    deltaTime,
    meanVx,
    meanVy,
    meanVz: is3D && validVzSteps.length > 0 ? meanVz : undefined,
    meanVelocity: meanV,
    maxVelocity: maxV,
    releaseVelocity,
    terminalVelocity,
    meanAx,
    meanAy,
    meanAz: is3D && validAzSteps.length > 0 ? meanAz : undefined,
    meanAcceleration: meanA,
    maxAcceleration: maxA,
    effectiveVerticalAccelMps2,
    maxGForce,
    kineticEnergy,
    peakKineticEnergy,
    terminalKineticEnergy,
    potentialEnergyChange,
    peakMomentum,
    initialAngleDeg,
    impactAngleDeg,
    machNumber,
    maxAltitudeZ,
    slantRange,
  };
}

// ============================================================================
// PUBLICATION-LIGHT CRISP WHITE-PAPER GRAPH RENDERERS
// ============================================================================

export interface PublicationChartExtraTrace {
  yValues: Array<number | null | undefined>;
  label: string;
  color: string;
  dashed?: boolean;
}

export interface PublicationChartSeries {
  xValues: Array<number | null | undefined>;
  yValues: Array<number | null | undefined>;
  /** Optional additional overlaid curves sharing xValues (e.g. Vx, Vy, Vz or Roll, Pitch, Yaw) */
  extraSeries?: PublicationChartExtraTrace[];
  /** Optional +/- 2-Sigma error half-width per sample (same units as yValues) */
  errorBandY?: number[];
  xLabel: string;
  yLabel: string;
  title: string;
  subtitle?: string;
  traceLabel?: string;
  strokeColor?: string;
  forceZeroOrigin?: boolean;
  /** Annotate primary trace Peak & Min callout boxes directly on the chart */
  annotateExtrema?: boolean;
  /** Draw a dashed horizontal Mean reference line for the primary trace */
  showMeanLine?: boolean;
  /** Short unit suffix for Peak/Min/Mean callouts (e.g. 'm/s', 'm', 'm/s^2') */
  yUnitShort?: string;
}

/**
 * Renders a publication-grade white-background, crisp black-axis technical plot
 * supporting single or multi-trace overlaid series and strict null/NaN gap breaking.
 * Returns null cleanly in headless Node environments without Canvas2D.
 */
export function renderPublicationLightChartSnapshot(
  series: PublicationChartSeries,
  width: number = 1100,
  height: number = 600
): string | null {
  const created = createSafeCanvas2D(width, height);
  if (!created) return null;
  const { canvas, ctx } = created;

  const {
    xValues,
    yValues,
    extraSeries = [],
    errorBandY,
    xLabel,
    yLabel,
    title,
    subtitle,
    traceLabel = 'Measured Telemetry',
    strokeColor = '#1D4ED8',
    forceZeroOrigin = false,
    annotateExtrema = false,
    showMeanLine = false,
    yUnitShort = '',
  } = series;

  // Pure white paper background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  const margin = { top: 64, right: 42, bottom: 64, left: 86 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  // Formal Arial/Helvetica title block
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 17px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(sanitizeWinAnsiAscii(title), margin.left, 28);

  if (subtitle) {
    ctx.fillStyle = '#444444';
    ctx.font = '12px Helvetica, Arial, sans-serif';
    ctx.fillText(sanitizeWinAnsiAscii(subtitle), margin.left, 48);
  }

  // Crisp black plot box border
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(margin.left, margin.top, plotW, plotH);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 1.4;
  ctx.strokeRect(margin.left, margin.top, plotW, plotH);

  const allTraces: Array<{
    label: string;
    color: string;
    dashed?: boolean;
    yValues: Array<number | null | undefined>;
    isPrimary: boolean;
  }> = [
    { label: traceLabel, color: strokeColor, yValues, isPrimary: true },
    ...extraSeries.map((ex) => ({ ...ex, isPrimary: false })),
  ];

  // Collect global finite bounds across all traces
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let anyValid = false;
  let hasErrorBand = false;

  for (const tr of allTraces) {
    const len = Math.min(xValues.length, tr.yValues.length);
    for (let i = 0; i < len; i++) {
      const xv = xValues[i];
      const yv = tr.yValues[i];
      if (typeof xv === 'number' && Number.isFinite(xv) && typeof yv === 'number' && Number.isFinite(yv)) {
        anyValid = true;
        const ev =
          tr.isPrimary && errorBandY && Number.isFinite(errorBandY[i])
            ? Math.abs(errorBandY[i])
            : 0;
        if (ev > 0) hasErrorBand = true;
        if (xv < minX) minX = xv;
        if (xv > maxX) maxX = xv;
        if (yv - ev < minY) minY = yv - ev;
        if (yv + ev > maxY) maxY = yv + ev;
      }
    }
  }

  if (!anyValid) {
    ctx.fillStyle = '#555555';
    ctx.font = 'italic 14px Helvetica, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No finite telemetry samples available for this channel.', margin.left + plotW / 2, margin.top + plotH / 2);
    return canvas.toDataURL('image/png');
  }

  if (forceZeroOrigin) {
    minX = Math.min(0, minX);
    maxX = Math.max(0, maxX);
    minY = Math.min(0, minY);
    maxY = Math.max(0, maxY);
  }

  if (Math.abs(maxX - minX) < 1e-9) {
    minX -= 0.5;
    maxX += 0.5;
  }
  if (Math.abs(maxY - minY) < 1e-9) {
    minY -= 0.5;
    maxY += 0.5;
  }

  const padX = (maxX - minX) * 0.05;
  const padY = (maxY - minY) * 0.1;
  minX -= padX;
  maxX += padX;
  minY -= padY;
  maxY += padY;

  const toX = (x: number) => margin.left + ((x - minX) / (maxX - minX)) * plotW;
  const toY = (y: number) => margin.top + plotH - ((y - minY) / (maxY - minY)) * plotH;

  // Subtle dashed #CCCCCC gridlines + crisp black tick labels
  const xTicks = 6;
  const yTicks = 5;
  ctx.font = '11px Courier New, monospace';

  for (let i = 0; i <= xTicks; i++) {
    const val = minX + (i / xTicks) * (maxX - minX);
    const sx = toX(val);
    ctx.strokeStyle = '#D4D4D4';
    ctx.lineWidth = 0.8;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(sx, margin.top);
    ctx.lineTo(sx, margin.top + plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(sx, margin.top + plotH);
    ctx.lineTo(sx, margin.top + plotH + 5);
    ctx.stroke();

    ctx.fillStyle = '#111111';
    ctx.textAlign = 'center';
    const xFmt = Math.abs(maxX - minX) < 0.2 ? val.toFixed(4) : val.toFixed(2);
    ctx.fillText(xFmt, sx, margin.top + plotH + 19);
  }

  for (let j = 0; j <= yTicks; j++) {
    const val = minY + (j / yTicks) * (maxY - minY);
    const sy = toY(val);
    ctx.strokeStyle = '#D4D4D4';
    ctx.lineWidth = 0.8;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(margin.left, sy);
    ctx.lineTo(margin.left + plotW, sy);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(margin.left - 5, sy);
    ctx.lineTo(margin.left, sy);
    ctx.stroke();

    ctx.fillStyle = '#111111';
    ctx.textAlign = 'right';
    const yFmt = Math.abs(maxY - minY) < 0.5 ? val.toFixed(3) : val.toFixed(2);
    ctx.fillText(yFmt, margin.left - 9, sy + 4);
  }

  // Zero reference lines
  if (minY < 0 && maxY > 0) {
    const zy = toY(0);
    ctx.strokeStyle = '#555555';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(margin.left, zy);
    ctx.lineTo(margin.left + plotW, zy);
    ctx.stroke();
  }
  if (minX < 0 && maxX > 0) {
    const zx = toX(0);
    ctx.strokeStyle = '#555555';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(zx, margin.top);
    ctx.lineTo(zx, margin.top + plotH);
    ctx.stroke();
  }

  // Optional +/- 2-Sigma translucent gray uncertainty envelope on primary trace (broken on null gaps)
  if (hasErrorBand) {
    const primaryLen = Math.min(xValues.length, yValues.length);
    let seg: Array<{ x: number; y: number; err: number }> = [];
    const flushBand = () => {
      if (seg.length >= 2) {
        ctx.fillStyle = 'rgba(100, 116, 139, 0.18)';
        ctx.beginPath();
        seg.forEach((p, idx) => {
          const sx = toX(p.x);
          const sy = toY(p.y + p.err);
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        for (let idx = seg.length - 1; idx >= 0; idx--) {
          const p = seg[idx];
          ctx.lineTo(toX(p.x), toY(p.y - p.err));
        }
        ctx.closePath();
        ctx.fill();
      }
      seg = [];
    };
    for (let i = 0; i < primaryLen; i++) {
      const xv = xValues[i];
      const yv = yValues[i];
      if (typeof xv === 'number' && Number.isFinite(xv) && typeof yv === 'number' && Number.isFinite(yv)) {
        const ev = errorBandY && Number.isFinite(errorBandY[i]) ? Math.abs(errorBandY[i]) : 0;
        seg.push({ x: xv, y: yv, err: ev });
      } else {
        flushBand();
      }
    }
    flushBand();
  }

  // Render all traces cleanly, breaking path across null/NaN occlusion gaps
  for (const tr of allTraces) {
    const len = Math.min(xValues.length, tr.yValues.length);
    ctx.strokeStyle = tr.color;
    ctx.lineWidth = tr.isPrimary ? 2.4 : 2.0;
    ctx.setLineDash(tr.dashed ? [6, 4] : []);
    ctx.beginPath();
    let inSegment = false;
    const validForMarkers: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < len; i++) {
      const xv = xValues[i];
      const yv = tr.yValues[i];
      if (typeof xv === 'number' && Number.isFinite(xv) && typeof yv === 'number' && Number.isFinite(yv)) {
        const sx = toX(xv);
        const sy = toY(yv);
        if (!inSegment) {
          ctx.moveTo(sx, sy);
          inSegment = true;
        } else {
          ctx.lineTo(sx, sy);
        }
        validForMarkers.push({ x: xv, y: yv });
      } else {
        inSegment = false;
      }
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Crisp markers (subsampled for dense curves)
    const markerStride = Math.max(1, Math.floor(validForMarkers.length / 40));
    validForMarkers.forEach((p, idx) => {
      const isEnd = idx === 0 || idx === validForMarkers.length - 1;
      if (!isEnd && idx % markerStride !== 0) return;
      const sx = toX(p.x);
      const sy = toY(p.y);
      ctx.fillStyle = isEnd && allTraces.length === 1 ? '#000000' : tr.color;
      ctx.beginPath();
      ctx.arc(sx, sy, isEnd ? 4.0 : 2.5, 0, Math.PI * 2);
      ctx.fill();
      if (isEnd) {
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }
    });

    // Flight-test Sensor Extrema Callouts (Peak / Min) and Mean Reference Line on primary trace
    // Pre-reserve Legend AABB so Peak/Min/Mean callout boxes never collide with the Legend or each other.
    const legendEntries = allTraces.map((trItem) => ({
      label: sanitizeWinAnsiAscii(trItem.label),
      color: trItem.color,
      dashed: trItem.dashed,
      isBand: false,
    }));
    if (hasErrorBand) {
      legendEntries.push({
        label: '+/- 2-Sigma Bound',
        color: 'rgba(100, 116, 139, 0.30)',
        dashed: false,
        isBand: true,
      });
    }
    ctx.font = '11px Helvetica, Arial, sans-serif';
    const maxLabelW = Math.max(...legendEntries.map((e) => ctx.measureText(e.label).width), 95);
    const legW = Math.min(plotW * 0.48, maxLabelW + 56);
    const legH = 10 + legendEntries.length * 18;
    const legX = margin.left + plotW - legW - 10;
    const legY = margin.top + 10;

    interface PlacedRect {
      x: number;
      y: number;
      w: number;
      h: number;
    }
    const placedCalloutBoxes: PlacedRect[] = [{ x: legX, y: legY, w: legW, h: legH }];
    const overlapsAny = (r: PlacedRect): boolean =>
      placedCalloutBoxes.some(
        (b) => r.x < b.x + b.w + 4 && r.x + r.w + 4 > b.x && r.y < b.y + b.h + 4 && r.y + r.h + 4 > b.y
      );
    const clampCalloutBox = (x: number, y: number, w: number, h: number): PlacedRect => ({
      x: Math.max(margin.left + 4, Math.min(margin.left + plotW - w - 4, x)),
      y: Math.max(margin.top + 4, Math.min(margin.top + plotH - h - 4, y)),
      w,
      h,
    });
    const placeNonColliding = (
      candidates: Array<{ x: number; y: number }>,
      w: number,
      h: number
    ): PlacedRect => {
      for (const c of candidates) {
        const box = clampCalloutBox(c.x, c.y, w, h);
        if (!overlapsAny(box)) {
          placedCalloutBoxes.push(box);
          return box;
        }
      }
      // Vertical sweep fallback inside plot bounds
      const base = clampCalloutBox(candidates[0].x, candidates[0].y, w, h);
      for (let shift = 16; shift <= plotH; shift += 16) {
        const down = clampCalloutBox(base.x, base.y + shift, w, h);
        if (!overlapsAny(down)) {
          placedCalloutBoxes.push(down);
          return down;
        }
        const up = clampCalloutBox(base.x, base.y - shift, w, h);
        if (!overlapsAny(up)) {
          placedCalloutBoxes.push(up);
          return up;
        }
      }
      placedCalloutBoxes.push(base);
      return base;
    };

    if (tr.isPrimary && validForMarkers.length >= 2 && (annotateExtrema || showMeanLine)) {
      let minPt = validForMarkers[0];
      let maxPt = validForMarkers[0];
      let sumY = 0;
      for (let i = 0; i < validForMarkers.length; i++) {
        const pt = validForMarkers[i];
        sumY += pt.y;
        if (pt.y < minPt.y) minPt = pt;
        if (pt.y > maxPt.y) maxPt = pt;
      }
      const meanY = sumY / validForMarkers.length;
      const unitSuffix = yUnitShort ? ` ${sanitizeWinAnsiAscii(yUnitShort)}` : '';

      if (showMeanLine && Number.isFinite(meanY)) {
        const my = toY(meanY);
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 1.1;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(margin.left, my);
        ctx.lineTo(margin.left + plotW, my);
        ctx.stroke();
        ctx.setLineDash([]);

        const meanLabel = `MEAN ${meanY.toFixed(2)}${unitSuffix}`;
        ctx.font = 'bold 10px Courier New, monospace';
        const mw = ctx.measureText(meanLabel).width + 8;
        const mBox = placeNonColliding(
          [
            { x: margin.left + 8, y: my - 16 },
            { x: margin.left + 8, y: my + 4 },
            { x: margin.left + plotW - mw - 8, y: my - 16 },
          ],
          mw,
          14
        );
        ctx.fillStyle = 'rgba(248, 250, 252, 0.94)';
        ctx.fillRect(mBox.x, mBox.y, mBox.w, mBox.h);
        ctx.strokeStyle = '#94A3B8';
        ctx.lineWidth = 0.7;
        ctx.strokeRect(mBox.x, mBox.y, mBox.w, mBox.h);
        ctx.fillStyle = '#334155';
        ctx.textAlign = 'left';
        ctx.fillText(meanLabel, mBox.x + 4, mBox.y + 10.5);
      }

      if (annotateExtrema) {
        const drawCallout = (
          pt: { x: number; y: number },
          tag: string,
          accent: string,
          preferAbove: boolean
        ) => {
          const px = toX(pt.x);
          const py = toY(pt.y);
          ctx.fillStyle = accent;
          ctx.beginPath();
          ctx.arc(px, py, 4.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.4;
          ctx.stroke();

          const text = `${tag}: ${pt.y.toFixed(2)}${unitSuffix} @ ${pt.x.toFixed(3)}s`;
          ctx.font = 'bold 10px Courier New, monospace';
          const tw = ctx.measureText(text).width + 10;
          const th = 15;
          const preferredY = preferAbove ? py - th - 10 : py + 10;
          const altY = preferAbove ? py + 10 : py - th - 10;
          const placed = placeNonColliding(
            [
              { x: px - tw / 2, y: preferredY },
              { x: px + 10, y: preferredY },
              { x: px - tw - 10, y: preferredY },
              { x: px - tw / 2, y: altY },
              { x: px + 10, y: altY },
              { x: px - tw - 10, y: altY },
            ],
            tw,
            th
          );

          ctx.strokeStyle = accent;
          ctx.lineWidth = 0.9;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(
            Math.max(placed.x, Math.min(placed.x + placed.w, px)),
            Math.max(placed.y, Math.min(placed.y + placed.h, py))
          );
          ctx.stroke();

          ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
          ctx.fillRect(placed.x, placed.y, placed.w, placed.h);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 0.9;
          ctx.strokeRect(placed.x, placed.y, placed.w, placed.h);
          ctx.fillStyle = accent;
          ctx.textAlign = 'left';
          ctx.fillText(text, placed.x + 5, placed.y + 11);
        };

        drawCallout(maxPt, 'PEAK', '#B91C1C', true);
        if (Math.abs(maxPt.y - minPt.y) > 1e-6) {
          drawCallout(minPt, 'MIN', '#0369A1', false);
        }
      }
    }
  }

  // Crisp axis labels
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 13px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(sanitizeWinAnsiAscii(xLabel), margin.left + plotW / 2, height - 16);

  ctx.save();
  ctx.translate(22, margin.top + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(sanitizeWinAnsiAscii(yLabel), 0, 0);
  ctx.restore();

  // Publication legend box (top-right inside plot frame)
  const legendEntries = allTraces.map((tr) => ({
    label: sanitizeWinAnsiAscii(tr.label),
    color: tr.color,
    dashed: tr.dashed,
    isBand: false,
  }));
  if (hasErrorBand) {
    legendEntries.push({
      label: '+/- 2-Sigma Bound',
      color: 'rgba(100, 116, 139, 0.30)',
      dashed: false,
      isBand: true,
    });
  }
  ctx.font = '11px Helvetica, Arial, sans-serif';
  const maxLabelW = Math.max(...legendEntries.map((e) => ctx.measureText(e.label).width), 95);
  const legW = Math.min(plotW * 0.48, maxLabelW + 56);
  const legH = 10 + legendEntries.length * 18;
  const legX = margin.left + plotW - legW - 10;
  const legY = margin.top + 10;

  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.fillRect(legX, legY, legW, legH);
  ctx.strokeStyle = '#888888';
  ctx.lineWidth = 0.8;
  ctx.strokeRect(legX, legY, legW, legH);

  legendEntries.forEach((entry, idx) => {
    const rowY = legY + 15 + idx * 18;
    if (entry.isBand) {
      ctx.fillStyle = entry.color;
      ctx.fillRect(legX + 10, rowY - 7, 24, 10);
    } else {
      ctx.strokeStyle = entry.color;
      ctx.lineWidth = 2.2;
      ctx.setLineDash(entry.dashed ? [5, 3] : []);
      ctx.beginPath();
      ctx.moveTo(legX + 10, rowY - 2);
      ctx.lineTo(legX + 34, rowY - 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'left';
    ctx.fillText(entry.label, legX + 42, rowY + 2);
  });

  return canvas.toDataURL('image/png');
}

// ============================================================================
// COMPLETE TEST GRAPH SUITE & 3D MULTI-VIEW CATALOGS
// ============================================================================

export interface ReportGraphCatalogItem {
  id: ReportGraphPresetId;
  label: string;
  shortLabel: string;
  description: string;
  modes: AnalysisMode[];
  defaultLayout: ReportSnapshotLayout;
}

export const REPORT_GRAPH_CATALOG: ReportGraphCatalogItem[] = [
  {
    id: 'net-displacement-time',
    label: 'Net Displacement dX, dY, dZ & |dr|(t) (Tared to t0)',
    shortLabel: 'Net Disp dX/dY/dZ/|dr|',
    description: 'Origin-tared axial and resultant displacement starting cleanly at 0 at t0.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'distance-vs-displacement',
    label: 'Cumulative Path Distance s(t) vs. Net Displacement |dr|(t)',
    shortLabel: 'Path s(t) vs |dr|(t)',
    description: 'Dual-trace comparison separating total traversed arc length from straight-line displacement.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'drop-depth-time',
    label: 'Vertical Drop / Separation Depth vs. Time (+ 1/2 gt^2 Ref)',
    shortLabel: 'Drop Depth (+1/2gt^2)',
    description: 'Signed drop depth obeying active coordinate convention with optional vacuum free-fall curve.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'position-xyz-time',
    label: 'Global World Position X, Y, Z(t) (Calibration Audit)',
    shortLabel: 'Global Pos X/Y/Z(t)',
    description: 'Raw un-tared world coordinates for optical calibration and range-origin audit.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'speed-time',
    label: 'Resultant Speed Magnitude |v|(t) (Peak / Mean / Terminal)',
    shortLabel: 'Speed |v|(t)',
    description: 'Total resultant translational speed over elapsed time with Peak, Mean & Terminal references.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'velocity-components-time',
    label: 'Component Velocity Vx, Vy, Vz(t)',
    shortLabel: 'Velocity Vx/Vy/Vz(t)',
    description: 'Axial velocity breakdown reflecting active coordinate & sign convention.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'accel-gforce-time',
    label: 'Resultant Acceleration |a|(t) & Load Factor |G|(t)',
    shortLabel: 'Accel & G-Force |G|(t)',
    description: 'Resultant acceleration & G-load with 0g/+/-1g lines and Kinematic vs IMU mode indicator.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'accel-components-time',
    label: 'Component Acceleration Ax, Ay, Az(t)',
    shortLabel: 'Accel Ax/Ay/Az(t)',
    description: 'Axial acceleration or IMU specific force components highlighting gravity/drag vs lateral.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'gload-components-time',
    label: 'Component G-Load Gx, Gy, Gz(t)',
    shortLabel: 'G-Load Gx/Gy/Gz(t)',
    description: 'Axial G-load components with 0g & +/-1g reference lines (Kinematic or IMU a-g mode).',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'speed-vs-drop',
    label: 'Speed vs. Vertical Drop / Path Distance (+ sqrt(2gh) Ref)',
    shortLabel: 'Speed vs Drop |v|(h)',
    description: 'Phase-space speed vs drop depth or path distance with optional vacuum sqrt(2gh) reference.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'trajectory-yx',
    label: 'Spatial Trajectory Profile (Y vs. X / Z vs. X)',
    shortLabel: 'Trajectory Y/Z vs X',
    description: 'Calibrated spatial flight path obeying active coordinate convention.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'mach-flightpath-time',
    label: 'Flight-Path Angle gamma(t) & Heading / Drift Angle',
    shortLabel: 'Flight-Path & Drift(t)',
    description: 'Instantaneous flight-path elevation angle gamma and heading/drift angle vs. time.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'energy-mach-time',
    label: 'Mechanical Energy Profile (KE, dPE, TE vs. t)',
    shortLabel: 'Energy KE/PE/TE(t)',
    description: 'Kinetic, gravitational potential, and total mechanical energy balance.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'sensor-overlay-time',
    label: 'Optical vs. Onboard Reference Sensor Overlay',
    shortLabel: 'Sensor Overlay(t)',
    description: 'Direct optical vs. onboard missile/IMU CSV overlay with RMSE, Peak Lag & R^2.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'sensor-residual-time',
    label: 'Optical - Onboard Sensor Residual Error vs. Time',
    shortLabel: 'Sensor Residual(t)',
    description: 'Time-aligned discrepancy (Optical minus Onboard Sensor) with zero-error baseline.',
    modes: ['2D', '3D', '6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'attitude-rpy-time',
    label: '6-DOF Euler Attitude Angles (Roll, Pitch, Yaw vs. t)',
    shortLabel: '6-DOF Roll/Pitch/Yaw',
    description: 'Rigid-body store orientation history across separation window.',
    modes: ['6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'angular-rates-time',
    label: '6-DOF Angular Rates (Roll, Pitch, Yaw Rates vs. t)',
    shortLabel: '6-DOF Angular Rates',
    description: 'Unwrapped angular velocities omega_Roll/Pitch/Yaw (deg/s).',
    modes: ['6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'angular-accel-time',
    label: '6-DOF Angular Accelerations (Roll, Pitch, Yaw Accel vs. t)',
    shortLabel: '6-DOF Angular Accel',
    description: 'Rigid-body angular accelerations alpha_Roll/Pitch/Yaw (deg/s^2).',
    modes: ['6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'reproj-uncertainty-time',
    label: '6-DOF PnP Reprojection RMSE vs. Time (px)',
    shortLabel: '6-DOF PnP RMSE(t)',
    description: 'Per-frame monocular PnP fiducial reprojection residual (px).',
    modes: ['6DOF'],
    defaultLayout: 'pair-2up',
  },
  {
    id: 'clearance-time',
    label: '6-DOF Store-to-Pylon Virtual Clearance vs. Time',
    shortLabel: '6-DOF Clearance(t)',
    description: 'Minimum & per-critical-point separation distance envelope (mm).',
    modes: ['6DOF'],
    defaultLayout: 'pair-2up',
  },
];

export interface Spatial3DViewCatalogItem {
  id: Spatial3DViewPreset;
  label: string;
  shortLabel: string;
  description: string;
}

export const SPATIAL_3D_VIEW_CATALOG: Spatial3DViewCatalogItem[] = [
  {
    id: 'isometric',
    label: 'Isometric 3D View (Az 45 deg, El 30 deg)',
    shortLabel: 'Isometric 3D',
    description: 'Standard front-right 3D perspective with ground shadow and drop stems.',
  },
  {
    id: 'oblique-rear',
    label: 'Rear Oblique 3D View (Az 135 deg, El 25 deg)',
    shortLabel: 'Rear Oblique 3D',
    description: 'Rotated rear-quadrant 3D perspective revealing occluded depth curvature.',
  },
  {
    id: 'oblique-front-left',
    label: 'Front-Left Oblique 3D (Az 315 deg, El 25 deg)',
    shortLabel: 'Front-Left 3D',
    description: 'Opposite front-left 3D viewpoint highlighting lateral drift and crossrange.',
  },
  {
    id: 'high-oblique',
    label: 'High Elevated Bird-Eye 3D (Az 45 deg, El 60 deg)',
    shortLabel: 'High Bird-Eye 3D',
    description: 'Steeply elevated 3D overview combining drop profile with ground track.',
  },
  {
    id: 'front-xy',
    label: 'Orthographic Front Elevation (X-Y Plane)',
    shortLabel: 'Front View (X-Y)',
    description: 'True-scale side-on orthographic projection of horizontal X vs vertical Y.',
  },
  {
    id: 'side-zy',
    label: 'Orthographic Side Profile (Z-Y Plane)',
    shortLabel: 'Side View (Z-Y)',
    description: 'True-scale down-axis orthographic projection of depth Z vs vertical Y.',
  },
  {
    id: 'top-xz',
    label: 'Orthographic Top-Down Plan View (X-Z Ground Track)',
    shortLabel: 'Top Plan (X-Z)',
    description: 'Bird-eye ground track showing downrange X vs crossrange/depth Z.',
  },
];

export function getAvailableReportGraphs(
  analysisMode: AnalysisMode,
  track?: Track | null,
  hasReferenceSensor: boolean = false
): ReportGraphCatalogItem[] {
  const steps = track?.steps || [];
  const has6DofAttitude = steps.some(
    (s) => isValidKinematicsStep(s) && ((s.pitch ?? s.elevationDeg) !== undefined || (s.rollDeg ?? s.roll) !== undefined)
  );
  const hasReproj = steps.some(
    (s) => isValidKinematicsStep(s) && typeof s.reprojectionRMSE === 'number' && Number.isFinite(s.reprojectionRMSE)
  );
  const hasClearance = steps.some(
    (s) => isValidKinematicsStep(s) && s.virtualPoints && Object.keys(s.virtualPoints).length > 0
  );

  return REPORT_GRAPH_CATALOG.filter((item) => {
    if (item.id === 'sensor-overlay-time' || item.id === 'sensor-residual-time') {
      return hasReferenceSensor;
    }
    if (item.id === 'attitude-rpy-time' || item.id === 'angular-rates-time' || item.id === 'angular-accel-time') {
      return analysisMode === '6DOF' || has6DofAttitude;
    }
    if (item.id === 'reproj-uncertainty-time') {
      return hasReproj;
    }
    if (item.id === 'clearance-time') {
      return hasClearance;
    }
    return item.modes.includes(analysisMode);
  });
}

/**
 * Generates any selected subset (or all) of Publication-Light technical graphs
 * for the respective test track across 2D, 3D Stereo, and 6-DOF modes.
 */
export function generateSelectedTestGraphs(params: {
  presetIds: ReportGraphPresetId[];
  track: Track;
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  analysisMode: AnalysisMode;
  triangulation?: TriangulationConfig;
  graphConfig?: GraphConfig;
  layout?: ReportSnapshotLayout;
  referenceSensor?: ReferenceSensorCsvDataset | null;
  telemetrySnapshot?: TelemetryRunSnapshot | null;
  soundSpeedMps?: number;
}): ReportSnapshotItem[] {
  const {
    presetIds,
    track,
    clip,
    calibration,
    analysisMode,
    triangulation,
    graphConfig = DEFAULT_GRAPH_CONFIG,
    layout = 'pair-2up',
    referenceSensor = null,
    telemetrySnapshot: providedSnapshot = null,
    soundSpeedMps,
  } = params;

  const rawSteps = track?.steps || [];
  const validSteps = rawSteps.filter(isValidKinematicsStep);
  if (validSteps.length < 2) return [];

  const snapshot =
    providedSnapshot && track && providedSnapshot.trackId === track.id
      ? providedSnapshot
      : buildTelemetrySnapshot({
          track,
          graphConfig,
          analysisMode,
          clip,
          calibration,
          soundSpeedMps,
          referenceSensor,
        });

  if (!snapshot || snapshot.validRows.length < 2) return [];

  const fps = snapshot.fps;
  const effectiveSteps = snapshot.activeSteps;
  const effectiveValidSteps = effectiveSteps.filter(isValidKinematicsStep);
  if (effectiveValidSteps.length < 2) return [];

  const relativeToOrigin = snapshot.originTareActive;
  const releaseFromRestActive = snapshot.releaseMode === 'rest_clamped';
  const { frame0 } = snapshot.origin;

  const tareTag = [
    relativeToOrigin ? `Origin Tare t0=F#${frame0} (0,0)` : 'World Axes',
    releaseFromRestActive ? 'v(t0)=0 Rest Boundary' : 'Free 2nd-Ord',
    snapshot.filter.basisLabel,
  ]
    .filter(Boolean)
    .join(' | ');

  // Read time axis 1:1 from TelemetryRunSnapshot.rows for 6-DOF attitude/clearance presets
  const times = snapshot.rows.map((r) => (r.valid ? r.displayTimeSec : null));

  const out: ReportSnapshotItem[] = [];
  const stamp = Date.now();

  for (const presetId of presetIds) {
    let url: string | null = null;
    let title = '';
    let caption = '';

    const sharedPresetModel = buildReportPresetChartModel(snapshot, presetId, {
      referenceSensor,
      showTheoreticalFreeFallRef: snapshot.showTheoreticalFreeFallRef,
    });
    if (sharedPresetModel) {
      title = sharedPresetModel.title;
      caption = `${sharedPresetModel.title} (${snapshot.coordinateConvention.shortTag} | ${
        snapshot.accelFrameMode === 'specific_force_imu' ? 'IMU a-g' : 'Kinematic'
      } | ${tareTag}).`;
      url = renderTelemetryChartCanvasDataUrl(sharedPresetModel, 1080, 620, 'publication-light', 3);
    } else switch (presetId) {
      case 'attitude-rpy-time': {
        if (analysisMode !== '6DOF') break;
        const rolls = rawSteps.map((s) => (isValidKinematicsStep(s) ? (s.rollDeg ?? s.roll ?? null) : null));
        const pitches = rawSteps.map((s) => (isValidKinematicsStep(s) ? (s.pitch ?? s.elevationDeg ?? null) : null));
        const yaws = rawSteps.map((s) => (isValidKinematicsStep(s) ? (s.yaw ?? s.azimuthDeg ?? null) : null));
        if (!pitches.some((v) => v !== null) && !rolls.some((v) => v !== null)) break;
        title = '6-DOF Euler Attitude Time History (Roll, Pitch, Yaw)';
        caption = `Rigid-body Euler attitude angles over separation sequence at ${fps.toLocaleString()} fps.`;
        url = renderPublicationLightChartSnapshot({
          xValues: times,
          yValues: pitches,
          extraSeries: [
            { yValues: rolls, label: 'Roll phi (deg)', color: '#1D4ED8' },
            { yValues: yaws, label: 'Yaw psi (deg)', color: '#15803D' },
          ],
          xLabel: 'Elapsed Physical Time t (s)',
          yLabel: 'Euler Attitude Angle (deg)',
          title: `6-DOF Euler Attitude Angles vs. Time - ${track.name}`,
          subtitle: `Relative SE(3) Frame: ${graphConfig.referenceFrameMode || 'M_wrt_L'} | ${fps.toLocaleString()} fps`,
          traceLabel: 'Pitch theta (deg)',
          strokeColor: '#B91C1C',
        });
        break;
      }

      case 'angular-rates-time': {
        if (analysisMode !== '6DOF') break;
        const rates = computeSixDofAngularRates(rawSteps);
        if (rates.pitchRates.length < 2) break;
        const validTimes = validSteps.map(resolveStepEventTimeSec);
        title = '6-DOF Angular Rates Time History (Roll, Pitch, Yaw Rates)';
        caption = `Unwrapped angular velocities (deg/s) for store separation stability assessment.`;
        url = renderPublicationLightChartSnapshot({
          xValues: validTimes,
          yValues: rates.pitchRates,
          extraSeries: [
            { yValues: rates.rollRates, label: 'Roll Rate (deg/s)', color: '#1D4ED8' },
            { yValues: rates.yawRates, label: 'Yaw Rate (deg/s)', color: '#15803D' },
          ],
          xLabel: 'Elapsed Physical Time t (s)',
          yLabel: 'Angular Rate (deg/s)',
          title: `6-DOF Angular Rates vs. Time - ${track.name}`,
          subtitle: `Peak Rates: Roll ${rates.maxRollRate.toFixed(1)}, Pitch ${rates.maxPitchRate.toFixed(1)}, Yaw ${rates.maxYawRate.toFixed(1)} deg/s`,
          traceLabel: 'Pitch Rate (deg/s)',
          strokeColor: '#B91C1C',
        });
        break;
      }

      case 'angular-accel-time': {
        if (analysisMode !== '6DOF') break;
        const rates = computeSixDofAngularRates(rawSteps);
        if (rates.pitchAccels.length < 2) break;
        const validTimes = validSteps.map(resolveStepEventTimeSec);
        title = '6-DOF Angular Accelerations Time History (Roll, Pitch, Yaw Accel)';
        caption = `Rigid-body angular accelerations (deg/s^2) derived across the store release window.`;
        url = renderPublicationLightChartSnapshot({
          xValues: validTimes,
          yValues: rates.pitchAccels,
          extraSeries: [
            { yValues: rates.rollAccels, label: 'Roll Accel (deg/s^2)', color: '#1D4ED8' },
            { yValues: rates.yawAccels, label: 'Yaw Accel (deg/s^2)', color: '#15803D' },
          ],
          xLabel: 'Elapsed Physical Time t (s)',
          yLabel: 'Angular Acceleration (deg/s^2)',
          title: `6-DOF Angular Accelerations vs. Time - ${track.name}`,
          subtitle: `Peak Accels: Roll ${rates.maxRollAccel.toFixed(1)}, Pitch ${rates.maxPitchAccel.toFixed(1)}, Yaw ${rates.maxYawAccel.toFixed(1)} deg/s^2`,
          traceLabel: 'Pitch Accel (deg/s^2)',
          strokeColor: '#B91C1C',
        });
        break;
      }

      case 'reproj-uncertainty-time': {
        const rmseVals = rawSteps.map((s) =>
          isValidKinematicsStep(s) && typeof s.reprojectionRMSE === 'number' && Number.isFinite(s.reprojectionRMSE)
            ? s.reprojectionRMSE
            : null
        );
        if (!rmseVals.some((v) => v !== null)) break;
        const cleanRmse = rmseVals.filter((v): v is number => v !== null);
        const meanRmse = cleanRmse.reduce((a, b) => a + b, 0) / cleanRmse.length;
        const maxRmse = Math.max(...cleanRmse);
        title = '6-DOF PnP Fiducial Reprojection RMSE vs. Time';
        caption = `Per-frame monocular PnP pose residual across surveyed fiducials (mean = ${meanRmse.toFixed(3)} px, peak = ${maxRmse.toFixed(3)} px).`;
        url = renderPublicationLightChartSnapshot({
          xValues: times,
          yValues: rmseVals,
          xLabel: 'Elapsed Physical Time t (s)',
          yLabel: 'Reprojection Residual RMSE (px)',
          title: `6-DOF PnP Reprojection RMSE vs. Time - ${track.name}`,
          subtitle: `Mean = ${meanRmse.toFixed(3)} px | Max = ${maxRmse.toFixed(3)} px | N = ${cleanRmse.length} frames`,
          traceLabel: 'PnP Reprojection RMSE (px)',
          strokeColor: '#7C3AED',
          forceZeroOrigin: true,
        });
        break;
      }

      case 'clearance-time': {
        // Discover individual critical points and rank by tightest minimum clearance
        const vpStats = new Map<string, { label: string; minMm: number }>();
        const clrVals = rawSteps.map((s) => {
          if (!isValidKinematicsStep(s) || !s.virtualPoints) return null;
          let minM = Infinity;
          for (const [vpKey, vp] of Object.entries(s.virtualPoints)) {
            const d = resolveVirtualPointClearanceM(
              vp as { x: number; y: number; z: number; clearanceM?: number; clearanceMeters?: number }
            );
            if (d === null) continue;
            if (d < minM) minM = d;
            const mm = d * 1000;
            const existing = vpStats.get(vpKey);
            if (!existing || mm < existing.minMm) {
              vpStats.set(vpKey, { label: vp.name || vpKey, minMm: mm });
            }
          }
          return Number.isFinite(minM) ? minM * 1000 : null;
        });
        if (!clrVals.some((v) => v !== null)) break;

        const topKeys = Array.from(vpStats.entries())
          .sort((a, b) => a[1].minMm - b[1].minMm)
          .slice(0, 3);
        const vpPalette = ['#B91C1C', '#1D4ED8', '#15803D'];
        const extra: PublicationChartExtraTrace[] =
          topKeys.length > 1
            ? topKeys.map(([vpKey, info], idx) => ({
                yValues: rawSteps.map((s) => {
                  if (!isValidKinematicsStep(s) || !s.virtualPoints?.[vpKey]) return null;
                  const d = resolveVirtualPointClearanceM(
                    s.virtualPoints[vpKey] as { x: number; y: number; z: number; clearanceM?: number; clearanceMeters?: number }
                  );
                  return d !== null ? d * 1000 : null;
                }),
                label: `${info.label} (mm)`,
                color: vpPalette[idx % vpPalette.length],
                dashed: true,
              }))
            : [];

        title = '6-DOF Virtual Store-to-Pylon Clearance vs. Time';
        caption = `Minimum envelope & critical-point separation distances from surveyed store geometry to aircraft/pylon (mm).`;
        url = renderPublicationLightChartSnapshot({
          xValues: times,
          yValues: clrVals,
          extraSeries: extra,
          xLabel: 'Elapsed Physical Time t (s)',
          yLabel: 'Clearance Distance (mm)',
          title: `Store-to-Pylon Virtual Clearance Envelope - ${track.name}`,
          subtitle: `Virtual Critical Point Monitoring (${vpStats.size} point${vpStats.size === 1 ? '' : 's'}) | Units: millimeters (mm)`,
          traceLabel: 'Overall Min Clearance (mm)',
          strokeColor: '#0F172A',
          forceZeroOrigin: true,
        });
        break;
      }
    }

    if (url) {
      out.push({
        id: `graph-${presetId}-${stamp}-${out.length}`,
        dataUrl: url,
        mimeType: 'image/png',
        width: 1100,
        height: 600,
        kind: 'trajectory-graph',
        title,
        caption,
        included: true,
        layout,
      });
    }
  }

  return out;
}

/**
 * Generates Publication-Light (3x high-DPI) ReportSnapshotItems for user-defined CustomReportGraphSpec plots
 * (e.g. single-axis ΔX(t), Vy(t), Gz(t), or arbitrary multi-channel X-vs-Y combinations) strictly from TelemetryRunSnapshot.
 */
export function generateCustomTestGraphs(params: {
  customSpecs: CustomReportGraphSpec[];
  track: Track;
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  analysisMode: AnalysisMode;
  graphConfig?: GraphConfig;
  layout?: ReportSnapshotLayout;
  referenceSensor?: ReferenceSensorCsvDataset | null;
  telemetrySnapshot?: TelemetryRunSnapshot | null;
  soundSpeedMps?: number;
}): ReportSnapshotItem[] {
  const {
    customSpecs,
    track,
    clip,
    calibration,
    analysisMode,
    graphConfig = DEFAULT_GRAPH_CONFIG,
    layout = 'pair-2up',
    referenceSensor = null,
    telemetrySnapshot: providedSnapshot = null,
    soundSpeedMps,
  } = params;

  const activeSpecs = customSpecs.filter((s) => s.enabled !== false && s.yChannels.length > 0);
  if (activeSpecs.length === 0) return [];

  const rawSteps = track?.steps || [];
  if (rawSteps.filter(isValidKinematicsStep).length < 2) return [];

  const snapshot =
    providedSnapshot && track && providedSnapshot.trackId === track.id
      ? providedSnapshot
      : buildTelemetrySnapshot({
          track,
          graphConfig,
          analysisMode,
          clip,
          calibration,
          soundSpeedMps,
          referenceSensor,
        });
  if (!snapshot || snapshot.validRows.length < 2) return [];

  const tareTag = [
    snapshot.originTareActive ? `Origin Tare t0=F#${snapshot.origin.frame0} (0,0)` : 'World Axes',
    snapshot.releaseMode === 'rest_clamped' ? 'v(t0)=0 Rest Boundary' : 'Free 2nd-Ord',
    snapshot.filter.basisLabel,
  ]
    .filter(Boolean)
    .join(' | ');

  const out: ReportSnapshotItem[] = [];
  const stamp = Date.now();

  for (const spec of activeSpecs) {
    const model = buildCustomTelemetryChartModel(snapshot, spec, { rawSteps });
    if (!model) continue;
    const url = renderTelemetryChartCanvasDataUrl(model, 1080, 620, 'publication-light', 3);
    if (!url) continue;
    out.push({
      id: `custom-graph-${spec.id}-${stamp}-${out.length}`,
      dataUrl: url,
      mimeType: 'image/png',
      width: 1080,
      height: 620,
      kind: 'trajectory-graph',
      title: model.title,
      caption: `${model.title} (${snapshot.coordinateConvention.shortTag} | ${
        snapshot.accelFrameMode === 'specific_force_imu' ? 'IMU a-g' : 'Kinematic'
      } | ${tareTag}).`,
      included: true,
      layout: spec.layout ?? layout,
    });
  }

  return out;
}

/**
 * Generates multi-view 3D spatial trajectory snapshots (Isometric, Oblique Rear,
 * Front X-Y, Side Z-Y, Top-Down X-Z) in crisp Publication-Light white-paper styling.
 */
export function generate3DMultiViewSnapshots(params: {
  track: Track;
  triangulation?: TriangulationConfig;
  views: Spatial3DViewPreset[];
  analysisMode?: AnalysisMode;
  graphConfig?: GraphConfig;
  layout?: ReportSnapshotLayout;
}): ReportSnapshotItem[] {
  const { track, triangulation, views, analysisMode = '3D', graphConfig, layout = 'pair-2up' } = params;
  const out: ReportSnapshotItem[] = [];
  const stamp = Date.now();
  const modeTag = analysisMode === '6DOF' ? '6-DOF' : '3D Stereo';
  const useNedZDown = analysisMode === '6DOF' && (graphConfig?.coordConvention ?? 'NED_Z_DOWN') === 'NED_Z_DOWN';

  for (const view of views) {
    const meta = SPATIAL_3D_VIEW_CATALOG.find((v) => v.id === view);
    const title = meta ? `${modeTag} ${meta.shortLabel}` : `${modeTag} 3D View (${view})`;
    const url = generate3DTrajectoryPlotSnapshot(track, triangulation, 1100, 620, {
      theme: 'publication-light',
      viewPreset: view,
      verticalAxis: useNedZDown ? 'z-down' : 'y-up',
      customTitle: `${title} - ${track.name}`,
    });
    if (url) {
      out.push({
        id: `spatial3d-${view}-${stamp}-${out.length}`,
        dataUrl: url,
        mimeType: 'image/png',
        width: 1100,
        height: 620,
        kind: 'spatial-3d',
        title,
        caption: meta
          ? `${meta.description} (${track.name}).`
          : `Spatial 3D trajectory projection (${view}) for ${track.name}.`,
        included: true,
        layout,
      });
    }
  }
  return out;
}

/**
 * Generates a Publication-Light 3D trajectory snapshot at an arbitrary user-chosen camera Azimuth & Elevation.
 */
export function generateCustom3DViewSnapshot(params: {
  track: Track;
  triangulation?: TriangulationConfig;
  azimuthDeg: number;
  elevationDeg: number;
  analysisMode?: AnalysisMode;
  graphConfig?: GraphConfig;
  layout?: ReportSnapshotLayout;
  width?: number;
  height?: number;
}): ReportSnapshotItem | null {
  const {
    track,
    triangulation,
    azimuthDeg,
    elevationDeg,
    analysisMode = '3D',
    graphConfig,
    layout = 'pair-2up',
    width = 1100,
    height = 620,
  } = params;
  const modeTag = analysisMode === '6DOF' ? '6-DOF' : '3D Stereo';
  const useNedZDown = analysisMode === '6DOF' && (graphConfig?.coordConvention ?? 'NED_Z_DOWN') === 'NED_Z_DOWN';
  const az = Math.round(azimuthDeg);
  const el = Math.round(elevationDeg);
  const title = `${modeTag} Custom 3D View (Az ${az} deg, El ${el} deg)`;
  const url = generate3DTrajectoryPlotSnapshot(track, triangulation, width, height, {
    theme: 'publication-light',
    viewPreset: 'isometric',
    azimuthDeg: az,
    elevationDeg: el,
    verticalAxis: useNedZDown ? 'z-down' : 'y-up',
    customTitle: `${title} - ${track.name}`,
  });
  if (!url) return null;
  return {
    id: `spatial3d-custom-${az}-${el}-${Date.now()}`,
    dataUrl: url,
    mimeType: 'image/png',
    width,
    height,
    kind: 'spatial-3d',
    title,
    caption: `Custom 3D camera perspective at Azimuth ${az} deg, Elevation ${el} deg (${track.name}).`,
    included: true,
    layout,
  };
}

/**
 * Generates default Publication-Light graph snapshots for Quick Export & Section 4.3
 * tailored cleanly to 2D, 3D Stereo, and Monocular 6-DOF modes.
 */
export function buildDefaultPublicationGraphSnapshots(params: {
  track: Track;
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  analysisMode: AnalysisMode;
  triangulation?: TriangulationConfig;
  graphConfig?: GraphConfig;
}): ReportSnapshotItem[] {
  const { track, clip, calibration, axes, analysisMode, triangulation, graphConfig = DEFAULT_GRAPH_CONFIG } = params;
  const validSteps = (track?.steps || []).filter(isValidKinematicsStep);
  if (validSteps.length < 2) return [];

  const is3D = analysisMode === '3D' || analysisMode === '6DOF';
  const snaps: ReportSnapshotItem[] = [];

  if (is3D) {
    const views3D = generate3DMultiViewSnapshots({
      track,
      triangulation,
      views: ['isometric', 'front-xy', 'side-zy', 'top-xz'],
      analysisMode,
      graphConfig,
      layout: 'pair-2up',
    });
    if (views3D[0]) {
      views3D[0].layout = 'full-1up';
      snaps.push(views3D[0]);
    }
    for (let i = 1; i < views3D.length; i++) {
      snaps.push(views3D[i]);
    }
  }

  const defaultPresets: ReportGraphPresetId[] =
    analysisMode === '6DOF'
      ? ['speed-time', 'velocity-components-time', 'attitude-rpy-time', 'angular-rates-time', 'angular-accel-time', 'clearance-time']
      : is3D
      ? ['speed-time', 'velocity-components-time', 'accel-gforce-time', 'energy-mach-time']
      : ['trajectory-yx', 'speed-time', 'velocity-components-time', 'accel-gforce-time'];

  const generated = generateSelectedTestGraphs({
    presetIds: defaultPresets,
    track,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig,
    layout: 'pair-2up',
  });

  snaps.push(...generated);
  return snaps;
}

// ============================================================================
// LEGACY SNAPSHOT GENERATORS (KEPT FOR BACKWARD COMPATIBILITY + PUBLICATION LIGHT)
// ============================================================================

export function generateTrajectoryPlotSnapshot(
  track: Track,
  _axes: CoordinateAxes,
  calibration: Calibration,
  width: number = 800,
  height: number = 460,
  options?: {
    forceZeroOrigin?: boolean;
    theme?: ReportTheme;
    customTitle?: string;
    customAccentColor?: string;
  }
): string {
  const steps = track.steps || [];
  if (options?.theme === 'publication-light' || options?.theme === 'monochrome' || options?.theme === 'lab-classic') {
    return (
      renderPublicationLightChartSnapshot(
        {
          xValues: steps.map((s) => s.x),
          yValues: steps.map((s) => s.y),
          xLabel: 'Horizontal Position X (m)',
          yLabel: 'Vertical Position Y (m)',
          title: options?.customTitle || `Trajectory Plot (Y vs. X) - ${track.name}`,
          subtitle: `Mass: ${track.mass} kg | Samples: ${steps.length} | Scale: ${(calibration.pixelsPerMeter || calibration.scale || 1).toFixed(1)} px/m`,
          traceLabel: `${track.name} Path`,
          strokeColor: options?.customAccentColor || '#1D4ED8',
          forceZeroOrigin: options?.forceZeroOrigin !== false,
        },
        width,
        height
      ) || ''
    );
  }

  return (
    renderPublicationLightChartSnapshot(
      {
        xValues: steps.map((s) => s.x),
        yValues: steps.map((s) => s.y),
        xLabel: 'Horizontal Position X (m)',
        yLabel: 'Vertical Position Y (m)',
        title: options?.customTitle || `Trajectory Plot (Y vs. X) - ${track.name}`,
        subtitle: `Mass: ${track.mass} kg | Samples: ${steps.length} | Scale: ${(calibration.pixelsPerMeter || calibration.scale || 1).toFixed(1)} px/m`,
        traceLabel: `${track.name} Path`,
        strokeColor: options?.customAccentColor || '#1D4ED8',
        forceZeroOrigin: options?.forceZeroOrigin !== false,
      },
      width,
      height
    ) || ''
  );
}

export function generateVelocityPlotSnapshot(
  track: Track,
  _clip: ClipSettings,
  width: number = 800,
  height: number = 460,
  options?: {
    positiveUpward?: boolean;
    forceZeroOrigin?: boolean;
    plotComponent?: 'resultant' | 'vy' | 'vx';
    theme?: ReportTheme;
    customAccentColor?: string;
  }
): string {
  const steps = track.steps || [];
  const plotComp = options?.plotComponent || 'vy';
  const yLabel =
    plotComp === 'vy'
      ? 'Vertical Velocity Vy (m/s)'
      : plotComp === 'vx'
      ? 'Horizontal Velocity Vx (m/s)'
      : 'Resultant Velocity |v| (m/s)';
  const values = steps.map((s) => {
    if (plotComp === 'vy') return s.vy ?? 0;
    if (plotComp === 'vx') return s.vx ?? 0;
    return s.v ?? 0;
  });

  return (
    renderPublicationLightChartSnapshot(
      {
        xValues: steps.map((s) => s.time),
        yValues: values,
        xLabel: 'Elapsed Physical Time t (s)',
        yLabel,
        title: `${yLabel} vs. Time - ${track.name}`,
        subtitle: `Zero-Baseline Reference | N = ${steps.length} samples`,
        traceLabel: yLabel,
        strokeColor: options?.customAccentColor || '#0F766E',
        forceZeroOrigin: options?.forceZeroOrigin !== false,
      },
      width,
      height
    ) || ''
  );
}

export function generateAccelerationPlotSnapshot(
  track: Track,
  _clip: ClipSettings,
  width: number = 800,
  height: number = 460,
  options?: {
    forceZeroOrigin?: boolean;
    theme?: ReportTheme;
    customAccentColor?: string;
  }
): string {
  const steps = track.steps || [];
  return (
    renderPublicationLightChartSnapshot(
      {
        xValues: steps.map((s) => s.time),
        yValues: steps.map((s) => (s.a !== undefined && s.a !== null && !Number.isNaN(s.a) ? s.a : 0)),
        xLabel: 'Elapsed Physical Time t (s)',
        yLabel: 'Acceleration Magnitude |a| (m/s^2)',
        title: `Acceleration Time History (|a| vs. t) - ${track.name}`,
        subtitle: `Kinematic Second Time Derivative | N = ${steps.length} samples`,
        traceLabel: 'Acceleration |a|',
        strokeColor: options?.customAccentColor || '#B91C1C',
        forceZeroOrigin: options?.forceZeroOrigin !== false,
      },
      width,
      height
    ) || ''
  );
}

export function generate3DTrajectoryPlotSnapshot(
  track: Track,
  triangulation?: TriangulationConfig,
  width: number = 800,
  height: number = 460,
  options?: {
    forceZeroOrigin?: boolean;
    theme?: ReportTheme;
    customTitle?: string;
    customAccentColor?: string;
    viewPreset?: Spatial3DViewPreset;
    azimuthDeg?: number;
    elevationDeg?: number;
    verticalAxis?: 'y-up' | 'z-down';
  }
): string {
  const viewPreset: Spatial3DViewPreset = options?.viewPreset || 'isometric';
  const verticalAxis = options?.verticalAxis || 'y-up';
  const rawSteps = track.steps || [];
  const valid3DSteps = rawSteps.filter(
    (s) => isValidKinematicsStep(s) && !s.isMonocularOnly && (s.z === undefined || Number.isFinite(s.z))
  );

  // Orthographic 2D projections of the 3D volume use the calibrated Publication-Light 2D engine
  if (viewPreset === 'front-xy' || viewPreset === 'side-zy' || viewPreset === 'top-xz') {
    const baselineStr = triangulation?.baselineMeters ? ` | Baseline: ${triangulation.baselineMeters.toFixed(2)} m` : '';
    const dltStr = triangulation?.meanResidualMeters
      ? ` | DLT Residual: ${(triangulation.meanResidualMeters * 1000).toFixed(2)} mm`
      : '';
    if (viewPreset === 'front-xy') {
      return (
        renderPublicationLightChartSnapshot(
          {
            xValues: rawSteps.map((s) => (isValidKinematicsStep(s) ? s.x : null)),
            yValues: rawSteps.map((s) => (isValidKinematicsStep(s) ? s.y : null)),
            xLabel: 'Horizontal Position X (m)',
            yLabel: 'Vertical Position Y (m)',
            title: options?.customTitle || `Orthographic Front Elevation (X-Y) - ${track.name}`,
            subtitle: `Front Elevation Projection | N = ${valid3DSteps.length} frames${baselineStr}${dltStr}`,
            traceLabel: 'Front Projection (X-Y)',
            strokeColor: options?.customAccentColor || '#1D4ED8',
            forceZeroOrigin: options?.forceZeroOrigin === true,
          },
          width,
          height
        ) || ''
      );
    }
    if (viewPreset === 'side-zy') {
      return (
        renderPublicationLightChartSnapshot(
          {
            xValues: rawSteps.map((s) =>
              isValidKinematicsStep(s) && !s.isMonocularOnly && Number.isFinite(s.z ?? 0) ? (s.z ?? 0) : null
            ),
            yValues: rawSteps.map((s) =>
              isValidKinematicsStep(s) && !s.isMonocularOnly ? s.y : null
            ),
            xLabel: 'Depth / Crossrange Z (m)',
            yLabel: 'Vertical Position Y (m)',
            title: options?.customTitle || `Orthographic Side Profile (Z-Y) - ${track.name}`,
            subtitle: `Side Profile Projection | N = ${valid3DSteps.length} frames${baselineStr}${dltStr}`,
            traceLabel: 'Side Profile (Z-Y)',
            strokeColor: options?.customAccentColor || '#0F766E',
            forceZeroOrigin: options?.forceZeroOrigin === true,
          },
          width,
          height
        ) || ''
      );
    }
    // top-xz
    return (
      renderPublicationLightChartSnapshot(
        {
          xValues: rawSteps.map((s) =>
            isValidKinematicsStep(s) && !s.isMonocularOnly ? s.x : null
          ),
          yValues: rawSteps.map((s) =>
            isValidKinematicsStep(s) && !s.isMonocularOnly && Number.isFinite(s.z ?? 0) ? (s.z ?? 0) : null
          ),
          xLabel: 'Downrange Position X (m)',
          yLabel: 'Crossrange / Depth Z (m)',
          title: options?.customTitle || `Orthographic Top-Down Plan View (X-Z) - ${track.name}`,
          subtitle: `Top-Down Ground Track | N = ${valid3DSteps.length} frames${baselineStr}${dltStr}`,
          traceLabel: 'Ground Track (X-Z)',
          strokeColor: options?.customAccentColor || '#B45309',
          forceZeroOrigin: options?.forceZeroOrigin === true,
        },
        width,
        height
      ) || ''
    );
  }

  const created = createSafeCanvas2D(width, height);
  if (!created) return '';
  const { canvas, ctx } = created;

  // Resolve preset or custom camera Azimuth & Elevation
  const presetAngles: Record<string, { az: number; el: number; color: string; tag: string }> = {
    isometric: { az: 45, el: 30, color: '#1D4ED8', tag: 'Isometric 3D' },
    'oblique-rear': { az: 135, el: 25, color: '#0F766E', tag: 'Rear Oblique 3D' },
    'oblique-front-left': { az: 315, el: 25, color: '#7C3AED', tag: 'Front-Left Oblique 3D' },
    'high-oblique': { az: 45, el: 60, color: '#B45309', tag: 'High Bird-Eye 3D' },
  };
  const presetCfg = presetAngles[viewPreset] || presetAngles.isometric;
  const azDeg = options?.azimuthDeg !== undefined && Number.isFinite(options.azimuthDeg) ? options.azimuthDeg : presetCfg.az;
  const elDeg = options?.elevationDeg !== undefined && Number.isFinite(options.elevationDeg) ? options.elevationDeg : presetCfg.el;

  // Always render crisp Publication Light white-paper 3D plot for official Word PDFs
  const bgColor = '#FFFFFF';
  const textColor = '#000000';
  const subtextColor = '#444444';
  const gridColor = '#D4D4D4';
  const trackColor = options?.customAccentColor || presetCfg.color;

  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, width, height);

  // Outer publication frame
  ctx.strokeStyle = '#CCCCCC';
  ctx.lineWidth = 1;
  ctx.strokeRect(1, 1, width - 2, height - 2);

  // Title
  ctx.fillStyle = textColor;
  ctx.font = 'bold 16px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'left';
  const defaultTitle = `${presetCfg.tag} (Az ${azDeg.toFixed(0)} deg, El ${elDeg.toFixed(0)} deg) - ${track.name}`;
  ctx.fillText(sanitizeWinAnsiAscii(options?.customTitle || defaultTitle), 36, 30);

  ctx.fillStyle = subtextColor;
  ctx.font = '11.5px Helvetica, Arial, sans-serif';
  const baselineStr = triangulation?.baselineMeters ? ` | Baseline: ${triangulation.baselineMeters.toFixed(2)} m` : '';
  const dltStr = triangulation?.meanResidualMeters
    ? ` | DLT Residual: ${(triangulation.meanResidualMeters * 1000).toFixed(2)} mm`
    : '';
  const frameTag = verticalAxis === 'z-down' ? 'NED (+Z Down)' : 'World (+Y Up)';
  ctx.fillText(
    sanitizeWinAnsiAscii(`Az ${azDeg.toFixed(0)} deg, El ${elDeg.toFixed(0)} deg | ${frameTag} | N = ${valid3DSteps.length} valid frames${baselineStr}${dltStr}`),
    36,
    49
  );

  if (valid3DSteps.length === 0) {
    ctx.fillStyle = subtextColor;
    ctx.font = 'italic 13px Helvetica, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No valid 3D spatial points recorded', width / 2, height / 2);
    return canvas.toDataURL('image/png');
  }

  // Map physical coordinates (x, y, z) -> display 3D box (u = ground1, v = ground2, h = vertical UP)
  // Standard 3D stereo matches ThreeDTrajectoryView: ground = (X, Z), vertical UP = +Y
  // 6-DOF NED_Z_DOWN: ground = (X, Y), vertical UP = -Z (so +Z drop visibly falls downward)
  const toDisplayBox = (x: number, y: number, z: number) =>
    verticalAxis === 'z-down'
      ? { u: x, v: y, h: -z }
      : { u: x, v: z, h: y };

  const mappedPts = valid3DSteps.map((s) => toDisplayBox(s.x, s.y, s.z ?? 0));
  const us = mappedPts.map((p) => p.u);
  const vs = mappedPts.map((p) => p.v);
  const hs = mappedPts.map((p) => p.h);

  let minU = Math.min(...us);
  let maxU = Math.max(...us);
  let minV = Math.min(...vs);
  let maxV = Math.max(...vs);
  let minH = Math.min(...hs);
  let maxH = Math.max(...hs);

  if (options?.forceZeroOrigin) {
    minU = Math.min(0, minU);
    minV = Math.min(0, minV);
    minH = Math.min(0, minH);
  }

  const rangeU = Math.max(0.1, maxU - minU);
  const rangeV = Math.max(0.1, maxV - minV);
  const rangeH = Math.max(0.1, maxH - minH);
  const midU = (minU + maxU) / 2;
  const midV = (minV + maxV) / 2;
  const midH = (minH + maxH) / 2;
  const maxSpan = Math.max(rangeU, rangeV, rangeH);

  // True 3D camera rotation (azimuth around vertical h-axis, then elevation pitch)
  const azRad = (azDeg * Math.PI) / 180;
  const elRad = (elDeg * Math.PI) / 180;
  const cosAz = Math.cos(azRad);
  const sinAz = Math.sin(azRad);
  const cosEl = Math.cos(elRad);
  const sinEl = Math.sin(elRad);

  const centerScreenX = width * 0.50;
  const centerScreenY = height * 0.56;
  const scale3D = (Math.min(width, height) * 0.50) / maxSpan;

  const projectBox = (u: number, v: number, h: number) => {
    const cu = u - midU;
    const cv = v - midV;
    const ch = h - midH;
    const rx = cu * cosAz - cv * sinAz;
    const ry = cu * sinAz + cv * cosAz;
    const sx = centerScreenX + rx * scale3D;
    const sy = centerScreenY + (ry * sinEl - ch * cosEl) * scale3D;
    return { sx, sy };
  };

  // Ground plane grid at h = minH
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 0.9;
  ctx.setLineDash([3, 4]);
  const gridSteps = 4;
  for (let i = 0; i <= gridSteps; i++) {
    const gu = minU + (i / gridSteps) * rangeU;
    const p1 = projectBox(gu, minV, minH);
    const p2 = projectBox(gu, maxV, minH);
    ctx.beginPath();
    ctx.moveTo(p1.sx, p1.sy);
    ctx.lineTo(p2.sx, p2.sy);
    ctx.stroke();
  }
  for (let j = 0; j <= gridSteps; j++) {
    const gv = minV + (j / gridSteps) * rangeV;
    const p1 = projectBox(minU, gv, minH);
    const p2 = projectBox(maxU, gv, minH);
    ctx.beginPath();
    ctx.moveTo(p1.sx, p1.sy);
    ctx.lineTo(p2.sx, p2.sy);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Axes
  const o0 = projectBox(minU, minV, minH);
  const oU = projectBox(maxU, minV, minH);
  const oV = projectBox(minU, maxV, minH);
  const oH = projectBox(minU, minV, maxH);

  ctx.strokeStyle = '#B91C1C';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(o0.sx, o0.sy);
  ctx.lineTo(oU.sx, oU.sy);
  ctx.stroke();

  ctx.strokeStyle = verticalAxis === 'z-down' ? '#15803D' : '#1D4ED8';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(o0.sx, o0.sy);
  ctx.lineTo(oV.sx, oV.sy);
  ctx.stroke();

  ctx.strokeStyle = verticalAxis === 'z-down' ? '#1D4ED8' : '#15803D';
  ctx.lineWidth = 2.0;
  ctx.beginPath();
  ctx.moveTo(o0.sx, o0.sy);
  ctx.lineTo(oH.sx, oH.sy);
  ctx.stroke();

  ctx.font = 'bold 11px Courier New, monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#B91C1C';
  ctx.fillText(`+X (${maxU.toFixed(2)} m)`, oU.sx + 6, oU.sy + 4);
  if (verticalAxis === 'z-down') {
    ctx.fillStyle = '#15803D';
    ctx.fillText(`+Y (${maxV.toFixed(2)} m)`, oV.sx + 6, oV.sy + 4);
    ctx.fillStyle = '#1D4ED8';
    ctx.fillText(`-Z Up (Z=${(-maxH).toFixed(2)} m)`, oH.sx - 36, oH.sy - 10);
  } else {
    ctx.fillStyle = '#1D4ED8';
    ctx.fillText(`+Z (${maxV.toFixed(2)} m)`, oV.sx + 6, oV.sy + 4);
    ctx.fillStyle = '#15803D';
    ctx.fillText(`+Y Up (${maxH.toFixed(2)} m)`, oH.sx - 24, oH.sy - 10);
  }

  // Ground shadow projection on h = minH
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.45)';
  ctx.lineWidth = 1.3;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  mappedPts.forEach((pt, idx) => {
    const sp = projectBox(pt.u, pt.v, minH);
    if (idx === 0) ctx.moveTo(sp.sx, sp.sy);
    else ctx.lineTo(sp.sx, sp.sy);
  });
  ctx.stroke();
  ctx.setLineDash([]);

  // Vertical drop stems
  const dropStep = Math.max(1, Math.floor(mappedPts.length / 8));
  mappedPts.forEach((pt, idx) => {
    if (idx % dropStep === 0 || idx === mappedPts.length - 1) {
      const topP = projectBox(pt.u, pt.v, pt.h);
      const botP = projectBox(pt.u, pt.v, minH);
      ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(topP.sx, topP.sy);
      ctx.lineTo(botP.sx, botP.sy);
      ctx.stroke();
    }
  });

  // 3D trajectory path
  ctx.strokeStyle = trackColor;
  ctx.lineWidth = 2.8;
  ctx.beginPath();
  mappedPts.forEach((pt, idx) => {
    const p = projectBox(pt.u, pt.v, pt.h);
    if (idx === 0) ctx.moveTo(p.sx, p.sy);
    else ctx.lineTo(p.sx, p.sy);
  });
  ctx.stroke();

  // Markers
  const markerStride = Math.max(1, Math.floor(valid3DSteps.length / 35));
  valid3DSteps.forEach((step, idx) => {
    const isEnd = idx === 0 || idx === valid3DSteps.length - 1;
    if (!isEnd && idx % markerStride !== 0) return;
    const pt = mappedPts[idx];
    const p = projectBox(pt.u, pt.v, pt.h);
    ctx.fillStyle = idx === 0 ? '#15803D' : idx === valid3DSteps.length - 1 ? '#B91C1C' : trackColor;
    ctx.beginPath();
    ctx.arc(p.sx, p.sy, isEnd ? 5 : 2.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    if (isEnd) {
      ctx.fillStyle = textColor;
      ctx.font = 'bold 10.5px Courier New, monospace';
      ctx.textAlign = 'left';
      const label =
        verticalAxis === 'z-down'
          ? `F${step.frame} [Z=${(step.z ?? 0).toFixed(2)} m]`
          : `F${step.frame} [Y=${step.y.toFixed(2)}, Z=${(step.z ?? 0).toFixed(2)} m]`;
      ctx.fillText(label, p.sx + 7, p.sy - 4);
    }
  });

  return canvas.toDataURL('image/png');
}

// ============================================================================
// OFFICIAL WORD-STYLE MULTI-PAGE TECHNICAL PDF BUILDER
// ============================================================================

function formatSnapshotMetaLine(snap: ReportSnapshotItem): string {
  const parts: string[] = [];
  if (snap.frameIndex !== undefined) {
    parts.push(`Frame ${snap.frameIndex}`);
  }
  if (snap.timestampSec !== undefined && Number.isFinite(snap.timestampSec)) {
    parts.push(`t = ${snap.timestampSec.toFixed(4)} s`);
  }
  parts.push(getSnapshotKindLabel(snap.kind));
  return parts.join(' | ');
}

/**
 * Places an ordered list of snapshots into the PDF respecting each item's
 * layout choice ('full-1up', 'pair-2up', 'grid-2x2') with sequential figure numbers.
 */
async function renderSnapshotSequence(
  engine: WordPdfDocumentEngine,
  snaps: ReportSnapshotItem[],
  figurePrefix: string
): Promise<void> {
  let figNum = 1;
  let i = 0;

  while (i < snaps.length) {
    const current = snaps[i];
    if (current.layout === 'full-1up') {
      const fig: WordFigureInput = {
        dataUrl: current.dataUrl,
        figureNumber: `Figure ${figurePrefix}.${figNum++}`,
        title: current.title || getSnapshotKindLabel(current.kind),
        caption: current.caption || undefined,
        metaLine: formatSnapshotMetaLine(current),
      };
      await engine.addFigureRow([fig], 1, 285);
      i += 1;
      continue;
    }

    // Group consecutive pair-2up / grid-2x2 items into aligned 2-column rows
    const rowItems: ReportSnapshotItem[] = [current];
    if (i + 1 < snaps.length && snaps[i + 1].layout !== 'full-1up') {
      rowItems.push(snaps[i + 1]);
      i += 2;
    } else {
      i += 1;
    }

    const maxH = rowItems.every((item) => item.layout === 'grid-2x2') ? 155 : 195;

    const rowFigs: WordFigureInput[] = rowItems.map((item) => ({
      dataUrl: item.dataUrl,
      figureNumber: `Figure ${figurePrefix}.${figNum++}`,
      title: item.title || getSnapshotKindLabel(item.kind),
      caption: item.caption || undefined,
      metaLine: formatSnapshotMetaLine(item),
    }));

    // Always pass columns = 2 so a lone trailing pair-2up / grid-2x2 item flushes cleanly
    // at 2-column slot width without stretching horizontally across the page.
    await engine.addFigureRow(rowFigs, 2, maxH);
  }
}

export function buildTelemetryTableSpec(
  analysisMode: AnalysisMode,
  selectedRows: ReturnType<typeof selectTelemetryTableRows>,
  isDltCalibrated?: boolean
): { columns: WordTableColumn[]; rows: string[][] } {
  const fmt = (val: number | undefined | null, digits: number = 3): string =>
    val !== undefined && val !== null && Number.isFinite(val) ? val.toFixed(digits) : '--';

  const fmtFrameTag = (step: ReturnType<typeof selectTelemetryTableRows>[number]['step'], markers: string[]): string => {
    const allTags = [...(markers || [])];
    if ((step.rejected || step.valid === false) && !allTags.includes('REJ')) {
      allTags.push('REJ');
    } else if (step.isMonocularOnly && !allTags.includes('MONO')) {
      allTags.push('MONO');
    }
    if (allTags.length === 0) return String(step.frame);
    const tag = allTags.slice(0, 2).map((m) => `[${m}]`).join(' ');
    return `${step.frame} ${tag}`;
  };

  if (analysisMode === '6DOF') {
    // Columns sum strictly to 451.28 pt
    const columns: WordTableColumn[] = [
      { header: 'Frame / Tag', width: 68, align: 'left', mono: true },
      { header: 'Time (s)', width: 46, align: 'right', mono: true },
      { header: 'X (m)', width: 42, align: 'right', mono: true },
      { header: 'Y (m)', width: 42, align: 'right', mono: true },
      { header: 'Z (m)', width: 42, align: 'right', mono: true },
      { header: 'Pitch (deg)', width: 46, align: 'right', mono: true },
      { header: 'Yaw (deg)', width: 44, align: 'right', mono: true },
      { header: 'Roll (deg)', width: 44, align: 'right', mono: true },
      { header: 'Err %', width: 38, align: 'right', mono: true },
      { header: 'Acc %', width: 39.28, align: 'right', mono: true },
    ];
    const rows = selectedRows.map((r) => {
      const ok = isValidKinematicsStep(r.step);
      return [
        fmtFrameTag(r.step, r.markers),
        fmt(resolveStepEventTimeSec(r.step), 4),
        ok ? fmt(r.step.x, 3) : '--',
        ok ? fmt(r.step.y, 3) : '--',
        ok && !r.step.isMonocularOnly ? fmt(r.step.z, 3) : '--',
        ok ? fmt(r.step.pitch ?? r.step.elevationDeg, 2) : '--',
        ok ? fmt(r.step.yaw ?? r.step.azimuthDeg, 2) : '--',
        ok ? fmt(r.step.rollDeg ?? r.step.roll, 2) : '--',
        r.errorPct !== null && Number.isFinite(r.errorPct) ? `${r.errorPct.toFixed(2)}%` : '--',
        r.accuracyPct !== null && Number.isFinite(r.accuracyPct) ? `${r.accuracyPct.toFixed(1)}%` : '--',
      ];
    });
    return { columns, rows };
  }

  if (analysisMode === '3D') {
    // Columns sum strictly to 451.28 pt
    const columns: WordTableColumn[] = [
      { header: 'Frame / Tag', width: 68, align: 'left', mono: true },
      { header: 'Time (s)', width: 46, align: 'right', mono: true },
      { header: 'X (m)', width: 42, align: 'right', mono: true },
      { header: 'Y (m)', width: 42, align: 'right', mono: true },
      { header: 'Z (m)', width: 42, align: 'right', mono: true },
      { header: '|v| (m/s)', width: 46, align: 'right', mono: true },
      { header: '|a| (m/s^2)', width: 48, align: 'right', mono: true },
      { header: 'Res (px)', width: 41, align: 'right', mono: true },
      { header: 'Err %', width: 38, align: 'right', mono: true },
      { header: 'Acc %', width: 38.28, align: 'right', mono: true },
    ];
    const rows = selectedRows.map((r) => {
      const ok = isValidKinematicsStep(r.step);
      const has3D = ok && !r.step.isMonocularOnly;
      const reprojPx = has3D ? resolveStepReprojPx(r.step) : null;
      const resCell =
        isDltCalibrated === false
          ? 'N/A'
          : reprojPx !== null
          ? reprojPx.toFixed(2)
          : '--';
      return [
        fmtFrameTag(r.step, r.markers),
        fmt(resolveStepEventTimeSec(r.step), 4),
        ok ? fmt(r.step.x, 3) : '--',
        ok ? fmt(r.step.y, 3) : '--',
        has3D ? fmt(r.step.z, 3) : '--',
        ok ? fmt(r.step.v, 2) : '--',
        ok ? fmt(r.step.a, 1) : '--',
        resCell,
        r.errorPct !== null && Number.isFinite(r.errorPct) ? `${r.errorPct.toFixed(2)}%` : '--',
        r.accuracyPct !== null && Number.isFinite(r.accuracyPct) ? `${r.accuracyPct.toFixed(1)}%` : '--',
      ];
    });
    return { columns, rows };
  }

  // 2D Mode — columns sum strictly to 451.28 pt
  const columns: WordTableColumn[] = [
    { header: 'Frame / Tag', width: 70, align: 'left', mono: true },
    { header: 'Time (s)', width: 48, align: 'right', mono: true },
    { header: 'X (m)', width: 44, align: 'right', mono: true },
    { header: 'Y (m)', width: 44, align: 'right', mono: true },
    { header: 'Vx (m/s)', width: 45, align: 'right', mono: true },
    { header: 'Vy (m/s)', width: 45, align: 'right', mono: true },
    { header: '|v| (m/s)', width: 45, align: 'right', mono: true },
    { header: '|a| (m/s^2)', width: 46, align: 'right', mono: true },
    { header: 'Err %', width: 32, align: 'right', mono: true },
    { header: 'Acc %', width: 32.28, align: 'right', mono: true },
  ];
  const rows = selectedRows.map((r) => {
    const ok = isValidKinematicsStep(r.step);
    return [
      fmtFrameTag(r.step, r.markers),
      fmt(resolveStepEventTimeSec(r.step), 4),
      ok ? fmt(r.step.x, 3) : '--',
      ok ? fmt(r.step.y, 3) : '--',
      ok ? fmt(r.step.vx, 2) : '--',
      ok ? fmt(r.step.vy, 2) : '--',
      ok ? fmt(r.step.v, 2) : '--',
      ok ? fmt(r.step.a, 1) : '--',
      r.errorPct !== null && Number.isFinite(r.errorPct) ? `${r.errorPct.toFixed(1)}%` : '--',
      r.accuracyPct !== null && Number.isFinite(r.accuracyPct) ? `${r.accuracyPct.toFixed(1)}%` : '--',
    ];
  });
  return { columns, rows };
}

/**
 * Complementary Table 6.2: Extended Velocity, Acceleration, Load Factor (G), Mach & Kinetic Energy.
 * Column widths sum strictly to CONTENT_WIDTH_PT (451.28 pt) across all analysis modes.
 */
export function buildExtendedKinematicsTableSpec(
  analysisMode: AnalysisMode,
  selectedRows: ReturnType<typeof selectTelemetryTableRows>,
  massKg: number = 1.0,
  soundSpeedMps?: number
): { columns: WordTableColumn[]; rows: string[][] } {
  const safeMass = Number.isFinite(massKg) && massKg > 0 ? massKg : 1.0;
  const localSoundSpeed = resolveSoundSpeedMps(soundSpeedMps);
  const fmt = (val: number | undefined | null, digits: number = 2): string =>
    val !== undefined && val !== null && Number.isFinite(val) ? val.toFixed(digits) : '--';

  const is3D = analysisMode === '3D' || analysisMode === '6DOF';

  if (is3D) {
    // Columns sum strictly to 451.28 pt
    const columns: WordTableColumn[] = [
      { header: 'Frame', width: 40, align: 'left', mono: true },
      { header: 'Time (s)', width: 45, align: 'right', mono: true },
      { header: 'Vx', width: 39, align: 'right', mono: true },
      { header: 'Vy', width: 39, align: 'right', mono: true },
      { header: 'Vz', width: 39, align: 'right', mono: true },
      { header: '|v|', width: 41, align: 'right', mono: true },
      { header: 'Ax', width: 38, align: 'right', mono: true },
      { header: 'Ay', width: 38, align: 'right', mono: true },
      { header: 'Az', width: 38, align: 'right', mono: true },
      { header: 'G-Load', width: 36, align: 'right', mono: true },
      { header: 'Mach', width: 30, align: 'right', mono: true },
      { header: 'KE (J)', width: 28.28, align: 'right', mono: true },
    ];
    const rows = selectedRows.map((r) => {
      const ok = isValidKinematicsStep(r.step);
      const has3D = ok && !r.step.isMonocularOnly;
      const v = ok && typeof r.step.v === 'number' && Number.isFinite(r.step.v) ? r.step.v : null;
      const a = ok && typeof r.step.a === 'number' && Number.isFinite(r.step.a) ? Math.abs(r.step.a) : null;
      return [
        String(r.step.frame),
        fmt(resolveStepEventTimeSec(r.step), 4),
        ok ? fmt(r.step.vx, 2) : '--',
        ok ? fmt(r.step.vy, 2) : '--',
        has3D ? fmt(r.step.vz, 2) : '--',
        fmt(v, 2),
        ok ? fmt(r.step.ax, 1) : '--',
        ok ? fmt(r.step.ay, 1) : '--',
        has3D ? fmt(r.step.az, 1) : '--',
        a !== null ? (a / 9.80665).toFixed(2) : '--',
        v !== null ? (Math.abs(v) / localSoundSpeed).toFixed(2) : '--',
        v !== null ? (0.5 * safeMass * v * v).toFixed(1) : '--',
      ];
    });
    return { columns, rows };
  }

  // 2D Extended Kinematics Table — sums strictly to 451.28 pt
  const columns: WordTableColumn[] = [
    { header: 'Frame', width: 44, align: 'left', mono: true },
    { header: 'Time (s)', width: 48, align: 'right', mono: true },
    { header: 'Vx (m/s)', width: 48, align: 'right', mono: true },
    { header: 'Vy (m/s)', width: 48, align: 'right', mono: true },
    { header: '|v| (m/s)', width: 48, align: 'right', mono: true },
    { header: 'Ax (m/s^2)', width: 48, align: 'right', mono: true },
    { header: 'Ay (m/s^2)', width: 48, align: 'right', mono: true },
    { header: 'G-Load', width: 40, align: 'right', mono: true },
    { header: 'Mach', width: 36, align: 'right', mono: true },
    { header: 'KE (J)', width: 43.28, align: 'right', mono: true },
  ];
  const rows = selectedRows.map((r) => {
    const ok = isValidKinematicsStep(r.step);
    const v = ok && typeof r.step.v === 'number' && Number.isFinite(r.step.v) ? r.step.v : null;
    const a = ok && typeof r.step.a === 'number' && Number.isFinite(r.step.a) ? Math.abs(r.step.a) : null;
    return [
      String(r.step.frame),
      fmt(resolveStepEventTimeSec(r.step), 4),
      ok ? fmt(r.step.vx, 2) : '--',
      ok ? fmt(r.step.vy, 2) : '--',
      fmt(v, 2),
      ok ? fmt(r.step.ax, 2) : '--',
      ok ? fmt(r.step.ay, 2) : '--',
      a !== null ? (a / 9.80665).toFixed(2) : '--',
      v !== null ? (Math.abs(v) / localSoundSpeed).toFixed(3) : '--',
      v !== null ? (0.5 * safeMass * v * v).toFixed(1) : '--',
    ];
  });
  return { columns, rows };
}

/**
 * Complementary Table 6.3: Per-Frame 6-DOF Angular Rates (deg/s), Angular Accelerations (deg/s^2),
 * PnP Reprojection RMSE (px) & Minimum Virtual Clearance (mm).
 * Column widths sum strictly to CONTENT_WIDTH_PT (451.28 pt).
 */
export function buildSixDofExtendedTableSpec(
  allSteps: Track['steps'],
  selectedRows: ReturnType<typeof selectTelemetryTableRows>
): { columns: WordTableColumn[]; rows: string[][] } {
  const validSteps = (allSteps || []).filter(isValidKinematicsStep);
  const rates = computeSixDofAngularRates(allSteps || []);
  const rateByStepRef = new Map<
    Track['steps'][number],
    { wr: number; wp: number; wy: number; ar: number; ap: number; ay: number }
  >();
  validSteps.forEach((s, idx) => {
    rateByStepRef.set(s, {
      wr: rates.rollRates[idx] ?? 0,
      wp: rates.pitchRates[idx] ?? 0,
      wy: rates.yawRates[idx] ?? 0,
      ar: rates.rollAccels[idx] ?? 0,
      ap: rates.pitchAccels[idx] ?? 0,
      ay: rates.yawAccels[idx] ?? 0,
    });
  });

  // Columns sum strictly to 451.28 pt
  const columns: WordTableColumn[] = [
    { header: 'Frame', width: 38, align: 'left', mono: true },
    { header: 'Time (s)', width: 45, align: 'right', mono: true },
    { header: 'wRoll', width: 45, align: 'right', mono: true },
    { header: 'wPitch', width: 45, align: 'right', mono: true },
    { header: 'wYaw', width: 45, align: 'right', mono: true },
    { header: 'aRoll', width: 46, align: 'right', mono: true },
    { header: 'aPitch', width: 46, align: 'right', mono: true },
    { header: 'aYaw', width: 46, align: 'right', mono: true },
    { header: 'RMSE(px)', width: 45, align: 'right', mono: true },
    { header: 'MinClr(mm)', width: 50.28, align: 'right', mono: true },
  ];

  const fmt = (val: number | undefined | null, digits: number = 1): string =>
    typeof val === 'number' && Number.isFinite(val) ? val.toFixed(digits) : '--';

  const rows = selectedRows.map((r) => {
    const ok = isValidKinematicsStep(r.step);
    const derived = ok ? rateByStepRef.get(r.step) : undefined;
    let minClrMm: number | null = null;
    if (ok && r.step.virtualPoints) {
      for (const vp of Object.values(r.step.virtualPoints)) {
        const d = resolveVirtualPointClearanceM(
          vp as { x: number; y: number; z: number; clearanceM?: number; clearanceMeters?: number }
        );
        if (d !== null && (minClrMm === null || d * 1000 < minClrMm)) {
          minClrMm = d * 1000;
        }
      }
    }
    return [
      String(r.step.frame),
      fmt(resolveStepEventTimeSec(r.step), 4),
      derived ? fmt(derived.wr, 1) : '--',
      derived ? fmt(derived.wp, 1) : '--',
      derived ? fmt(derived.wy, 1) : '--',
      derived ? fmt(derived.ar, 0) : '--',
      derived ? fmt(derived.ap, 0) : '--',
      derived ? fmt(derived.ay, 0) : '--',
      ok ? fmt(r.step.reprojectionRMSE, 2) : '--',
      minClrMm !== null ? minClrMm.toFixed(1) : '--',
    ];
  });

  return { columns, rows };
}

/**
 * Primary Official Word-Style Technical PDF Builder.
 * Produces pure white-paper A4 engineering documentation with crisp Arial/Helvetica
 * typography, automated value-driven commentary, arbitrary curated snapshot grids,
 * and multi-page repeating-header certified telemetry tables.
 */
export async function buildDefenseTechnicalPdfBytes(
  params: DefenseTechnicalPdfParams
): Promise<DefenseTechnicalPdfResult> {
  const {
    config,
    track,
    allTracks,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig = DEFAULT_GRAPH_CONFIG,
    media,
    frameMetaCam1,
    frameMetaCam2,
    snapshots = [],
    autoGraphSnapshots = [],
    metrologyProfile,
    traceability,
    ambientEnvironment,
    provenanceHashes,
    auditTrail,
    referenceSensor,
    telemetrySnapshot,
  } = params;

  const narrative = buildReportNarrativePackage({
    track,
    allTracks,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig,
    media,
    testArticle: config.testArticle,
    frameMetaCam1,
    frameMetaCam2,
    metrologyProfile,
    traceability,
    ambientEnvironment,
    provenanceHashes,
    auditTrail,
    referenceSensor,
    telemetrySnapshot,
  });

  const engine = await WordPdfDocumentEngine.create();
  const issueDate = params.now ? params.now() : new Date();
  const generatedDateTime = formatIstTimestamp(issueDate);
  const testDate =
    traceability?.testDateIso || config.testDate || generatedDateTime.slice(0, 10);

  const documentTitle = config.documentTitle?.trim() || `${track.name} - Optical Trajectory Analysis Report`;
  const gradeDisplay = formatMetrologyGradeDisplay(
    narrative.errorReport.metrologyGrade,
    narrative.errorReport.metrologyGradeLabel
  );
  const subtitle =
    config.documentSubtitle?.trim() ||
    `${narrative.analysisModeLabel} | Track: ${track.name} | ${gradeDisplay}`;
  const logoImage = await engine.addEmbeddedLogo(config.organizationLogoDataUrl);

  const renderCustomSectionsFor = (placement: ReportCustomSection['placement'], prefixNum: string) => {
    const matching = (config.customSections || []).filter(
      (cs) => cs.placement === placement && (cs.title.trim().length > 0 || cs.body.trim().length > 0)
    );
    matching.forEach((cs, idx) => {
      engine.addSubheading(`${prefixNum}.${idx + 1}`, cs.title.trim() || 'Additional Technical Notes');
      const paragraphs = cs.body
        .split(/\r?\n\s*\r?\n/)
        .map((p) => p.trim())
        .filter(Boolean);
      if (paragraphs.length === 0 && cs.body.trim()) {
        engine.addParagraph(cs.body.trim());
      } else {
        for (const p of paragraphs) {
          engine.addParagraph(p);
        }
      }
    });
  };

  // =========================================================================
  // COVER PAGE OR COMPACT PAGE 1 TITLE BLOCK (OPTION 1 DEFAULT)
  // =========================================================================
  if (config.includeDedicatedCoverPage) {
    engine.addDedicatedCoverPage({
      classification: config.classification || 'UNCLASSIFIED // TECHNICAL REPORT',
      documentTitle,
      subtitle,
      testId: config.testId || 'TRK-RUN-01',
      programOrContract: config.programOrContract,
      distributionStatement: config.distributionStatement,
      softwareClassification: SOFTWARE_CLASSIFICATION,
      facility: config.facility || 'Optical Test Range Facility',
      author: config.author || 'Optical Metrology Analyst',
      reviewer: config.reviewerName || 'Metrology / QA Reviewer',
      testDate,
      issuedIstTimestamp: generatedDateTime,
      softwareVersion: APP_VERSION,
      activeProfileId: narrative.activeProfileId,
      analysisModeLabel: narrative.analysisModeLabel,
      verdictSummary: narrative.section1VerdictBanner,
      logoImage,
    });
  } else {
    const irigOrigin =
      media?.irigOriginIso ||
      triangulation?.syncConfig?.irigOriginIso ||
      'Relative Frame Clock';
    const metaRows: Array<[string, string, string, string]> = [
      ['Document ID', config.testId || 'TRK-RUN-01', 'Test Date / Rev', `${testDate} | ${config.revision || 'Rev 1.0'}`],
      ['Issued (IST)', generatedDateTime, 'Software / Profile', `v${APP_VERSION} | ${narrative.activeProfileId}`],
      ['Facility', config.facility || 'Optical Test Range', 'Prepared By', config.author || 'Optical Metrology Analyst'],
      ['Analysis Mode', narrative.analysisModeLabel, 'Target Track', `${track.name} (m = ${(track.mass ?? 1).toFixed(3)} kg)`],
      [
        'Sample Rate',
        `${(clip.fps || 30).toLocaleString()} fps capture${
          clip.playbackFps && Math.abs(clip.playbackFps - (clip.fps || 30)) > 0.5
            ? ` (${clip.playbackFps} fps container)`
            : ''
        } (${track.steps.length} pts)`,
        'Time Reference',
        irigOrigin,
      ],
    ];
    if (config.programOrContract && config.programOrContract.trim().length > 0) {
      metaRows.push([
        'Program / Ref.',
        config.programOrContract.trim(),
        'Reviewed By',
        config.reviewerName || 'Metrology / QA Reviewer',
      ]);
    }
    engine.addCompactTitleBlock({
      classification: config.classification || 'UNCLASSIFIED // TECHNICAL REPORT',
      documentTitle,
      subtitle,
      metaRows,
      logoImage,
      distributionStatement: config.distributionStatement,
      softwareClassification: SOFTWARE_CLASSIFICATION,
    });
  }

  // Separate included snapshots cleanly into Section 4 plots vs Section 5 visual evidence
  const includedSnapshots = snapshots.filter((s) => s.included && Boolean(s.dataUrl));
  const curatedGraphSnaps = includedSnapshots.filter(
    (s) => s.kind === 'trajectory-graph' || s.kind === 'spatial-3d'
  );
  const curatedVisualSnaps = includedSnapshots.filter(
    (s) => s.kind !== 'trajectory-graph' && s.kind !== 'spatial-3d'
  );

  // =========================================================================
  // SECTION 1.0 EXECUTIVE SUMMARY & METROLOGY VERDICT
  // =========================================================================
  if (config.sections.section1ExecutiveSummary) {
    engine.addSectionHeading('1.0', 'Executive Summary & Metrology Verdict');
    const customExec = config.executiveSummaryOverride?.trim();
    if (customExec) {
      const execParas = customExec
        .split(/\r?\n\s*\r?\n/)
        .map((p) => p.trim())
        .filter(Boolean);
      for (const para of execParas) {
        engine.addParagraph(para);
      }
    } else {
      for (const para of narrative.section1Paragraphs) {
        engine.addParagraph(para);
      }
    }
    engine.addSummaryNoticeBox('NABL-141 / JCGM 100 CONFORMITY VERDICT', narrative.section1VerdictBanner);
    engine.addSummaryNoticeBox(
      'IS/ISO/IEC 17025:2017 CLAUSE 7.8.2.1 MANDATORY DISCLOSURES',
      `Method Deviations / Exclusions (IS/ISO/IEC 17025 Cl. 7.8.2.1): ${narrative.methodDeviationsStatement} | ${narrative.testItemScopeStatement} | ${narrative.nonPartialReproductionClause}`
    );
    if (customExec) {
      engine.addParagraph(DECISION_RULE_17025_STATEMENT, { size: 8.6, lineHeight: 12.2, spaceAfter: 6 });
    }
    let sub1 = 1;
    if (config.testObjective && config.testObjective.trim().length > 0) {
      engine.addSubheading(`1.${sub1++}`, 'Test Objective & Scope');
      for (const p of config.testObjective.split(/\r?\n\s*\r?\n/).filter((x) => x.trim())) {
        engine.addParagraph(p.trim());
      }
    }
    if (config.analystNotes && config.analystNotes.trim().length > 0) {
      engine.addSubheading(`1.${sub1++}`, 'Range Engineer & Analyst Observations');
      for (const p of config.analystNotes.split(/\r?\n\s*\r?\n/).filter((x) => x.trim())) {
        engine.addParagraph(p.trim());
      }
    }
    renderCustomSectionsFor('after-exec', `1.${sub1}`);
  }

  // =========================================================================
  // SECTION 2.0 TEST CONFIGURATION, MEDIA & INSTRUMENTATION
  // =========================================================================
  if (config.sections.section2TestConfiguration) {
    engine.addSectionHeading('2.0', 'Test Configuration, Media & Instrumentation');
    engine.addParagraph(narrative.section2Paragraph);
    engine.addTable({
      caption: 'Table 2.1: Optical Acquisition, Timing, Calibration & Signal Processing Parameters',
      columns: [
        { header: 'Configuration Parameter', width: 165, align: 'left' },
        { header: 'Recorded Specification / Value', width: CONTENT_WIDTH_PT - 165, align: 'left', mono: true },
      ],
      rows: narrative.section2ConfigRows,
      fontSize: 8.5,
      headerFontSize: 8.5,
      rowPaddingY: 4,
    });

    let sub2 = 1;
    if (narrative.section2TestArticleRows && narrative.section2TestArticleRows.length > 0) {
      engine.addSubheading(`2.${sub2++}`, 'Test Article, Release Conditions & Range Environment');
      engine.addTable({
        caption: 'Table 2.2: Defense Drop-Test Article & Release Configuration',
        columns: [
          { header: 'Trial / Test Article Parameter', width: 175, align: 'left' },
          { header: 'Recorded Specification', width: CONTENT_WIDTH_PT - 175, align: 'left' },
        ],
        rows: narrative.section2TestArticleRows,
        fontSize: 8.5,
        headerFontSize: 8.5,
        rowPaddingY: 4,
      });
    }
    renderCustomSectionsFor('after-config', `2.${sub2}`);
  }

  // =========================================================================
  // SECTION 3.0 CALIBRATION & UNCERTAINTY ERROR BUDGET
  // =========================================================================
  if (config.sections.section3CalibrationErrorBudget) {
    engine.addSectionHeading('3.0', 'Calibration & Uncertainty Error Budget');
    engine.addSubheading('3.1', 'Spatial Calibration Geometry');
    engine.addParagraph(narrative.section3CalibrationParagraph);

    engine.addSubheading('3.2', 'Uncertainty Propagation & NABL-141 / JCGM 100 GUM Budget');
    engine.addParagraph(narrative.section3ErrorBudgetParagraph);
    engine.addParagraph(
      `Method Deviations / Exclusions (IS/ISO/IEC 17025 Cl. 7.8.2.1): ${narrative.methodDeviationsStatement}`,
      { size: 8.5, lineHeight: 12.0, spaceAfter: 5 }
    );
    if (narrative.errorReport.certificateExpired && narrative.errorReport.certificateExpiryNotice) {
      engine.addSummaryNoticeBox(
        'EXPIRED CALIBRATION CERTIFICATE NOTICE',
        narrative.errorReport.certificateExpiryNotice
      );
    }

    // 7-column NABL-141 / JCGM 100 GUM Budget — widths sum strictly to CONTENT_WIDTH_PT (451.28 pt)
    const gumColumns: WordTableColumn[] = [
      { header: 'Component', width: 98, align: 'left' },
      { header: 'Type / Dist (Div)', width: 70, align: 'left' },
      { header: 'c_i', width: 22, align: 'right', mono: true },
      { header: 'u_i', width: 58, align: 'right', mono: true },
      { header: 'nu_i', width: 28, align: 'right', mono: true },
      { header: 'Var %', width: 36, align: 'right', mono: true },
      { header: 'Physical Basis / Propagation Model', width: CONTENT_WIDTH_PT - 312, align: 'left' },
    ];

    if (narrative.section3BudgetRows.length > 0) {
      engine.addTable({
        caption:
          analysisMode === '6DOF'
            ? 'Table 3.1: Monocular 6-DOF Translational Uncertainty Budget (NABL-141 Issue 04 / JCGM 100 GUM)'
            : 'Table 3.1: NABL-141 Issue 04 / JCGM 100 (GUM) Uncertainty Budget Decomposition',
        columns: gumColumns,
        rows: narrative.section3BudgetRows,
        fontSize: 7.4,
        headerFontSize: 7.5,
        rowPaddingY: 3.6,
      });
    }

    if (narrative.section3RotationalBudgetRows && narrative.section3RotationalBudgetRows.length > 0) {
      engine.addTable({
        caption:
          'Table 3.2: Monocular 6-DOF Rotational Uncertainty Budget (deg, NABL-141 Issue 04 / JCGM 100 GUM)',
        columns: gumColumns,
        rows: narrative.section3RotationalBudgetRows,
        fontSize: 7.4,
        headerFontSize: 7.5,
        rowPaddingY: 3.6,
      });
    }
    renderCustomSectionsFor('after-calibration', '3.3');
  }

  // =========================================================================
  // SECTION 4.0 KINEMATIC & DYNAMIC TRAJECTORY ANALYSIS
  // =========================================================================
  let section4FigureCount = 0;
  if (config.sections.section4KinematicAnalysis) {
    engine.addSectionHeading('4.0', 'Kinematic & Dynamic Trajectory Analysis');
    let sec4Sub = 1;
    let sec4Tbl = 1;

    engine.addSubheading(`4.${sec4Sub++}`, 'Official Engineering Test Data Sheet & Kinematics Summary');
    engine.addParagraph(narrative.section4KinematicsParagraph);

    if (narrative.section4TestConditionsRows.length > 0) {
      engine.addTable({
        caption: `Test Conditions & Metrological Traceability Box (${track.name})`,
        columns: [
          { header: 'Condition / Provenance Field', width: 145, align: 'left' },
          { header: 'Active Certified Setting / Value', width: CONTENT_WIDTH_PT - 145, align: 'left', mono: true },
        ],
        rows: narrative.section4TestConditionsRows,
        fontSize: 7.4,
        headerFontSize: 7.4,
        rowPaddingY: 3.0,
      });
    }

    if (narrative.section4OfficialParameterRows.length > 0) {
      // 10-column Official Engineering Test Data Sheet — widths sum strictly to CONTENT_WIDTH_PT (451.28 pt)
      engine.addTable({
        caption: `Table 4.${sec4Tbl++}: Official Engineering Parameter Summary (${track.name})`,
        columns: [
          { header: 'Parameter', width: 80, align: 'left' },
          { header: 'Unit', width: 28, align: 'center', mono: true },
          { header: 'Init (t0)', width: 38, align: 'right', mono: true },
          { header: 'Mean', width: 38, align: 'right', mono: true },
          { header: 'RMS', width: 38, align: 'right', mono: true },
          { header: 'Min (@ t/F)', width: 60, align: 'right', mono: true },
          { header: 'Peak (@ t/F)', width: 60, align: 'right', mono: true },
          { header: 'Term.', width: 38, align: 'right', mono: true },
          { header: 'Net d', width: 38, align: 'right', mono: true },
          { header: 'Basis', width: CONTENT_WIDTH_PT - 418, align: 'left' },
        ],
        rows: narrative.section4OfficialParameterRows,
        fontSize: 6.6,
        headerFontSize: 6.6,
        rowPaddingY: 3.0,
      });
    } else if (narrative.section4SummaryRows.length > 0) {
      engine.addTable({
        caption: `Table 4.${sec4Tbl++}: Complete Component Kinematics Summary (${track.name})`,
        columns: [
          { header: 'Kinematic Parameter', width: 171.28, align: 'left' },
          { header: 'Minimum', width: 70, align: 'right', mono: true },
          { header: 'Maximum', width: 70, align: 'right', mono: true },
          { header: 'Mean', width: 70, align: 'right', mono: true },
          { header: 'Final', width: 70, align: 'right', mono: true },
        ],
        rows: narrative.section4SummaryRows,
        fontSize: 8.2,
        headerFontSize: 8.2,
        rowPaddingY: 3.6,
      });
    }

    if (narrative.section4SensorAgreementRows && narrative.section4SensorAgreementRows.length > 0) {
      engine.addTable({
        caption: 'Reference Sensor vs. Optical Telemetry Agreement Summary',
        columns: [
          { header: 'Agreement Metric', width: 165, align: 'left' },
          { header: 'Measured Optical vs. Sensor Value', width: CONTENT_WIDTH_PT - 165, align: 'left', mono: true },
        ],
        rows: narrative.section4SensorAgreementRows,
        fontSize: 7.5,
        headerFontSize: 7.5,
        rowPaddingY: 3.2,
      });
    }

    if (config.includeDropTestSummary !== false && narrative.section4DropTestRows.length > 0) {
      engine.addSubheading(`4.${sec4Sub++}`, 'Defense Drop-Test & Ballistic Performance Metrics');
      engine.addTable({
        caption: `Table 4.${sec4Tbl++}: Defense Drop-Test, Release, Impact & Energy Performance Summary (${track.name})`,
        columns: [
          { header: 'Drop-Test / Ballistic Metric', width: 178, align: 'left' },
          { header: 'Measured / Derived Engineering Value', width: CONTENT_WIDTH_PT - 178, align: 'left', mono: true },
        ],
        rows: narrative.section4DropTestRows,
        fontSize: 8.2,
        headerFontSize: 8.2,
        rowPaddingY: 3.6,
      });
    }

    if (narrative.section4SixDofParagraph && narrative.section4SixDofRows) {
      engine.addSubheading(`4.${sec4Sub++}`, '6-DOF Angular Attitude, Rates, Accelerations & Store Separation Clearance');
      engine.addParagraph(narrative.section4SixDofParagraph);
      engine.addTable({
        caption: `Table 4.${sec4Tbl++}: Monocular 6-DOF Attitude, Angular Rate, Angular Acceleration & Pose Quality Extrema`,
        columns: [
          { header: '6-DOF Parameter', width: 171.28, align: 'left' },
          { header: 'Minimum', width: 70, align: 'right', mono: true },
          { header: 'Maximum', width: 70, align: 'right', mono: true },
          { header: 'Mean', width: 70, align: 'right', mono: true },
          { header: 'Final', width: 70, align: 'right', mono: true },
        ],
        rows: narrative.section4SixDofRows,
        fontSize: 8.2,
        headerFontSize: 8.2,
        rowPaddingY: 3.6,
      });

      if (narrative.section4ClearanceEnvelopeRows && narrative.section4ClearanceEnvelopeRows.length > 0) {
        engine.addTable({
          caption: `Table 4.${sec4Tbl++}: Store-to-Pylon Virtual Critical Point Clearance Envelope`,
          columns: [
            { header: 'Critical Store Point', width: 120, align: 'left' },
            { header: 'Min Clr (mm)', width: 64, align: 'right', mono: true },
            { header: 'Min Clr (m)', width: 62, align: 'right', mono: true },
            { header: 'Closest Frame / Time', width: 88, align: 'right', mono: true },
            { header: 'Relative Coords (X, Y, Z)', width: CONTENT_WIDTH_PT - 334, align: 'right', mono: true },
          ],
          rows: narrative.section4ClearanceEnvelopeRows,
          fontSize: 7.9,
          headerFontSize: 8.0,
          rowPaddingY: 3.5,
        });
      }
    }

    if (
      config.includeMultiTrackComparison !== false &&
      narrative.section4MultiTrackRows &&
      narrative.section4MultiTrackRows.length > 1
    ) {
      engine.addSubheading(`4.${sec4Sub++}`, 'Multi-Track Comparative Summary');
      engine.addTable({
        caption: `Table 4.${sec4Tbl++}: Multi-Track Trajectory Comparison Across Recorded Bodies`,
        columns: [
          { header: 'Track / Body', width: 115.28, align: 'left' },
          { header: 'Pts', width: 34, align: 'right', mono: true },
          { header: 'Duration', width: 58, align: 'right', mono: true },
          { header: 'Net Disp.', width: 64, align: 'right', mono: true },
          { header: 'Peak |v|', width: 64, align: 'right', mono: true },
          { header: 'Term. |v|', width: 64, align: 'right', mono: true },
          { header: 'Peak G', width: 52, align: 'right', mono: true },
        ],
        rows: narrative.section4MultiTrackRows,
        fontSize: 8.0,
        headerFontSize: 8.0,
        rowPaddingY: 3.6,
      });
    }

    // Strict routing: trajectory-graph & spatial-3d go exclusively to Section 4 plots (Figure 4.x).
    // Merge curated graph/3D snapshots with any auto-generated graph/3D snapshots cleanly by kind
    // so manually adding 3D views does not suppress auto-included 2D graphs (and vice versa).
    const curated2DGraphs = curatedGraphSnaps.filter((s) => s.kind === 'trajectory-graph');
    const curated3DPlots = curatedGraphSnaps.filter((s) => s.kind === 'spatial-3d');
    const auto2DGraphs = autoGraphSnapshots.filter(
      (s) => s.included && Boolean(s.dataUrl) && s.kind === 'trajectory-graph'
    );
    const auto3DPlots = autoGraphSnapshots.filter(
      (s) => s.included && Boolean(s.dataUrl) && s.kind === 'spatial-3d'
    );
    const plotSnapsToRender = [
      ...(curated3DPlots.length > 0 ? curated3DPlots : auto3DPlots),
      ...(curated2DGraphs.length > 0 ? curated2DGraphs : auto2DGraphs),
    ];

    if (plotSnapsToRender.length > 0) {
      section4FigureCount = plotSnapsToRender.length;
      engine.addSubheading(`4.${sec4Sub++}`, 'Parametric, Multi-View 3D & Time-Series Plots');
      engine.addParagraph(narrative.section4PlotInterpretation);
      await renderSnapshotSequence(engine, plotSnapsToRender, '4');
    }

    renderCustomSectionsFor('after-kinematics', `4.${sec4Sub}`);
  }

  // =========================================================================
  // SECTION 5.0 VISUAL EVIDENCE & ANNOTATED FRAME SNAPSHOTS
  // =========================================================================
  let section5FigureCount = 0;
  if (config.sections.section5VisualSnapshots) {
    engine.addSectionHeading('5.0', 'Visual Evidence & Annotated Frame Snapshots');
    // Strict routing: video-keyframe, stereo-pair, fiducial-zoom, external-reference go
    // exclusively to Section 5.0 (Figure 5.x) — zero duplicate figures across Section 4 and Section 5.
    const section5Snaps = curatedVisualSnaps;
    section5FigureCount = section5Snaps.length;

    if (section5Snaps.length === 0) {
      engine.addParagraph(
        'No visual frame snapshots were selected for inclusion in this export. Refer to Section 4.0 trajectory plots and Section 6.0 certified telemetry tabulation for complete quantitative verification.'
      );
    } else {
      engine.addParagraph(
        `This section documents ${section5Snaps.length} curated visual ${
          section5Snaps.length === 1 ? 'snapshot' : 'snapshots'
        } captured directly from the calibrated optical tracking viewport and associated inspection channels.`
      );
      await renderSnapshotSequence(engine, section5Snaps, '5');
    }
  }

  // =========================================================================
  // SECTION 6.0 CERTIFIED TELEMETRY DATA TABULATION
  // =========================================================================
  let selectedRowCount = 0;
  if (config.sections.section6TelemetryTable) {
    engine.addSectionHeading('6.0', 'Certified Telemetry Data Tabulation');
    const snap = narrative.telemetrySnapshot;
    const section6Steps = snap
      ? snap.rows.map((row, idx) => {
          const base = snap.activeSteps[idx] ?? track.steps[idx];
          return {
            ...base,
            t: row.displayTimeSec,
            eventTimeSec: row.displayTimeSec,
            x: row.xDisplay,
            y: row.yDisplay,
            z: row.zDisplay ?? base?.z,
            vx: row.vx ?? undefined,
            vy: row.vy ?? undefined,
            vz: row.vz ?? undefined,
            v: row.speed ?? undefined,
            ax: row.ax ?? undefined,
            ay: row.ay ?? undefined,
            az: row.az ?? undefined,
            a: row.accelMag ?? undefined,
          };
        })
      : track.steps || [];

    const selectedRows = selectTelemetryTableRows({
      steps: section6Steps,
      mode: config.tableMode || 'summary-25',
      sampleStride: config.tableSampleStride || 5,
      errorReport: narrative.errorReport,
      analysisMode,
      referenceFrameT0: snap?.origin.frame0,
      releaseRestActive: snap?.releaseMode === 'rest_clamped',
    });
    selectedRowCount = selectedRows.length;

    const basisTag = snap
      ? ` Basis: ${snap.originTareActive ? `Origin Tare t0=F#${snap.origin.frame0}` : 'Global World Axes'}, ${
          snap.relativeTimeActive ? 'Relative dt' : 'Absolute t'
        }, ${resolveReleaseBoundaryMode(graphConfig) === 'rest_clamped' ? 'Rest Boundary v(t0)=0' : 'Free 2nd-Ord'}, ${
          snap.filter.basisLabel
        } (Snapshot ${snap.snapshotHash}).`
      : '';

    const modeDesc =
      config.tableMode === 'complete'
        ? `Complete dataset tabulation containing all ${selectedRows.length} tracked frames.${basisTag}`
        : config.tableMode === 'every-n'
        ? `Strided telemetry tabulation sampled every ${Math.max(1, config.tableSampleStride || 5)} frames (${selectedRows.length} of ${section6Steps.length} total frames, including exact start, t0, and end frames).${basisTag}`
        : `Key summary tabulation presenting ${selectedRows.length} representative samples out of ${section6Steps.length} tracked frames, with mandatory inclusion of physical extrema ([T0/REST], [START], [PEAK], [MIN CLR], [MAX ERR], [END]).${basisTag}`;

    engine.addParagraph(modeDesc);

    if (selectedRows.length === 0) {
      engine.addParagraph('No telemetry frames were recorded for the active track.');
    } else {
      const isDltCalibrated =
        analysisMode === '3D'
          ? Boolean(
              triangulation?.calibrationMode === 'empirical_measured' ||
                (triangulation?.dltCam1 &&
                  triangulation?.dltCam2 &&
                  (triangulation?.method === 'convergent-stereo' ||
                    triangulation?.method === 'dlt-parameters')) ||
                narrative.errorReport.meanReprojResidualPx !== null
            )
          : undefined;
      const tableSpec = buildTelemetryTableSpec(analysisMode, selectedRows, isDltCalibrated);
      const tableFontSize = analysisMode === '6DOF' || analysisMode === '3D' ? 7.5 : 7.8;
      engine.addTable({
        caption: `Table 6.1: Certified Frame-by-Frame Spatial & Metrology Telemetry (${narrative.analysisModeLabel})`,
        columns: tableSpec.columns,
        rows: tableSpec.rows,
        fontSize: tableFontSize,
        headerFontSize: 7.5,
        rowPaddingY: 3.2,
      });

      if (config.includeExtendedVelocityTable !== false) {
        const extSpec = buildExtendedKinematicsTableSpec(
          analysisMode,
          selectedRows,
          track.mass ?? 1.0,
          narrative.soundSpeedMps
        );
        engine.addTable({
          caption: `Table 6.2: Frame-by-Frame Velocity, Acceleration, Load Factor (G), Mach (a = ${narrative.soundSpeedMps.toFixed(2)} m/s) & Kinetic Energy (m = ${(track.mass ?? 1.0).toFixed(3)} kg)`,
          columns: extSpec.columns,
          rows: extSpec.rows,
          fontSize: 7.2,
          headerFontSize: 7.2,
          rowPaddingY: 3.0,
        });
      }

      const hasSixDofTableData = analysisMode === '6DOF';
      if (hasSixDofTableData && config.includeSixDofExtendedTable !== false) {
        const sixDofSpec = buildSixDofExtendedTableSpec(track.steps || [], selectedRows);
        engine.addTable({
          caption: 'Table 6.3: Frame-by-Frame 6-DOF Angular Rates (deg/s), Angular Accelerations (deg/s^2), PnP RMSE (px) & Min Clearance (mm)',
          columns: sixDofSpec.columns,
          rows: sixDofSpec.rows,
          fontSize: 7.2,
          headerFontSize: 7.2,
          rowPaddingY: 3.0,
        });
      }
    }
  }

  // =========================================================================
  // CONCLUSIONS, RECOMMENDATIONS, REFERENCES, REVISION HISTORY & SIGN-OFF
  // =========================================================================
  let nextMajorSec = 7;
  const hasConclusions = Boolean(config.conclusionsAndRecommendations && config.conclusionsAndRecommendations.trim().length > 0);
  const preSignOffCustom = (config.customSections || []).filter(
    (cs) => cs.placement === 'before-signoff' && (cs.title.trim().length > 0 || cs.body.trim().length > 0)
  );
  if (hasConclusions || preSignOffCustom.length > 0) {
    const secNum = nextMajorSec++;
    engine.addSectionHeading(`${secNum}.0`, 'Conclusions, Engineering Recommendations & Remarks');
    if (hasConclusions) {
      for (const p of config.conclusionsAndRecommendations!.split(/\r?\n\s*\r?\n/).filter((x) => x.trim())) {
        engine.addParagraph(p.trim());
      }
    }
    renderCustomSectionsFor('before-signoff', String(secNum));
  }

  const refLines = (config.referencesAndStandards || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const revEntries = (config.revisionHistory || []).filter(
    (r) => (r?.revision || '').trim() || (r?.description || '').trim()
  );
  if (refLines.length > 0 || revEntries.length > 0) {
    const secNum = nextMajorSec++;
    engine.addSectionHeading(`${secNum}.0`, 'Governing Standards, References & Document Control');
    let subRef = 1;
    if (refLines.length > 0) {
      engine.addSubheading(`${secNum}.${subRef++}`, 'Applicable Standards & Technical References');
      engine.addBulletList(refLines);
    }
    if (revEntries.length > 0) {
      engine.addSubheading(`${secNum}.${subRef++}`, 'Document Revision History');
      engine.addTable({
        caption: `Table ${secNum}.1: Formal Document Revision Control Log`,
        columns: [
          { header: 'Rev', width: 52, align: 'left', mono: true },
          { header: 'Date', width: 70, align: 'center', mono: true },
          { header: 'Author / Editor', width: 112, align: 'left' },
          { header: 'Description of Change', width: CONTENT_WIDTH_PT - 234, align: 'left' },
        ],
        rows: revEntries.map((r) => [
          r.revision || config.revision || 'Rev 1.0',
          r.date || testDate,
          r.author || config.author || '',
          r.description || '',
        ]),
        fontSize: 8.2,
        headerFontSize: 8.2,
        rowPaddingY: 3.6,
      });
    }
  }

  // =========================================================================
  // APPROVAL & RANGE SIGN-OFF BLOCK
  // =========================================================================
  if (config.sections.section7SignOffBlock) {
    const signOffNum = `${nextMajorSec}.0`;
    engine.addSectionHeading(signOffNum, 'Approval & Range Sign-Off Block');
    engine.addParagraph(
      'I certify that the optical calibration geometry, coordinate transformations, uncertainty propagation metrics, and tabulated kinematic telemetry reported herein were derived strictly from local workstation measurement records.'
    );
    engine.addSignOffBlock({
      author: config.author || 'Optical Metrology Analyst',
      reviewer: config.reviewerName || 'Metrology / QA Reviewer',
      facility: config.facility || 'Optical Test Range Facility',
      dateStr: testDate,
      customRoles: config.signOffRoles,
    });
  }

  // =========================================================================
  // APPENDIX A: PROVENANCE, SHA-256 DIGESTS & IST AUDIT TRAIL
  // =========================================================================
  if (narrative.provenanceAppendix) {
    const app = narrative.provenanceAppendix;
    engine.addSectionHeading('Appendix A', 'Provenance, SHA-256 Digests & IST Audit Trail');
    engine.addParagraph(
      `Software Build: v${APP_VERSION} | Active Metrology Standards Profile: ${app.profileLabel} | Report Issued: ${generatedDateTime}. ${CLEAN_ROOM_DECLARATION}. All cryptographic digests below were computed using deterministic FIPS 180-4 SHA-256 over canonical sorted-key JSON representations and raw media byte streams.`
    );
    engine.addParagraph(
      `${narrative.testItemScopeStatement} ${narrative.nonPartialReproductionClause}`,
      { size: 8.3, lineHeight: 11.8, spaceAfter: 6 }
    );

    if (app.certificateExpired && app.certificateExpiryNotice) {
      engine.addSummaryNoticeBox('CALIBRATION TRACEABILITY WARNING', app.certificateExpiryNotice);
    }

    if (app.traceabilityRows.length > 0) {
      engine.addSubheading('A.1', 'CSIR-NPL / NABL Artifact Traceability & Ambient Range Physics');
      engine.addTable({
        caption: 'Table A.1: Metrological Traceability & Local Range Thermodynamic Parameters',
        columns: [
          { header: 'Traceability / Physics Field', width: 165, align: 'left' },
          { header: 'Recorded Value / Derivation', width: CONTENT_WIDTH_PT - 165, align: 'left', mono: true },
        ],
        rows: app.traceabilityRows,
        fontSize: 7.9,
        headerFontSize: 8.0,
        rowPaddingY: 3.4,
      });
    }

    if (app.provenanceRows.length > 0) {
      engine.addSubheading('A.2', 'Cryptographic SHA-256 Media & Project Digests');
      engine.addTable({
        caption: 'Table A.2: FIPS 180-4 SHA-256 Input Media & Canonical Project State Digests',
        columns: [
          { header: 'Artifact / Stream', width: 155, align: 'left' },
          { header: 'SHA-256 Digest (Hex)', width: CONTENT_WIDTH_PT - 155, align: 'left', mono: true },
        ],
        rows: app.provenanceRows,
        fontSize: 7.2,
        headerFontSize: 7.5,
        rowPaddingY: 3.4,
      });
    }

    engine.addSubheading('A.3', 'Hash-Chained IST Operational Audit Trail');
    const chainBanner = app.auditVerification.intact
      ? `Hash Chain: INTACT (${app.auditVerification.verifiedCount} ${app.auditVerification.verifiedCount === 1 ? 'entry' : 'entries'} verified from GENESIS; UTC+05:30 IST).`
      : `Hash Chain: TAMPER DETECTED — BROKEN at Seq #${app.auditVerification.brokenAtSeq ?? '?'} (${app.auditVerification.reason || 'integrity mismatch'}).`;
    engine.addSummaryNoticeBox('AUDIT TRAIL CRYPTOGRAPHIC INTEGRITY', chainBanner);

    if (app.auditRows.length > 0) {
      // Columns sum strictly to CONTENT_WIDTH_PT (451.28 pt)
      engine.addTable({
        caption: 'Table A.3: Append-Only Operational Audit Trail (UTC+05:30 IST)',
        columns: [
          { header: '#', width: 22, align: 'right', mono: true },
          { header: 'IST Timestamp', width: 108, align: 'left', mono: true },
          { header: 'Analyst', width: 56, align: 'left' },
          { header: 'Category', width: 66, align: 'left', mono: true },
          { header: 'Action Summary', width: 135.28, align: 'left' },
          { header: 'Entry SHA', width: 64, align: 'left', mono: true },
        ],
        rows: app.auditRows,
        fontSize: 7.0,
        headerFontSize: 7.2,
        rowPaddingY: 3.0,
      });
    } else {
      engine.addParagraph('No operational audit events were recorded in this session prior to report generation.');
    }
  }

  const { pdfBytes, pageCount } = await engine.finalize({
    documentTitle,
    testId: config.testId || '',
    classification: config.classification || 'UNCLASSIFIED // TECHNICAL REPORT',
    revision: config.revision || 'Rev 1.0',
    generatedDateTime,
    footerLabel: config.footerLabel,
    softwareVersion: APP_VERSION,
    softwareClassification: SOFTWARE_CLASSIFICATION_STATEMENT,
    skipFirstPageHeader: true,
    skipFirstPageFooter: config.includeDedicatedCoverPage,
  });

  return {
    pdfBytes,
    pageCount,
    narrative,
    selectedRowCount,
    includedSnapshotCount: includedSnapshots.length,
    section4FigureCount,
    section5FigureCount,
  };
}

/**
 * Builds and downloads the Official Word-Style Technical PDF in the browser.
 */
export async function downloadDefenseTechnicalPdf(
  params: DefenseTechnicalPdfParams
): Promise<DefenseTechnicalPdfResult> {
  const result = await buildDefenseTechnicalPdfBytes(params);

  const safeTitle = sanitizeWinAnsiAscii(
    params.config.testId || params.config.documentTitle || params.track.name || 'Trajectory_Report'
  )
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);

  const fileName = `${safeTitle || 'Trajectory_Report'}_${params.analysisMode}_Technical_Report.pdf`;

  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([new Uint8Array(result.pdfBytes)], { type: 'application/pdf' });
    const blobUrl = URL.createObjectURL(blob);

    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = fileName;
      document.body?.appendChild?.(link);
      link.click?.();
      setTimeout(() => {
        try {
          document.body?.removeChild?.(link);
          URL.revokeObjectURL?.(blobUrl);
        } catch (err: unknown) {
          recordSwallowedException('generatePdfReport.downloadDefenseTechnicalPdf.cleanup', err);
        }
      }, 1200);
    }
  }

  return result;
}

/**
 * Backward-compatible entry point used by existing callers and automated tests.
 * Delegates directly to the upgraded Official Word-Style Technical PDF engine.
 */
export async function generateExperimentPdfReport(params: {
  experimentTitle: string;
  track: Track;
  allTracks: Track[];
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  videoSnapshotUrl: string | null;
  metadata?: ReportMetadata;
  customOptions?: ReportCustomOptions;
  triangulation?: TriangulationConfig;
}): Promise<void> {
  const {
    experimentTitle,
    track,
    allTracks,
    clip,
    calibration,
    axes,
    videoSnapshotUrl,
    metadata,
    customOptions,
    triangulation,
  } = params;

  const is3D =
    customOptions?.is3D ??
    Boolean(
      triangulation &&
        (track.steps[0]?.z !== undefined || track.steps.some((s) => s.z !== undefined))
    );
  const analysisMode: AnalysisMode = track.steps.some(
    (s) => (s.pitch ?? s.elevationDeg) !== undefined && (s.pitch ?? s.elevationDeg) !== null
  )
    ? '6DOF'
    : is3D
    ? '3D'
    : '2D';

  const config = createDefaultDefenseReportConfig(
    metadata?.experimentTitle || experimentTitle || track.name
  );
  if (metadata?.investigator) config.author = metadata.investigator;
  if (metadata?.facility) config.facility = metadata.facility;
  if (metadata?.testRunId) config.testId = metadata.testRunId;
  if (metadata?.notes) config.analystNotes = metadata.notes;

  const snapshots: ReportSnapshotItem[] = [];
  if (videoSnapshotUrl) {
    snapshots.push({
      id: 'legacy-video-snap',
      dataUrl: videoSnapshotUrl,
      mimeType: videoSnapshotUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
      kind: is3D ? 'stereo-pair' : 'video-keyframe',
      title: is3D ? 'Synchronized Stereo Frame Snapshot' : 'Annotated Video Frame Snapshot',
      caption: `Captured optical frame${
        customOptions?.videoSnapFrame !== undefined ? ` at Frame ${customOptions.videoSnapFrame}` : ''
      }.`,
      frameIndex: customOptions?.videoSnapFrame,
      included: true,
      layout: 'full-1up',
    });
  }

  const autoGraphSnapshots: ReportSnapshotItem[] =
    customOptions?.primaryGraphType === 'none'
      ? []
      : buildDefaultPublicationGraphSnapshots({
          track,
          clip,
          calibration,
          axes,
          analysisMode,
          triangulation,
        });

  const media: ReportMediaSummary = {
    fileNameCam1: customOptions?.camera1Name,
    fileNameCam2: customOptions?.camera2Name,
    irigOriginIso: customOptions?.irigOriginIso ?? triangulation?.syncConfig?.irigOriginIso,
    irigResidualSec:
      customOptions?.irigResidualSec ?? triangulation?.syncConfig?.subFrameResidualSec,
  };

  await downloadDefenseTechnicalPdf({
    config,
    track,
    allTracks,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    media,
    snapshots,
    autoGraphSnapshots,
  });
}
