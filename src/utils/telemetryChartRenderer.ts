/**
 * @module telemetryChartRenderer
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard ISO 1151-1; SAE J211/1; IS/ISO/IEC 17025:2017 Cl. 7.8.2.1
 * @req REQ-GEO-006, REQ-MET-006
 * @determinism 100% Deterministic Shared Vector Chart Renderer (1:1 PlotView & PDF Parity)
 * @units SI Units (m, s, m/s, m/s^2, g, deg)
 */
import type {
  AccelFrameMode,
  AnalysisMode,
  CoordinateConventionConfig,
  NormalizedScaleMode,
  PlotStyleMode,
  PlotVariable,
  PointStep,
  PublicationPlotTheme,
  ReferenceSensorCsvDataset,
} from '../types';
import type {
  CustomReportAxisChannel,
  CustomReportGraphSpec,
} from './reportNarrativeBuilder';
import {
  extractSnapshotRowChannelValue,
  STANDARD_GRAVITY_MPS2,
  type SnapshotStepRow,
  type TelemetryRunSnapshot,
} from './telemetrySnapshot';

export interface ChartPoint2D {
  x: number;
  y: number;
  frame: number;
}

export interface ChartExtraTrace {
  label: string;
  color: string;
  dashed?: boolean;
  strokeWidth?: number;
  segments: ChartPoint2D[][];
}

export interface ChartReferenceLine {
  y: number;
  label: string;
  color: string;
  dash: string;
  strokeWidth: number;
}

export interface ChartExtremaCallout {
  kind: 'peak' | 'min';
  x: number;
  y: number;
  frame: number;
  label: string;
}

export interface TelemetryChartModel {
  title: string;
  subtitle: string;
  xLabel: string;
  yLabel: string;
  unit: string;
  channel: PlotVariable;
  plotStyleMode: PlotStyleMode;
  normalizedScaleMode: NormalizedScaleMode;
  normalizedWarning: string | null;
  basisLabel: string;
  nyquistWarning: string | null;
  activeColor: string;
  /** Optional explicit primary trace label for multi-trace legends */
  primaryTraceLabel?: string;
  points: ChartPoint2D[];
  /** Contiguous valid trace segments broken cleanly across occluded/missing frames (never draws false chords) */
  pointSegments: ChartPoint2D[][];
  /** Additional synchronized traces (e.g. ΔY/ΔZ/|Δr|, s(t) vs |Δr|(t), ½gt² or √(2gh) vacuum references, Gx/Gy/Gz) */
  extraTraces?: ChartExtraTrace[];
  rawPoints: ChartPoint2D[];
  /** Contiguous unfiltered raw trace segments broken cleanly across occluded/missing frames */
  rawPointSegments: ChartPoint2D[][];
  sensorOverlayPoints: ChartPoint2D[];
  sensorOverlayLabel: string | null;
  sensorStatsBadge: string | null;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  xTicks: number[];
  yTicks: number[];
  referenceLines: ChartReferenceLine[];
  meanValue: number | null;
  peakCallout: ChartExtremaCallout | null;
  minCallout: ChartExtremaCallout | null;
  snapshotHash: string;
}

export interface BuildChartModelOptions {
  channel: PlotVariable;
  title?: string;
  color?: string;
  plotStyleMode?: PlotStyleMode;
  normalizedScaleMode?: NormalizedScaleMode;
  showRawOverlay?: boolean;
  showTheoreticalFreeFallRef?: boolean;
  referenceSensor?: ReferenceSensorCsvDataset | null;
  zoomDomainX?: [number, number] | null;
}

/**
 * Computes clean human-readable axis ticks covering [min, max].
 */
export function computeNiceAxisTicks(min: number, max: number, targetCount: number = 6): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (Math.abs(max - min) < 1e-12) {
    const base = min;
    return [base - 1, base, base + 1];
  }
  const range = max - min;
  const rawStep = range / Math.max(2, targetCount - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let niceNorm = 1;
  if (norm <= 1.2) niceNorm = 1;
  else if (norm <= 2.2) niceNorm = 2;
  else if (norm <= 5.2) niceNorm = 5;
  else niceNorm = 10;

  const step = niceNorm * mag;
  const start = Math.ceil((min - step * 1e-6) / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 1e-6 && ticks.length < 16; v += step) {
    const clean = Math.abs(v) < step * 1e-7 ? 0 : Number(v.toPrecision(10));
    ticks.push(clean);
  }
  if (ticks.length < 2) return [min, max];
  return ticks;
}

export function getChannelDisplayMeta(
  channel: PlotVariable,
  originTareActive: boolean,
  coordinateConvention?: CoordinateConventionConfig,
  accelFrameMode: AccelFrameMode = 'kinematic'
): { label: string; unit: string; color: string; isAccel: boolean; isGForce: boolean } {
  const isImu = accelFrameMode === 'specific_force_imu';
  const vAxis = coordinateConvention?.verticalAxis ?? 'Y';
  switch (channel) {
    case 'x':
    case 'distX':
      return {
        label: originTareActive || channel === 'distX' ? 'ΔX Displacement' : 'X Position',
        unit: 'm',
        color: '#2563EB',
        isAccel: false,
        isGForce: false,
      };
    case 'y':
    case 'distY':
      return {
        label: originTareActive || channel === 'distY' ? 'ΔY Displacement' : 'Y Position',
        unit: 'm',
        color: '#059669',
        isAccel: false,
        isGForce: false,
      };
    case 'z':
    case 'distZ':
      return {
        label: originTareActive || channel === 'distZ' ? 'ΔZ Displacement' : 'Z Position',
        unit: 'm',
        color: '#7C3AED',
        isAccel: false,
        isGForce: false,
      };
    case 'xGlobal':
      return { label: 'Global World X', unit: 'm', color: '#2563EB', isAccel: false, isGForce: false };
    case 'yGlobal':
      return { label: 'Global World Y', unit: 'm', color: '#059669', isAccel: false, isGForce: false };
    case 'zGlobal':
      return { label: 'Global World Z', unit: 'm', color: '#7C3AED', isAccel: false, isGForce: false };
    case 'dropDepth':
      return {
        label: `Vertical Drop Δ${vAxis}`,
        unit: 'm',
        color: '#0D9488',
        isAccel: false,
        isGForce: false,
      };
    case 'slantRange':
      return { label: 'Net Displacement |Δr|', unit: 'm', color: '#0F766E', isAccel: false, isGForce: false };
    case 'pathLength':
      return { label: 'Cumulative Path s(t)', unit: 'm', color: '#4338CA', isAccel: false, isGForce: false };
    case 'vx':
      return { label: 'Vx Velocity', unit: 'm/s', color: '#0284C7', isAccel: false, isGForce: false };
    case 'vy':
      return { label: 'Vy Velocity', unit: 'm/s', color: '#059669', isAccel: false, isGForce: false };
    case 'vz':
      return { label: 'Vz Velocity', unit: 'm/s', color: '#7C3AED', isAccel: false, isGForce: false };
    case 'v':
      return { label: 'Total Speed |v|', unit: 'm/s', color: '#D97706', isAccel: false, isGForce: false };
    case 'ax':
      return {
        label: isImu ? 'Ax Specific Force (IMU)' : 'Ax Acceleration',
        unit: 'm/s²',
        color: '#DC2626',
        isAccel: true,
        isGForce: false,
      };
    case 'ay':
      return {
        label: isImu ? 'Ay Specific Force (IMU)' : 'Ay Acceleration',
        unit: 'm/s²',
        color: '#059669',
        isAccel: true,
        isGForce: false,
      };
    case 'az':
      return {
        label: isImu ? 'Az Specific Force (IMU)' : 'Az Acceleration',
        unit: 'm/s²',
        color: '#7C3AED',
        isAccel: true,
        isGForce: false,
      };
    case 'a':
      return {
        label: isImu ? 'IMU Specific Force |a-g|' : 'Resultant Accel |a|',
        unit: 'm/s²',
        color: '#DC2626',
        isAccel: true,
        isGForce: false,
      };
    case 'gx':
      return {
        label: isImu ? 'Gx IMU Load' : 'Gx Load',
        unit: 'g',
        color: '#2563EB',
        isAccel: false,
        isGForce: true,
      };
    case 'gy':
      return {
        label: isImu ? 'Gy IMU Load' : 'Gy Load',
        unit: 'g',
        color: '#059669',
        isAccel: false,
        isGForce: true,
      };
    case 'gz':
      return {
        label: isImu ? 'Gz IMU Load' : 'Gz Load',
        unit: 'g',
        color: '#7C3AED',
        isAccel: false,
        isGForce: true,
      };
    case 'gForce':
      return {
        label: isImu ? 'IMU Load Factor |G|' : 'Load Factor |G|',
        unit: 'g',
        color: '#B91C1C',
        isAccel: false,
        isGForce: true,
      };
    case 'flightPathAngle':
      return { label: 'Flight-Path Angle γ', unit: 'deg', color: '#0284C7', isAccel: false, isGForce: false };
    case 'headingAngle':
      return { label: 'Heading / Drift Angle', unit: 'deg', color: '#7C3AED', isAccel: false, isGForce: false };
    case 'mach':
      return { label: 'Mach Number', unit: 'M', color: '#0284C7', isAccel: false, isGForce: false };
    case 'kineticEnergy':
      return { label: 'Kinetic Energy (KE)', unit: 'J', color: '#059669', isAccel: false, isGForce: false };
    case 'potentialEnergy':
      return { label: 'Potential Energy (ΔPE)', unit: 'J', color: '#2563EB', isAccel: false, isGForce: false };
    case 'totalEnergy':
      return { label: 'Total Mechanical Energy', unit: 'J', color: '#D97706', isAccel: false, isGForce: false };
    case 'sensorResidual':
      return { label: 'Optical − Sensor Residual', unit: 'SI', color: '#C026D3', isAccel: false, isGForce: false };
    case 'roll':
      return { label: 'Roll (φ)', unit: 'deg', color: '#B45309', isAccel: false, isGForce: false };
    case 'pitch':
      return { label: 'Pitch (θ)', unit: 'deg', color: '#B91C1C', isAccel: false, isGForce: false };
    case 'yaw':
      return { label: 'Yaw (ψ)', unit: 'deg', color: '#0284C7', isAccel: false, isGForce: false };
    default:
      return { label: String(channel), unit: 'SI', color: '#1E3A5F', isAccel: false, isGForce: false };
  }
}

/**
 * Builds the deterministic, coordinate-locked chart model directly from a TelemetryRunSnapshot.
 * Both PlotView SVG export and generatePdfReport Canvas2D rendering consume this exact model.
 */
