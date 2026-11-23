import {
  AnalysisMode,
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  Track,
  TriangulationConfig,
} from '../types';
import type { UnifiedFrameMetadata } from '../video/unifiedFrameSource';
import {
  CONTENT_WIDTH_PT,
  WordFigureInput,
  WordPdfDocumentEngine,
  WordTableColumn,
  sanitizeWinAnsiAscii,
} from './pdfLayoutEngine';
import {
  DefenseReportConfig,
  ReportMediaSummary,
  ReportNarrativePackage,
  ReportSnapshotItem,
  buildReportNarrativePackage,
  createDefaultDefenseReportConfig,
  getSnapshotKindLabel,
  selectTelemetryTableRows,
} from './reportNarrativeBuilder';
import { DEFAULT_GRAPH_CONFIG, deriveSixChannelSeries } from './sixChannelGraphing';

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
  initialPos: { x: number; y: number; z?: number };
  finalPos: { x: number; y: number; z?: number };
  displacementX: number;
  displacementY: number;
  displacementZ?: number;
  totalDisplacement: number; // 2D hypot(dx,dy) or 3D hypot(dx,dy,dz)
  deltaTime: number;
  meanVx: number;
  meanVy: number;
  meanVz?: number;
  meanVelocity: number;
  maxVelocity: number;
  meanAx: number;
  meanAy: number;
  meanAz?: number;
  meanAcceleration: number;
  maxAcceleration: number;
  maxGForce: number;
  kineticEnergy: number;
  initialAngleDeg: number;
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
 * Safe helper to create an offscreen 2D canvas in browser environments.
 * Returns null cleanly in headless Node test environments.
 */
function createSafeCanvas2D(
  width: number,
  height: number
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    if (!canvas) return null;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return null;
    return { canvas, ctx };
  } catch {
    return null;
  }
}

/**
 * Computes kinematics summary metrics for a given track (2D, 3D & 6-DOF).
 */
export function computeTrackSummary(
  track: Track,
  _fps: number,
  is3D: boolean = false
): ReportKinematicsSummary | null {
  if (!track.steps || track.steps.length === 0) return null;

  const steps = track.steps;
  const initial = steps[0];
  const final = steps[steps.length - 1];

  const dx = final.x - initial.x;
  const dy = final.y - initial.y;
  const dz =
    is3D && final.z !== undefined && initial.z !== undefined ? final.z - initial.z : 0;

  const totalDisplacement = is3D ? Math.hypot(dx, dy, dz) : Math.hypot(dx, dy);
  const deltaTime = Math.max(0.000001, final.time - initial.time);

  const validV = steps.filter(
    (s) => s.v !== undefined && s.v !== null && !Number.isNaN(s.v)
  );
  let meanVx = 0;
  let meanVy = 0;
  let meanVz = 0;
  let meanV = 0;
  let maxV = 0;

  if (validV.length > 0) {
    meanVx = validV.reduce((acc, s) => acc + (s.vx || 0), 0) / validV.length;
    meanVy = validV.reduce((acc, s) => acc + (s.vy || 0), 0) / validV.length;
    if (is3D) {
      meanVz = validV.reduce((acc, s) => acc + (s.vz || 0), 0) / validV.length;
    }
    meanV = validV.reduce((acc, s) => acc + (s.v || 0), 0) / validV.length;
    maxV = Math.max(...validV.map((s) => s.v || 0));
  } else if (deltaTime > 0) {
    meanVx = dx / deltaTime;
    meanVy = dy / deltaTime;
    meanVz = dz / deltaTime;
    meanV = totalDisplacement / deltaTime;
    maxV = meanV;
  }

  const validA = steps.filter(
    (s) => s.a !== undefined && s.a !== null && !Number.isNaN(s.a)
  );
  let meanAx = 0;
  let meanAy = 0;
  let meanAz = 0;
  let meanA = 0;
  let maxA = 0;

  if (validA.length > 0) {
    meanAx = validA.reduce((acc, s) => acc + (s.ax || 0), 0) / validA.length;
    meanAy = validA.reduce((acc, s) => acc + (s.ay || 0), 0) / validA.length;
    if (is3D) {
      meanAz = validA.reduce((acc, s) => acc + (s.az || 0), 0) / validA.length;
    }
    meanA = validA.reduce((acc, s) => acc + (s.a || 0), 0) / validA.length;
    maxA = Math.max(...validA.map((s) => Math.abs(s.a || 0)));
  }

  const maxGForce = maxA / 9.80665;
  const kineticEnergy = 0.5 * (track.mass ?? 1.0) * Math.pow(meanV, 2);

  let initialAngleDeg = 0;
  if (steps.length >= 2) {
    const s0 = steps[0];
    const s1 = steps[1];
    initialAngleDeg = (Math.atan2(s1.y - s0.y, s1.x - s0.x) * 180) / Math.PI;
  }

  const speedOfSound = 343;
  const machNumber = maxV > 0 ? Number((maxV / speedOfSound).toFixed(2)) : undefined;

  let maxAltitudeZ: number | undefined;
  let slantRange: number | undefined;
  if (is3D) {
    const zs = steps.map((s) => s.z ?? 0);
    maxAltitudeZ = zs.length > 0 ? Math.max(...zs) : undefined;
    slantRange = Math.hypot(final.x, final.y, final.z ?? 0);
  }

  return {
    stepCount: steps.length,
    initialPos: { x: initial.x, y: initial.y, z: initial.z },
    finalPos: { x: final.x, y: final.y, z: final.z },
    displacementX: dx,
    displacementY: dy,
    displacementZ: is3D ? dz : undefined,
    totalDisplacement,
    deltaTime,
    meanVx,
    meanVy,
    meanVz: is3D ? meanVz : undefined,
    meanVelocity: meanV,
    maxVelocity: maxV,
    meanAx,
    meanAy,
    meanAz: is3D ? meanAz : undefined,
    meanAcceleration: meanA,
    maxAcceleration: maxA,
    maxGForce,
    kineticEnergy,
    initialAngleDeg,
    machNumber,
    maxAltitudeZ,
    slantRange,
  };
}