export function buildTelemetryChartModel(
  snapshot: TelemetryRunSnapshot,
  options: BuildChartModelOptions
): TelemetryChartModel {
  const {
    channel,
    title,
    color,
    plotStyleMode = snapshot.plotStyleMode,
    normalizedScaleMode = snapshot.normalizedScaleMode,
    showRawOverlay = snapshot.showRawOverlay,
    showTheoreticalFreeFallRef = snapshot.showTheoreticalFreeFallRef,
    referenceSensor,
    zoomDomainX = null,
  } = options;

  const meta = getChannelDisplayMeta(
    channel,
    snapshot.originTareActive,
    snapshot.coordinateConvention,
    snapshot.accelFrameMode
  );
  const activeColor = color ?? meta.color;
  const isNormalized = plotStyleMode === 'normalized';

  const rawActivePts: ChartPoint2D[] = [];
  const rawActiveSegs: ChartPoint2D[][] = [];
  let curActiveSeg: ChartPoint2D[] = [];

  const rawOverlayPts: ChartPoint2D[] = [];
  const rawOverlaySegs: ChartPoint2D[][] = [];
  let curOverlaySeg: ChartPoint2D[] = [];

  const flushActiveSeg = (): void => {
    if (curActiveSeg.length > 0) {
      rawActiveSegs.push(curActiveSeg);
      curActiveSeg = [];
    }
  };
  const flushOverlaySeg = (): void => {
    if (curOverlaySeg.length > 0) {
      rawOverlaySegs.push(curOverlaySeg);
      curOverlaySeg = [];
    }
  };

  // Iterate ALL chronological rows (valid + occluded/gap) so missing/occluded frames break polylines cleanly
  for (let i = 0; i < snapshot.rows.length; i++) {
    const r = snapshot.rows[i];
    if (!r.valid) {
      flushActiveSeg();
      flushOverlaySeg();
      continue;
    }
    const x = r.displayTimeSec;
    if (zoomDomainX && (x < zoomDomainX[0] - 1e-9 || x > zoomDomainX[1] + 1e-9)) {
      flushActiveSeg();
      flushOverlaySeg();
      continue;
    }
    const yAct = extractSnapshotRowChannelValue(r, channel, false);
    if (yAct !== null && Number.isFinite(yAct)) {
      const pt: ChartPoint2D = { x, y: yAct, frame: r.frame };
      rawActivePts.push(pt);
      curActiveSeg.push(pt);
    } else {
      flushActiveSeg();
    }
    if (showRawOverlay && snapshot.filter.filterType !== 'raw') {
      const yRaw = extractSnapshotRowChannelValue(r, channel, true);
      if (yRaw !== null && Number.isFinite(yRaw)) {
        const ptRaw: ChartPoint2D = { x, y: yRaw, frame: r.frame };
        rawOverlayPts.push(ptRaw);
        curOverlaySeg.push(ptRaw);
      } else {
        flushOverlaySeg();
      }
    }
  }
  flushActiveSeg();
  flushOverlaySeg();

  // Optional Reference Sensor CSV overlay when mapped to this channel
  const rawSensorPts: ChartPoint2D[] = [];
  let sensorOverlayLabel: string | null = null;
  let sensorStatsBadge: string | null = null;
  if (
    referenceSensor &&
    referenceSensor.active &&
    referenceSensor.columnMap.targetChannel === channel
  ) {
    const { timeCol, valueCol, scaleFactor = 1 } = referenceSensor.columnMap;
    const offset = referenceSensor.timeOffsetSec || 0;
    const tMinWin = zoomDomainX
      ? zoomDomainX[0]
      : rawActivePts.length > 0
        ? rawActivePts[0].x
        : -Infinity;
    const tMaxWin = zoomDomainX
      ? zoomDomainX[1]
      : rawActivePts.length > 0
        ? rawActivePts[rawActivePts.length - 1].x
        : Infinity;

    for (let i = 0; i < referenceSensor.rows.length; i++) {
      const row = referenceSensor.rows[i];
      const tVal = row[timeCol];
      const vVal = row[valueCol];
      if (Number.isFinite(tVal) && Number.isFinite(vVal)) {
        const tAdj = tVal + offset;
        if (tAdj >= tMinWin - 1e-6 && tAdj <= tMaxWin + 1e-6) {
          rawSensorPts.push({ x: tAdj, y: vVal * scaleFactor, frame: -1 });
        }
      }
    }
    rawSensorPts.sort((a, b) => a.x - b.x);
    if (rawSensorPts.length >= 2) {
      sensorOverlayLabel = `Ref Sensor: ${referenceSensor.name}`;
      if (snapshot.sensorComparison && snapshot.sensorComparison.channel === channel) {
        const c = snapshot.sensorComparison;
        sensorStatsBadge = `RMSE ${c.rmse.toFixed(3)} ${c.unit} | MaxErr ${c.maxAbsError.toFixed(3)} | Lag ${c.peakTimingLagMs >= 0 ? '+' : ''}${c.peakTimingLagMs.toFixed(1)} ms | R²=${c.rSquared.toFixed(4)}`;
      }
    }
  }

  // Normalization transform (only when explicitly in 'normalized' mode)
  let points = rawActivePts;
  let pointSegments = rawActiveSegs;
  let rawPoints = rawOverlayPts;
  let rawPointSegments = rawOverlaySegs;
  let sensorOverlayPoints = rawSensorPts;
  let unit = meta.unit;
  let normalizedWarning: string | null = null;

  if (isNormalized && rawActivePts.length > 0) {
    let minY = rawActivePts[0].y;
    let maxY = rawActivePts[0].y;
    let maxAbs = 0;
    for (let i = 0; i < rawActivePts.length; i++) {
      const v = rawActivePts[i].y;
      if (v < minY) minY = v;
      if (v > maxY) maxY = v;
      if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }

    const transformVal = (v: number): number => {
      if (normalizedScaleMode === 'pct_peak') {
        return maxAbs > 1e-12 ? (v / maxAbs) * 100 : 0;
      }
      const span = maxY - minY;
      return span > 1e-12 ? (v - minY) / span : 0;
    };

    points = rawActivePts.map((p) => ({ ...p, y: transformVal(p.y) }));
    pointSegments = rawActiveSegs.map((seg) => seg.map((p) => ({ ...p, y: transformVal(p.y) })));
    rawPoints = rawOverlayPts.map((p) => ({ ...p, y: transformVal(p.y) }));
    rawPointSegments = rawOverlaySegs.map((seg) => seg.map((p) => ({ ...p, y: transformVal(p.y) })));
    sensorOverlayPoints = rawSensorPts.map((p) => ({ ...p, y: transformVal(p.y) }));
    unit = normalizedScaleMode === 'pct_peak' ? '% peak' : '0–1';
    normalizedWarning =
      normalizedScaleMode === 'pct_peak'
        ? 'NORMALIZED SHAPE (% OF PEAK) — NOT ABSOLUTE PHYSICAL MAGNITUDES'
        : 'NORMALIZED SHAPE (0–1 SCALED) — NOT ABSOLUTE PHYSICAL MAGNITUDES';
  }

  // Compute mean, peak, min callouts on plotted points
  let meanValue: number | null = null;
  let peakCallout: ChartExtremaCallout | null = null;
  let minCallout: ChartExtremaCallout | null = null;

  if (points.length > 0) {
    let sum = 0;
    let maxPt = points[0];
    let minPt = points[0];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      sum += p.y;
      if (p.y > maxPt.y) maxPt = p;
      if (p.y < minPt.y) minPt = p;
    }
    meanValue = sum / points.length;
    const dec = unit === 'm' ? 3 : unit === '% peak' ? 1 : 2;
    peakCallout = {
      kind: 'peak',
      x: maxPt.x,
      y: maxPt.y,
      frame: maxPt.frame,
      label: `PEAK ${maxPt.y.toFixed(dec)} ${unit} @ t=${maxPt.x.toFixed(3)}s (F#${maxPt.frame})`,
    };
    if (Math.abs(maxPt.y - minPt.y) > 1e-9) {
      minCallout = {
        kind: 'min',
        x: minPt.x,
        y: minPt.y,
        frame: minPt.frame,
        label: `MIN ${minPt.y.toFixed(dec)} ${unit} @ t=${minPt.x.toFixed(3)}s (F#${minPt.frame})`,
      };
    }
  }

  // Optional theoretical vacuum free-fall 1/2 g t^2 curve on dropDepth channel
  const extraTraces: ChartExtraTrace[] = [];
  if (!isNormalized && channel === 'dropDepth' && showTheoreticalFreeFallRef && points.length >= 2) {
    const signG = snapshot.coordinateConvention.positiveDown ? 1 : -1;
    const refPts: ChartPoint2D[] = [];
    for (let i = 0; i < snapshot.validRows.length; i++) {
      const r = snapshot.validRows[i];
      const dtSinceT0 = r.rawTimeSec - snapshot.origin.t0;
      const xVal = r.displayTimeSec;
      if (zoomDomainX && (xVal < zoomDomainX[0] - 1e-9 || xVal > zoomDomainX[1] + 1e-9)) continue;
      if (dtSinceT0 >= -1e-9) {
        const tPos = Math.max(0, dtSinceT0);
        refPts.push({
          x: xVal,
          y: signG * 0.5 * STANDARD_GRAVITY_MPS2 * tPos * tPos,
          frame: r.frame,
        });
      }
    }
    if (refPts.length >= 2) {
      extraTraces.push({
        label: signG > 0 ? 'Vacuum ½gt² Ref' : 'Vacuum −½gt² Ref',
        color: '#64748B',
        dashed: true,
        strokeWidth: 1.7,
        segments: [refPts],
      });
    }
  }

  // Domain bounds including active, extra traces, raw overlay, sensor overlay, and zero baseline
  let xMin = zoomDomainX ? zoomDomainX[0] : Infinity;
  let xMax = zoomDomainX ? zoomDomainX[1] : -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;

  const expand = (arr: ChartPoint2D[]): void => {
    for (let i = 0; i < arr.length; i++) {
      if (!zoomDomainX) {
        if (arr[i].x < xMin) xMin = arr[i].x;
        if (arr[i].x > xMax) xMax = arr[i].x;
      }
      if (arr[i].y < yMin) yMin = arr[i].y;
      if (arr[i].y > yMax) yMax = arr[i].y;
    }
  };
  expand(points);
  expand(rawPoints);
  expand(sensorOverlayPoints);
  for (const tr of extraTraces) {
    for (const seg of tr.segments) expand(seg);
  }

  if (!Number.isFinite(xMin) || !Number.isFinite(xMax)) {
    xMin = 0;
    xMax = 1;
  }
  if (Math.abs(xMax - xMin) < 1e-9) {
    xMax = xMin + 1;
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    yMin = -1;
    yMax = 1;
  }

  // Include explicit zero baseline in Sensor Trace mode when data stays close to 0 or crosses 0
  if (!isNormalized && yMin > 0 && yMin <= yMax * 0.35) {
    yMin = 0;
  } else if (!isNormalized && yMax < 0 && Math.abs(yMax) <= Math.abs(yMin) * 0.35) {
    yMax = 0;
  }

  const ySpan = Math.max(1e-6, yMax - yMin);
  yMin -= ySpan * 0.1;
  yMax += ySpan * 0.14;

  // Build reference lines: explicit 0 baseline, ±1g on acceleration/G channels, Mean/Terminal dashed lines
  const referenceLines: ChartReferenceLine[] = [];
  if (yMin <= 0 && yMax >= 0) {
    referenceLines.push({
      y: 0,
      label: '0',
      color: '#475569',
      dash: '',
      strokeWidth: 1.2,
    });
  }
  if (!isNormalized && meta.isAccel) {
    if (STANDARD_GRAVITY_MPS2 >= yMin && STANDARD_GRAVITY_MPS2 <= yMax) {
      referenceLines.push({
        y: STANDARD_GRAVITY_MPS2,
        label: '+1g',
        color: '#0EA5E9',
        dash: '4,3',
        strokeWidth: 1.0,
      });
    }
    if (-STANDARD_GRAVITY_MPS2 >= yMin && -STANDARD_GRAVITY_MPS2 <= yMax) {
      referenceLines.push({
        y: -STANDARD_GRAVITY_MPS2,
        label: '-1g',
        color: '#0EA5E9',
        dash: '4,3',
        strokeWidth: 1.0,
      });
    }
  } else if (!isNormalized && meta.isGForce) {
    if (1.0 >= yMin && 1.0 <= yMax) {
      referenceLines.push({
        y: 1.0,
        label: '+1.0g',
        color: '#0EA5E9',
        dash: '4,3',
        strokeWidth: 1.0,
      });
    }
    if (-1.0 >= yMin && -1.0 <= yMax) {
      referenceLines.push({
        y: -1.0,
        label: '-1.0g',
        color: '#0EA5E9',
        dash: '4,3',
        strokeWidth: 1.0,
      });
    }
  }
  if (meanValue !== null && Number.isFinite(meanValue)) {
    referenceLines.push({
      y: meanValue,
      label: `Mean ${meanValue.toFixed(unit === 'm' ? 3 : 2)}`,
      color: '#64748B',
      dash: '6,4',
      strokeWidth: 1.1,
    });
  }
  if (!isNormalized && channel === 'v' && points.length >= 2) {
    const termVal = points[points.length - 1].y;
    if (Number.isFinite(termVal) && Math.abs(termVal - (meanValue ?? 0)) > ySpan * 0.06) {
      referenceLines.push({
        y: termVal,
        label: `Term ${termVal.toFixed(2)}`,
        color: '#0D9488',
        dash: '3,3',
        strokeWidth: 1.0,
      });
    }
  }

  const xTicks = computeNiceAxisTicks(xMin, xMax, 6);
  const yTicks = computeNiceAxisTicks(yMin, yMax, 5);

  const modeTag = isNormalized
    ? `NORMALIZED (${unit})`
    : `SENSOR TRACE (${snapshot.filter.basisLabel})`;
  const releaseTag = snapshot.releaseMode === 'rest_clamped' ? 'v(t0)=0 Clamped' : 'Free Release (2nd-Ord)';
  const tareTag = snapshot.originTareActive ? `Tare F#${snapshot.origin.frame0}` : 'World Coords';
  const convTag = snapshot.coordinateConvention.shortTag;
  const accelTag =
    meta.isAccel || meta.isGForce
      ? snapshot.accelFrameMode === 'specific_force_imu'
        ? ' | IMU (a-g)'
        : ' | Kinematic'
      : '';

  return {
    title: title ?? `${meta.label} vs Time`,
    subtitle: `${modeTag} | ${convTag}${accelTag} | ${tareTag} | ${releaseTag} | ${snapshot.snapshotHash}`,
    xLabel: snapshot.relativeTimeActive ? 'Elapsed Time Δt (s)' : 'Time t (s)',
    yLabel: `${meta.label} (${unit})`,
    unit,
    channel,
    plotStyleMode,
    normalizedScaleMode,
    normalizedWarning,
    basisLabel: snapshot.filter.basisLabel,
    nyquistWarning: snapshot.filter.nyquistWarning,
    activeColor,
    points,
    pointSegments,
    extraTraces: extraTraces.length > 0 ? extraTraces : undefined,
    rawPoints,
    rawPointSegments,
    sensorOverlayPoints,
    sensorOverlayLabel,
    sensorStatsBadge,
    xMin,
    xMax,
    yMin,
    yMax,
    xTicks,
    yTicks,
    referenceLines,
    meanValue,
    peakCallout,
    minCallout,
    snapshotHash: snapshot.snapshotHash,
  };
}

function collectRowSegments(
  rows: SnapshotStepRow[],
  xGetter: (r: SnapshotStepRow) => number | null,
  yGetter: (r: SnapshotStepRow) => number | null
): { points: ChartPoint2D[]; segments: ChartPoint2D[][] } {
  const points: ChartPoint2D[] = [];
  const segments: ChartPoint2D[][] = [];
  let cur: ChartPoint2D[] = [];
  const flush = (): void => {
    if (cur.length > 0) {
      segments.push(cur);
      cur = [];
    }
  };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r.valid) {
      flush();
      continue;
    }
    const x = xGetter(r);
    const y = yGetter(r);
    if (x !== null && y !== null && Number.isFinite(x) && Number.isFinite(y)) {
      const pt: ChartPoint2D = { x, y, frame: r.frame };
      points.push(pt);
      cur.push(pt);
    } else {
      flush();
    }
  }
  flush();
  return { points, segments };
}

interface MultiSeriesChartSpec {
  title: string;
  xLabel: string;
  yLabel: string;
  unit: string;
  channel: PlotVariable;
  primaryLabel: string;
  primaryColor: string;
  primaryPoints: ChartPoint2D[];
  primarySegments: ChartPoint2D[][];
  extraTraces: ChartExtraTrace[];
  isAccel?: boolean;
  isGForce?: boolean;
  sensorOverlayPoints?: ChartPoint2D[];
  sensorOverlayLabel?: string | null;
  sensorStatsBadge?: string | null;
  showMeanLine?: boolean;
  forceZeroBaseline?: boolean;
  rawPoints?: ChartPoint2D[];
  rawPointSegments?: ChartPoint2D[][];
}

function finalizeMultiSeriesChartModel(
  snapshot: TelemetryRunSnapshot,
  spec: MultiSeriesChartSpec
): TelemetryChartModel {
  const points = spec.primaryPoints;
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;

  const expand = (arr: ChartPoint2D[]): void => {
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].x < xMin) xMin = arr[i].x;
      if (arr[i].x > xMax) xMax = arr[i].x;
      if (arr[i].y < yMin) yMin = arr[i].y;
      if (arr[i].y > yMax) yMax = arr[i].y;
    }
  };
  expand(points);
  for (const tr of spec.extraTraces) {
    for (const seg of tr.segments) expand(seg);
  }
  if (spec.sensorOverlayPoints) expand(spec.sensorOverlayPoints);

  if (!Number.isFinite(xMin) || !Number.isFinite(xMax)) {
    xMin = 0;
    xMax = 1;
  }
  if (Math.abs(xMax - xMin) < 1e-9) xMax = xMin + 1;
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    yMin = -1;
    yMax = 1;
  }
  if (spec.forceZeroBaseline !== false) {
    if (yMin > 0 && yMin <= yMax * 0.35) yMin = 0;
    else if (yMax < 0 && Math.abs(yMax) <= Math.abs(yMin) * 0.35) yMax = 0;
  }
  const ySpan = Math.max(1e-6, yMax - yMin);
  yMin -= ySpan * 0.1;
  yMax += ySpan * 0.14;

  let meanValue: number | null = null;
  let peakCallout: ChartExtremaCallout | null = null;
  let minCallout: ChartExtremaCallout | null = null;
  if (points.length > 0) {
    let sum = 0;
    let maxPt = points[0];
    let minPt = points[0];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      sum += p.y;
      if (p.y > maxPt.y) maxPt = p;
      if (p.y < minPt.y) minPt = p;
    }
    meanValue = sum / points.length;
    const dec = spec.unit === 'm' ? 3 : 2;
    peakCallout = {
      kind: 'peak',
      x: maxPt.x,
      y: maxPt.y,
      frame: maxPt.frame,
      label: `PEAK ${maxPt.y.toFixed(dec)} ${spec.unit} (F#${maxPt.frame})`,
    };
    if (Math.abs(maxPt.y - minPt.y) > 1e-9) {
      minCallout = {
        kind: 'min',
        x: minPt.x,
        y: minPt.y,
        frame: minPt.frame,
        label: `MIN ${minPt.y.toFixed(dec)} ${spec.unit} (F#${minPt.frame})`,
      };
    }
  }

  const referenceLines: ChartReferenceLine[] = [];
  if (yMin <= 0 && yMax >= 0) {
    referenceLines.push({ y: 0, label: '0', color: '#475569', dash: '', strokeWidth: 1.2 });
  }
  if (spec.isAccel) {
    if (STANDARD_GRAVITY_MPS2 >= yMin && STANDARD_GRAVITY_MPS2 <= yMax) {
      referenceLines.push({ y: STANDARD_GRAVITY_MPS2, label: '+1g', color: '#0EA5E9', dash: '4,3', strokeWidth: 1.0 });
    }
    if (-STANDARD_GRAVITY_MPS2 >= yMin && -STANDARD_GRAVITY_MPS2 <= yMax) {
      referenceLines.push({ y: -STANDARD_GRAVITY_MPS2, label: '-1g', color: '#0EA5E9', dash: '4,3', strokeWidth: 1.0 });
    }
  } else if (spec.isGForce) {
    if (1.0 >= yMin && 1.0 <= yMax) {
      referenceLines.push({ y: 1.0, label: '+1.0g', color: '#0EA5E9', dash: '4,3', strokeWidth: 1.0 });
    }
    if (-1.0 >= yMin && -1.0 <= yMax) {
      referenceLines.push({ y: -1.0, label: '-1.0g', color: '#0EA5E9', dash: '4,3', strokeWidth: 1.0 });
    }
  }
  if (spec.showMeanLine && meanValue !== null && Number.isFinite(meanValue)) {
    referenceLines.push({
      y: meanValue,
      label: `Mean ${meanValue.toFixed(spec.unit === 'm' ? 3 : 2)}`,
      color: '#64748B',
      dash: '6,4',
      strokeWidth: 1.1,
    });
  }

  const releaseTag = snapshot.releaseMode === 'rest_clamped' ? 'v(t0)=0 Clamped' : 'Free Release';
  const accelTag =
    spec.isAccel || spec.isGForce
      ? snapshot.accelFrameMode === 'specific_force_imu'
        ? ' | IMU (a-g)'
        : ' | Kinematic'
      : '';

  return {
    title: spec.title,
    subtitle: `${snapshot.filter.basisLabel} | ${snapshot.coordinateConvention.shortTag}${accelTag} | ${releaseTag} | ${snapshot.snapshotHash}`,
    xLabel: spec.xLabel,
    yLabel: spec.yLabel,
    unit: spec.unit,
    channel: spec.channel,
    plotStyleMode: 'sensor',
    normalizedScaleMode: snapshot.normalizedScaleMode,
    normalizedWarning: null,
    basisLabel: snapshot.filter.basisLabel,
    nyquistWarning: snapshot.filter.nyquistWarning,
    activeColor: spec.primaryColor,
    primaryTraceLabel: spec.primaryLabel,
    points,
    pointSegments: spec.primarySegments,
    extraTraces: spec.extraTraces,
    rawPoints: spec.rawPoints ?? [],
    rawPointSegments: spec.rawPointSegments ?? [],
    sensorOverlayPoints: spec.sensorOverlayPoints ?? [],
    sensorOverlayLabel: spec.sensorOverlayLabel ?? null,
    sensorStatsBadge: spec.sensorStatsBadge ?? null,
    xMin,
    xMax,
    yMin,
    yMax,
    xTicks: computeNiceAxisTicks(xMin, xMax, 6),
    yTicks: computeNiceAxisTicks(yMin, yMax, 5),
    referenceLines,
    meanValue,
    peakCallout,
    minCallout,
    snapshotHash: snapshot.snapshotHash,
  };
}

/**
 * Shared 14-graph real-time translational & sensor-verification preset builder.
 * Consumed directly by BOTH PlotView SVG export and generatePdfReport.ts for guaranteed 1:1 parity.
 */