// ============================================================================
// PUBLICATION-LIGHT CRISP WHITE-PAPER GRAPH RENDERERS
// ============================================================================

export interface PublicationChartSeries {
  xValues: number[];
  yValues: number[];
  /** Optional +/- 2-Sigma error half-width per sample (same units as yValues) */
  errorBandY?: number[];
  xLabel: string;
  yLabel: string;
  title: string;
  subtitle?: string;
  traceLabel?: string;
  strokeColor?: string;
  forceZeroOrigin?: boolean;
}

/**
 * Renders a publication-grade white-background, crisp black-axis technical plot
 * suitable for embedding directly inside official Word-style engineering PDFs.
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
    errorBandY,
    xLabel,
    yLabel,
    title,
    subtitle,
    traceLabel = 'Measured Telemetry',
    strokeColor = '#1D4ED8',
    forceZeroOrigin = false,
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

  const n = Math.min(xValues.length, yValues.length);
  const validPts: Array<{ x: number; y: number; err: number }> = [];
  for (let i = 0; i < n; i++) {
    const xv = xValues[i];
    const yv = yValues[i];
    if (Number.isFinite(xv) && Number.isFinite(yv)) {
      const ev = errorBandY && Number.isFinite(errorBandY[i]) ? Math.abs(errorBandY[i]) : 0;
      validPts.push({ x: xv, y: yv, err: ev });
    }
  }

  if (validPts.length === 0) {
    ctx.fillStyle = '#555555';
    ctx.font = 'italic 14px Helvetica, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No finite telemetry samples available for this channel.', margin.left + plotW / 2, margin.top + plotH / 2);
    return canvas.toDataURL('image/png');
  }

  let minX = Math.min(...validPts.map((p) => p.x));
  let maxX = Math.max(...validPts.map((p) => p.x));
  let minY = Math.min(...validPts.map((p) => p.y - p.err));
  let maxY = Math.max(...validPts.map((p) => p.y + p.err));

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

    // Tick mark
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

    // Tick mark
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

  // Zero reference lines (thin solid dark gray)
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

  // Optional +/- 2-Sigma translucent gray uncertainty envelope
  const hasErrorBand = validPts.some((p) => p.err > 0);
  if (hasErrorBand && validPts.length >= 2) {
    ctx.fillStyle = 'rgba(100, 116, 139, 0.18)';
    ctx.beginPath();
    validPts.forEach((p, idx) => {
      const sx = toX(p.x);
      const sy = toY(p.y + p.err);
      if (idx === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    for (let idx = validPts.length - 1; idx >= 0; idx--) {
      const p = validPts[idx];
      ctx.lineTo(toX(p.x), toY(p.y - p.err));
    }
    ctx.closePath();
    ctx.fill();
  }

  // Primary data curve
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  validPts.forEach((p, idx) => {
    const sx = toX(p.x);
    const sy = toY(p.y);
    if (idx === 0) ctx.moveTo(sx, sy);
    else ctx.lineTo(sx, sy);
  });
  ctx.stroke();

  // Crisp markers (subsampled if very dense so publication graph stays legible)
  const markerStride = Math.max(1, Math.floor(validPts.length / 45));
  validPts.forEach((p, idx) => {
    const isEnd = idx === 0 || idx === validPts.length - 1;
    if (!isEnd && idx % markerStride !== 0) return;
    const sx = toX(p.x);
    const sy = toY(p.y);
    ctx.fillStyle = isEnd ? '#000000' : strokeColor;
    ctx.beginPath();
    ctx.arc(sx, sy, isEnd ? 4.5 : 2.8, 0, Math.PI * 2);
    ctx.fill();
    if (isEnd) {
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  });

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

  // Minimal publication legend box (top-right inside plot frame)
  const legW = hasErrorBand ? 215 : 175;
  const legH = hasErrorBand ? 44 : 26;
  const legX = margin.left + plotW - legW - 10;
  const legY = margin.top + 10;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.fillRect(legX, legY, legW, legH);
  ctx.strokeStyle = '#888888';
  ctx.lineWidth = 0.8;
  ctx.strokeRect(legX, legY, legW, legH);

  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(legX + 10, legY + 13);
  ctx.lineTo(legX + 34, legY + 13);
  ctx.stroke();

  ctx.fillStyle = '#000000';
  ctx.font = '11px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(sanitizeWinAnsiAscii(traceLabel), legX + 42, legY + 17);

  if (hasErrorBand) {
    ctx.fillStyle = 'rgba(100, 116, 139, 0.30)';
    ctx.fillRect(legX + 10, legY + 26, 24, 10);
    ctx.fillStyle = '#333333';
    ctx.fillText('+/- 2-Sigma Bound', legX + 42, legY + 35);
  }

  return canvas.toDataURL('image/png');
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
  const { track, clip, calibration, analysisMode, triangulation, graphConfig = DEFAULT_GRAPH_CONFIG } = params;
  const steps = track?.steps || [];
  if (steps.length < 2) return [];

  const is3D = analysisMode === '3D' || analysisMode === '6DOF';
  const fps = Math.max(0.001, clip?.fps || 30);
  const snaps: ReportSnapshotItem[] = [];

  // Derive primary error band for +/- 2-Sigma envelope
  const primaryVar = graphConfig.varY || (is3D ? 'z' : 'y');
  const ctxMode = analysisMode === '6DOF' ? '6dof' : analysisMode === '3D' ? '3d_stereo' : '2d';
  const { panel1ErrorReport } = deriveSixChannelSeries(
    steps,
    { ...graphConfig, varY: primaryVar },
    true,
    { analysisMode: ctxMode, calibration, triangulation, fps }
  );
  const absErrByFrame = new Map(panel1ErrorReport.perFrame.map((f) => [f.frame, f.sigmaAbs]));

  // Graph 1: Spatial Trajectory (Y vs X in 2D, Isometric 3D in 3D/6DOF)
  if (is3D) {
    const url3d = generate3DTrajectoryPlotSnapshot(track, triangulation, 1100, 600, {
      theme: 'publication-light',
      forceZeroOrigin: false,
      customTitle: `${analysisMode === '6DOF' ? '6-DOF' : '3D STEREO'} SPATIAL TRAJECTORY (X, Y, Z) - ${track.name.toUpperCase()}`,
    });
    if (url3d) {
      snaps.push({
        id: 'auto-graph-3d-trajectory',
        dataUrl: url3d,
        mimeType: 'image/png',
        width: 1100,
        height: 600,
        kind: 'spatial-3d',
        title: `${analysisMode === '6DOF' ? '6-DOF' : '3D Stereo'} Spatial Trajectory (X, Y, Z)`,
        caption: `Isometric three-dimensional trajectory projection for ${track.name} across ${steps.length} tracked frames.`,
        included: true,
        layout: 'full-1up',
      });
    }
  } else {
    const urlTraj = renderPublicationLightChartSnapshot({
      xValues: steps.map((s) => s.x),
      yValues: steps.map((s) => s.y),
      errorBandY: steps.map((s) => (absErrByFrame.get(s.frame) ?? 0) * 1.96),
      xLabel: 'Horizontal Position X (m)',
      yLabel: 'Vertical Position Y (m)',
      title: `Planar Trajectory Profile (Y vs. X) - ${track.name}`,
      subtitle: `Scale: ${(calibration.pixelsPerMeter || calibration.scale || 1).toFixed(2)} px/m | N = ${steps.length} samples | +/- 2-Sigma metrology band`,
      traceLabel: `${track.name} Trajectory`,
      strokeColor: '#1D4ED8',
      forceZeroOrigin: true,
    });
    if (urlTraj) {
      snaps.push({
        id: 'auto-graph-trajectory-yx',
        dataUrl: urlTraj,
        mimeType: 'image/png',
        width: 1100,
        height: 600,
        kind: 'trajectory-graph',
        title: `Planar Trajectory Profile (Y vs. X)`,
        caption: `Spatial trajectory of ${track.name} in calibrated physical coordinates with +/- 2-Sigma uncertainty envelope.`,
        included: true,
        layout: 'pair-2up',
      });
    }
  }

  // Graph 2: Velocity Magnitude vs. Time (2D/3D) OR Pitch Attitude vs. Time (6-DOF)
  if (
    analysisMode === '6DOF' &&
    steps.some((s) => (s.pitch ?? s.elevationDeg) !== undefined && (s.pitch ?? s.elevationDeg) !== null)
  ) {
    const urlPitch = renderPublicationLightChartSnapshot({
      xValues: steps.map((s) => s.time),
      yValues: steps.map((s) => s.pitch ?? s.elevationDeg ?? 0),
      xLabel: 'Elapsed Physical Time t (s)',
      yLabel: 'Pitch Angle theta (deg)',
      title: `6-DOF Store Separation Pitch Attitude vs. Time - ${track.name}`,
      subtitle: `Euler Pitch Time History | Sample Rate: ${fps.toLocaleString()} fps`,
      traceLabel: 'Pitch Angle (deg)',
      strokeColor: '#0F172A',
      forceZeroOrigin: false,
    });
    if (urlPitch) {
      snaps.push({
        id: 'auto-graph-6dof-pitch',
        dataUrl: urlPitch,
        mimeType: 'image/png',
        width: 1100,
        height: 600,
        kind: 'trajectory-graph',
        title: '6-DOF Pitch Attitude Time History',
        caption: `Store pitch angular evolution over the separation sequence at ${fps.toLocaleString()} fps.`,
        included: true,
        layout: 'pair-2up',
      });
    }
  } else {
    const urlVel = renderPublicationLightChartSnapshot({
      xValues: steps.map((s) => s.time),
      yValues: steps.map((s) => s.v ?? 0),
      xLabel: 'Elapsed Physical Time t (s)',
      yLabel: 'Resultant Velocity Magnitude |v| (m/s)',
      title: `Resultant Velocity Time History (|v| vs. t) - ${track.name}`,
      subtitle: `Sample Rate: ${fps.toLocaleString()} fps | Centered Finite-Difference Kinematics`,
      traceLabel: 'Resultant Speed |v|',
      strokeColor: '#0F766E',
      forceZeroOrigin: true,
    });
    if (urlVel) {
      snaps.push({
        id: 'auto-graph-velocity-time',
        dataUrl: urlVel,
        mimeType: 'image/png',
        width: 1100,
        height: 600,
        kind: 'trajectory-graph',
        title: 'Resultant Velocity Time History (|v| vs. t)',
        caption: `Resultant kinematic speed magnitude over elapsed physical time for ${track.name}.`,
        included: true,
        layout: 'pair-2up',
      });
    }
  }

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
  }
): string {
  const created = createSafeCanvas2D(width, height);
  if (!created) return '';
  const { canvas, ctx } = created;

  const steps = track.steps || [];
  // Always render crisp Publication Light white-paper 3D plot for official Word PDFs
  const bgColor = '#FFFFFF';
  const textColor = '#000000';
  const subtextColor = '#444444';
  const gridColor = '#D4D4D4';
  const trackColor = options?.customAccentColor || '#1D4ED8';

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
  ctx.fillText(
    sanitizeWinAnsiAscii(options?.customTitle || `3D Spatial Trajectory Projection (X, Y, Z) - ${track.name}`),
    36,
    30
  );

  ctx.fillStyle = subtextColor;
  ctx.font = '11.5px Helvetica, Arial, sans-serif';
  const baselineStr = triangulation?.baselineMeters ? ` | Baseline: ${triangulation.baselineMeters.toFixed(2)} m` : '';
  const dltStr = triangulation?.meanResidualMeters
    ? ` | DLT Residual: ${(triangulation.meanResidualMeters * 1000).toFixed(2)} mm`
    : '';
  ctx.fillText(
    sanitizeWinAnsiAscii(`Isometric 3D Trajectory | N = ${steps.length} frames${baselineStr}${dltStr}`),
    36,
    49
  );

  if (steps.length === 0) {
    ctx.fillStyle = subtextColor;
    ctx.font = 'italic 13px Helvetica, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No 3D spatial points recorded', width / 2, height / 2);
    return canvas.toDataURL('image/png');
  }

  const xs = steps.map((s) => s.x);
  const ys = steps.map((s) => s.y);
  const zs = steps.map((s) => s.z ?? 0);

  let minX = Math.min(...xs);
  let maxX = Math.max(...xs);
  let minY = Math.min(...ys);
  let maxY = Math.max(...ys);
  let minZ = Math.min(...zs);
  let maxZ = Math.max(...zs);

  if (options?.forceZeroOrigin) {
    minX = Math.min(0, minX);
    minY = Math.min(0, minY);
    minZ = Math.min(0, minZ);
  }

  const rangeX = Math.max(0.1, maxX - minX);
  const rangeY = Math.max(0.1, maxY - minY);
  const rangeZ = Math.max(0.1, maxZ - minZ);

  const originScreenX = width * 0.48;
  const originScreenY = height * 0.66;
  const scale3D = (Math.min(width, height) * 0.44) / Math.max(rangeX, rangeY, rangeZ);

  const cos30 = Math.cos((30 * Math.PI) / 180);
  const sin30 = Math.sin((30 * Math.PI) / 180);

  const project3D = (x: number, y: number, z: number) => {
    const normX = x - minX;
    const normY = y - minY;
    const normZ = z - minZ;
    const sx = originScreenX + (normX * cos30 - normY * cos30) * scale3D;
    const sy = originScreenY + (normX * sin30 + normY * sin30) * scale3D - normZ * scale3D;
    return { sx, sy };
  };

  // Ground plane grid
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 0.9;
  ctx.setLineDash([3, 4]);
  const gridSteps = 4;
  for (let i = 0; i <= gridSteps; i++) {
    const gx = minX + (i / gridSteps) * rangeX;
    const p1 = project3D(gx, minY, minZ);
    const p2 = project3D(gx, maxY, minZ);
    ctx.beginPath();
    ctx.moveTo(p1.sx, p1.sy);
    ctx.lineTo(p2.sx, p2.sy);
    ctx.stroke();
  }
  for (let j = 0; j <= gridSteps; j++) {
    const gy = minY + (j / gridSteps) * rangeY;
    const p1 = project3D(minX, gy, minZ);
    const p2 = project3D(maxX, gy, minZ);
    ctx.beginPath();
    ctx.moveTo(p1.sx, p1.sy);
    ctx.lineTo(p2.sx, p2.sy);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Axes
  const o0 = project3D(minX, minY, minZ);
  const oX = project3D(maxX, minY, minZ);
  const oY = project3D(minX, maxY, minZ);
  const oZ = project3D(minX, minY, maxZ);

  ctx.strokeStyle = '#B91C1C';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(o0.sx, o0.sy);
  ctx.lineTo(oX.sx, oX.sy);
  ctx.stroke();

  ctx.strokeStyle = '#15803D';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(o0.sx, o0.sy);
  ctx.lineTo(oY.sx, oY.sy);
  ctx.stroke();

  ctx.strokeStyle = '#1D4ED8';
  ctx.lineWidth = 2.0;
  ctx.beginPath();
  ctx.moveTo(o0.sx, o0.sy);
  ctx.lineTo(oZ.sx, oZ.sy);
  ctx.stroke();

  ctx.font = 'bold 11px Courier New, monospace';
  ctx.fillStyle = '#B91C1C';
  ctx.fillText(`+X (${maxX.toFixed(2)} m)`, oX.sx + 6, oX.sy + 4);
  ctx.fillStyle = '#15803D';
  ctx.fillText(`+Y (${maxY.toFixed(2)} m)`, oY.sx - 92, oY.sy + 4);
  ctx.fillStyle = '#1D4ED8';
  ctx.fillText(`+Z (${maxZ.toFixed(2)} m)`, oZ.sx - 24, oZ.sy - 10);

  // Ground shadow projection
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.45)';
  ctx.lineWidth = 1.3;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  steps.forEach((step, idx) => {
    const sp = project3D(step.x, step.y, minZ);
    if (idx === 0) ctx.moveTo(sp.sx, sp.sy);
    else ctx.lineTo(sp.sx, sp.sy);
  });
  ctx.stroke();
  ctx.setLineDash([]);

  // Vertical drop stems
  const dropStep = Math.max(1, Math.floor(steps.length / 8));
  steps.forEach((step, idx) => {
    if (idx % dropStep === 0 || idx === steps.length - 1) {
      const topP = project3D(step.x, step.y, step.z ?? 0);
      const botP = project3D(step.x, step.y, minZ);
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
  steps.forEach((step, idx) => {
    const p = project3D(step.x, step.y, step.z ?? 0);
    if (idx === 0) ctx.moveTo(p.sx, p.sy);
    else ctx.lineTo(p.sx, p.sy);
  });
  ctx.stroke();

  // Markers
  const markerStride = Math.max(1, Math.floor(steps.length / 35));
  steps.forEach((step, idx) => {
    const isEnd = idx === 0 || idx === steps.length - 1;
    if (!isEnd && idx % markerStride !== 0) return;
    const p = project3D(step.x, step.y, step.z ?? 0);
    ctx.fillStyle = idx === 0 ? '#15803D' : idx === steps.length - 1 ? '#B91C1C' : trackColor;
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
      ctx.fillText(`F${step.frame} [Z=${(step.z ?? 0).toFixed(2)} m]`, p.sx + 7, p.sy - 4);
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
  selectedRows: ReturnType<typeof selectTelemetryTableRows>
): { columns: WordTableColumn[]; rows: string[][] } {
  const fmt = (val: number | undefined | null, digits: number = 3): string =>
    val !== undefined && val !== null && Number.isFinite(val) ? val.toFixed(digits) : '--';

  const fmtFrameTag = (frame: number, markers: string[]): string => {
    if (!markers || markers.length === 0) return String(frame);
    // Keep compact inline tag e.g. "12 [PEAK]"
    const tag = markers.slice(0, 2).map((m) => `[${m}]`).join(' ');
    return `${frame} ${tag}`;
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
    const rows = selectedRows.map((r) => [
      fmtFrameTag(r.step.frame, r.markers),
      fmt(r.step.time, 4),
      fmt(r.step.x, 3),
      fmt(r.step.y, 3),
      fmt(r.step.z, 3),
      fmt(r.step.pitch ?? r.step.elevationDeg, 2),
      fmt(r.step.yaw ?? r.step.azimuthDeg, 2),
      fmt(r.step.rollDeg ?? r.step.roll, 2),
      r.errorPct !== null ? `${r.errorPct.toFixed(2)}%` : '--',
      r.accuracyPct !== null ? `${r.accuracyPct.toFixed(1)}%` : '--',
    ]);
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
      { header: 'Res (mm)', width: 41, align: 'right', mono: true },
      { header: 'Err %', width: 38, align: 'right', mono: true },
      { header: 'Acc %', width: 38.28, align: 'right', mono: true },
    ];
    const rows = selectedRows.map((r) => [
      fmtFrameTag(r.step.frame, r.markers),
      fmt(r.step.time, 4),
      fmt(r.step.x, 3),
      fmt(r.step.y, 3),
      fmt(r.step.z, 3),
      fmt(r.step.v, 2),
      fmt(r.step.a, 1),
      r.step.triangulationResidual !== undefined && r.step.triangulationResidual !== null
        ? (r.step.triangulationResidual * 1000).toFixed(2)
        : '--',
      r.errorPct !== null ? `${r.errorPct.toFixed(2)}%` : '--',
      r.accuracyPct !== null ? `${r.accuracyPct.toFixed(1)}%` : '--',
    ]);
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
  const rows = selectedRows.map((r) => [
    fmtFrameTag(r.step.frame, r.markers),
    fmt(r.step.time, 4),
    fmt(r.step.x, 3),
    fmt(r.step.y, 3),
    fmt(r.step.vx, 2),
    fmt(r.step.vy, 2),
    fmt(r.step.v, 2),
    fmt(r.step.a, 1),
    r.errorPct !== null ? `${r.errorPct.toFixed(1)}%` : '--',
    r.accuracyPct !== null ? `${r.accuracyPct.toFixed(1)}%` : '--',
  ]);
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
  } = params;

  const narrative = buildReportNarrativePackage({
    track,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig,
    media,
    frameMetaCam1,
    frameMetaCam2,
  });

  const engine = await WordPdfDocumentEngine.create();
  const generatedDateTime = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const testDate = config.testDate || new Date().toISOString().slice(0, 10);

  const documentTitle = config.documentTitle?.trim() || `${track.name} - Optical Trajectory Analysis Report`;
  const subtitle = `${narrative.analysisModeLabel} | Track: ${track.name} | Metrology Grade ${narrative.errorReport.metrologyGrade}`;

  // =========================================================================
  // COVER PAGE OR COMPACT PAGE 1 TITLE BLOCK (OPTION 1 DEFAULT)
  // =========================================================================
  if (config.includeDedicatedCoverPage) {
    engine.addDedicatedCoverPage({
      classification: config.classification || 'UNCLASSIFIED // TECHNICAL REPORT',
      documentTitle,
      subtitle,
      testId: config.testId || 'TRK-RUN-01',
      facility: config.facility || 'Optical Test Range Facility',
      author: config.author || 'Optical Metrology Analyst',
      reviewer: config.reviewerName || 'Range Safety Officer',
      testDate,
      analysisModeLabel: narrative.analysisModeLabel,
      verdictSummary: narrative.section1VerdictBanner,
    });
  } else {
    const irigOrigin =
      media?.irigOriginIso ||
      triangulation?.syncConfig?.irigOriginIso ||
      'Relative Frame Clock';
    engine.addCompactTitleBlock({
      classification: config.classification || 'UNCLASSIFIED // TECHNICAL REPORT',
      documentTitle,
      subtitle,
      metaRows: [
        ['Document ID', config.testId || 'TRK-RUN-01', 'Revision / Date', `${config.revision || 'Rev 1.0'} | ${testDate}`],
        ['Facility', config.facility || 'Optical Test Range', 'Prepared By', config.author || 'Optical Metrology Analyst'],
        ['Analysis Mode', narrative.analysisModeLabel, 'Target Track', `${track.name} (m = ${(track.mass ?? 1).toFixed(3)} kg)`],
        ['Sample Rate', `${(clip.fps || 30).toLocaleString()} fps (${track.steps.length} pts)`, 'Time Reference', irigOrigin],
      ],
    });
  }

  // Separate included snapshots cleanly into Section 4.3 plots vs Section 5.0 visual evidence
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
    for (const para of narrative.section1Paragraphs) {
      engine.addParagraph(para);
    }
    engine.addSummaryNoticeBox('CERTIFICATION VERDICT', narrative.section1VerdictBanner);
    if (config.analystNotes && config.analystNotes.trim().length > 0) {
      engine.addSubheading('1.1', 'Range Engineer & Analyst Observations');
      engine.addParagraph(config.analystNotes.trim());
    }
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
  }

  // =========================================================================
  // SECTION 3.0 CALIBRATION & UNCERTAINTY ERROR BUDGET
  // =========================================================================
  if (config.sections.section3CalibrationErrorBudget) {
    engine.addSectionHeading('3.0', 'Calibration & Uncertainty Error Budget');
    engine.addSubheading('3.1', 'Spatial Calibration Geometry');
    engine.addParagraph(narrative.section3CalibrationParagraph);

    engine.addSubheading('3.2', 'Uncertainty Propagation & RSS Error Decomposition');
    engine.addParagraph(narrative.section3ErrorBudgetParagraph);

    if (narrative.section3BudgetRows.length > 0) {
      engine.addTable({
        caption: 'Table 3.1: Root-Sum-Square (RSS) Metrology Uncertainty Budget Decomposition',
        columns: [
          { header: 'Uncertainty Component', width: 112, align: 'left' },
          { header: 'Rel. Err', width: 48, align: 'right', mono: true },
          { header: 'Abs. Bound', width: 64, align: 'right', mono: true },
          { header: 'RSS Share', width: 50, align: 'right', mono: true },
          { header: 'Physical Basis / Propagation Model', width: CONTENT_WIDTH_PT - 274, align: 'left' },
        ],
        rows: narrative.section3BudgetRows,
        fontSize: 8.0,
        headerFontSize: 8.1,
        rowPaddingY: 4,
      });
    }
  }

  // =========================================================================
  // SECTION 4.0 KINEMATIC & DYNAMIC TRAJECTORY ANALYSIS
  // =========================================================================
  let section4FigureCount = 0;
  if (config.sections.section4KinematicAnalysis) {
    engine.addSectionHeading('4.0', 'Kinematic & Dynamic Trajectory Analysis');
    engine.addSubheading('4.1', 'Translational Kinematics Summary');
    engine.addParagraph(narrative.section4KinematicsParagraph);

    if (narrative.section4SummaryRows.length > 0) {
      engine.addTable({
        caption: `Table 4.1: Translational Kinematics Summary Statistics (${track.name})`,
        columns: [
          { header: 'Kinematic Parameter', width: 163.28, align: 'left' },
          { header: 'Minimum', width: 72, align: 'right', mono: true },
          { header: 'Maximum', width: 72, align: 'right', mono: true },
          { header: 'Mean', width: 72, align: 'right', mono: true },
          { header: 'Final', width: 72, align: 'right', mono: true },
        ],
        rows: narrative.section4SummaryRows,
        fontSize: 8.3,
        headerFontSize: 8.3,
        rowPaddingY: 4,
      });
    }

    if (narrative.section4SixDofParagraph && narrative.section4SixDofRows) {
      engine.addSubheading('4.2', 'Angular Attitude & Store Separation Clearance');
      engine.addParagraph(narrative.section4SixDofParagraph);
      engine.addTable({
        caption: 'Table 4.2: Monocular 6-DOF Attitude Extrema & Minimum Separation Clearance',
        columns: [
          { header: '6-DOF Parameter', width: 163.28, align: 'left' },
          { header: 'Minimum', width: 72, align: 'right', mono: true },
          { header: 'Maximum', width: 72, align: 'right', mono: true },
          { header: 'Mean', width: 72, align: 'right', mono: true },
          { header: 'Final', width: 72, align: 'right', mono: true },
        ],
        rows: narrative.section4SixDofRows,
        fontSize: 8.3,
        headerFontSize: 8.3,
        rowPaddingY: 4,
      });
    }

    // Strict routing: trajectory-graph & spatial-3d go exclusively to Section 4.3 (Figure 4.x).
    // Auto-generated graphs are skipped whenever the user already curated graph/3D snapshots.
    const plotSnapsToRender =
      curatedGraphSnaps.length > 0
        ? curatedGraphSnaps
        : autoGraphSnapshots.filter(
            (s) =>
              s.included &&
              Boolean(s.dataUrl) &&
              (s.kind === 'trajectory-graph' || s.kind === 'spatial-3d')
          );

    if (plotSnapsToRender.length > 0) {
      section4FigureCount = plotSnapsToRender.length;
      const plotSubNum = narrative.section4SixDofParagraph ? '4.3' : '4.2';
      engine.addSubheading(plotSubNum, 'Parametric & Time-Series Plots');
      engine.addParagraph(narrative.section4PlotInterpretation);
      await renderSnapshotSequence(engine, plotSnapsToRender, '4');
    }
  }

  // =========================================================================
  // SECTION 5.0 VISUAL EVIDENCE & ANNOTATED FRAME SNAPSHOTS
  // =========================================================================
  let section5FigureCount = 0;
  if (config.sections.section5VisualSnapshots) {
    engine.addSectionHeading('5.0', 'Visual Evidence & Annotated Frame Snapshots');
    // Strict routing: video-keyframe, stereo-pair, fiducial-zoom, external-reference go
    // exclusively to Section 5.0 (Figure 5.x) — zero duplicate figures across 4.3 and 5.0.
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
    const selectedRows = selectTelemetryTableRows({
      steps: track.steps || [],
      mode: config.tableMode || 'summary-25',
      sampleStride: config.tableSampleStride || 5,
      errorReport: narrative.errorReport,
      analysisMode,
    });
    selectedRowCount = selectedRows.length;

    const modeDesc =
      config.tableMode === 'complete'
        ? `Complete dataset tabulation containing all ${selectedRows.length} tracked frames.`
        : config.tableMode === 'every-n'
        ? `Strided telemetry tabulation sampled every ${Math.max(1, config.tableSampleStride || 5)} frames (${selectedRows.length} of ${track.steps.length} total frames, including exact start and end frames).`
        : `Key summary tabulation presenting ${selectedRows.length} representative samples out of ${track.steps.length} tracked frames, with mandatory inclusion of physical extrema ([START], [PEAK], [MIN CLR], [MAX ERR], [END]).`;

    engine.addParagraph(modeDesc);

    if (selectedRows.length === 0) {
      engine.addParagraph('No telemetry frames were recorded for the active track.');
    } else {
      const tableSpec = buildTelemetryTableSpec(analysisMode, selectedRows);
      const tableFontSize = analysisMode === '6DOF' || analysisMode === '3D' ? 7.5 : 7.8;
      engine.addTable({
        caption: `Table 6.1: Certified Frame-by-Frame Telemetry (${narrative.analysisModeLabel})`,
        columns: tableSpec.columns,
        rows: tableSpec.rows,
        fontSize: tableFontSize,
        headerFontSize: 7.5,
        rowPaddingY: 3.2,
      });
    }
  }

  // =========================================================================
  // SECTION 7.0 APPROVAL & RANGE SIGN-OFF BLOCK
  // =========================================================================
  if (config.sections.section7SignOffBlock) {
    engine.addSectionHeading('7.0', 'Approval & Range Sign-Off Block');
    engine.addParagraph(
      'I certify that the optical calibration geometry, coordinate transformations, uncertainty propagation metrics, and tabulated kinematic telemetry reported herein were derived strictly from local workstation measurement records.'
    );
    engine.addSignOffBlock({
      author: config.author || 'Optical Metrology Analyst',
      reviewer: config.reviewerName || 'Range Safety Officer',
      facility: config.facility || 'Optical Test Range Facility',
      dateStr: testDate,
    });
  }

  const { pdfBytes, pageCount } = await engine.finalize({
    documentTitle,
    testId: config.testId || '',
    classification: config.classification || 'UNCLASSIFIED // TECHNICAL REPORT',
    revision: config.revision || 'Rev 1.0',
    generatedDateTime,
    footerLabel: config.footerLabel,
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
    const blob = new Blob([result.pdfBytes as unknown as BlobPart], { type: 'application/pdf' });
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
        } catch {
          // Ignore cleanup errors in headless mocks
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