export function buildReportPresetChartModel(
  snapshot: TelemetryRunSnapshot,
  presetId: string,
  options?: {
    referenceSensor?: ReferenceSensorCsvDataset | null;
    showTheoreticalFreeFallRef?: boolean;
  }
): TelemetryChartModel | null {
  const rows = snapshot.rows;
  if (snapshot.validRows.length < 2) return null;
  const xLabelTime = snapshot.relativeTimeActive ? 'Elapsed Time Δt (s)' : 'Time t (s)';
  const is3D = snapshot.summary.is3D;
  const showTheory = options?.showTheoreticalFreeFallRef ?? snapshot.showTheoreticalFreeFallRef;
  const tGetter = (r: SnapshotStepRow): number => r.displayTimeSec;

  switch (presetId) {
    case 'net-displacement-time': {
      const sMag = collectRowSegments(rows, tGetter, (r) => r.displacementMag);
      const sDx = collectRowSegments(rows, tGetter, (r) => r.dx);
      const sDy = collectRowSegments(rows, tGetter, (r) => r.dy);
      const sDz = is3D ? collectRowSegments(rows, tGetter, (r) => r.dz) : { points: [], segments: [] };
      const extra: ChartExtraTrace[] = [
        { label: 'ΔX', color: '#2563EB', segments: sDx.segments, strokeWidth: 1.7 },
        { label: 'ΔY', color: '#059669', segments: sDy.segments, strokeWidth: 1.7 },
      ];
      if (is3D && sDz.points.length >= 2) {
        extra.push({ label: 'ΔZ', color: '#7C3AED', segments: sDz.segments, strokeWidth: 1.7 });
      }
      return finalizeMultiSeriesChartModel(snapshot, {
        title: `Net Displacement ΔX, ΔY${is3D ? ', ΔZ' : ''} & |Δr|(t) — Tared to F#${snapshot.origin.frame0}`,
        xLabel: xLabelTime,
        yLabel: 'Net Displacement from t₀ (m)',
        unit: 'm',
        channel: 'slantRange',
        primaryLabel: 'Net |Δr|(t)',
        primaryColor: '#0F172A',
        primaryPoints: sMag.points,
        primarySegments: sMag.segments,
        extraTraces: extra,
      });
    }

    case 'distance-vs-displacement':
    case 'path-slant-time': {
      const sPath = collectRowSegments(rows, tGetter, (r) => r.pathLength);
      const sDisp = collectRowSegments(rows, tGetter, (r) => r.displacementMag);
      return finalizeMultiSeriesChartModel(snapshot, {
        title: 'Cumulative Path Distance s(t) vs Net Displacement |Δr|(t)',
        xLabel: xLabelTime,
        yLabel: 'Distance / Displacement (m)',
        unit: 'm',
        channel: 'pathLength',
        primaryLabel: 'Path Distance s(t)',
        primaryColor: '#4338CA',
        primaryPoints: sPath.points,
        primarySegments: sPath.segments,
        extraTraces: [
          {
            label: 'Net Displacement |Δr|(t)',
            color: '#0D9488',
            dashed: true,
            strokeWidth: 2.0,
            segments: sDisp.segments,
          },
        ],
      });
    }

    case 'drop-depth-time': {
      return buildTelemetryChartModel(snapshot, {
        channel: 'dropDepth',
        title: `Vertical Drop / Separation Depth Δ${snapshot.coordinateConvention.verticalAxis}(t)`,
        plotStyleMode: 'sensor',
        showRawOverlay: snapshot.showRawOverlay,
        showTheoreticalFreeFallRef: showTheory,
        referenceSensor: options?.referenceSensor,
      });
    }

    case 'position-xyz-time': {
      const sX = collectRowSegments(rows, tGetter, (r) => r.xGlobal);
      const sY = collectRowSegments(rows, tGetter, (r) => r.yGlobal);
      const sZ = is3D ? collectRowSegments(rows, tGetter, (r) => r.zGlobal) : { points: [], segments: [] };
      const extra: ChartExtraTrace[] = [
        { label: 'World Y', color: '#059669', segments: sY.segments, strokeWidth: 1.9 },
      ];
      if (is3D && sZ.points.length >= 2) {
        extra.push({ label: 'World Z', color: '#7C3AED', segments: sZ.segments, strokeWidth: 1.9 });
      }
      return finalizeMultiSeriesChartModel(snapshot, {
        title: `Global World Position X, Y${is3D ? ', Z' : ''}(t) — Un-Tared Calibration Audit`,
        xLabel: xLabelTime,
        yLabel: 'Global World Coordinate (m)',
        unit: 'm',
        channel: 'xGlobal',
        primaryLabel: 'World X',
        primaryColor: '#2563EB',
        primaryPoints: sX.points,
        primarySegments: sX.segments,
        extraTraces: extra,
        forceZeroBaseline: false,
      });
    }

    case 'speed-time':
      return buildTelemetryChartModel(snapshot, {
        channel: 'v',
        title: is3D ? 'Resultant 3D Speed |v|(t)' : 'Resultant Speed |v|(t)',
        plotStyleMode: 'sensor',
        showRawOverlay: snapshot.showRawOverlay,
        referenceSensor: options?.referenceSensor,
      });

    case 'velocity-components-time': {
      const sVx = collectRowSegments(rows, tGetter, (r) => r.vx);
      const sVy = collectRowSegments(rows, tGetter, (r) => r.vy);
      const sVz = is3D ? collectRowSegments(rows, tGetter, (r) => r.vz) : { points: [], segments: [] };
      const extra: ChartExtraTrace[] = [
        { label: 'Vy', color: '#059669', segments: sVy.segments, strokeWidth: 1.9 },
      ];
      if (is3D && sVz.points.length >= 2) {
        extra.push({ label: 'Vz', color: '#7C3AED', segments: sVz.segments, strokeWidth: 1.9 });
      }
      return finalizeMultiSeriesChartModel(snapshot, {
        title: `Component Velocity Vx, Vy${is3D ? ', Vz' : ''}(t)`,
        xLabel: xLabelTime,
        yLabel: 'Velocity Component (m/s)',
        unit: 'm/s',
        channel: 'vx',
        primaryLabel: 'Vx',
        primaryColor: '#0284C7',
        primaryPoints: sVx.points,
        primarySegments: sVx.segments,
        extraTraces: extra,
      });
    }

    case 'accel-gforce-time': {
      return buildTelemetryChartModel(snapshot, {
        channel: 'gForce',
        title:
          snapshot.accelFrameMode === 'specific_force_imu'
            ? 'IMU Specific Force Load Factor |a-g|/g₀ vs Time'
            : 'Resultant Acceleration Load Factor |G|(t) vs Time',
        plotStyleMode: 'sensor',
        showRawOverlay: snapshot.showRawOverlay,
        referenceSensor: options?.referenceSensor,
      });
    }

    case 'accel-components-time': {
      const sAx = collectRowSegments(rows, tGetter, (r) => r.ax);
      const sAy = collectRowSegments(rows, tGetter, (r) => r.ay);
      const sAz = is3D ? collectRowSegments(rows, tGetter, (r) => r.az) : { points: [], segments: [] };
      const extra: ChartExtraTrace[] = [
        { label: 'Ay', color: '#059669', segments: sAy.segments, strokeWidth: 1.8 },
      ];
      if (is3D && sAz.points.length >= 2) {
        extra.push({ label: 'Az', color: '#7C3AED', segments: sAz.segments, strokeWidth: 1.8 });
      }
      return finalizeMultiSeriesChartModel(snapshot, {
        title:
          snapshot.accelFrameMode === 'specific_force_imu'
            ? `IMU Component Specific Force Ax, Ay${is3D ? ', Az' : ''}(t)`
            : `Component Acceleration Ax, Ay${is3D ? ', Az' : ''}(t)`,
        xLabel: xLabelTime,
        yLabel: snapshot.accelFrameMode === 'specific_force_imu' ? 'Specific Force (m/s²)' : 'Acceleration (m/s²)',
        unit: 'm/s²',
        channel: 'ax',
        primaryLabel: 'Ax',
        primaryColor: '#DC2626',
        primaryPoints: sAx.points,
        primarySegments: sAx.segments,
        extraTraces: extra,
        isAccel: true,
      });
    }

    case 'gload-components-time': {
      const sGx = collectRowSegments(rows, tGetter, (r) => r.gx);
      const sGy = collectRowSegments(rows, tGetter, (r) => r.gy);
      const sGz = is3D ? collectRowSegments(rows, tGetter, (r) => r.gz) : { points: [], segments: [] };
      const extra: ChartExtraTrace[] = [
        { label: 'Gy', color: '#059669', segments: sGy.segments, strokeWidth: 1.9 },
      ];
      if (is3D && sGz.points.length >= 2) {
        extra.push({ label: 'Gz', color: '#7C3AED', segments: sGz.segments, strokeWidth: 1.9 });
      }
      return finalizeMultiSeriesChartModel(snapshot, {
        title:
          snapshot.accelFrameMode === 'specific_force_imu'
            ? `IMU Component G-Load Gx, Gy${is3D ? ', Gz' : ''}(t) (a − g)`
            : `Component G-Load Gx, Gy${is3D ? ', Gz' : ''}(t)`,
        xLabel: xLabelTime,
        yLabel: 'Component Load Factor (g)',
        unit: 'g',
        channel: 'gx',
        primaryLabel: 'Gx',
        primaryColor: '#2563EB',
        primaryPoints: sGx.points,
        primarySegments: sGx.segments,
        extraTraces: extra,
        isGForce: true,
      });
    }

    case 'speed-vs-drop': {
      const useDropAxis = snapshot.summary.dropHeightM > 1e-4;
      const sPhase = collectRowSegments(
        rows,
        (r) => (useDropAxis ? Math.abs(r.dropDepth) : r.pathLength),
        (r) => r.speed
      );
      const extra: ChartExtraTrace[] = [];
      if (showTheory && sPhase.points.length >= 2) {
        let maxH = 0;
        for (const p of sPhase.points) {
          if (p.x > maxH) maxH = p.x;
        }
        if (maxH > 1e-4) {
          const refPts: ChartPoint2D[] = [];
          const steps = 40;
          for (let k = 0; k <= steps; k++) {
            const h = (maxH * k) / steps;
            refPts.push({ x: h, y: Math.sqrt(2 * STANDARD_GRAVITY_MPS2 * h), frame: -1 });
          }
          extra.push({
            label: 'Vacuum √(2gh) Ref',
            color: '#64748B',
            dashed: true,
            strokeWidth: 1.8,
            segments: [refPts],
          });
        }
      }
      return finalizeMultiSeriesChartModel(snapshot, {
        title: useDropAxis ? 'Speed vs Vertical Drop Depth |v|(|ΔDrop|)' : 'Speed vs Path Distance |v|(s)',
        xLabel: useDropAxis
          ? `Vertical Drop Depth |Δ${snapshot.coordinateConvention.verticalAxis}| (m)`
          : 'Cumulative Path Distance s (m)',
        yLabel: 'Resultant Speed |v| (m/s)',
        unit: 'm/s',
        channel: 'v',
        primaryLabel: 'Measured |v|',
        primaryColor: '#D97706',
        primaryPoints: sPhase.points,
        primarySegments: sPhase.segments,
        extraTraces: extra,
      });
    }

    case 'trajectory-yx': {
      const vAxis = snapshot.coordinateConvention.verticalAxis;
      const useZ = is3D && vAxis === 'Z';
      const sTraj = collectRowSegments(
        rows,
        (r) => r.xDisplay,
        (r) => (useZ ? r.zDisplay : r.yDisplay)
      );
      return finalizeMultiSeriesChartModel(snapshot, {
        title: useZ ? 'Spatial Trajectory Profile (Z vs X)' : 'Spatial Trajectory Profile (Y vs X)',
        xLabel: snapshot.originTareActive ? 'ΔX Downrange (m)' : 'X Position (m)',
        yLabel: useZ
          ? snapshot.originTareActive
            ? 'ΔZ Vertical (m)'
            : 'Z Position (m)'
          : snapshot.originTareActive
            ? 'ΔY Vertical (m)'
            : 'Y Position (m)',
        unit: 'm',
        channel: useZ ? 'z' : 'y',
        primaryLabel: useZ ? 'Z(X) Track' : 'Y(X) Track',
        primaryColor: '#2563EB',
        primaryPoints: sTraj.points,
        primarySegments: sTraj.segments,
        extraTraces: [],
        forceZeroBaseline: false,
      });
    }

    case 'mach-flightpath-time': {
      const sGamma = collectRowSegments(rows, tGetter, (r) => r.flightPathAngleDeg);
      const sHead = collectRowSegments(rows, tGetter, (r) => r.headingAngleDeg);
      return finalizeMultiSeriesChartModel(snapshot, {
        title: 'Flight-Path Angle γ(t) & Heading / Drift Angle vs Time',
        xLabel: xLabelTime,
        yLabel: 'Angle (deg)',
        unit: 'deg',
        channel: 'flightPathAngle',
        primaryLabel: 'Flight-Path γ (deg)',
        primaryColor: '#0284C7',
        primaryPoints: sGamma.points,
        primarySegments: sGamma.segments,
        extraTraces: [
          {
            label: 'Heading / Drift (deg)',
            color: '#7C3AED',
            dashed: true,
            strokeWidth: 1.8,
            segments: sHead.segments,
          },
        ],
      });
    }

    case 'energy-mach-time': {
      const sKe = collectRowSegments(rows, tGetter, (r) => r.kineticEnergy);
      const sPe = collectRowSegments(rows, tGetter, (r) => r.potentialEnergy);
      const sTe = collectRowSegments(rows, tGetter, (r) => r.totalEnergy);
      return finalizeMultiSeriesChartModel(snapshot, {
        title: `Mechanical Energy KE / ΔPE / TE(t) (m=${snapshot.summary.massKg.toFixed(2)} kg)`,
        xLabel: xLabelTime,
        yLabel: 'Energy (J)',
        unit: 'J',
        channel: 'kineticEnergy',
        primaryLabel: 'Kinetic Energy (KE)',
        primaryColor: '#059669',
        primaryPoints: sKe.points,
        primarySegments: sKe.segments,
        extraTraces: [
          { label: 'Potential ΔPE', color: '#2563EB', segments: sPe.segments, strokeWidth: 1.8 },
          { label: 'Total Energy (TE)', color: '#D97706', dashed: true, segments: sTe.segments, strokeWidth: 1.9 },
        ],
      });
    }

    case 'sensor-overlay-time': {
      const refSens = options?.referenceSensor;
      if (!refSens || !refSens.active) return null;
      return buildTelemetryChartModel(snapshot, {
        channel: refSens.columnMap.targetChannel,
        title: `Optical vs Onboard Sensor Overlay (${refSens.name})`,
        plotStyleMode: 'sensor',
        showRawOverlay: false,
        referenceSensor: refSens,
      });
    }

    case 'sensor-residual-time': {
      const comp = snapshot.sensorComparison;
      if (!comp || comp.alignedPoints.length < 2) return null;
      const pts: ChartPoint2D[] = comp.alignedPoints.map((p) => ({
        x: p.timeSec,
        y: p.residual,
        frame: p.frame,
      }));
      const statsBadge = `RMSE ${comp.rmse.toFixed(3)} ${comp.unit} | MaxErr ${comp.maxAbsError.toFixed(3)} | Lag ${comp.peakTimingLagMs >= 0 ? '+' : ''}${comp.peakTimingLagMs.toFixed(1)} ms | R²=${comp.rSquared.toFixed(4)}`;
      return finalizeMultiSeriesChartModel(snapshot, {
        title: `Optical − Onboard Sensor Residual Error (${comp.sensorName})`,
        xLabel: xLabelTime,
        yLabel: `Residual Error (${comp.unit})`,
        unit: comp.unit,
        channel: 'sensorResidual',
        primaryLabel: 'Optical − Sensor Residual',
        primaryColor: '#C026D3',
        primaryPoints: pts,
        primarySegments: [pts],
        extraTraces: [],
        sensorStatsBadge: statsBadge,
        showMeanLine: true,
      });
    }

    default:
      return null;
  }
}

export type CustomReportChannelGroup =
  | 'Time'
  | 'Displacement & Position'
  | 'Velocity & Speed'
  | 'Acceleration & G-Load'
  | 'Ballistic & Energy'
  | 'Sensor & 6-DOF';

export interface CustomReportChannelMeta {
  id: CustomReportAxisChannel;
  group: CustomReportChannelGroup;
  label: string;
  shortLabel: string;
  unit: string;
  color: string;
  isAccel?: boolean;
  isGForce?: boolean;
}

const CUSTOM_TRACE_PALETTE: readonly string[] = [
  '#2563EB',
  '#059669',
  '#7C3AED',
  '#DC2626',
  '#D97706',
  '#0D9488',
  '#C026D3',
  '#0F172A',
];

export function getCustomReportChannelMeta(
  channel: CustomReportAxisChannel,
  snapshot: TelemetryRunSnapshot
): CustomReportChannelMeta {
  const isImu = snapshot.accelFrameMode === 'specific_force_imu';
  const vAxis = snapshot.coordinateConvention.verticalAxis;
  switch (channel) {
    case 't':
      return {
        id: 't',
        group: 'Time',
        label: snapshot.relativeTimeActive ? 'Elapsed Time Δt' : 'Time t',
        shortLabel: snapshot.relativeTimeActive ? 'Δt' : 't',
        unit: 's',
        color: '#0F172A',
      };
    case 'dx':
      return { id: 'dx', group: 'Displacement & Position', label: 'ΔX Displacement (tared)', shortLabel: 'ΔX', unit: 'm', color: '#2563EB' };
    case 'dy':
      return { id: 'dy', group: 'Displacement & Position', label: 'ΔY Displacement (tared)', shortLabel: 'ΔY', unit: 'm', color: '#059669' };
    case 'dz':
      return { id: 'dz', group: 'Displacement & Position', label: 'ΔZ Displacement (tared)', shortLabel: 'ΔZ', unit: 'm', color: '#7C3AED' };
    case 'dropDepth':
      return {
        id: 'dropDepth',
        group: 'Displacement & Position',
        label: `Vertical Drop Depth (Δ${vAxis})`,
        shortLabel: `Drop Δ${vAxis}`,
        unit: 'm',
        color: '#0F766E',
      };
    case 'horizontalDrift':
      return { id: 'horizontalDrift', group: 'Displacement & Position', label: 'Horizontal Drift', shortLabel: 'Drift', unit: 'm', color: '#0284C7' };
    case 'displacementMag':
      return { id: 'displacementMag', group: 'Displacement & Position', label: 'Net Displacement |Δr|', shortLabel: '|Δr|', unit: 'm', color: '#0F172A' };
    case 'pathLength':
      return { id: 'pathLength', group: 'Displacement & Position', label: 'Cumulative Path Distance s', shortLabel: 'Path s', unit: 'm', color: '#4338CA' };
    case 'x':
      return { id: 'x', group: 'Displacement & Position', label: 'Global X Position (un-tared)', shortLabel: 'World X', unit: 'm', color: '#1D4ED8' };
    case 'y':
      return { id: 'y', group: 'Displacement & Position', label: 'Global Y Position (un-tared)', shortLabel: 'World Y', unit: 'm', color: '#047857' };
    case 'z':
      return { id: 'z', group: 'Displacement & Position', label: 'Global Z Position (un-tared)', shortLabel: 'World Z', unit: 'm', color: '#6D28D9' };
    case 'vx':
      return { id: 'vx', group: 'Velocity & Speed', label: 'Vx Velocity', shortLabel: 'Vx', unit: 'm/s', color: '#0284C7' };
    case 'vy':
      return { id: 'vy', group: 'Velocity & Speed', label: 'Vy Velocity', shortLabel: 'Vy', unit: 'm/s', color: '#059669' };
    case 'vz':
      return { id: 'vz', group: 'Velocity & Speed', label: 'Vz Velocity', shortLabel: 'Vz', unit: 'm/s', color: '#7C3AED' };
    case 'speed':
      return { id: 'speed', group: 'Velocity & Speed', label: 'Resultant Speed |v|', shortLabel: '|v|', unit: 'm/s', color: '#D97706' };
    case 'ax':
      return {
        id: 'ax',
        group: 'Acceleration & G-Load',
        label: isImu ? 'Ax IMU Specific Force (a−g)' : 'Ax Acceleration',
        shortLabel: 'Ax',
        unit: 'm/s²',
        color: '#DC2626',
        isAccel: true,
      };
    case 'ay':
      return {
        id: 'ay',
        group: 'Acceleration & G-Load',
        label: isImu ? 'Ay IMU Specific Force (a−g)' : 'Ay Acceleration',
        shortLabel: 'Ay',
        unit: 'm/s²',
        color: '#059669',
        isAccel: true,
      };
    case 'az':
      return {
        id: 'az',
        group: 'Acceleration & G-Load',
        label: isImu ? 'Az IMU Specific Force (a−g)' : 'Az Acceleration',
        shortLabel: 'Az',
        unit: 'm/s²',
        color: '#7C3AED',
        isAccel: true,
      };
    case 'accelMag':
      return {
        id: 'accelMag',
        group: 'Acceleration & G-Load',
        label: isImu ? 'IMU Specific Force |a−g|' : 'Resultant Accel |a|',
        shortLabel: isImu ? '|a−g|' : '|a|',
        unit: 'm/s²',
        color: '#B91C1C',
        isAccel: true,
      };
    case 'gx':
      return {
        id: 'gx',
        group: 'Acceleration & G-Load',
        label: isImu ? 'Gx IMU Load (a−g)' : 'Gx Load Factor',
        shortLabel: 'Gx',
        unit: 'g',
        color: '#2563EB',
        isGForce: true,
      };
    case 'gy':
      return {
        id: 'gy',
        group: 'Acceleration & G-Load',
        label: isImu ? 'Gy IMU Load (a−g)' : 'Gy Load Factor',
        shortLabel: 'Gy',
        unit: 'g',
        color: '#059669',
        isGForce: true,
      };
    case 'gz':
      return {
        id: 'gz',
        group: 'Acceleration & G-Load',
        label: isImu ? 'Gz IMU Load (a−g)' : 'Gz Load Factor',
        shortLabel: 'Gz',
        unit: 'g',
        color: '#7C3AED',
        isGForce: true,
      };
    case 'gForce':
      return {
        id: 'gForce',
        group: 'Acceleration & G-Load',
        label: isImu ? 'IMU Load Factor |a−g|/g₀' : 'Resultant Load Factor |G|',
        shortLabel: '|G|',
        unit: 'g',
        color: '#E11D48',
        isGForce: true,
      };
    case 'flightPathAngleDeg':
      return { id: 'flightPathAngleDeg', group: 'Ballistic & Energy', label: 'Flight-Path Angle γ', shortLabel: 'γ', unit: 'deg', color: '#2563EB' };
    case 'headingAngleDeg':
      return { id: 'headingAngleDeg', group: 'Ballistic & Energy', label: 'Heading / Drift Angle', shortLabel: 'Heading', unit: 'deg', color: '#D97706' };
    case 'mach':
      return { id: 'mach', group: 'Ballistic & Energy', label: 'Mach Number', shortLabel: 'Mach', unit: 'M', color: '#0369A1' };
    case 'kineticEnergy':
      return { id: 'kineticEnergy', group: 'Ballistic & Energy', label: 'Kinetic Energy KE', shortLabel: 'KE', unit: 'J', color: '#EA580C' };
    case 'potentialEnergy':
      return { id: 'potentialEnergy', group: 'Ballistic & Energy', label: 'Potential Energy ΔPE', shortLabel: 'ΔPE', unit: 'J', color: '#2563EB' };
    case 'totalEnergy':
      return { id: 'totalEnergy', group: 'Ballistic & Energy', label: 'Total Mechanical Energy TE', shortLabel: 'TE', unit: 'J', color: '#0F172A' };
    case 'sensorResidual':
      return { id: 'sensorResidual', group: 'Sensor & 6-DOF', label: 'Optical − Sensor Residual', shortLabel: 'Residual', unit: snapshot.sensorComparison?.unit ?? 'units', color: '#C026D3' };
    case 'roll':
      return { id: 'roll', group: 'Sensor & 6-DOF', label: '6-DOF Roll φ', shortLabel: 'Roll', unit: 'deg', color: '#1D4ED8' };
    case 'pitch':
      return { id: 'pitch', group: 'Sensor & 6-DOF', label: '6-DOF Pitch θ', shortLabel: 'Pitch', unit: 'deg', color: '#B91C1C' };
    case 'yaw':
      return { id: 'yaw', group: 'Sensor & 6-DOF', label: '6-DOF Yaw ψ', shortLabel: 'Yaw', unit: 'deg', color: '#15803D' };
    case 'reprojectionRMSE':
      return { id: 'reprojectionRMSE', group: 'Sensor & 6-DOF', label: 'PnP Reprojection RMSE', shortLabel: 'Reproj RMSE', unit: 'px', color: '#7C3AED' };
    case 'clearanceM':
      return { id: 'clearanceM', group: 'Sensor & 6-DOF', label: 'Min Virtual Clearance', shortLabel: 'Clearance', unit: 'mm', color: '#0F172A' };
  }
}

export function getAvailableCustomReportChannels(
  snapshot: TelemetryRunSnapshot,
  rawSteps?: PointStep[] | null,
  analysisMode?: AnalysisMode
): CustomReportChannelMeta[] {
  const is3D = snapshot.summary.is3D || analysisMode === '3D' || analysisMode === '6DOF';
  const steps = rawSteps ?? [];
  const hasRpy =
    analysisMode === '6DOF' ||
    steps.some(
      (s) =>
        (typeof s.rollDeg === 'number' && Number.isFinite(s.rollDeg)) ||
        (typeof s.pitch === 'number' && Number.isFinite(s.pitch)) ||
        (typeof s.yaw === 'number' && Number.isFinite(s.yaw))
    );
  const hasReproj = steps.some(
    (s) => typeof s.reprojectionRMSE === 'number' && Number.isFinite(s.reprojectionRMSE)
  );
  const hasClearance = steps.some(
    (s) => s.virtualPoints && Object.keys(s.virtualPoints).length > 0
  );

  const ids: CustomReportAxisChannel[] = [
    't',
    'dx',
    'dy',
    ...(is3D ? (['dz'] as CustomReportAxisChannel[]) : []),
    'dropDepth',
    'horizontalDrift',
    'displacementMag',
    'pathLength',
    'x',
    'y',
    ...(is3D ? (['z'] as CustomReportAxisChannel[]) : []),
    'vx',
    'vy',
    ...(is3D ? (['vz'] as CustomReportAxisChannel[]) : []),
    'speed',
    'ax',
    'ay',
    ...(is3D ? (['az'] as CustomReportAxisChannel[]) : []),
    'accelMag',
    'gx',
    'gy',
    ...(is3D ? (['gz'] as CustomReportAxisChannel[]) : []),
    'gForce',
    'flightPathAngleDeg',
    'headingAngleDeg',
    'mach',
    'kineticEnergy',
    'potentialEnergy',
    'totalEnergy',
    ...(snapshot.sensorComparison ? (['sensorResidual'] as CustomReportAxisChannel[]) : []),
    ...(hasRpy ? (['roll', 'pitch', 'yaw'] as CustomReportAxisChannel[]) : []),
    ...(hasReproj ? (['reprojectionRMSE'] as CustomReportAxisChannel[]) : []),
    ...(hasClearance ? (['clearanceM'] as CustomReportAxisChannel[]) : []),
  ];

  return ids.map((id) => getCustomReportChannelMeta(id, snapshot));
}

function resolveRawStepMinClearanceMm(step: PointStep): number | null {
  if (!step.virtualPoints) return null;
  let minM = Infinity;
  for (const vp of Object.values(step.virtualPoints)) {
    const raw = (vp as { clearanceM?: number; clearanceMeters?: number }).clearanceM ??
      (vp as { clearanceM?: number; clearanceMeters?: number }).clearanceMeters;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw < minM) {
      minM = raw;
    }
  }
  return Number.isFinite(minM) ? minM * 1000 : null;
}

function extractCustomAxisValue(
  row: SnapshotStepRow,
  channel: CustomReportAxisChannel,
  rawStepLookup: Map<number, PointStep>,
  useRaw: boolean
): number | null {
  switch (channel) {
    case 't':
      return row.displayTimeSec;
    case 'dx':
      return row.dx;
    case 'dy':
      return row.dy;
    case 'dz':
      return row.dz;
    case 'x':
      return row.xGlobal;
    case 'y':
      return row.yGlobal;
    case 'z':
      return row.zGlobal;
    case 'dropDepth':
      return row.dropDepth;
    case 'horizontalDrift':
      return row.horizontalDrift;
    case 'displacementMag':
      return row.displacementMag;
    case 'pathLength':
      return row.pathLength;
    case 'vx':
      return useRaw ? row.rawVx : row.vx;
    case 'vy':
      return useRaw ? row.rawVy : row.vy;
    case 'vz':
      return useRaw ? row.rawVz : row.vz;
    case 'speed':
      return useRaw ? row.rawSpeed : row.speed;
    case 'ax':
      return useRaw ? row.rawAx : row.ax;
    case 'ay':
      return useRaw ? row.rawAy : row.ay;
    case 'az':
      return useRaw ? row.rawAz : row.az;
    case 'accelMag':
      return useRaw ? row.rawAccelMag : row.accelMag;
    case 'gx':
      return useRaw && row.rawAx !== null ? row.rawAx / STANDARD_GRAVITY_MPS2 : row.gx;
    case 'gy':
      return useRaw && row.rawAy !== null ? row.rawAy / STANDARD_GRAVITY_MPS2 : row.gy;
    case 'gz':
      return useRaw && row.rawAz !== null ? row.rawAz / STANDARD_GRAVITY_MPS2 : row.gz;
    case 'gForce':
      return useRaw && row.rawAccelMag !== null ? row.rawAccelMag / STANDARD_GRAVITY_MPS2 : row.gForce;
    case 'flightPathAngleDeg':
      return row.flightPathAngleDeg;
    case 'headingAngleDeg':
      return row.headingAngleDeg;
    case 'mach':
      return row.mach;
    case 'kineticEnergy':
      return row.kineticEnergy;
    case 'potentialEnergy':
      return row.potentialEnergy;
    case 'totalEnergy':
      return row.totalEnergy;
    case 'sensorResidual':
      return row.sensorResidual;
    case 'roll': {
      const s = rawStepLookup.get(row.frame);
      const val = s ? (s.rollDeg ?? s.roll) : undefined;
      return typeof val === 'number' && Number.isFinite(val) ? val : null;
    }
    case 'pitch': {
      const s = rawStepLookup.get(row.frame);
      const val = s ? (s.pitch ?? s.elevationDeg) : undefined;
      return typeof val === 'number' && Number.isFinite(val) ? val : null;
    }
    case 'yaw': {
      const s = rawStepLookup.get(row.frame);
      const val = s ? (s.yaw ?? s.azimuthDeg) : undefined;
      return typeof val === 'number' && Number.isFinite(val) ? val : null;
    }
    case 'reprojectionRMSE': {
      const s = rawStepLookup.get(row.frame);
      return s && typeof s.reprojectionRMSE === 'number' && Number.isFinite(s.reprojectionRMSE)
        ? s.reprojectionRMSE
        : null;
    }
    case 'clearanceM': {
      const s = rawStepLookup.get(row.frame);
      return s ? resolveRawStepMinClearanceMm(s) : null;
    }
  }
}

function customChannelToPlotVariable(channel: CustomReportAxisChannel): PlotVariable {
  switch (channel) {
    case 'dx':
      return 'distX';
    case 'dy':
      return 'distY';
    case 'dz':
      return 'distZ';
    case 'x':
      return 'xGlobal';
    case 'y':
      return 'yGlobal';
    case 'z':
      return 'zGlobal';
    case 'displacementMag':
      return 'slantRange';
    case 'speed':
      return 'v';
    case 'accelMag':
      return 'a';
    case 'flightPathAngleDeg':
      return 'flightPathAngle';
    case 'headingAngleDeg':
      return 'headingAngle';
    case 'horizontalDrift':
      return 'slantRange';
    case 'kineticEnergy':
    case 'potentialEnergy':
    case 'totalEnergy':
    case 'dropDepth':
    case 'pathLength':
    case 'vx':
    case 'vy':
    case 'vz':
    case 'ax':
    case 'ay':
    case 'az':
    case 'gx':
    case 'gy':
    case 'gz':
    case 'gForce':
    case 'mach':
    case 'sensorResidual':
    case 'roll':
    case 'pitch':
    case 'yaw':
      return channel;
    default:
      return 'x';
  }
}

/**
 * Extensible custom chart builder: plots ANY single channel (e.g. ΔX vs t alone) or ANY multi-channel
 * overlay against ANY independent X-axis channel, strictly backed by TelemetryRunSnapshot.
 */
export function buildCustomTelemetryChartModel(
  snapshot: TelemetryRunSnapshot,
  spec: CustomReportGraphSpec,
  options?: {
    rawSteps?: PointStep[] | null;
  }
): TelemetryChartModel | null {
  if (snapshot.validRows.length < 2) return null;
  const uniqueY: CustomReportAxisChannel[] = [];
  for (const ch of spec.yChannels) {
    if (!uniqueY.includes(ch)) uniqueY.push(ch);
  }
  if (uniqueY.length === 0) return null;

  const rawStepLookup = new Map<number, PointStep>();
  for (const s of options?.rawSteps ?? []) {
    rawStepLookup.set(s.frame, s);
  }

  const xMeta = getCustomReportChannelMeta(spec.xChannel, snapshot);
  const yMetas = uniqueY.map((ch) => getCustomReportChannelMeta(ch, snapshot));
  const primaryMeta = yMetas[0];

  const xGetter = (r: SnapshotStepRow): number | null =>
    extractCustomAxisValue(r, spec.xChannel, rawStepLookup, false);

  const primarySeries = collectRowSegments(snapshot.rows, xGetter, (r) =>
    extractCustomAxisValue(r, uniqueY[0], rawStepLookup, false)
  );
  if (primarySeries.points.length < 2) return null;

  const extraTraces: ChartExtraTrace[] = [];
  const usedColors = new Set<string>([primaryMeta.color]);
  for (let i = 1; i < uniqueY.length; i++) {
    const ch = uniqueY[i];
    const meta = yMetas[i];
    const ser = collectRowSegments(snapshot.rows, xGetter, (r) =>
      extractCustomAxisValue(r, ch, rawStepLookup, false)
    );
    if (ser.points.length < 2) continue;
    let color = meta.color;
    if (usedColors.has(color)) {
      color = CUSTOM_TRACE_PALETTE.find((c) => !usedColors.has(c)) ?? CUSTOM_TRACE_PALETTE[i % CUSTOM_TRACE_PALETTE.length];
    }
    usedColors.add(color);
    extraTraces.push({
      label: `${meta.shortLabel} (${meta.unit})`,
      color,
      segments: ser.segments,
      strokeWidth: 1.9,
    });
  }

  // Optional raw unfiltered overlay on single-Y vs time custom graphs
  let rawPoints: ChartPoint2D[] = [];
  let rawPointSegments: ChartPoint2D[][] = [];
  if (spec.showRawOverlay && uniqueY.length === 1 && spec.xChannel === 't' && snapshot.filter.filterType !== 'raw') {
    const rawSer = collectRowSegments(snapshot.rows, xGetter, (r) =>
      extractCustomAxisValue(r, uniqueY[0], rawStepLookup, true)
    );
    rawPoints = rawSer.points;
    rawPointSegments = rawSer.segments;
  }

  // Optional vacuum free-fall theoretical overlay
  if (spec.showTheoreticalRef) {
    if (spec.xChannel === 't' && uniqueY.includes('dropDepth')) {
      const signG = snapshot.coordinateConvention.positiveDown ? 1 : -1;
      const refPts: ChartPoint2D[] = [];
      for (const r of snapshot.validRows) {
        const dt = r.rawTimeSec - snapshot.origin.t0;
        if (dt >= -1e-9) {
          const tPos = Math.max(0, dt);
          refPts.push({ x: r.displayTimeSec, y: signG * 0.5 * STANDARD_GRAVITY_MPS2 * tPos * tPos, frame: r.frame });
        }
      }
      if (refPts.length >= 2) {
        extraTraces.push({
          label: signG > 0 ? 'Vacuum ½gt² Ref' : 'Vacuum −½gt² Ref',
          color: '#64748B',
          dashed: true,
          strokeWidth: 1.7,
          segments: [refPts],
        });
      }
    } else if ((spec.xChannel === 'dropDepth' || spec.xChannel === 'pathLength') && uniqueY.includes('speed')) {
      let maxH = 0;
      for (const p of primarySeries.points) {
        if (Math.abs(p.x) > maxH) maxH = Math.abs(p.x);
      }
      if (maxH > 1e-4) {
        const signX = primarySeries.points.some((p) => p.x < -1e-4) && !primarySeries.points.some((p) => p.x > 1e-4) ? -1 : 1;
        const refPts: ChartPoint2D[] = [];
        const steps = 40;
        for (let k = 0; k <= steps; k++) {
          const h = (maxH * k) / steps;
          refPts.push({ x: signX * h, y: Math.sqrt(2 * STANDARD_GRAVITY_MPS2 * h), frame: -1 });
        }
        extraTraces.push({
          label: 'Vacuum √(2gh) Ref',
          color: '#64748B',
          dashed: true,
          strokeWidth: 1.7,
          segments: [refPts],
        });
      }
    }
  }

  const allSameUnit = yMetas.every((m) => m.unit === primaryMeta.unit);
  const autoTitle =
    uniqueY.length === 1
      ? `${primaryMeta.label} vs. ${xMeta.label}`
      : `${yMetas.map((m) => m.shortLabel).join(', ')} vs. ${xMeta.label}`;
  const title = spec.title && spec.title.trim().length > 0 ? spec.title.trim() : autoTitle;
  const yLabel =
    uniqueY.length === 1
      ? `${primaryMeta.label} (${primaryMeta.unit})`
      : allSameUnit
        ? `${yMetas.map((m) => m.shortLabel).join(' / ')} (${primaryMeta.unit})`
        : `${yMetas.map((m) => `${m.shortLabel} [${m.unit}]`).join(' / ')}`;
  const xLabel = `${xMeta.label} (${xMeta.unit})`;

  return finalizeMultiSeriesChartModel(snapshot, {
    title,
    xLabel,
    yLabel,
    unit: primaryMeta.unit,
    channel: customChannelToPlotVariable(uniqueY[0]),
    primaryLabel: `${primaryMeta.shortLabel} (${primaryMeta.unit})`,
    primaryColor: primaryMeta.color,
    primaryPoints: primarySeries.points,
    primarySegments: primarySeries.segments,
    extraTraces,
    isAccel: yMetas.every((m) => Boolean(m.isAccel)),
    isGForce: yMetas.every((m) => Boolean(m.isGForce)),
    showMeanLine: uniqueY.length === 1,
    forceZeroBaseline: spec.xChannel === 't' && !['x', 'y', 'z'].includes(uniqueY[0]),
    rawPoints,
    rawPointSegments,
  });
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Deterministic pure-SVG renderer for PlotView SVG export and 1:1 visual parity with PDF charts.
 * Uses crisp piecewise-linear polylines (zero spline overshoot).
 */
export function renderTelemetryChartSVG(
  model: TelemetryChartModel,
  width: number = 900,
  height: number = 420,
  theme: PublicationPlotTheme = 'publication-light'
): string {
  const isLight = theme === 'publication-light';
  const bg = isLight ? '#FFFFFF' : '#0B1120';
  const plotBg = isLight ? '#F8FAFC' : '#0F172A';
  const border = isLight ? '#CBD5E1' : '#334155';
  const gridColor = isLight ? '#E2E8F0' : '#1E293B';
  const textPrimary = isLight ? '#0F172A' : '#F1F5F9';
  const textMuted = isLight ? '#475569' : '#94A3B8';
  const rawStroke = isLight ? '#94A3B8' : '#64748B';
  const sensorStroke = '#D946EF';

  const padL = 74;
  const padR = 26;
  const padT = model.normalizedWarning ? 64 : 48;
  const padB = 52;
  const plotW = Math.max(120, width - padL - padR);
  const plotH = Math.max(100, height - padT - padB);

  const mapX = (x: number): number =>
    padL + ((x - model.xMin) / Math.max(1e-12, model.xMax - model.xMin)) * plotW;
  const mapY = (y: number): number =>
    padT + plotH - ((y - model.yMin) / Math.max(1e-12, model.yMax - model.yMin)) * plotH;

  const toPolyline = (pts: ChartPoint2D[]): string =>
    pts.map((p) => `${mapX(p.x).toFixed(2)},${mapY(p.y).toFixed(2)}`).join(' ');

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
  );
  lines.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${bg}" />`);

  // Header
  lines.push(
    `<text x="${padL}" y="22" fill="${textPrimary}" font-family="Helvetica, Arial, sans-serif" font-size="14" font-weight="700">${escapeXml(model.title)}</text>`
  );
  lines.push(
    `<text x="${padL}" y="37" fill="${textMuted}" font-family="Consolas, monospace" font-size="10">${escapeXml(model.subtitle)}</text>`
  );
  if (model.normalizedWarning) {
    lines.push(
      `<rect x="${padL}" y="43" width="${plotW}" height="15" fill="${isLight ? '#FEF3C7' : '#451A03'}" stroke="#D97706" stroke-width="0.8" />`
    );
    lines.push(
      `<text x="${padL + 6}" y="53.5" fill="${isLight ? '#92400E' : '#FCD34D'}" font-family="Helvetica, Arial, sans-serif" font-size="9.5" font-weight="700">${escapeXml(model.normalizedWarning)}</text>`
    );
  }

  // Plot frame
  lines.push(
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="${plotBg}" stroke="${border}" stroke-width="1" />`
  );

  // Grid & ticks
  for (const xt of model.xTicks) {
    const px = mapX(xt);
    if (px < padL - 0.5 || px > padL + plotW + 0.5) continue;
    lines.push(
      `<line x1="${px.toFixed(1)}" y1="${padT}" x2="${px.toFixed(1)}" y2="${padT + plotH}" stroke="${gridColor}" stroke-width="0.8" />`
    );
    lines.push(
      `<text x="${px.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" fill="${textMuted}" font-family="Consolas, monospace" font-size="10">${xt.toFixed(3)}</text>`
    );
  }

  for (const yt of model.yTicks) {
    const py = mapY(yt);
    if (py < padT - 0.5 || py > padT + plotH + 0.5) continue;
    lines.push(
      `<line x1="${padL}" y1="${py.toFixed(1)}" x2="${padL + plotW}" y2="${py.toFixed(1)}" stroke="${gridColor}" stroke-width="0.8" />`
    );
    lines.push(
      `<text x="${padL - 8}" y="${(py + 3.5).toFixed(1)}" text-anchor="end" fill="${textMuted}" font-family="Consolas, monospace" font-size="10">${yt.toFixed(Math.abs(yt) >= 100 ? 1 : 2)}</text>`
    );
  }

  interface Box2D {
    x: number;
    y: number;
    w: number;
    h: number;
  }
  const boxesOverlap = (a: Box2D, b: Box2D, pad: number = 3): boolean =>
    !(
      a.x + a.w + pad <= b.x ||
      b.x + b.w + pad <= a.x ||
      a.y + a.h + pad <= b.y ||
      b.y + b.h + pad <= a.y
    );

  const clampBoxToPlot = (box: Box2D): Box2D => {
    const minX = padL + 4;
    const maxX = Math.max(minX, padL + plotW - box.w - 4);
    const minY = padT + 4;
    const maxY = Math.max(minY, padT + plotH - box.h - 4);
    return {
      x: Math.max(minX, Math.min(maxX, box.x)),
      y: Math.max(minY, Math.min(maxY, box.y)),
      w: Math.min(box.w, Math.max(20, plotW - 8)),
      h: box.h,
    };
  };

  // Reserve legend area at top-left so callouts/reference badges never collide with legend text
  const legendEstW = Math.min(
    plotW * 0.72,
    (model.basisLabel.length + 14) * 5.8 +
      (model.rawPoints.length >= 2 ? 120 : 0) +
      (model.sensorOverlayLabel ? model.sensorOverlayLabel.length * 5.8 + 40 : 0) +
      36
  );
  const occupiedBoxes: Box2D[] = [{ x: padL + 4, y: padT + 3, w: legendEstW, h: 17 }];

  const placeNonCollidingBadge = (
    anchorX: number,
    anchorY: number,
    badgeW: number,
    badgeH: number,
    preferAbove: boolean,
    preferRightEdge: boolean = false
  ): Box2D => {
    const clampedW = Math.min(badgeW, Math.max(24, plotW - 8));
    const preferredX = preferRightEdge
      ? padL + plotW - clampedW - 4
      : anchorX > padL + plotW * 0.55
        ? anchorX - clampedW - 8
        : anchorX + 8;
    const candidateYs = preferAbove
      ? [
          anchorY - badgeH - 7,
          anchorY + 7,
          anchorY - badgeH - 25,
          anchorY + 25,
          padT + 22,
          padT + plotH - badgeH - 5,
        ]
      : [
          anchorY + 7,
          anchorY - badgeH - 7,
          anchorY + 25,
          anchorY - badgeH - 25,
          padT + plotH - badgeH - 5,
          padT + 22,
        ];
    const candidateXs = preferRightEdge
      ? [preferredX, padL + 6]
      : [preferredX, anchorX - clampedW / 2, padL + 6, padL + plotW - clampedW - 6];

    for (const cy of candidateYs) {
      for (const cx of candidateXs) {
        const cand = clampBoxToPlot({ x: cx, y: cy, w: clampedW, h: badgeH });
        if (!occupiedBoxes.some((ob) => boxesOverlap(cand, ob, 2))) {
          occupiedBoxes.push(cand);
          return cand;
        }
      }
    }
    const fallback = clampBoxToPlot({
      x: preferredX,
      y: preferAbove ? anchorY - badgeH - 7 : anchorY + 7,
      w: clampedW,
      h: badgeH,
    });
    occupiedBoxes.push(fallback);
    return fallback;
  };

  // Reference lines (0, ±1g, Mean) with clamped non-colliding badges
  for (const ref of model.referenceLines) {
    const py = mapY(ref.y);
    if (py < padT || py > padT + plotH) continue;
    const dashAttr = ref.dash ? ` stroke-dasharray="${ref.dash}"` : '';
    lines.push(
      `<line x1="${padL}" y1="${py.toFixed(1)}" x2="${padL + plotW}" y2="${py.toFixed(1)}" stroke="${ref.color}" stroke-width="${ref.strokeWidth}"${dashAttr} />`
    );
    const lblW = Math.min(plotW - 12, ref.label.length * 5.8 + 8);
    const lblBox = placeNonCollidingBadge(padL + plotW - 4, py, lblW, 13, true, true);
    lines.push(
      `<rect x="${lblBox.x.toFixed(1)}" y="${lblBox.y.toFixed(1)}" width="${lblBox.w.toFixed(1)}" height="${lblBox.h.toFixed(1)}" rx="2" fill="${bg}" fill-opacity="0.88" />`
    );
    lines.push(
      `<text x="${(lblBox.x + lblBox.w - 4).toFixed(1)}" y="${(lblBox.y + 9.8).toFixed(1)}" text-anchor="end" fill="${ref.color}" font-family="Consolas, monospace" font-size="9" font-weight="600">${escapeXml(ref.label)}</text>`
    );
  }

  // Faint RAW trace behind filtered trace — broken cleanly across occlusion/missing gaps
  const rawSegsToDraw =
    model.rawPointSegments && model.rawPointSegments.length > 0
      ? model.rawPointSegments
      : model.rawPoints.length >= 2
        ? [model.rawPoints]
        : [];
  for (const seg of rawSegsToDraw) {
    if (seg.length >= 2) {
      lines.push(
        `<polyline data-trace="raw-segment" fill="none" stroke="${rawStroke}" stroke-width="1.1" stroke-opacity="0.55" points="${toPolyline(seg)}" />`
      );
    }
  }

  // Optional Reference Sensor CSV overlay
  if (model.sensorOverlayPoints.length >= 2) {
    lines.push(
      `<polyline data-trace="sensor" fill="none" stroke="${sensorStroke}" stroke-width="1.8" stroke-dasharray="5,3" points="${toPolyline(model.sensorOverlayPoints)}" />`
    );
  }

  // Additional synchronized traces (components, s(t) vs |Δr|, ½gt², √(2gh), etc.)
  if (model.extraTraces && model.extraTraces.length > 0) {
    for (const tr of model.extraTraces) {
      const dashAttr = tr.dashed ? ' stroke-dasharray="6,4"' : '';
      const sw = tr.strokeWidth ?? 1.8;
      for (const seg of tr.segments) {
        if (seg.length >= 2) {
          lines.push(
            `<polyline data-trace="extra-segment" data-label="${escapeXml(tr.label)}" fill="none" stroke="${tr.color}" stroke-width="${sw}" stroke-linejoin="miter"${dashAttr} points="${toPolyline(seg)}" />`
          );
        }
      }
    }
  }

  // Active sharp piecewise-linear engineering trace — broken cleanly across occlusion/missing gaps
  const activeSegsToDraw =
    model.pointSegments && model.pointSegments.length > 0
      ? model.pointSegments
      : model.points.length >= 2
        ? [model.points]
        : [];
  for (const seg of activeSegsToDraw) {
    if (seg.length >= 2) {
      lines.push(
        `<polyline data-trace="active-segment" fill="none" stroke="${model.activeColor}" stroke-width="2.1" stroke-linejoin="miter" points="${toPolyline(seg)}" />`
      );
    } else if (seg.length === 1) {
      lines.push(
        `<circle data-trace="active-isolated" cx="${mapX(seg[0].x).toFixed(1)}" cy="${mapY(seg[0].y).toFixed(1)}" r="2.6" fill="${model.activeColor}" />`
      );
    }
  }

  // Peak & Min callout dots + strictly clamped, collision-free badge labels
  const drawCallout = (
    c: ChartExtremaCallout | null,
    preferAbove: boolean,
    dotColor: string
  ): void => {
    if (!c) return;
    const cx = Math.max(padL, Math.min(padL + plotW, mapX(c.x)));
    const cy = Math.max(padT, Math.min(padT + plotH, mapY(c.y)));
    const badgeW = Math.min(plotW - 10, c.label.length * 5.6 + 10);
    const badgeH = 15;
    const box = placeNonCollidingBadge(cx, cy, badgeW, badgeH, preferAbove, false);
    const leaderX = Math.max(box.x, Math.min(box.x + box.w, cx));
    const leaderY = box.y + box.h / 2 < cy ? box.y + box.h : box.y;
    lines.push(
      `<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${leaderX.toFixed(1)}" y2="${leaderY.toFixed(1)}" stroke="${dotColor}" stroke-width="0.9" stroke-opacity="0.85" />`
    );
    lines.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.6" fill="${dotColor}" stroke="${bg}" stroke-width="1.2" />`
    );
    lines.push(
      `<rect data-callout="${c.kind}" x="${box.x.toFixed(1)}" y="${box.y.toFixed(1)}" width="${box.w.toFixed(1)}" height="${box.h.toFixed(1)}" rx="2" fill="${bg}" fill-opacity="0.94" stroke="${dotColor}" stroke-width="0.8" />`
    );
    lines.push(
      `<text data-callout-text="${c.kind}" x="${(box.x + 5).toFixed(1)}" y="${(box.y + 10.8).toFixed(1)}" text-anchor="start" fill="${dotColor}" font-family="Consolas, monospace" font-size="9" font-weight="700">${escapeXml(c.label)}</text>`
    );
  };
  drawCallout(model.peakCallout, true, '#DC2626');
  drawCallout(model.minCallout, false, '#0284C7');

  // Compact Legend & Snapshot Determinism Tag (1:1 parity with Canvas2D PDF chart renderer)
  const legendItems: Array<{ label: string; color: string; dashed: boolean }> = [
    {
      label: model.primaryTraceLabel ?? `Optical (${model.basisLabel})`,
      color: model.activeColor,
      dashed: false,
    },
  ];
  if (model.extraTraces && model.extraTraces.length > 0) {
    for (const tr of model.extraTraces) {
      legendItems.push({ label: tr.label, color: tr.color, dashed: Boolean(tr.dashed) });
    }
  }
  if (model.rawPoints.length >= 2) {
    legendItems.push({ label: 'Unfiltered Raw', color: '#64748B', dashed: false });
  }
  if (model.sensorOverlayLabel) {
    legendItems.push({ label: model.sensorOverlayLabel, color: sensorStroke, dashed: true });
  }
  let lx = padL + 8;
  const ly = padT + 14;
  for (const item of legendItems) {
    const itemW = item.label.length * 5.6 + 34;
    if (lx + itemW > padL + plotW - 6) break;
    lines.push(
      `<line x1="${lx}" y1="${ly - 3}" x2="${lx + 16}" y2="${ly - 3}" stroke="${item.color}" stroke-width="2" ${item.dashed ? 'stroke-dasharray="5,3"' : ''} />`
    );
    lines.push(
      `<text x="${lx + 20}" y="${ly}" fill="${textPrimary}" font-family="Helvetica, Arial, sans-serif" font-size="9.5">${escapeXml(item.label)}</text>`
    );
    lx += itemW;
  }
  lines.push(
    `<text x="${padL + plotW}" y="${height - 14}" text-anchor="end" fill="${textMuted}" font-family="Consolas, monospace" font-size="8.5">Snapshot ${escapeXml(model.snapshotHash)}</text>`
  );

  // Axis labels & optional Sensor comparison header badge
  lines.push(
    `<text x="${(padL + plotW / 2).toFixed(1)}" y="${height - 14}" text-anchor="middle" fill="${textPrimary}" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="700">${escapeXml(model.xLabel)}</text>`
  );
  lines.push(
    `<text x="16" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" fill="${textPrimary}" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="700" transform="rotate(-90 16 ${(padT + plotH / 2).toFixed(1)})">${escapeXml(model.yLabel)}</text>`
  );
  if (model.sensorStatsBadge) {
    lines.push(
      `<text x="${padL + plotW}" y="37" text-anchor="end" fill="${sensorStroke}" font-family="Consolas, monospace" font-size="9.5" font-weight="700">${escapeXml(model.sensorStatsBadge)}</text>`
    );
  }

  lines.push(`</svg>`);
  return lines.join('\n');
}

/**
 * High-DPI Canvas2D PNG renderer consuming the exact same TelemetryChartModel as PlotView SVG.
 * Used directly by generatePdfReport.ts so embedded PDF charts have 1:1 domain, tick,
 * reference-line, callout, raw/filtered, and Reference Sensor overlay parity.
 */
export function renderTelemetryChartCanvasDataUrl(
  model: TelemetryChartModel,
  width: number = 1040,
  height: number = 460,
  theme: PublicationPlotTheme = 'publication-light',
  pixelRatio: number = 3
): string | null {
  if (typeof document === 'undefined') return null;
  const dpr = Math.max(1, Math.min(4, Number.isFinite(pixelRatio) ? pixelRatio : 3));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(dpr, dpr);

  const isLight = theme === 'publication-light';
  const bg = isLight ? '#FFFFFF' : '#0B1120';
  const plotBg = isLight ? '#F8FAFC' : '#0F172A';
  const border = isLight ? '#CBD5E1' : '#334155';
  const gridColor = isLight ? '#E2E8F0' : '#1E293B';
  const textPrimary = isLight ? '#0F172A' : '#F1F5F9';
  const textMuted = isLight ? '#475569' : '#94A3B8';
  const rawStroke = isLight ? 'rgba(100,116,139,0.52)' : 'rgba(148,163,184,0.45)';
  const sensorStroke = '#C026D3';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  const padL = 82;
  const padR = 28;
  const padT = model.normalizedWarning ? 74 : 56;
  const padB = 56;
  const plotW = Math.max(120, width - padL - padR);
  const plotH = Math.max(100, height - padT - padB);

  const mapX = (x: number): number =>
    padL + ((x - model.xMin) / Math.max(1e-12, model.xMax - model.xMin)) * plotW;
  const mapY = (y: number): number =>
    padT + plotH - ((y - model.yMin) / Math.max(1e-12, model.yMax - model.yMin)) * plotH;

  // Title & Metadata Subtitle
  ctx.fillStyle = textPrimary;
  ctx.font = 'bold 16px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(model.title, padL, 25);

  ctx.fillStyle = textMuted;
  ctx.font = '11px Consolas, Menlo, monospace';
  ctx.fillText(model.subtitle, padL, 42);

  if (model.sensorStatsBadge) {
    ctx.fillStyle = sensorStroke;
    ctx.font = 'bold 10.5px Consolas, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(model.sensorStatsBadge, padL + plotW, 42);
    ctx.textAlign = 'left';
  }

  if (model.normalizedWarning) {
    ctx.fillStyle = isLight ? '#FEF3C7' : '#451A03';
    ctx.fillRect(padL, 49, plotW, 18);
    ctx.strokeStyle = '#D97706';
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, 49, plotW, 18);
    ctx.fillStyle = isLight ? '#92400E' : '#FCD34D';
    ctx.font = 'bold 10.5px Helvetica, Arial, sans-serif';
    ctx.fillText(model.normalizedWarning, padL + 8, 61.5);
  }

  // Plot frame
  ctx.fillStyle = plotBg;
  ctx.fillRect(padL, padT, plotW, plotH);
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.2;
  ctx.strokeRect(padL, padT, plotW, plotH);

  // Grid & Ticks
  ctx.font = '11px Consolas, Menlo, monospace';
  for (const xt of model.xTicks) {
    const px = mapX(xt);
    if (px < padL - 0.5 || px > padL + plotW + 0.5) continue;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, padT);
    ctx.lineTo(px, padT + plotH);
    ctx.stroke();

    ctx.fillStyle = textMuted;
    ctx.textAlign = 'center';
    ctx.fillText(xt.toFixed(3), px, padT + plotH + 18);
  }

  for (const yt of model.yTicks) {
    const py = mapY(yt);
    if (py < padT - 0.5 || py > padT + plotH + 0.5) continue;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(padL + plotW, py);
    ctx.stroke();

    ctx.fillStyle = textMuted;
    ctx.textAlign = 'right';
    ctx.fillText(yt.toFixed(Math.abs(yt) >= 100 ? 1 : 2), padL - 8, py + 4);
  }

  // Clip plot region for traces and reference lines
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL, padT, plotW, plotH);
  ctx.clip();

  interface CanvasBox2D {
    x: number;
    y: number;
    w: number;
    h: number;
  }
  const canvasBoxesOverlap = (a: CanvasBox2D, b: CanvasBox2D, pad: number = 3): boolean =>
    !(
      a.x + a.w + pad <= b.x ||
      b.x + b.w + pad <= a.x ||
      a.y + a.h + pad <= b.y ||
      b.y + b.h + pad <= a.y
    );
  const clampCanvasBox = (box: CanvasBox2D): CanvasBox2D => {
    const minX = padL + 4;
    const maxX = Math.max(minX, padL + plotW - box.w - 4);
    const minY = padT + 4;
    const maxY = Math.max(minY, padT + plotH - box.h - 4);
    return {
      x: Math.max(minX, Math.min(maxX, box.x)),
      y: Math.max(minY, Math.min(maxY, box.y)),
      w: Math.min(box.w, Math.max(24, plotW - 8)),
      h: box.h,
    };
  };

  // Reserve top-left legend strip
  const legendReservedW = Math.min(
    plotW * 0.72,
    (model.basisLabel.length + 14) * 6.2 +
      (model.rawPoints.length >= 2 ? 128 : 0) +
      (model.sensorOverlayLabel ? model.sensorOverlayLabel.length * 6.2 + 44 : 0) +
      40
  );
  const canvasOccupied: CanvasBox2D[] = [{ x: padL + 4, y: padT + 3, w: legendReservedW, h: 19 }];

  const placeCanvasBadge = (
    anchorX: number,
    anchorY: number,
    badgeW: number,
    badgeH: number,
    preferAbove: boolean,
    preferRightEdge: boolean = false
  ): CanvasBox2D => {
    const clampedW = Math.min(badgeW, Math.max(24, plotW - 8));
    const preferredX = preferRightEdge
      ? padL + plotW - clampedW - 5
      : anchorX > padL + plotW * 0.55
        ? anchorX - clampedW - 9
        : anchorX + 9;
    const candidateYs = preferAbove
      ? [
          anchorY - badgeH - 8,
          anchorY + 8,
          anchorY - badgeH - 26,
          anchorY + 26,
          padT + 24,
          padT + plotH - badgeH - 5,
        ]
      : [
          anchorY + 8,
          anchorY - badgeH - 8,
          anchorY + 26,
          anchorY - badgeH - 26,
          padT + plotH - badgeH - 5,
          padT + 24,
        ];
    const candidateXs = preferRightEdge
      ? [preferredX, padL + 6]
      : [preferredX, anchorX - clampedW / 2, padL + 6, padL + plotW - clampedW - 6];

    for (const cy of candidateYs) {
      for (const cx of candidateXs) {
        const cand = clampCanvasBox({ x: cx, y: cy, w: clampedW, h: badgeH });
        if (!canvasOccupied.some((ob) => canvasBoxesOverlap(cand, ob, 2))) {
          canvasOccupied.push(cand);
          return cand;
        }
      }
    }
    const fallback = clampCanvasBox({
      x: preferredX,
      y: preferAbove ? anchorY - badgeH - 8 : anchorY + 8,
      w: clampedW,
      h: badgeH,
    });
    canvasOccupied.push(fallback);
    return fallback;
  };

  // Reference lines (0, ±1g, Mean) with collision-free clamped labels
  for (const ref of model.referenceLines) {
    const py = mapY(ref.y);
    if (py < padT || py > padT + plotH) continue;
    ctx.save();
    ctx.strokeStyle = ref.color;
    ctx.lineWidth = ref.strokeWidth;
    if (ref.dash) {
      ctx.setLineDash(ref.dash.split(',').map((n) => Number(n) || 4));
    }
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(padL + plotW, py);
    ctx.stroke();
    ctx.restore();

    ctx.font = 'bold 10px Consolas, Menlo, monospace';
    const refW = ctx.measureText(ref.label).width + 10;
    const refBox = placeCanvasBadge(padL + plotW - 6, py, refW, 14, true, true);
    ctx.fillStyle = isLight ? 'rgba(255,255,255,0.9)' : 'rgba(11,17,32,0.88)';
    ctx.fillRect(refBox.x, refBox.y, refBox.w, refBox.h);
    ctx.fillStyle = ref.color;
    ctx.textAlign = 'right';
    ctx.fillText(ref.label, refBox.x + refBox.w - 4, refBox.y + 10.5);
  }

  // Faint RAW trace behind active trace — broken cleanly across occlusion gaps
  const canvasRawSegs =
    model.rawPointSegments && model.rawPointSegments.length > 0
      ? model.rawPointSegments
      : model.rawPoints.length >= 2
        ? [model.rawPoints]
        : [];
  if (canvasRawSegs.length > 0) {
    ctx.strokeStyle = rawStroke;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    for (const seg of canvasRawSegs) {
      if (seg.length < 2) continue;
      ctx.moveTo(mapX(seg[0].x), mapY(seg[0].y));
      for (let i = 1; i < seg.length; i++) {
        ctx.lineTo(mapX(seg[i].x), mapY(seg[i].y));
      }
    }
    ctx.stroke();
  }

  // Reference Sensor CSV overlay (dashed magenta)
  if (model.sensorOverlayPoints.length >= 2) {
    ctx.save();
    ctx.strokeStyle = sensorStroke;
    ctx.lineWidth = 2.0;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(mapX(model.sensorOverlayPoints[0].x), mapY(model.sensorOverlayPoints[0].y));
    for (let i = 1; i < model.sensorOverlayPoints.length; i++) {
      ctx.lineTo(mapX(model.sensorOverlayPoints[i].x), mapY(model.sensorOverlayPoints[i].y));
    }
    ctx.stroke();
    ctx.restore();
  }

  // Additional synchronized traces (components, s(t) vs |Δr|, ½gt², √(2gh), etc.)
  if (model.extraTraces && model.extraTraces.length > 0) {
    for (const tr of model.extraTraces) {
      ctx.save();
      ctx.strokeStyle = tr.color;
      ctx.lineWidth = tr.strokeWidth ?? 2.0;
      ctx.lineJoin = 'miter';
      if (tr.dashed) ctx.setLineDash([7, 4]);
      ctx.beginPath();
      for (const seg of tr.segments) {
        if (seg.length < 2) continue;
        ctx.moveTo(mapX(seg[0].x), mapY(seg[0].y));
        for (let i = 1; i < seg.length; i++) {
          ctx.lineTo(mapX(seg[i].x), mapY(seg[i].y));
        }
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  // Active sharp piecewise-linear engineering trace — broken cleanly across occlusion gaps
  const canvasActiveSegs =
    model.pointSegments && model.pointSegments.length > 0
      ? model.pointSegments
      : model.points.length >= 2
        ? [model.points]
        : [];
  if (canvasActiveSegs.length > 0) {
    ctx.strokeStyle = model.activeColor;
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'miter';
    ctx.beginPath();
    for (const seg of canvasActiveSegs) {
      if (seg.length < 2) continue;
      ctx.moveTo(mapX(seg[0].x), mapY(seg[0].y));
      for (let i = 1; i < seg.length; i++) {
        ctx.lineTo(mapX(seg[i].x), mapY(seg[i].y));
      }
    }
    ctx.stroke();
  }

  // Peak & Min Callouts with strict bounding-box clamping and collision avoidance
  const drawCallout = (
    c: ChartExtremaCallout | null,
    preferAbove: boolean,
    dotColor: string
  ): void => {
    if (!c) return;
    const cx = Math.max(padL, Math.min(padL + plotW, mapX(c.x)));
    const cy = Math.max(padT, Math.min(padT + plotH, mapY(c.y)));
    ctx.font = 'bold 10px Consolas, Menlo, monospace';
    const badgeW = ctx.measureText(c.label).width + 12;
    const badgeH = 16;
    const box = placeCanvasBadge(cx, cy, badgeW, badgeH, preferAbove, false);
    const leaderX = Math.max(box.x, Math.min(box.x + box.w, cx));
    const leaderY = box.y + box.h / 2 < cy ? box.y + box.h : box.y;

    ctx.strokeStyle = dotColor;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(leaderX, leaderY);
    ctx.stroke();

    ctx.fillStyle = dotColor;
    ctx.beginPath();
    ctx.arc(cx, cy, 4.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = bg;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = isLight ? 'rgba(255,255,255,0.95)' : 'rgba(11,17,32,0.94)';
    ctx.fillRect(box.x, box.y, box.w, box.h);
    ctx.strokeStyle = dotColor;
    ctx.lineWidth = 0.9;
    ctx.strokeRect(box.x, box.y, box.w, box.h);
    ctx.fillStyle = dotColor;
    ctx.textAlign = 'left';
    ctx.fillText(c.label, box.x + 6, box.y + 11.5);
  };
  drawCallout(model.peakCallout, true, '#DC2626');
  drawCallout(model.minCallout, false, '#0284C7');

  ctx.restore();

  // Axis Labels
  ctx.fillStyle = textPrimary;
  ctx.font = 'bold 12px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(model.xLabel, padL + plotW / 2, height - 15);

  ctx.save();
  ctx.translate(18, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(model.yLabel, 0, 0);
  ctx.restore();

  // Compact Legend
  const legendItems: Array<{ label: string; color: string; dashed: boolean }> = [
    {
      label: model.primaryTraceLabel ?? `Optical (${model.basisLabel})`,
      color: model.activeColor,
      dashed: false,
    },
  ];
  if (model.extraTraces && model.extraTraces.length > 0) {
    for (const tr of model.extraTraces) {
      legendItems.push({ label: tr.label, color: tr.color, dashed: Boolean(tr.dashed) });
    }
  }
  if (model.rawPoints.length >= 2) {
    legendItems.push({ label: 'Unfiltered Raw', color: '#64748B', dashed: false });
  }
  if (model.sensorOverlayLabel) {
    legendItems.push({ label: model.sensorOverlayLabel, color: sensorStroke, dashed: true });
  }
  let lx = padL + 10;
  const ly = padT + 14;
  ctx.font = '10px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'left';
  for (const item of legendItems) {
    const itemW = ctx.measureText(item.label).width + 38;
    if (lx + itemW > padL + plotW - 6) break;
    ctx.save();
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 2.2;
    if (item.dashed) ctx.setLineDash([5, 3]);
    ctx.beginPath();
    ctx.moveTo(lx, ly - 3);
    ctx.lineTo(lx + 18, ly - 3);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = textPrimary;
    ctx.fillText(item.label, lx + 23, ly);
    lx += itemW;
  }

  return canvas.toDataURL('image/png');
}
