import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  Track,
  PlotVariable,
  GraphAxisVariable,
  GraphTransformMode,
  GraphViewLayout,
  SixDofChannel,
  AngleWrapMode,
  AngleUnit,
  GraphConfig,
  PublicationPlotTheme,
  FitType,
  FitResult,
  ChannelSignMode,
  SixDofSignMatrixConfig,
  AnalysisErrorReport,
  AnalysisMode,
  AmbientRangeEnvironment,
  AuditTrailEntry,
  Calibration,
  MetrologicalTraceabilityRecord,
  ProvenanceHashRecord,
  TriangulationConfig,
  ReferenceSensorCsvDataset,
  ReleaseBoundaryMode,
  SaeCfcClass,
  SignalFilterType,
  AccelFrameMode,
  CoordinateConventionConfig,
  CoordinateConventionPreset,
  TestProfileId,
} from '../types';
import type { MetrologyStandardsProfile } from '../config/metrologyStandardsProfile';
import { resolveSoundSpeedMps } from '../utils/metrologicalTraceability';
import { fitLinear, fitParabolic, fitCubic } from '../utils/physics';
import {
  formatCompactAbsoluteError,
  formatMetrologyGradeDisplay,
  formatNuEff,
} from '../utils/metrologyErrorEngine';
import { MetrologyAuditModal } from './MetrologyAuditModal';
import {
  SIX_DOF_CHANNELS,
  TRANSLATIONAL_CHANNELS,
  ROTATIONAL_CHANNELS,
  CHANNEL_COLORS,
  DEFAULT_GRAPH_CONFIG,
  DEFAULT_MISSILE_NED_SIGN_MATRIX,
  STANDARD_CARTESIAN_ENU_SIGN_MATRIX,
  getDefaultSignMatrixForConvention,
  RESEARCH_PLOT_PRESETS,
  formatSignMatrixSummary,
  getParentSixDofChannel,
  isRotationalChannel,
  isTranslationalChannel,
  isVectorOrPathTransformAllowed,
  swapGraphAxes,
  deriveSixChannelSeries,
  getChannelUnit,
  getChannelLabel,
  DerivedGraphPoint,
  resolveReleaseBoundaryMode,
} from '../utils/sixChannelGraphing';
import {
  buildCoordinateConventionPreset,
  buildTelemetrySnapshot,
  buildTestProfileGraphPatch,
  extractSnapshotRowChannelValue,
  parseReferenceSensorCsv,
  resolveCoordinateConventionConfig,
  STANDARD_GRAVITY_MPS2,
  type TelemetryRunSnapshot,
} from '../utils/telemetrySnapshot';
import {
  buildTelemetryChartModel,
  renderTelemetryChartSVG,
} from '../utils/telemetryChartRenderer';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  ReferenceDot,
  ReferenceLine,
} from 'recharts';
import {
  Activity,
  Calculator,
  Grid3X3,
  BarChart2,
  ArrowLeftRight,
  Crosshair,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Layers,
  SplitSquareVertical,
  Compass,
  Move,
  ChevronLeft,
  ChevronRight,
  Download,
  Sliders,
  X,
  GripHorizontal,
  ShieldCheck,
  Camera,
  Upload,
  AlertTriangle,
} from 'lucide-react';
import type { ReportSnapshotItem } from '../utils/reportNarrativeBuilder';
import { PlotPlayheadOverlay } from './PlotPlayheadOverlay';

/**
 * Memoized Static Trace Layer boundary:
 * Re-renders Recharts SVG axes, grid, curves, Peak/Min badges, and Reference Sensor overlay
 * ONLY when `traceRevision` changes (track edits, filter, sign convention, zoom, view mode),
 * completely bypassing Recharts reconciliation during high-frequency `currentFrame` playback ticks.
 */
const MemoizedStaticTraceLayer = React.memo(
  ({ render }: { traceRevision: number; render: () => React.ReactNode }) => <>{render()}</>,
  (prev, next) => prev.traceRevision === next.traceRevision
);
MemoizedStaticTraceLayer.displayName = 'MemoizedStaticTraceLayer';

interface PlotViewProps {
  tracks: Track[];
  activeTrackId: string;
  currentFrame: number;
  onSelectFrame: (frame: number) => void;
  onSelectEventTime?: (tauSec: number, cam1Frame?: number, cam2Frame?: number) => void;
  graphConfig?: GraphConfig;
  onUpdateGraphConfig?: (updates: Partial<GraphConfig>) => void;
  analysisMode?: '2d' | '3d_stereo' | '6dof';
  fps?: number;
  calibration?: Calibration;
  triangulation?: TriangulationConfig;
  metrologyProfile?: MetrologyStandardsProfile;
  traceability?: MetrologicalTraceabilityRecord;
  ambientEnvironment?: AmbientRangeEnvironment;
  provenanceHashes?: ProvenanceHashRecord;
  auditTrail?: AuditTrailEntry[];
  onOpenMetrologyAudit?: (panel: 'panel1' | 'panel2') => void;
  onSnapToReport?: (snap: Omit<ReportSnapshotItem, 'id' | 'included' | 'layout'>) => void;
  onRegisterGraphSnapshotGetter?: (getter: () => Promise<ReportSnapshotItem[]>) => void;
  telemetrySnapshot?: TelemetryRunSnapshot | null;
  referenceSensor?: ReferenceSensorCsvDataset | null;
  onChangeReferenceSensor?: (dataset: ReferenceSensorCsvDataset | null) => void;
}

const CHANNEL_DISPLAY_NAMES: Record<SixDofChannel, { short: string; full: string; axis: string }> = {
  x: { short: 'X', full: 'X Translation', axis: 'X-Axis' },
  y: { short: 'Y', full: 'Y Translation', axis: 'Y-Axis' },
  z: { short: 'Z', full: 'Z Translation', axis: 'Z-Axis' },
  roll: { short: 'Roll', full: 'Roll (φ)', axis: 'About X' },
  pitch: { short: 'Pitch', full: 'Pitch (θ)', axis: 'About Y' },
  yaw: { short: 'Yaw', full: 'Yaw (ψ)', axis: 'About Z' },
};

function escapeXml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates a publication-grade standalone Vector SVG string for the active telemetry graph,
 * supporting both IEEE / Defense Report (`publication-light`) and Workstation HUD (`tactical-dark`) themes
 * with embedded range-safety telemetry metadata caption block.
 */
export function renderPublicationPlotSVG(
  activeTrack: Track | undefined,
  config: GraphConfig,
  derivedPoints?: DerivedGraphPoint[],
  themeOverride?: PublicationPlotTheme,
  errorReportOverride?: AnalysisErrorReport,
  panel2ErrorReportOverride?: AnalysisErrorReport,
  analysisModeOverride?: '2d' | '3d_stereo' | '6dof' | AnalysisMode,
  metrologyContext?: { calibration?: Calibration; triangulation?: TriangulationConfig; fps?: number }
): string {
  const normalizeSvgMode = (
    raw?: '2d' | '3d_stereo' | '6dof' | AnalysisMode | string
  ): '2d' | '3d_stereo' | '6dof' | null => {
    if (!raw) return null;
    if (raw === '6DOF' || raw === '6dof') return '6dof';
    if (raw === '3D' || raw === '3d_stereo') return '3d_stereo';
    if (raw === '2D' || raw === '2d') return '2d';
    return null;
  };

  const inferredMode: '2d' | '3d_stereo' | '6dof' =
    normalizeSvgMode(analysisModeOverride) ||
    normalizeSvgMode(errorReportOverride?.mode) ||
    (activeTrack?.overallMinClearance ||
    (activeTrack?.virtualPointsCatalog && activeTrack.virtualPointsCatalog.length > 0) ||
    activeTrack?.steps?.some(
      (s) =>
        Boolean(s.relativeFrames) ||
        Boolean(s.virtualPoints) ||
        typeof s.rollDeg === 'number' ||
        typeof s.pitch === 'number'
    )
      ? '6dof'
      : activeTrack?.steps?.some((s) => s.z !== undefined && Number.isFinite(s.z))
      ? '3d_stereo'
      : '2d');

  const isSvg6Dof = inferredMode === '6dof';
  const rawConfig: GraphConfig = { ...DEFAULT_GRAPH_CONFIG, ...config };
  const safeVarY: GraphAxisVariable =
    !isSvg6Dof && isRotationalChannel(rawConfig.varY)
      ? inferredMode === '3d_stereo'
        ? 'z'
        : 'y'
      : rawConfig.varY || (inferredMode === '2d' ? 'y' : 'z');
  const effectiveConfig: GraphConfig = { ...rawConfig, varY: safeVarY };

  const theme: PublicationPlotTheme =
    themeOverride || effectiveConfig.publicationTheme || 'publication-light';
  const isLight = theme === 'publication-light';

  const derivedBundle =
    activeTrack?.steps && activeTrack.steps.length > 0
      ? deriveSixChannelSeries(activeTrack.steps, effectiveConfig, effectiveConfig.varX === 't', {
          analysisMode: inferredMode,
          calibration: metrologyContext?.calibration,
          triangulation: metrologyContext?.triangulation,
          fps: metrologyContext?.fps,
        })
      : null;

  const pts = derivedPoints || (derivedBundle ? derivedBundle.points : []);
  const primaryErrorReport = errorReportOverride || derivedBundle?.panel1ErrorReport;
  const secondaryErrorReport = panel2ErrorReportOverride || derivedBundle?.panel2ErrorReport;

  const width = 1200;
  const height = 820;
  const bg = isLight ? '#ffffff' : '#0b1120';
  const panelBg = isLight ? '#fafafa' : '#0f172a';
  const fg = isLight ? '#0f172a' : '#f8fafc';
  const subFg = isLight ? '#334155' : '#94a3b8';
  const gridStroke = isLight ? '#cbd5e1' : '#1e293b';
  const borderStroke = isLight ? '#334155' : '#475569';
  const signedStroke = isLight
    ? CHANNEL_COLORS[effectiveConfig.varY] || '#1e3a5f'
    : '#38bdf8';
  const distStroke = isLight ? '#047857' : '#34d399';
  const sigmaFill = isLight ? 'rgba(30, 58, 95, 0.14)' : 'rgba(56, 189, 248, 0.18)';

  const varX = effectiveConfig.varX || 't';
  const varY = effectiveConfig.varY || (inferredMode === '2d' ? 'y' : 'z');
  const angleUnit = effectiveConfig.angleUnit || 'deg';
  const xLabel = getChannelLabel(
    varX,
    effectiveConfig.transformModeX || 'signed',
    true,
    angleUnit
  );
  const ySignedLabel = getChannelLabel(varY, 'signed', true, angleUnit);
  const effectivePanel2Mode = !isVectorOrPathTransformAllowed(
    varY,
    effectiveConfig.panel2TransformMode || 'abs'
  )
    ? 'abs'
    : effectiveConfig.panel2TransformMode || 'abs';
  const yDistanceLabel = getChannelLabel(varY, effectivePanel2Mode, true, angleUnit);

  const refFrameMode = effectiveConfig.referenceFrameMode || 'M_wrt_L';
  const coordConv = effectiveConfig.coordConvention || 'NED_Z_DOWN';
  const signSummary = formatSignMatrixSummary(
    coordConv,
    effectiveConfig.channelSignConfig,
    effectiveConfig.invertChannels,
    true
  );
  const virtPtId = effectiveConfig.activeVirtualPointId || 'vp-cg';
  const virtPtObj = activeTrack?.virtualPointsCatalog?.find((v) => v.id === virtPtId);
  const virtPtLabel = virtPtObj ? `${virtPtObj.name} (${virtPtObj.id})` : virtPtId;

  const filterCfg = effectiveConfig.filterConfig || { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 45 };
  const filterDesc =
    filterCfg.type === 'savgol'
      ? `Savitzky-Golay (W=${filterCfg.windowSize || 7}, P=${filterCfg.polyOrder || 2})`
      : filterCfg.type === 'butterworth'
      ? `4th-Order Zero-Phase Butterworth LP (${filterCfg.cutoffHz || 45} Hz)`
      : 'Raw Unfiltered';

  const t0Point = pts.find((p) => p.isReferenceT0) || pts[0];
  const t0Text = t0Point ? `Frame #${t0Point.frame} (${(t0Point.rawTime ?? t0Point.relTime ?? 0).toFixed(4)} s)` : 'Frame #0';

  const minClearanceText = activeTrack?.overallMinClearance
    ? `${activeTrack.overallMinClearance.virtualPointName}: ${(
        activeTrack.overallMinClearance.minDistanceMeters * 1000
      ).toFixed(1)} mm @ F#${activeTrack.overallMinClearance.closestApproachFrame}`
    : 'N/A';

  const validX = pts.map((p) => p.xVal).filter((v): v is number => v !== null && Number.isFinite(v));
  const minX = validX.length > 0 ? Math.min(...validX) : 0;
  const maxX = validX.length > 0 ? Math.max(...validX) : 1;
  const spanX = Math.max(1e-6, maxX - minX);

  const renderPanel = (
    topY: number,
    panelH: number,
    title: string,
    yLabel: string,
    getVal: (p: DerivedGraphPoint) => number | null,
    getUpper: (p: DerivedGraphPoint) => number | null,
    getLower: (p: DerivedGraphPoint) => number | null,
    strokeColor: string,
    forceNonNegative: boolean,
    panelReport?: AnalysisErrorReport
  ) => {
    const padL = 92;
    const padR = 40;
    const padT = 34;
    const padB = 42;
    const plotX = padL;
    const plotY = topY + padT;
    const plotW = width - padL - padR;
    const plotH = panelH - padT - padB;

    const ys: number[] = [];
    pts.forEach((p) => {
      const v = getVal(p);
      if (v !== null && Number.isFinite(v)) ys.push(v);
      if (effectiveConfig.showUncertaintyBand) {
        const u = getUpper(p);
        const l = getLower(p);
        if (u !== null && Number.isFinite(u)) ys.push(u);
        if (l !== null && Number.isFinite(l)) ys.push(l);
      }
    });

    let minY = ys.length > 0 ? Math.min(...ys) : -1;
    let maxY = ys.length > 0 ? Math.max(...ys) : 1;
    if (forceNonNegative) minY = 0;
    if (Math.abs(maxY - minY) < 1e-6) {
      maxY += 1;
      if (!forceNonNegative) minY -= 1;
    } else {
      const pad = (maxY - minY) * 0.08;
      maxY += pad;
      if (!forceNonNegative) minY -= pad;
    }
    const spanY = Math.max(1e-6, maxY - minY);

    const mapX = (x: number) => plotX + ((x - minX) / spanX) * plotW;
    const mapY = (y: number) => plotY + plotH - ((y - minY) / spanY) * plotH;

    // Grid lines
    const gridLines: string[] = [];
    for (let i = 0; i <= 5; i++) {
      const gy = plotY + (i / 5) * plotH;
      const yVal = maxY - (i / 5) * spanY;
      gridLines.push(
        `<line x1="${plotX}" y1="${gy.toFixed(1)}" x2="${plotX + plotW}" y2="${gy.toFixed(
          1
        )}" stroke="${gridStroke}" stroke-dasharray="3 3" stroke-width="1" />`,
        `<text x="${plotX - 10}" y="${(gy + 4).toFixed(
          1
        )}" fill="${subFg}" font-family="monospace" font-size="11" text-anchor="end">${yVal.toFixed(
          3
        )}</text>`
      );
    }
    for (let i = 0; i <= 6; i++) {
      const gx = plotX + (i / 6) * plotW;
      const xVal = minX + (i / 6) * spanX;
      gridLines.push(
        `<line x1="${gx.toFixed(1)}" y1="${plotY}" x2="${gx.toFixed(1)}" y2="${
          plotY + plotH
        }" stroke="${gridStroke}" stroke-dasharray="3 3" stroke-width="1" />`,
        `<text x="${gx.toFixed(1)}" y="${
          plotY + plotH + 18
        }" fill="${subFg}" font-family="monospace" font-size="11" text-anchor="middle">${xVal.toFixed(
          3
        )}</text>`
      );
    }

    // Zero reference line if in range
    let zeroLine = '';
    if (minY <= 0 && maxY >= 0) {
      const zy = mapY(0);
      zeroLine = `<line x1="${plotX}" y1="${zy.toFixed(1)}" x2="${plotX + plotW}" y2="${zy.toFixed(
        1
      )}" stroke="${borderStroke}" stroke-dasharray="5 3" stroke-width="1.2" />`;
    }

    // Covariance polygon if enabled
    let covPolygon = '';
    if (effectiveConfig.showUncertaintyBand) {
      const validBandPts = pts.filter(
        (p) =>
          p.xVal !== null &&
          getUpper(p) !== null &&
          getLower(p) !== null &&
          Number.isFinite(p.xVal) &&
          Number.isFinite(getUpper(p)) &&
          Number.isFinite(getLower(p))
      );
      if (validBandPts.length >= 2) {
        const upperCoords = validBandPts.map(
          (p) => `${mapX(p.xVal!).toFixed(1)},${mapY(getUpper(p)!).toFixed(1)}`
        );
        const lowerCoords = [...validBandPts]
          .reverse()
          .map((p) => `${mapX(p.xVal!).toFixed(1)},${mapY(getLower(p)!).toFixed(1)}`);
        covPolygon = `<polygon points="${[...upperCoords, ...lowerCoords].join(
          ' '
        )}" fill="${sigmaFill}" stroke="none" />`;
      }
    }

    // Curve polyline, parametric crosshairs, and markers
    const polyPts: string[] = [];
    const circles: string[] = [];
    const crosshairs: string[] = [];
    pts.forEach((p) => {
      const xv = p.xVal;
      const yv = getVal(p);
      if (xv === null || yv === null || !Number.isFinite(xv) || !Number.isFinite(yv)) return;
      const cx = mapX(xv);
      const cy = mapY(yv);
      polyPts.push(`${cx.toFixed(1)},${cy.toFixed(1)}`);

      if (effectiveConfig.showUncertaintyBand && varX !== 't') {
        const xSig = p.xSigma ?? 0;
        const ySig = p.ySigma ?? 0;
        if (xSig > 0) {
          const x1 = Math.max(plotX, mapX(xv - xSig));
          const x2 = Math.min(plotX + plotW, mapX(xv + xSig));
          crosshairs.push(
            `<line x1="${x1.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${cy.toFixed(
              1
            )}" stroke="${strokeColor}" stroke-opacity="0.45" stroke-width="1" />`
          );
        }
        if (ySig > 0) {
          const y1 = Math.max(plotY, mapY(yv + ySig));
          const y2 = Math.min(plotY + plotH, mapY(yv - ySig));
          crosshairs.push(
            `<line x1="${cx.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${y2.toFixed(
              1
            )}" stroke="${strokeColor}" stroke-opacity="0.45" stroke-width="1" />`
          );
        }
      }

      circles.push(
        `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(
          1
        )}" r="${p.isOutlier2Sigma ? '3.8' : '3'}" fill="${
          p.isOutlier2Sigma ? '#dc2626' : strokeColor
        }" stroke="${bg}" stroke-width="1" />`
      );
    });

    const polyline =
      polyPts.length >= 2
        ? `<polyline fill="none" stroke="${strokeColor}" stroke-width="2.4" points="${polyPts.join(
            ' '
          )}" />`
        : '';

    const certBadgeText = panelReport
      ? (() => {
          const k95 = panelReport.coverageFactorK ?? 2.0;
          const u95Str = formatCompactAbsoluteError(
            panelReport.expandedUncertaintyAbs ?? panelReport.absoluteRMSE * k95,
            panelReport.unit
          );
          if (panelReport.isMicroDisplacementRegime) {
            return `U_95.45: ${u95Str} (k=${k95.toFixed(2)}) | Accuracy: N/A (Micro-Displacement Regime) | Grade ${panelReport.metrologyGrade}`;
          }
          return `Accuracy: ${panelReport.overallAccuracyPct.toFixed(2)}% | NRMSE: ${(
            panelReport.spanNormalizedNrmsePct ?? panelReport.nrmsePct
          ).toFixed(2)}% | U_95.45: ${u95Str} (k=${k95.toFixed(2)}) | Grade ${panelReport.metrologyGrade}`;
        })()
      : '';

    return `
      <g>
        <rect x="${plotX}" y="${plotY}" width="${plotW}" height="${plotH}" fill="${panelBg}" stroke="${borderStroke}" stroke-width="1.2" />
        <text x="${plotX}" y="${
      topY + 22
    }" fill="${fg}" font-family="sans-serif" font-size="13" font-weight="bold">${escapeXml(
      title
    )}</text>
        ${
          certBadgeText
            ? `<text x="${plotX + plotW}" y="${
                topY + 22
              }" fill="${subFg}" font-family="monospace" font-size="11" font-weight="bold" text-anchor="end">${escapeXml(
                certBadgeText
              )}</text>`
            : ''
        }
        ${gridLines.join('\n')}
        ${zeroLine}
        ${covPolygon}
        ${crosshairs.join('\n')}
        ${polyline}
        ${circles.join('\n')}
        <text x="${plotX + plotW / 2}" y="${
      plotY + plotH + 35
    }" fill="${fg}" font-family="sans-serif" font-size="12" font-weight="bold" text-anchor="middle">${escapeXml(
      xLabel
    )}</text>
        <text x="24" y="${
          plotY + plotH / 2
        }" fill="${fg}" font-family="sans-serif" font-size="12" font-weight="bold" text-anchor="middle" transform="rotate(-90, 24, ${
      plotY + plotH / 2
    })">${escapeXml(yLabel)}</text>
      </g>
    `;
  };

  const isDual = effectiveConfig.viewMode === 'dual-sync';
  const plotsMarkup = isDual
    ? renderPanel(
        64,
        305,
        `Panel 1 — Signed Displacement / Attitude: ${ySignedLabel}`,
        ySignedLabel,
        (p) => p.ySigned,
        (p) => p.ySignedUpper,
        (p) => p.ySignedLower,
        signedStroke,
        false,
        primaryErrorReport
      ) +
      renderPanel(
        378,
        305,
        `Panel 2 — Non-Negative Distance from t0: ${yDistanceLabel}`,
        yDistanceLabel,
        (p) => p.yPanel2Distance,
        (p) => p.yDistUpper,
        (p) => p.yDistLower,
        distStroke,
        true,
        secondaryErrorReport
      )
    : renderPanel(
        64,
        615,
        `Motion Telemetry Plot — ${getChannelLabel(
          varY,
          effectiveConfig.transformMode,
          true,
          angleUnit
        )}`,
        getChannelLabel(varY, effectiveConfig.transformMode, true, angleUnit),
        (p) => p.yActive,
        (p) => p.yActiveUpper ?? null,
        (p) => p.yActiveLower ?? null,
        signedStroke,
        effectiveConfig.transformMode !== 'signed',
        primaryErrorReport
      );

  const svgBannerHeading =
    inferredMode === '6dof'
      ? `OPTICAL PHOTOGRAMMETRY & 6-DOF TELEMETRY REPORT — ${activeTrack?.name || 'Active Track'}`
      : inferredMode === '3d_stereo'
      ? `3D STEREO PHOTOGRAMMETRY TELEMETRY REPORT — ${activeTrack?.name || 'Active Track'}`
      : `2D PLANAR OPTICAL KINEMATICS REPORT — ${activeTrack?.name || 'Active Track'}`;

  const primaryMetrologySummary = primaryErrorReport
    ? (() => {
        const k95 = primaryErrorReport.coverageFactorK ?? 2.0;
        const nuStr = formatNuEff(primaryErrorReport.effectiveDegreesOfFreedom ?? Infinity);
        const u95Str = formatCompactAbsoluteError(
          primaryErrorReport.expandedUncertaintyAbs ?? primaryErrorReport.absoluteRMSE * k95,
          primaryErrorReport.unit
        );
        const gradeStr = formatMetrologyGradeDisplay(
          primaryErrorReport.metrologyGrade,
          primaryErrorReport.metrologyGradeLabel
        );
        if (primaryErrorReport.isMicroDisplacementRegime) {
          return `NABL-141 Metrology: ${gradeStr} | U_95.45 = ${u95Str} (k=${k95.toFixed(2)}, nu_eff=${nuStr}) | Accuracy: N/A (Micro-Displacement Regime)`;
        }
        return `NABL-141 Metrology: ${gradeStr} | Accuracy ${primaryErrorReport.overallAccuracyPct.toFixed(
          2
        )}% (NRMSE ${(primaryErrorReport.spanNormalizedNrmsePct ?? primaryErrorReport.nrmsePct).toFixed(
          2
        )}%, U_95.45 = ${u95Str}, k=${k95.toFixed(2)}, nu_eff=${nuStr})`;
      })()
    : 'NABL-141 / JCGM 100 Metrology Summary Pending';

  const captionLine1 = isSvg6Dof
    ? `TELEMETRY METADATA • Track: ${activeTrack?.name || 'N/A'} • Virtual Point: ${virtPtLabel}`
    : inferredMode === '3d_stereo'
    ? `3D STEREO METADATA • Track: ${activeTrack?.name || 'N/A'} • Mode: 3D Stereo Photogrammetry`
    : `2D PLANAR METADATA • Track: ${activeTrack?.name || 'N/A'} • Mode: 2D Planar Optical Kinematics`;

  const captionLine2 = isSvg6Dof
    ? `Reference Frame: ${refFrameMode} | Axes Convention: ${coordConv} (${signSummary}) | Event-Zero Tare (t0): ${t0Text}`
    : inferredMode === '3d_stereo'
    ? `Axes Convention: ${coordConv} | Event-Zero Tare (t0): ${t0Text} | Reproj RMS: ${
        primaryErrorReport?.meanReprojectionErrorPx != null
          ? `${primaryErrorReport.meanReprojectionErrorPx.toFixed(3)} px`
          : 'N/A (Orthogonal Dual-Stick)'
      }`
    : `Planar Scale: ${(
        metrologyContext?.calibration?.pixelsPerMeter ||
        metrologyContext?.calibration?.scale ||
        1
      ).toFixed(2)} px/m | Event-Zero Tare (t0): ${t0Text}`;

  const captionLine3 = isSvg6Dof
    ? `Derivative Filter: ${filterDesc} | ±1σ Uncertainty Band: ${
        effectiveConfig.showUncertaintyBand ? 'ENABLED (SE(3) Adjoint)' : 'OFF'
      } | Min Store-to-Pylon Clearance: ${minClearanceText}`
    : `Derivative Filter: ${filterDesc} | ±1σ Uncertainty Band: ${
        effectiveConfig.showUncertaintyBand ? 'ENABLED (NABL-141 / JCGM 100 GUM)' : 'OFF'
      }`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
  <rect x="0" y="0" width="${width}" height="${height}" fill="${bg}" />
  <!-- Header Title Banner -->
  <text x="40" y="34" fill="${fg}" font-family="sans-serif" font-size="17" font-weight="bold">
    ${escapeXml(svgBannerHeading)}
  </text>
  <text x="${width - 40}" y="34" fill="${subFg}" font-family="monospace" font-size="11" text-anchor="end">
    Theme: ${theme === 'publication-light' ? 'Publication Light' : 'Workstation Dark'}
  </text>
  <line x1="40" y1="46" x2="${width - 40}" y2="46" stroke="${borderStroke}" stroke-width="1.5" />

  ${plotsMarkup}

  <!-- Embedded Telemetry Metadata Caption Block -->
  <g transform="translate(40, 700)">
    <rect x="0" y="0" width="${
      width - 80
    }" height="96" rx="2" fill="${panelBg}" stroke="${borderStroke}" stroke-width="1.2" />
    <text x="16" y="24" fill="${fg}" font-family="monospace" font-size="12" font-weight="bold">
      ${escapeXml(captionLine1)}
    </text>
    <text x="16" y="46" fill="${subFg}" font-family="monospace" font-size="11">
      ${escapeXml(captionLine2)}
    </text>
    <text x="16" y="66" fill="${subFg}" font-family="monospace" font-size="11">
      ${escapeXml(captionLine3)}
    </text>
    <text x="16" y="86" fill="${fg}" font-family="monospace" font-size="11" font-weight="bold">
      ${escapeXml(primaryMetrologySummary)}
    </text>
  </g>
</svg>`;
}

export const PlotView: React.FC<PlotViewProps> = React.memo(({
  tracks,
  activeTrackId,
  currentFrame,
  onSelectFrame,
  onSelectEventTime,
  graphConfig: externalConfig,
  onUpdateGraphConfig,
  analysisMode = '2d',
  fps = 60,
  calibration,
  triangulation,
  metrologyProfile,
  traceability,
  ambientEnvironment,
  provenanceHashes,
  auditTrail,
  onOpenMetrologyAudit,
  onSnapToReport,
  onRegisterGraphSnapshotGetter,
  telemetrySnapshot: externalSnapshot,
  referenceSensor: externalReferenceSensor,
  onChangeReferenceSensor,
}) => {
  const [localReferenceSensor, setLocalReferenceSensor] = useState<ReferenceSensorCsvDataset | null>(null);
  const [showSensorOverlayPanel, setShowSensorOverlayPanel] = useState<boolean>(false);
  const [sensorPasteText, setSensorPasteText] = useState<string>('');
  const [sensorImportError, setSensorImportError] = useState<string | null>(null);
  const sensorFileInputRef = useRef<HTMLInputElement | null>(null);

  const activeReferenceSensor =
    externalReferenceSensor !== undefined ? externalReferenceSensor : localReferenceSensor;
  const setActiveReferenceSensor = useCallback(
    (next: ReferenceSensorCsvDataset | null) => {
      if (onChangeReferenceSensor) {
        onChangeReferenceSensor(next);
      } else {
        setLocalReferenceSensor(next);
      }
    },
    [onChangeReferenceSensor]
  );

  const localSoundSpeedMps = resolveSoundSpeedMps(ambientEnvironment);
  const isSixDofMode = analysisMode === '6dof';
  const is3DOr6DofMode = analysisMode === '3d_stereo' || analysisMode === '6dof';
  const canonicalAnalysisMode: AnalysisMode =
    analysisMode === '6dof' ? '6DOF' : analysisMode === '3d_stereo' ? '3D' : '2D';
  const visibleQuickChannels: SixDofChannel[] = isSixDofMode
    ? SIX_DOF_CHANNELS
    : analysisMode === '3d_stereo'
    ? ['x', 'y', 'z']
    : ['x', 'y'];
  const [localAuditModalPanel, setLocalAuditModalPanel] = useState<'panel1' | 'panel2' | null>(null);
  // Load initial config from external prop or localStorage fallback
  const [internalConfig, setInternalConfig] = useState<GraphConfig>(() => {
    if (externalConfig) {
      return { ...DEFAULT_GRAPH_CONFIG, ...externalConfig };
    }
    try {
      const saved = localStorage.getItem('tracker_graph_config_v2');
      if (saved) {
        const parsed = JSON.parse(saved);
        return { ...DEFAULT_GRAPH_CONFIG, ...parsed };
      }
    } catch {
      // ignore storage errors
    }
    return { ...DEFAULT_GRAPH_CONFIG };
  });

  const handleImportSensorCsvText = useCallback(
    (csvText: string, fileName: string) => {
      const parsed = parseReferenceSensorCsv(csvText, fileName, internalConfig.varY || 'v');
      if (!parsed) {
        setSensorImportError('Could not parse CSV: need at least 2 numeric columns and 2 rows.');
        return;
      }
      setSensorImportError(null);
      setActiveReferenceSensor(parsed);
    },
    [internalConfig.varY, setActiveReferenceSensor]
  );

  // Sync when externalConfig changes (e.g. when reopening a saved project)
  useEffect(() => {
    if (externalConfig) {
      setInternalConfig((prev) => ({
        ...prev,
        ...externalConfig,
      }));
    }
  }, [externalConfig]);

  const updateConfig = useCallback(
    (updates: Partial<GraphConfig>) => {
      setInternalConfig((prev) => {
        const next: GraphConfig = { ...prev, ...updates };
        // Guard against applying 3D translational vector magnitude or path length to rotational channels
        if (
          isRotationalChannel(next.varY) &&
          (next.transformMode === 'magnitude' || next.transformMode === 'path_length')
        ) {
          next.transformMode = 'abs';
        }
        try {
          localStorage.setItem('tracker_graph_config_v2', JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
      onUpdateGraphConfig?.(updates);
    },
    [onUpdateGraphConfig]
  );

  const {
    varY = 'x',
    varX = 't',
    selectedChannels = ['x', 'y', 'z'],
    transformMode = 'signed',
    transformModeX = 'signed',
    invertVarX = false,
    panel2TransformMode = 'abs',
    viewMode = 'dual-sync',
    referenceFrameT0 = null,
    relativeToOrigin = true,
    useRelativeTime = true,
    releaseMode: rawReleaseMode,
    releaseFromRestAtT0 = false,
    plotStyleMode = 'sensor',
    normalizedScaleMode = 'pct_peak',
    showRawOverlay = false,
    angleWrapMode = 'unwrapped',
    angleUnit = 'deg',
    coordConvention = 'NED_Z_DOWN',
    channelSignConfig,
    referenceFrameMode = 'M_wrt_L',
    activeVirtualPointId = 'vp-cg',
    invertChannels = {},
    filterConfig = { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 45, cfcClass: 60 },
    showUncertaintyBand = true,
    publicationTheme = 'publication-light',
    dualGraphSplitPct = 50,
    showSettingsDrawer = false,
    showOverlayDistance = true,
    showLegend = true,
    fitType = 'none',
    zoomDomainX = null,
    zoomDomainY = null,
  } = internalConfig;

  const releaseMode: ReleaseBoundaryMode = resolveReleaseBoundaryMode({
    ...internalConfig,
    releaseMode: rawReleaseMode,
    releaseFromRestAtT0,
  });
  const isRestClamped = releaseMode === 'rest_clamped';
  const isNormalizedMode = plotStyleMode === 'normalized';
  const isSensorMode = plotStyleMode === 'sensor' || plotStyleMode === 'standard';

  const effectiveSignMatrix: SixDofSignMatrixConfig = useMemo(() => {
    const base = getDefaultSignMatrixForConvention(coordConvention);
    if (!channelSignConfig) return base;
    return {
      x: { ...base.x, ...channelSignConfig.x, directionLabel: base.x.directionLabel },
      y: { ...base.y, ...channelSignConfig.y, directionLabel: base.y.directionLabel },
      z: { ...base.z, ...channelSignConfig.z, directionLabel: base.z.directionLabel },
      roll: { ...base.roll, ...channelSignConfig.roll, directionLabel: base.roll.directionLabel },
      pitch: { ...base.pitch, ...channelSignConfig.pitch, directionLabel: base.pitch.directionLabel },
      yaw: { ...base.yaw, ...channelSignConfig.yaw, directionLabel: base.yaw.directionLabel },
    };
  }, [coordConvention, channelSignConfig]);

  const [isExportMenuOpen, setIsExportMenuOpen] = useState(false);
  const dualContainerRef = useRef<HTMLDivElement | null>(null);
  const isDraggingDualSplitRef = useRef<boolean>(false);

  const activeChannelKey: SixDofChannel =
    getParentSixDofChannel(varY) ||
    (SIX_DOF_CHANNELS.includes(varY as SixDofChannel) ? (varY as SixDofChannel) : 'z');
  const activeChannelRule = effectiveSignMatrix[activeChannelKey];
  const isCurrentChannelInverted =
    Boolean(invertChannels?.[activeChannelKey]) ||
    activeChannelRule?.mode === 'inverted' ||
    activeChannelRule?.multiplier === -1;

  const handleSetChannelSignMode = (ch: SixDofChannel, mode: ChannelSignMode) => {
    const baseRule = getDefaultSignMatrixForConvention(coordConvention)[ch];
    const nextMatrix: SixDofSignMatrixConfig = {
      ...effectiveSignMatrix,
      [ch]: {
        channel: ch,
        directionLabel: baseRule.directionLabel,
        mode,
        multiplier: mode === 'inverted' ? -1 : 1,
        rectify: mode === 'abs_positive' ? 'abs_positive' : 'signed',
      },
    };
    const nextInvert = {
      ...invertChannels,
      [ch]: mode === 'inverted',
    };
    updateConfig({
      channelSignConfig: nextMatrix,
      invertChannels: nextInvert,
    });
  };

  const activeCoordConv = useMemo<CoordinateConventionConfig>(
    () => resolveCoordinateConventionConfig(internalConfig, canonicalAnalysisMode),
    [internalConfig, canonicalAnalysisMode]
  );
  const activeAccelMode: AccelFrameMode = internalConfig.accelFrameMode ?? 'kinematic';
  const activeTestProfile: TestProfileId =
    internalConfig.testProfile ?? (isSixDofMode ? 'six_dof' : 'drop_test');
  const showTheoreticalFreeFallRef = Boolean(internalConfig.showTheoreticalFreeFallRef);

  const handleApplySignConventionPreset = (convention: 'NED_Z_DOWN' | 'ENU_Z_UP') => {
    const unifiedPreset: CoordinateConventionPreset =
      convention === 'NED_Z_DOWN' ? 'AEROSPACE_NED' : 'RANGE_ENU';
    updateConfig({
      coordConvention: convention,
      coordinateConvention: buildCoordinateConventionPreset(unifiedPreset),
      channelSignConfig: getDefaultSignMatrixForConvention(convention),
      invertChannels: {},
    });
  };

  const handleSelectCoordinatePreset = (preset: CoordinateConventionPreset) => {
    const conv = buildCoordinateConventionPreset(preset, activeCoordConv);
    const legacyConv: 'NED_Z_DOWN' | 'ENU_Z_UP' = conv.positiveDown ? 'NED_Z_DOWN' : 'ENU_Z_UP';
    updateConfig({
      coordinateConvention: conv,
      coordConvention: legacyConv,
      channelSignConfig: getDefaultSignMatrixForConvention(legacyConv),
      invertChannels: {},
    });
  };

  const handleUpdateCustomCoordinateConvention = (patch: Partial<CoordinateConventionConfig>) => {
    const next = buildCoordinateConventionPreset('CUSTOM', {
      ...activeCoordConv,
      ...patch,
    });
    updateConfig({
      coordinateConvention: next,
      coordConvention: next.positiveDown ? 'NED_Z_DOWN' : 'ENU_Z_UP',
    });
  };

  const handleSelectTestProfile = (profile: TestProfileId) => {
    const patch = buildTestProfileGraphPatch(profile, canonicalAnalysisMode);
    updateConfig({
      ...patch,
      varY:
        profile === 'drop_test'
          ? 'dropDepth'
          : profile === 'ballistic'
          ? 'v'
          : is3DOr6DofMode
          ? 'z'
          : 'y',
      varX: 't',
      zoomDomainX: null,
      zoomDomainY: null,
    });
  };

  const handleToggleChannelPolarity = () => {
    const nextMode: ChannelSignMode = isCurrentChannelInverted ? 'standard' : 'inverted';
    handleSetChannelSignMode(activeChannelKey, nextMode);
  };

  const [hoveredStepKey, setHoveredStepKey] = useState<string | null>(null);
  const [selectedStepKey, setSelectedStepKey] = useState<string | null>(null);

  const activeTrack = tracks.find((t) => t.id === activeTrackId) || tracks[0];

  // Auto-reset stale rotational channels when switching into 2D Planar or 3D Stereo point-mass mode
  useEffect(() => {
    if (!isSixDofMode && isRotationalChannel(varY)) {
      updateConfig({ varY: analysisMode === '3d_stereo' ? 'z' : 'y' });
    }
  }, [isSixDofMode, varY, analysisMode, updateConfig]);

  // Synchronize Plot Event-Zero (t0) tare whenever the stereo anchor pair (anchorFrameCam1 <-> anchorFrameCam2) changes
  const stereoAnchorCam1 = triangulation?.syncConfig?.anchorFrameCam1;
  const stereoAnchorCam2 = triangulation?.syncConfig?.anchorFrameCam2;
  const prevStereoAnchorRef = useRef<{ a1: number | undefined; a2: number | undefined } | null>(
    null
  );
  useEffect(() => {
    if (analysisMode !== '3d_stereo') {
      prevStereoAnchorRef.current = null;
      return;
    }
    if (prevStereoAnchorRef.current === null) {
      prevStereoAnchorRef.current = { a1: stereoAnchorCam1, a2: stereoAnchorCam2 };
      return;
    }
    const changed =
      prevStereoAnchorRef.current.a1 !== stereoAnchorCam1 ||
      prevStereoAnchorRef.current.a2 !== stereoAnchorCam2;
    if (!changed) return;

    prevStereoAnchorRef.current = { a1: stereoAnchorCam1, a2: stereoAnchorCam2 };
    if (stereoAnchorCam1 !== undefined && Number.isFinite(stereoAnchorCam1)) {
      const hasAnchorStep = Boolean(
        activeTrack?.steps?.some(
          (s) =>
            !s.rejected &&
            s.valid !== false &&
            (s.frame === stereoAnchorCam1 ||
              (s.eventTimeSec !== undefined && Math.abs(s.eventTimeSec) < 1e-6))
        )
      );
      updateConfig({
        referenceFrameT0: hasAnchorStep ? stereoAnchorCam1 : null,
        zoomDomainX: null,
      });
    }
  }, [analysisMode, stereoAnchorCam1, stereoAnchorCam2, activeTrack, updateConfig]);

  // Derive complete 6-channel series with reference frame t0, gap preservation, and NABL-141 Metrological Error Reports
  const {
    points: derivedPoints,
    referenceStep,
    panel1ErrorReport,
    panel2ErrorReport,
  } = useMemo(() => {
    const safeCfg: GraphConfig =
      !isSixDofMode && isRotationalChannel(internalConfig.varY)
        ? { ...internalConfig, varY: analysisMode === '3d_stereo' ? 'z' : 'y' }
        : internalConfig;
    if (!activeTrack || !activeTrack.steps || activeTrack.steps.length === 0) {
      const emptyDerived = deriveSixChannelSeries([], safeCfg, varX === 't', {
        analysisMode,
        fps,
        calibration,
        triangulation,
        profile: metrologyProfile,
        traceability,
        ambientEnvironment,
        soundSpeedMps: localSoundSpeedMps,
      });
      return {
        points: [] as DerivedGraphPoint[],
        referenceStep: null,
        panel1ErrorReport: emptyDerived.panel1ErrorReport,
        panel2ErrorReport: emptyDerived.panel2ErrorReport,
      };
    }
    return deriveSixChannelSeries(activeTrack.steps, safeCfg, varX === 't', {
      analysisMode,
      fps,
      calibration,
      triangulation,
      profile: metrologyProfile,
      traceability,
      ambientEnvironment,
      soundSpeedMps: localSoundSpeedMps,
    });
  }, [
    tracks,
    activeTrack,
    internalConfig,
    varX,
    analysisMode,
    fps,
    calibration,
    triangulation,
    triangulation?.syncConfig?.anchorFrameCam1,
    triangulation?.syncConfig?.anchorFrameCam2,
    isSixDofMode,
    metrologyProfile,
    traceability,
    ambientEnvironment,
    localSoundSpeedMps,
  ]);

  const handleTriggerAuditModal = useCallback(
    (panel: 'panel1' | 'panel2') => {
      if (onOpenMetrologyAudit) {
        onOpenMetrologyAudit(panel);
      } else {
        setLocalAuditModalPanel(panel);
      }
    },
    [onOpenMetrologyAudit]
  );

  // Valid finite points for curve fitting & domain calculation
  const validPlotPoints = useMemo(() => {
    return derivedPoints.filter(
      (p) =>
        p.observationStatus !== 'missing' &&
        p.observationStatus !== 'rejected' &&
        p.xVal !== null &&
        p.yActive !== null &&
        Number.isFinite(p.xVal) &&
        Number.isFinite(p.yActive)
    ) as (DerivedGraphPoint & { xVal: number; yActive: number })[];
  }, [derivedPoints]);

  // Compute least-squares curve fit (for single/overlay view)
  const fitResult: FitResult | null = useMemo(() => {
    if (fitType === 'none' || validPlotPoints.length < 2) return null;
    const xyPairs = validPlotPoints.map((p) => ({ x: p.xVal, y: p.yActive }));
    if (fitType === 'linear' && xyPairs.length >= 2) return fitLinear(xyPairs);
    if (fitType === 'parabolic' && xyPairs.length >= 3) return fitParabolic(xyPairs);
    if (fitType === 'cubic' && xyPairs.length >= 4) return fitCubic(xyPairs);
    return null;
  }, [fitType, validPlotPoints]);

  // SINGLE SOURCE OF TRUTH: consume external TelemetryRunSnapshot or build deterministically once
  const activeSnapshot = useMemo(() => {
    if (externalSnapshot && externalSnapshot.trackId === activeTrack?.id) {
      return externalSnapshot;
    }
    return buildTelemetrySnapshot({
      track: activeTrack,
      graphConfig: internalConfig,
      analysisMode: canonicalAnalysisMode,
      clip: fps ? { fps } : undefined,
      calibration,
      soundSpeedMps: localSoundSpeedMps,
      referenceSensor: activeReferenceSensor,
    });
  }, [
    externalSnapshot,
    activeTrack,
    internalConfig,
    canonicalAnalysisMode,
    fps,
    calibration,
    localSoundSpeedMps,
    activeReferenceSensor,
  ]);

  // Attach fitted values, faint RAW overlay, optional Reference Sensor CSV overlay, and Normalized scale to chartData
  const chartData = useMemo(() => {
    const snapRowByKey = new Map<string, (typeof activeSnapshot extends null ? never : NonNullable<typeof activeSnapshot>['rows'][number])>();
    if (activeSnapshot) {
      for (let i = 0; i < activeSnapshot.rows.length; i++) {
        snapRowByKey.set(activeSnapshot.rows[i].stepKey, activeSnapshot.rows[i]);
      }
    }

    // Build sensor interpolation lookup when Reference Sensor matches varY and varX === 't'
    const sensorPts: Array<{ t: number; v: number }> = [];
    if (
      varX === 't' &&
      activeReferenceSensor &&
      activeReferenceSensor.active &&
      activeReferenceSensor.columnMap.targetChannel === varY
    ) {
      const { timeCol, valueCol, scaleFactor = 1 } = activeReferenceSensor.columnMap;
      const offset = activeReferenceSensor.timeOffsetSec || 0;
      for (let i = 0; i < activeReferenceSensor.rows.length; i++) {
        const r = activeReferenceSensor.rows[i];
        const t = r[timeCol];
        const v = r[valueCol];
        if (Number.isFinite(t) && Number.isFinite(v)) {
          sensorPts.push({ t: t + offset, v: v * scaleFactor });
        }
      }
      sensorPts.sort((a, b) => a.t - b.t);
    }

    const interpSensor = (t: number | null): number | null => {
      if (t === null || sensorPts.length < 2) return null;
      if (t < sensorPts[0].t - 1e-6 || t > sensorPts[sensorPts.length - 1].t + 1e-6) return null;
      if (t <= sensorPts[0].t) return sensorPts[0].v;
      if (t >= sensorPts[sensorPts.length - 1].t) return sensorPts[sensorPts.length - 1].v;
      let lo = 0;
      let hi = sensorPts.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (sensorPts[mid].t <= t) lo = mid;
        else hi = mid;
      }
      const p0 = sensorPts[lo];
      const p1 = sensorPts[hi];
      const span = p1.t - p0.t;
      return span > 1e-12 ? p0.v + ((t - p0.t) / span) * (p1.v - p0.v) : p0.v;
    };

    // First overlay Single-Source-of-Truth values from TelemetryRunSnapshot so CoordinateConventionConfig
    // and AccelFrameMode (Kinematic vs IMU a-g) and new channels (dropDepth, gx/gy/gz, sensorResidual, etc.)
    // match Summary Table, CSV, and PDF 1:1 with zero sign divergence.
    const resolvedPoints = derivedPoints.map((p) => {
      const snapRow = snapRowByKey.get(p.stepKey);
      if (!snapRow || !snapRow.valid) {
        return {
          point: p,
          snapRow,
          xVal: p.xVal,
          ySigned: p.ySigned,
          yAbs: p.yAbs,
          yActive: p.yActive,
          yPanel2Distance: p.yPanel2Distance,
        };
      }
      const snapY = extractSnapshotRowChannelValue(snapRow, varY, false);
      const snapX = varX === 't' ? snapRow.displayTimeSec : extractSnapshotRowChannelValue(snapRow, varX, false);
      const xVal =
        snapX !== null
          ? Number(
              ((transformModeX === 'abs' ? Math.abs(snapX) : snapX) * (invertVarX ? -1 : 1)).toFixed(5)
            )
          : p.xVal;
      const ySigned = snapY !== null ? Number(snapY.toFixed(5)) : p.ySigned;
      const yAbs = snapY !== null ? Number(Math.abs(snapY).toFixed(5)) : p.yAbs;
      const yActive =
        snapY !== null
          ? Number(
              (transformMode === 'abs'
                ? Math.abs(snapY)
                : transformMode === 'magnitude'
                ? snapRow.displacementMag
                : transformMode === 'path_length'
                ? snapRow.pathLength
                : snapY
              ).toFixed(5)
            )
          : p.yActive;
      const yPanel2Distance =
        snapY !== null
          ? Number(
              (panel2TransformMode === 'magnitude'
                ? snapRow.displacementMag
                : panel2TransformMode === 'path_length'
                ? snapRow.pathLength
                : Math.abs(snapY)
              ).toFixed(5)
            )
          : p.yPanel2Distance;
      return { point: p, snapRow, xVal, ySigned, yAbs, yActive, yPanel2Distance };
    });

    // Normalization bounds when plotStyleMode === 'normalized'
    let normMin = Infinity;
    let normMax = -Infinity;
    let normMaxAbs = 0;
    if (isNormalizedMode) {
      for (let i = 0; i < resolvedPoints.length; i++) {
        const v = resolvedPoints[i].yActive;
        if (v !== null && Number.isFinite(v)) {
          if (v < normMin) normMin = v;
          if (v > normMax) normMax = v;
          if (Math.abs(v) > normMaxAbs) normMaxAbs = Math.abs(v);
        }
      }
    }
    const normalizeVal = (v: number | null): number | null => {
      if (v === null || !Number.isFinite(v)) return null;
      if (!isNormalizedMode) return v;
      if (normalizedScaleMode === 'pct_peak') {
        return normMaxAbs > 1e-12 ? Number(((v / normMaxAbs) * 100).toFixed(3)) : 0;
      }
      const span = normMax - normMin;
      return span > 1e-12 ? Number(((v - normMin) / span).toFixed(4)) : 0;
    };

    return resolvedPoints.map(({ point: p, snapRow, xVal, ySigned, yAbs, yActive, yPanel2Distance }) => {
      let fitY: number | null = null;
      if (fitResult && xVal !== null && Number.isFinite(xVal)) {
        const x = xVal;
        if (fitResult.type === 'linear' && fitResult.params.slope !== undefined) {
          fitY = fitResult.params.slope * x + fitResult.params.intercept;
        } else if (fitResult.type === 'parabolic' && fitResult.params.A !== undefined) {
          fitY = fitResult.params.A * x * x + fitResult.params.B * x + fitResult.params.C;
        } else if (fitResult.type === 'cubic' && fitResult.params.A !== undefined) {
          fitY =
            fitResult.params.A * Math.pow(x, 3) +
            fitResult.params.B * Math.pow(x, 2) +
            fitResult.params.C * x +
            fitResult.params.D;
        }
      }
      const yRawExact =
        showRawOverlay && snapRow && activeSnapshot && activeSnapshot.filter.filterType !== 'raw'
          ? extractSnapshotRowChannelValue(snapRow, varY, true)
          : null;
      const ySensorExact = varX === 't' ? interpSensor(xVal) : null;

      return {
        ...p,
        xVal,
        ySigned,
        yAbs,
        yActive,
        yPanel2Distance,
        fitY: fitY !== null && Number.isFinite(fitY) ? Number(fitY.toFixed(5)) : null,
        yPlotActive: normalizeVal(yActive),
        yPlotRaw: normalizeVal(yRawExact),
        yPlotSensor: normalizeVal(ySensorExact),
      };
    });
  }, [
    derivedPoints,
    fitResult,
    activeSnapshot,
    activeReferenceSensor,
    varX,
    varY,
    transformMode,
    transformModeX,
    invertVarX,
    panel2TransformMode,
    showRawOverlay,
    isNormalizedMode,
    normalizedScaleMode,
  ]);

  // Active point at currentFrame (preferring exact selectedStepKey on multi-rate stereo tracks), reference t0, or hovered point
  const activePoint = useMemo(() => {
    if (selectedStepKey) {
      const exactSelected = chartData.find(
        (p) =>
          p.stepKey === selectedStepKey &&
          (p.frame === currentFrame || p.sourceCam1Frame === currentFrame)
      );
      if (exactSelected) return exactSelected;
    }
    return (
      chartData.find((p) => (p.sourceCam1Frame ?? p.frame) === currentFrame) ||
      chartData.find((p) => p.frame === currentFrame) ||
      null
    );
  }, [chartData, currentFrame, selectedStepKey]);

  const referenceT0Point = useMemo(() => {
    return chartData.find((p) => p.isReferenceT0) || null;
  }, [chartData]);

  const inspectedPoint = useMemo(() => {
    if (hoveredStepKey !== null) {
      const found = chartData.find((p) => p.stepKey === hoveredStepKey);
      if (found) return found;
    }
    return activePoint;
  }, [chartData, hoveredStepKey, activePoint]);

  const formatPointTooltipHeader = useCallback(
    (d: DerivedGraphPoint): string => {
      if (
        analysisMode === '3d_stereo' &&
        (d.sourceCam1Frame !== undefined || d.sourceCam2Frame !== undefined || d.eventTimeSec !== undefined)
      ) {
        const c1 = d.sourceCam1Frame ?? d.frame;
        const c2 = d.sourceCam2Frame !== undefined ? `F#${d.sourceCam2Frame}` : '—';
        const tauVal = d.eventTimeSec ?? d.rawTime;
        const tauStr = tauVal !== null && tauVal !== undefined ? ` · τ=${tauVal.toFixed(4)}s` : '';
        const monoTag = d.isMonocularOnly ? ' [MONO]' : '';
        return `Cam1 F#${c1} / Cam2 ${c2}${tauStr}${monoTag}`;
      }
      return `Frame #${d.frame} (Δt: ${d.relTime?.toFixed(3) ?? '0.000'}s)`;
    },
    [analysisMode]
  );

  // Exact Peak / Min / Mean / Release / Terminal statistics for Sensor Trace overlays & Extrema Readout Strip
  const computeSeriesExtrema = useCallback(
    (key: 'ySigned' | 'yActive' | 'yPanel2Distance') => {
      let minPt: DerivedGraphPoint | null = null;
      let maxPt: DerivedGraphPoint | null = null;
      let firstPt: DerivedGraphPoint | null = null;
      let lastPt: DerivedGraphPoint | null = null;
      let sum = 0;
      let count = 0;
      for (let i = 0; i < chartData.length; i++) {
        const pt = chartData[i];
        const v = pt[key];
        if (v === null || v === undefined || !Number.isFinite(v) || pt.xVal === null) continue;
        if (!firstPt) firstPt = pt;
        lastPt = pt;
        sum += v;
        count += 1;
        if (!minPt || v < (minPt[key] as number)) minPt = pt;
        if (!maxPt || v > (maxPt[key] as number)) maxPt = pt;
      }
      if (count === 0) return null;
      return {
        firstVal: firstPt ? (firstPt[key] as number) : null,
        lastVal: lastPt ? (lastPt[key] as number) : null,
        mean: sum / count,
        minPt,
        minVal: minPt ? (minPt[key] as number) : null,
        maxPt,
        maxVal: maxPt ? (maxPt[key] as number) : null,
        count,
      };
    },
    [chartData]
  );

  const signedExtrema = useMemo(() => computeSeriesExtrema('ySigned'), [computeSeriesExtrema]);
  const activeExtrema = useMemo(() => computeSeriesExtrema('yActive'), [computeSeriesExtrema]);
  const distExtrema = useMemo(() => computeSeriesExtrema('yPanel2Distance'), [computeSeriesExtrema]);

  // Synchronized 3-channel Flight-Test Sensor Recorder dataset read EXCLUSIVELY from TelemetryRunSnapshot
  const sensorStripData = useMemo(() => {
    if (!activeSnapshot || activeSnapshot.validRows.length === 0) {
      return {
        points: [] as Array<{
          stepKey: string;
          frame: number;
          t: number;
          dispVert: number | null;
          dispMag: number | null;
          rawDispVert: number | null;
          speed: number | null;
          rawSpeed: number | null;
          accel: number | null;
          rawAccel: number | null;
          gForce: number | null;
          sensorDisp: number | null;
          sensorSpeed: number | null;
          sensorAccel: number | null;
          eventTimeSec?: number;
          sourceCam1Frame?: number;
          sourceCam2Frame?: number;
        }>,
        dispLabel: 'ΔY (m)',
        peakDisp: null as { t: number; v: number; frame: number } | null,
        peakSpeed: null as { t: number; v: number; frame: number } | null,
        meanSpeed: null as number | null,
        peakAccel: null as { t: number; v: number; frame: number } | null,
        peakG: null as number | null,
      };
    }

    const useZAxis = activeSnapshot.summary.gravityAxis === 'Z';
    const sensorTarget = activeReferenceSensor?.active ? activeReferenceSensor.columnMap.targetChannel : null;
    const alignedByFrame = new Map<number, number>();
    if (activeSnapshot.sensorComparison) {
      for (const ap of activeSnapshot.sensorComparison.alignedPoints) {
        alignedByFrame.set(ap.frame, ap.sensorValue);
      }
    }

    let peakDisp: { t: number; v: number; frame: number } | null = null;
    const points = activeSnapshot.validRows.map((row) => {
      const dispVert = useZAxis && row.zDisplay !== null ? row.zDisplay : row.yDisplay;
      const rawDispVert =
        showRawOverlay && activeSnapshot.filter.filterType !== 'raw'
          ? useZAxis && row.rawZDisplay !== null
            ? row.rawZDisplay
            : row.rawYDisplay
          : null;
      const tVal = Number(row.displayTimeSec.toFixed(5));
      if (!peakDisp || Math.abs(dispVert) > Math.abs(peakDisp.v)) {
        peakDisp = { t: tVal, v: dispVert, frame: row.frame };
      }

      const sensVal = alignedByFrame.has(row.frame) ? alignedByFrame.get(row.frame)! : null;
      const sensorDisp =
        sensVal !== null && (sensorTarget === 'y' || sensorTarget === 'z' || sensorTarget === 'x' || sensorTarget === 'slantRange')
          ? Number(sensVal.toFixed(5))
          : null;
      const sensorSpeed =
        sensVal !== null && (sensorTarget === 'v' || sensorTarget === 'vy' || sensorTarget === 'vx' || sensorTarget === 'vz')
          ? Number(sensVal.toFixed(4))
          : null;
      const sensorAccel =
        sensVal !== null && (sensorTarget === 'a' || sensorTarget === 'ay' || sensorTarget === 'ax' || sensorTarget === 'az')
          ? Number(sensVal.toFixed(3))
          : sensVal !== null && sensorTarget === 'gForce'
            ? Number((sensVal * STANDARD_GRAVITY_MPS2).toFixed(3))
            : null;

      return {
        stepKey: row.stepKey,
        frame: row.frame,
        t: tVal,
        dispVert: Number(dispVert.toFixed(5)),
        dispMag: Number(row.displacementMag.toFixed(5)),
        rawDispVert: rawDispVert !== null ? Number(rawDispVert.toFixed(5)) : null,
        speed: row.speed !== null ? Number(row.speed.toFixed(4)) : null,
        rawSpeed:
          showRawOverlay && activeSnapshot.filter.filterType !== 'raw' && row.rawSpeed !== null
            ? Number(row.rawSpeed.toFixed(4))
            : null,
        accel: row.accelMag !== null ? Number(row.accelMag.toFixed(3)) : null,
        rawAccel:
          showRawOverlay && activeSnapshot.filter.filterType !== 'raw' && row.rawAccelMag !== null
            ? Number(row.rawAccelMag.toFixed(3))
            : null,
        gForce: row.gForce !== null ? Number(row.gForce.toFixed(3)) : null,
        sensorDisp,
        sensorSpeed,
        sensorAccel,
        eventTimeSec: row.activeStep.eventTimeSec,
        sourceCam1Frame: row.activeStep.sourceCam1Frame,
        sourceCam2Frame: row.activeStep.sourceCam2Frame ?? row.activeStep.cam2Frame,
      };
    });

    const sum = activeSnapshot.summary;
    return {
      points,
      dispLabel: useZAxis
        ? activeSnapshot.originTareActive
          ? 'ΔZ Vertical Drop (m)'
          : 'Z Position (m)'
        : activeSnapshot.originTareActive
          ? 'ΔY Vertical Disp (m)'
          : 'Y Position (m)',
      peakDisp,
      peakSpeed:
        sum.peakSpeedTimeSec !== null && sum.peakSpeedFrame !== null
          ? { t: sum.peakSpeedTimeSec, v: sum.peakSpeedMps, frame: sum.peakSpeedFrame }
          : null,
      meanSpeed: sum.meanSpeedMps,
      peakAccel:
        sum.peakAccelTimeSec !== null && sum.peakAccelFrame !== null
          ? { t: sum.peakAccelTimeSec, v: sum.peakAccelMps2, frame: sum.peakAccelFrame }
          : null,
      peakG: sum.peakGForce,
    };
  }, [activeSnapshot, activeReferenceSensor, showRawOverlay]);

  // Horizontal X & Y bounds for manual zoom, pan, and Lightweight Dynamic Playhead Overlay
  const dataBoundsX = useMemo((): [number, number] => {
    const xs = chartData
      .map((p) => p.xVal)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    if (xs.length === 0) return [0, 1];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    return minX === maxX ? [minX - 1, maxX + 1] : [minX, maxX];
  }, [chartData]);

  const effectiveDomainX = useMemo(
    (): [number, number] => (zoomDomainX ? zoomDomainX : dataBoundsX),
    [zoomDomainX, dataBoundsX]
  );

  const sensorTimeDomainX = useMemo((): [number, number] => {
    if (zoomDomainX) return zoomDomainX;
    const ts = sensorStripData.points.map((p) => p.t).filter((v) => Number.isFinite(v));
    if (ts.length === 0) return [0, 1];
    const minT = Math.min(...ts);
    const maxT = Math.max(...ts);
    return minT === maxT ? [minT - 1, maxT + 1] : [minT, maxT];
  }, [zoomDomainX, sensorStripData.points]);

  const signedDomainY = useMemo((): [number, number] | null => {
    if (zoomDomainY) return zoomDomainY;
    const ys = chartData
      .map((p) => p.ySigned)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    if (ys.length === 0) return null;
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    return minY === maxY ? [minY - 1, maxY + 1] : [minY, maxY];
  }, [zoomDomainY, chartData]);

  const distDomainY = useMemo((): [number, number] | null => {
    const ys = chartData
      .map((p) => p.yPanel2Distance)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    if (ys.length === 0) return null;
    const maxY = Math.max(...ys);
    return [0, maxY > 0 ? maxY : 1];
  }, [chartData]);

  const activeDomainY = useMemo((): [number, number] | null => {
    if (zoomDomainY) return zoomDomainY;
    const ys = chartData
      .map((p) => (isNormalizedMode ? p.yPlotActive : p.yActive))
      .filter((v): v is number => v !== null && Number.isFinite(v));
    if (ys.length === 0) return null;
    const minY =
      transformMode !== 'signed' && !(isRotationalChannel(varY) && transformMode !== 'abs')
        ? 0
        : Math.min(...ys);
    const maxY = Math.max(...ys);
    return minY === maxY ? [minY - 1, maxY + 1] : [minY, maxY];
  }, [zoomDomainY, chartData, isNormalizedMode, transformMode, varY]);

  // Monotonic static-trace revision: increments ONLY when chart data/config changes, NEVER on currentFrame ticks!
  const staticTraceRevisionRef = useRef(0);
  const staticTraceRevision = useMemo(() => {
    staticTraceRevisionRef.current += 1;
    return staticTraceRevisionRef.current;
  }, [
    chartData,
    sensorStripData,
    zoomDomainX,
    zoomDomainY,
    varX,
    varY,
    transformMode,
    transformModeX,
    panel2TransformMode,
    viewMode,
    isSensorMode,
    isNormalizedMode,
    normalizedScaleMode,
    showLegend,
    showUncertaintyBand,
    showRawOverlay,
    fitType,
    activeReferenceSensor,
    activeTrack?.color,
    dualGraphSplitPct,
    angleUnit,
    useRelativeTime,
    relativeToOrigin,
    signedExtrema,
    activeExtrema,
    distExtrema,
    referenceT0Point,
  ]);

  const handleZoomX = (factor: number) => {
    const [curMin, curMax] = zoomDomainX || dataBoundsX;
    const center = (curMin + curMax) / 2;
    const halfSpan = ((curMax - curMin) / 2) * factor;
    if (halfSpan < 1e-6) return;
    updateConfig({
      zoomDomainX: [Number((center - halfSpan).toFixed(5)), Number((center + halfSpan).toFixed(5))],
    });
  };

  const handlePanX = (direction: -1 | 1) => {
    const [curMin, curMax] = zoomDomainX || dataBoundsX;
    const shift = (curMax - curMin) * 0.2 * direction;
    updateConfig({
      zoomDomainX: [Number((curMin + shift).toFixed(5)), Number((curMax + shift).toFixed(5))],
    });
  };

  const handleResetZoom = () => {
    updateConfig({ zoomDomainX: null, zoomDomainY: null });
  };

  const handleSwapAxes = () => {
    const swapped = swapGraphAxes(varX, varY);
    const prevYTransform: 'signed' | 'abs' = transformMode === 'abs' ? 'abs' : 'signed';
    const prevXTransform: 'signed' | 'abs' = transformModeX === 'abs' ? 'abs' : 'signed';
    updateConfig({
      varX: swapped.varX,
      varY: swapped.varY,
      transformMode: prevXTransform,
      transformModeX: prevYTransform,
      zoomDomainX: null,
      zoomDomainY: null,
    });
  };

  const handleToggleChannelInMultiStack = (ch: SixDofChannel) => {
    const exists = selectedChannels.includes(ch);
    const next = exists
      ? selectedChannels.length > 1
        ? selectedChannels.filter((c) => c !== ch)
        : selectedChannels
      : [...selectedChannels, ch];
    updateConfig({ selectedChannels: next });
  };

  // Axis labels & units
  const xUnit = getChannelUnit(varX, angleUnit);
  const yUnit = getChannelUnit(varY, angleUnit);
  const xLabel = getChannelLabel(
    varX,
    transformModeX || 'signed',
    useRelativeTime && varX === 't' ? true : relativeToOrigin,
    angleUnit
  );
  const ySignedLabel = getChannelLabel(varY, 'signed', relativeToOrigin, angleUnit);
  const effectivePanel2Mode = !isVectorOrPathTransformAllowed(varY, panel2TransformMode)
    ? 'abs'
    : panel2TransformMode;
  const yDistanceLabel = getChannelLabel(varY, effectivePanel2Mode, relativeToOrigin, angleUnit);
  const yActiveLabel = getChannelLabel(varY, transformMode, relativeToOrigin, angleUnit);

  // Selected multi-stack channels split by physical unit family so incompatible units never share one scale
  const selectedTranslationalChannels = selectedChannels.filter((c) =>
    TRANSLATIONAL_CHANNELS.includes(c)
  );
  const selectedRotationalChannels = selectedChannels.filter((c) =>
    ROTATIONAL_CHANNELS.includes(c)
  );

  // Custom dot renderer distinguishing Observed (solid circle), Interpolated (hollow diamond), Reference t0 (target ring), 2-Sigma outliers, and Parametric error crosshairs
  const renderCustomDot = (color: string) => (props: any): React.ReactElement<SVGElement> => {
    const { cx, cy, payload, index } = props;
    const dotKey =
      props?.key ?? `dot-${color}-${payload?.stepKey ?? `${index ?? 'idx'}-${payload?.frame ?? 'na'}`}`;

    if (cx === undefined || cy === undefined || !payload) {
      return <g key={dotKey} />;
    }
    if (
      payload.observationStatus === 'missing' ||
      payload.observationStatus === 'rejected'
    ) {
      return <g key={dotKey} />;
    }

    const showParametricCrosshair = showUncertaintyBand && varX !== 't';
    const chHalfPx = showParametricCrosshair
      ? Math.min(12, Math.max(4, Math.round((payload.errorPct || 0.5) * 4)))
      : 0;

    if (payload.isReferenceT0) {
      return (
        <g key={dotKey}>
          {showParametricCrosshair && (
            <>
              <line
                x1={cx - chHalfPx}
                y1={cy}
                x2={cx + chHalfPx}
                y2={cy}
                stroke={color}
                strokeOpacity={0.55}
                strokeWidth={1}
              />
              <line
                x1={cx}
                y1={cy - chHalfPx}
                x2={cx}
                y2={cy + chHalfPx}
                stroke={color}
                strokeOpacity={0.55}
                strokeWidth={1}
              />
            </>
          )}
          <circle
            cx={cx}
            cy={cy}
            r={5.5}
            fill="#ffffff"
            stroke="#dc2626"
            strokeWidth={2}
          />
          <circle cx={cx} cy={cy} r={2.5} fill="#dc2626" />
        </g>
      );
    }

    if (payload.observationStatus === 'interpolated') {
      // Hollow diamond marker for temporally interpolated observations
      return (
        <polygon
          key={dotKey}
          points={`${cx},${cy - 4.5} ${cx + 4.5},${cy} ${cx},${cy + 4.5} ${cx - 4.5},${cy}`}
          fill="#ffffff"
          stroke="#d97706"
          strokeWidth={1.5}
        />
      );
    }

    return (
      <g key={dotKey}>
        {showParametricCrosshair && (
          <>
            <line
              x1={cx - chHalfPx}
              y1={cy}
              x2={cx + chHalfPx}
              y2={cy}
              stroke={color}
              strokeOpacity={0.5}
              strokeWidth={1}
            />
            <line
              x1={cx}
              y1={cy - chHalfPx}
              x2={cx}
              y2={cy + chHalfPx}
              stroke={color}
              strokeOpacity={0.5}
              strokeWidth={1}
            />
          </>
        )}
        <circle
          cx={cx}
          cy={cy}
          r={payload.isOutlier2Sigma ? 3.8 : 3}
          fill={payload.isOutlier2Sigma ? '#dc2626' : color}
          stroke={payload.isOutlier2Sigma ? '#fef2f2' : '#0f172a'}
          strokeWidth={payload.isOutlier2Sigma ? 1.2 : 0.8}
        />
      </g>
    );
  };

  // Dedicated Live Metrology Accuracy HUD Strip (24px) rendered per graph panel
  const renderMetrologyHudStrip = (
    report: AnalysisErrorReport,
    panelKey: 'panel1' | 'panel2'
  ) => {
    const gradeStyle =
      report.metrologyGrade === 'A'
        ? 'bg-[#DCFCE7] text-[#15803D] border-[#86EFAC]'
        : report.metrologyGrade === 'B'
        ? 'bg-[#FEF3C7] text-[#B45309] border-[#FCD34D]'
        : 'bg-[#FEE2E2] text-[#B91C1C] border-[#FCA5A5]';

    const absRmseText =
      report.isParametric && report.xAbsoluteRMSE !== undefined && report.xUnit
        ? `${formatCompactAbsoluteError(report.xAbsoluteRMSE, report.xUnit)} X, ${formatCompactAbsoluteError(
            report.absoluteRMSE,
            report.unit
          )} Y`
        : formatCompactAbsoluteError(report.absoluteRMSE, report.unit);

    const isMicroDisp = Boolean(report.isMicroDisplacementRegime);
    const k95 = report.coverageFactorK ?? 2.0;
    const nuEffStr = formatNuEff(report.effectiveDegreesOfFreedom ?? Infinity);
    const u95Text = formatCompactAbsoluteError(
      report.expandedUncertaintyAbs ?? report.absoluteRMSE * k95,
      report.unit
    );
    const cleanGradeLabel = formatMetrologyGradeDisplay(
      report.metrologyGrade,
      report.metrologyGradeLabel
    );

    return (
      <div
        id={`metrology-hud-strip-${panelKey}`}
        className="min-h-[24px] bg-[#F8FAFC] border-b border-[#CBD5E1] px-2 py-0.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] font-mono tabular-nums text-[#1E293B] shrink-0"
      >
        <div className="flex flex-wrap items-center">
          <span className="pr-2 border-r border-[#CBD5E1] flex items-center gap-1">
            <ShieldCheck className="w-3 h-3 text-[#2563EB] shrink-0" />
            <span className="text-[#475569] font-semibold">ACCURACY:</span>
            <strong
              id={`hud-accuracy-pct-${panelKey}`}
              className="text-[#0F172A] font-extrabold"
              title={
                isMicroDisp
                  ? 'Micro-Displacement Regime (S < 0.10 m): graded by absolute U_95.45 rather than span-normalized NRMSE'
                  : '100% - Span-Normalized NRMSE'
              }
            >
              {isMicroDisp ? 'N/A (Micro-Disp)' : `${report.overallAccuracyPct.toFixed(2)}%`}
            </strong>
          </span>

          <span className="px-2 border-r border-[#CBD5E1] flex items-center gap-1">
            <span className="text-[#475569] font-semibold">U_95.45:</span>
            <strong id={`hud-u95-${panelKey}`} className="text-[#0F172A]">
              {u95Text}
            </strong>
            <span className="text-[#64748B]">
              (k={k95.toFixed(2)}, &nu;={nuEffStr})
            </span>
          </span>

          <span className="px-2 border-r border-[#CBD5E1] flex items-center gap-1">
            <span className="text-[#475569] font-semibold">NRMSE:</span>
            <strong id={`hud-nrmse-pct-${panelKey}`} className="text-[#0F172A]">
              {isMicroDisp
                ? 'N/A'
                : `${(report.spanNormalizedNrmsePct ?? report.nrmsePct).toFixed(2)}%`}
            </strong>
            <span className="text-[#64748B]">({absRmseText})</span>
          </span>

          <button
            id={`hud-max-error-btn-${panelKey}`}
            type="button"
            onClick={() => handleSelectPointOrFrame(report.worstFrameIndex)}
            className="px-2 border-r border-[#CBD5E1] flex items-center gap-1 hover:bg-[#EFF6FF] hover:text-[#1D4ED8] transition-colors cursor-pointer"
            title={`Click to scrub playhead to Peak Error Frame #${report.worstFrameIndex}`}
          >
            <span className="text-[#475569] font-semibold">MAX:</span>
            <strong className="text-[#DC2626]">{report.maxErrorPct.toFixed(2)}%</strong>
            <span className="text-[#2563EB] underline font-semibold">
              @ Fr {report.worstFrameIndex}
            </span>
          </button>

          <span
            id={`hud-grade-badge-${panelKey}`}
            className={`ml-2 px-1.5 py-0.2 border font-extrabold text-[9.5px] uppercase ${gradeStyle}`}
            title={cleanGradeLabel}
          >
            GRADE {report.metrologyGrade}
          </span>
        </div>

        <button
          id={`hud-audit-btn-${panelKey}`}
          type="button"
          onClick={() => handleTriggerAuditModal(panelKey)}
          className="px-2 py-0.5 bg-[#181B20] hover:bg-[#2563EB] text-white font-mono font-bold text-[9.5px] uppercase tracking-wider transition-colors shrink-0"
          title="Open Full NABL-141 / JCGM 100 Metrological Uncertainty & Conformity Audit (Alt+M)"
        >
          [AUDIT]
        </button>
      </div>
    );
  };

  // Unified Event-Time (tau) click-to-seek for 3D Stereo mode keyed by unique DerivedGraphPoint
  const handleSelectPointOrFrame = useCallback(
    (target: DerivedGraphPoint | number) => {
      if (typeof target !== 'number') {
        setSelectedStepKey(target.stepKey);
        if (
          analysisMode === '3d_stereo' &&
          onSelectEventTime &&
          target.eventTimeSec !== undefined &&
          Number.isFinite(target.eventTimeSec)
        ) {
          onSelectEventTime(
            target.eventTimeSec,
            target.sourceCam1Frame ?? target.frame,
            target.sourceCam2Frame
          );
          return;
        }
        onSelectFrame(target.sourceCam1Frame ?? target.frame);
        return;
      }

      const frame = target;
      if (analysisMode === '3d_stereo' && onSelectEventTime && activeTrack?.steps) {
        const matched = activeTrack.steps.find(
          (s) => (s.sourceCam1Frame ?? s.frame) === frame || s.frame === frame
        );
        if (matched?.stepKey) {
          setSelectedStepKey(matched.stepKey);
        }
        if (matched && matched.eventTimeSec !== undefined && Number.isFinite(matched.eventTimeSec)) {
          onSelectEventTime(
            matched.eventTimeSec,
            matched.sourceCam1Frame ?? matched.frame,
            matched.sourceCam2Frame ?? matched.cam2Frame
          );
          return;
        }
      }
      setSelectedStepKey(null);
      onSelectFrame(frame);
    },
    [analysisMode, onSelectEventTime, activeTrack, onSelectFrame]
  );

  // Available frames for t0 selector (chronologically ordered by Event-Time tau when fused)
  const availableFrames = useMemo(() => {
    if (!activeTrack?.steps) return [];
    return [...activeTrack.steps]
      .filter((s) => !s.rejected)
      .sort((a, b) => {
        if (a.eventTimeSec !== undefined || b.eventTimeSec !== undefined) {
          const dt = (a.eventTimeSec ?? a.time) - (b.eventTimeSec ?? b.time);
          if (Math.abs(dt) > 1e-9) return dt;
        }
        return a.frame - b.frame;
      });
  }, [activeTrack]);

  const effectiveT0Frame = referenceStep?.frame ?? (availableFrames[0]?.frame ?? 0);
  const effectiveT0Time = referenceStep?.eventTimeSec ?? referenceStep?.time ?? 0;

  // Export Vector SVG (1:1 shared telemetryChartRenderer parity with PDF when plotting vs time)
  const handleExportSVG = (themeOverride?: PublicationPlotTheme) => {
    const chosenTheme = themeOverride || publicationTheme;
    const svgString =
      activeSnapshot && varX === 't'
        ? renderTelemetryChartSVG(
            buildTelemetryChartModel(activeSnapshot, {
              channel: varY,
              plotStyleMode,
              normalizedScaleMode,
              showRawOverlay,
              referenceSensor: activeReferenceSensor,
              zoomDomainX,
            }),
            960,
            460,
            chosenTheme
          )
        : renderPublicationPlotSVG(
            activeTrack,
            internalConfig,
            derivedPoints,
            chosenTheme,
            panel1ErrorReport,
            panel2ErrorReport,
            analysisMode,
            { calibration, triangulation, fps }
          );
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${activeTrack?.name || 'telemetry'}_${varY}_vs_${varX}_${chosenTheme}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setIsExportMenuOpen(false);
  };

  // Export High-Resolution PNG (300 DPI rasterization from Vector SVG)
  const handleExportPNG300DPI = (themeOverride?: PublicationPlotTheme) => {
    const chosenTheme = themeOverride || publicationTheme;
    const svgString =
      activeSnapshot && varX === 't'
        ? renderTelemetryChartSVG(
            buildTelemetryChartModel(activeSnapshot, {
              channel: varY,
              plotStyleMode,
              normalizedScaleMode,
              showRawOverlay,
              referenceSensor: activeReferenceSensor,
              zoomDomainX,
            }),
            1200,
            560,
            chosenTheme
          )
        : renderPublicationPlotSVG(
            activeTrack,
            internalConfig,
            derivedPoints,
            chosenTheme,
            panel1ErrorReport,
            panel2ErrorReport,
            analysisMode,
            { calibration, triangulation, fps }
          );
    const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const scale = 3.125; // ~300 DPI equivalent (3750 x 2562 px)
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(1200 * scale);
      canvas.height = Math.round(820 * scale);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, 1200, 820);
        const pngUrl = canvas.toDataURL('image/png');
        const link = document.createElement('a');
        link.href = pngUrl;
        link.download = `${activeTrack?.name || 'telemetry'}_${varY}_vs_${varX}_${chosenTheme}_300dpi.png`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      }
      URL.revokeObjectURL(url);
    };
    img.src = url;
    setIsExportMenuOpen(false);
  };

  // Capture Publication-Light white-paper PNG directly from active PlotView vector SVG for Official PDF Reports
  const capturePublicationLightGraphSnapshots = React.useCallback(async (): Promise<ReportSnapshotItem[]> => {
    if (!activeTrack || !activeTrack.steps || activeTrack.steps.length < 2) return [];
    const svgString = renderPublicationPlotSVG(
      activeTrack,
      internalConfig,
      derivedPoints,
      'publication-light',
      panel1ErrorReport,
      panel2ErrorReport,
      analysisMode,
      { calibration, triangulation, fps }
    );
    const dataUrl = await new Promise<string | null>((resolve) => {
      try {
        const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(svgBlob);
        const img = new Image();
        const timer = setTimeout(() => {
          URL.revokeObjectURL(url);
          resolve(null);
        }, 3000);
        img.onload = () => {
          clearTimeout(timer);
          const canvas = document.createElement('canvas');
          canvas.width = 1400;
          canvas.height = 956;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL('image/png'));
          } else {
            URL.revokeObjectURL(url);
            resolve(null);
          }
        };
        img.onerror = () => {
          clearTimeout(timer);
          URL.revokeObjectURL(url);
          resolve(null);
        };
        img.src = url;
      } catch {
        resolve(null);
      }
    });
    if (!dataUrl) return [];

    const yAxisName = String(varY || 'y').toUpperCase();
    const xAxisName = String(varX || 't').toUpperCase();
    const splitSuffix =
      internalConfig.viewMode === 'dual-sync'
        ? ` & Panel 2 (${String(internalConfig.panel2TransformMode || 'abs').toUpperCase()})`
        : '';
    return [
      {
        id: `plot-light-${Date.now()}`,
        dataUrl,
        mimeType: 'image/png',
        width: 1400,
        height: 956,
        kind: 'trajectory-graph',
        title: `${yAxisName} vs. ${xAxisName}${splitSuffix} (Publication Light)`,
        caption: `Certified telemetry graph for ${activeTrack.name} rendered in IEEE/Defense Publication Light theme (${derivedPoints.length} samples).`,
        included: true,
        layout: 'full-1up',
      },
    ];
  }, [activeTrack, internalConfig, derivedPoints, panel1ErrorReport, panel2ErrorReport, varX, varY]);

  useEffect(() => {
    onRegisterGraphSnapshotGetter?.(capturePublicationLightGraphSnapshots);
  }, [capturePublicationLightGraphSnapshots, onRegisterGraphSnapshotGetter]);

  // Dual-panel horizontal splitter drag handler
  const handleStartDualSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingDualSplitRef.current = true;
    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!isDraggingDualSplitRef.current || !dualContainerRef.current) return;
      const rect = dualContainerRef.current.getBoundingClientRect();
      if (rect.height <= 0) return;
      const relY = moveEvent.clientY - rect.top;
      const pct = Math.max(15, Math.min(85, Math.round((relY / rect.height) * 100)));
      updateConfig({ dualGraphSplitPct: pct });
    };
    const handleMouseUp = () => {
      isDraggingDualSplitRef.current = false;
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  return (
    <div id="plot-view-container" className="flex flex-col h-full bg-white text-xs select-none relative overflow-hidden">
      {/* ======================== BAR 1: SINGLE COMPACT GRAPH HEADER BAR (32px, #F1F3F5) ======================== */}
      <div className="h-[32px] bg-[#F1F3F5] border-b border-[#DEE2E6] px-2 flex items-center justify-between gap-1.5 shrink-0">
        {/* Left: Plot Mode Tabs + Y-Axis Select + Swap + X-Axis Select */}
        <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto">
          <div
            id="plot-layout-mode-group"
            className="flex items-center border border-[#CBD5E1] rounded-[3px] bg-[#E2E8F0] p-0.5 h-[24px] shrink-0"
          >
            <button
              id="btn-layout-dual-sync"
              type="button"
              onClick={() => updateConfig({ viewMode: 'dual-sync' })}
              className={`px-2 h-[20px] rounded-[2px] text-[10.5px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'dual-sync'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:text-[#0F172A] hover:bg-white/60'
              }`}
              title="Synchronized Dual Panels — Panel 1 Signed Position/Displacement, Panel 2 Non-Negative Distance"
            >
              <SplitSquareVertical className="w-3 h-3" />
              <span>Dual Sync</span>
            </button>

            <button
              id="btn-layout-overlay"
              type="button"
              onClick={() => updateConfig({ viewMode: 'overlay' })}
              className={`px-2 h-[20px] rounded-[2px] text-[10.5px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'overlay'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:text-[#0F172A] hover:bg-white/60'
              }`}
              title="Overlay Signed Displacement and Non-Negative Distance on the same graph"
            >
              <Layers className="w-3 h-3" />
              <span>Overlay</span>
            </button>

            <button
              id="btn-layout-single"
              type="button"
              onClick={() => updateConfig({ viewMode: 'single' })}
              className={`px-2 h-[20px] rounded-[2px] text-[10.5px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'single'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:text-[#0F172A] hover:bg-white/60'
              }`}
              title="Single Configurable Plot (supports any X vs Y combination and curve fitting)"
            >
              <BarChart2 className="w-3 h-3" />
              <span>Single/XY</span>
            </button>

            <button
              id="btn-layout-multi-stack"
              type="button"
              onClick={() => updateConfig({ viewMode: 'multi-stack' })}
              className={`px-2 h-[20px] rounded-[2px] text-[10.5px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'multi-stack'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:text-[#0F172A] hover:bg-white/60'
              }`}
              title="Synchronized Multi-Channel Stack separated by physical unit family"
            >
              <Activity className="w-3 h-3" />
              <span>Stack</span>
            </button>

            <button
              id="btn-layout-sensor-strip"
              type="button"
              onClick={() => updateConfig({ viewMode: 'sensor-strip', plotStyleMode: 'sensor' })}
              className={`px-2 h-[20px] rounded-[2px] text-[10.5px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'sensor-strip'
                  ? 'bg-[#0F172A] text-white'
                  : 'text-[#334155] hover:text-[#0F172A] hover:bg-white/60'
              }`}
              title="Flight-Test Onboard Sensor Strip — Synchronized Displacement, Total Velocity |v|, and Acceleration/G-Load traces"
            >
              <Activity className="w-3 h-3" />
              <span>Sensor Strip</span>
            </button>

            <button
              id="btn-layout-6dof-grid"
              type="button"
              onClick={() => updateConfig({ viewMode: 'telemetry-6dof' })}
              className={`px-2 h-[20px] rounded-[2px] text-[10.5px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'telemetry-6dof'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:text-[#0F172A] hover:bg-white/60'
              }`}
              title="6-DOF Telemetry Grid showing all six channels (X, Y, Z, Roll, Pitch, Yaw)"
            >
              <Grid3X3 className="w-3 h-3" />
              <span>6-DOF Grid</span>
            </button>
          </div>

          {/* Dual Plot Mode Toggle: Engineering Sensor Trace (SI) vs. Normalized Shape Comparison */}
          <div
            id="plot-style-mode-group"
            className="flex items-center border border-[#CBD5E1] rounded-[3px] bg-white p-0.5 h-[24px] shrink-0"
            title="Switch between Engineering Sensor Trace (real SI units, zero baseline, ±1g ref, peak/min callouts) and Normalized shape comparison (% of Peak or 0–1)"
          >
            <button
              id="btn-plot-style-sensor"
              type="button"
              onClick={() => updateConfig({ plotStyleMode: 'sensor' })}
              className={`px-1.5 h-[18px] rounded-[2px] text-[10px] font-semibold transition-colors whitespace-nowrap ${
                !isNormalizedMode
                  ? 'bg-[#0F172A] text-white'
                  : 'text-[#475569] hover:text-[#0F172A]'
              }`}
            >
              Sensor Trace
            </button>
            <button
              id="btn-plot-style-normalized"
              type="button"
              onClick={() => updateConfig({ plotStyleMode: 'normalized' })}
              className={`px-1.5 h-[18px] rounded-[2px] text-[10px] font-semibold transition-colors whitespace-nowrap ${
                isNormalizedMode
                  ? 'bg-[#D97706] text-white'
                  : 'text-[#475569] hover:text-[#0F172A]'
              }`}
            >
              Normalized
            </button>
            {isNormalizedMode && (
              <select
                id="select-normalized-scale-mode"
                value={normalizedScaleMode}
                onChange={(e) =>
                  updateConfig({ normalizedScaleMode: e.target.value as 'pct_peak' | 'unit_0_1' })
                }
                className="ml-0.5 h-[18px] bg-[#FEF3C7] text-[#92400E] text-[9.5px] font-mono font-bold rounded-[2px] px-1 focus:outline-none cursor-pointer"
                title="Normalized scaling basis"
              >
                <option value="pct_peak">% Peak</option>
                <option value="unit_0_1">0–1</option>
              </select>
            )}
          </div>

          {/* Reference Onboard Sensor CSV Overlay Button */}
          <button
            id="btn-toggle-ref-sensor-panel"
            type="button"
            onClick={() => setShowSensorOverlayPanel((prev) => !prev)}
            className={`px-2 h-[24px] rounded-[3px] border text-[10px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeReferenceSensor?.active
                ? 'bg-[#A21CAF] text-white border-[#86198F]'
                : showSensorOverlayPanel
                  ? 'bg-[#0F172A] text-white border-[#0F172A]'
                  : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F8FAFC]'
            }`}
            title="Import onboard missile/IMU Reference Sensor CSV to overlay & compute RMSE, Max Error, Peak Lag (ms), and R²"
          >
            <Upload className="w-3 h-3" />
            <span>{activeReferenceSensor?.active ? 'Sensor CSV [ON]' : 'Ref Sensor CSV'}</span>
          </button>

          {/* Y-Axis Select + Y ± / |q| Quick Toggles + Swap + X-Axis Select + X ± / |q| Quick Toggles + Presets */}
          <div className="flex items-center gap-1 shrink-0">
            <div className="flex items-center gap-0.5 bg-white border border-[#CBD5E1] rounded-[3px] px-1 h-[24px]">
              <span className="text-[10px] font-mono font-bold text-[#2563EB]">Y:</span>
              <select
                id="plot-y-var-select"
                value={varY}
                onChange={(e) => updateConfig({ varY: e.target.value as PlotVariable })}
                className="bg-transparent text-[#1E293B] font-semibold focus:outline-none cursor-pointer text-[11px] max-w-[118px] truncate"
                title="Select Vertical (Y) Axis Channel"
              >
                <optgroup label="Translational Channels (m)">
                  <option value="x">ΔX Displacement (m)</option>
                  <option value="y">ΔY Displacement (m)</option>
                  {is3DOr6DofMode && <option value="z">ΔZ Displacement (m)</option>}
                  <option value="dropDepth">Vertical Drop Depth (m)</option>
                  <option value="xGlobal">Global X Position (m)</option>
                  <option value="yGlobal">Global Y Position (m)</option>
                  {is3DOr6DofMode && <option value="zGlobal">Global Z Position (m)</option>}
                </optgroup>
                {isSixDofMode && (
                  <>
                    <optgroup label="Rotational Channels (Attitude)">
                      <option value="roll">Roll φ ({angleUnit === 'rad' ? 'rad' : '°'})</option>
                      <option value="pitch">Pitch θ ({angleUnit === 'rad' ? 'rad' : '°'})</option>
                      <option value="yaw">Yaw ψ ({angleUnit === 'rad' ? 'rad' : '°'})</option>
                    </optgroup>
                    <optgroup label="Angular Rates & Acceleration">
                      <option value="omegaRoll">ω_Roll ({angleUnit === 'rad' ? 'rad/s' : '°/s'})</option>
                      <option value="omegaPitch">ω_Pitch ({angleUnit === 'rad' ? 'rad/s' : '°/s'})</option>
                      <option value="omegaYaw">ω_Yaw ({angleUnit === 'rad' ? 'rad/s' : '°/s'})</option>
                      <option value="alphaRoll">α_Roll ({angleUnit === 'rad' ? 'rad/s²' : '°/s²'})</option>
                      <option value="alphaPitch">α_Pitch ({angleUnit === 'rad' ? 'rad/s²' : '°/s²'})</option>
                      <option value="alphaYaw">α_Yaw ({angleUnit === 'rad' ? 'rad/s²' : '°/s²'})</option>
                    </optgroup>
                  </>
                )}
                <optgroup label="Derived Distance & Path Metrics (m)">
                  <option value="slantRange">Net Displacement |Δr| (m)</option>
                  <option value="pathLength">Total Path Distance s(t) (m)</option>
                  <option value="distX">|ΔX(t)| Distance (m)</option>
                  <option value="distY">|ΔY(t)| Distance (m)</option>
                  {is3DOr6DofMode && <option value="distZ">|ΔZ(t)| Distance (m)</option>}
                </optgroup>
                <optgroup label="Time">
                  <option value="t">t Relative Time (s)</option>
                </optgroup>
                <optgroup label={is3DOr6DofMode ? '3D Velocity & Acceleration' : '2D Velocity & Acceleration'}>
                  <option value="v">{is3DOr6DofMode ? 'v 3D Speed (m/s)' : 'v Speed (m/s)'}</option>
                  <option value="vx">vx Velocity (m/s)</option>
                  <option value="vy">vy Velocity (m/s)</option>
                  {is3DOr6DofMode && <option value="vz">vz Velocity (m/s)</option>}
                  <option value="a">{is3DOr6DofMode ? 'a 3D Accel (m/s²)' : 'a Accel (m/s²)'}</option>
                  <option value="ax">ax Accel (m/s²)</option>
                  <option value="ay">ay Accel (m/s²)</option>
                  {is3DOr6DofMode && <option value="az">az Accel (m/s²)</option>}
                </optgroup>
                <optgroup label="G-Load, Ballistics & Energy">
                  <option value="gForce">Resultant G-Force (g)</option>
                  <option value="gx">Gx Load Factor (g)</option>
                  <option value="gy">Gy Load Factor (g)</option>
                  {is3DOr6DofMode && <option value="gz">Gz Load Factor (g)</option>}
                  <option value="mach">Mach Number (M)</option>
                  <option value="flightPathAngle">Flight-Path Angle γ (°)</option>
                  <option value="headingAngle">Heading / Drift Angle (°)</option>
                  <option value="kineticEnergy">Kinetic Energy K (J)</option>
                  <option value="potentialEnergy">Potential Energy ΔPE (J)</option>
                  <option value="totalEnergy">Total Energy E (J)</option>
                </optgroup>
                <optgroup label="Metrology & Sensor Verification">
                  {activeReferenceSensor?.active && (
                    <option value="sensorResidual">Sensor Residual (Optical − Sensor)</option>
                  )}
                  <option value="errorPct">Instantaneous Error (%)</option>
                  <option value="reprojResidualPx">Reprojection Residual (px)</option>
                  {is3DOr6DofMode && <option value="triangulationSkewMm">3D Triangulation Skew (mm)</option>}
                </optgroup>
              </select>

              <button
                id="btn-quick-invert-y"
                type="button"
                onClick={handleToggleChannelPolarity}
                className={`px-1 h-[18px] rounded-[2px] font-mono text-[10px] font-bold transition-colors ${
                  isCurrentChannelInverted
                    ? 'bg-[#DC2626] text-white'
                    : 'text-[#475569] hover:bg-[#F1F5F9]'
                }`}
                title={`Invert Y Channel (${activeChannelKey.toUpperCase()}) Polarity (±)`}
              >
                ±
              </button>

              <button
                id="btn-quick-abs-y"
                type="button"
                onClick={() =>
                  updateConfig({
                    transformMode:
                      transformMode === 'abs' || activeChannelRule?.mode === 'abs_positive'
                        ? 'signed'
                        : 'abs',
                  })
                }
                className={`px-1 h-[18px] rounded-[2px] font-mono text-[10px] font-bold transition-colors ${
                  transformMode === 'abs' || activeChannelRule?.mode === 'abs_positive'
                    ? 'bg-[#2563EB] text-white'
                    : 'text-[#475569] hover:bg-[#F1F5F9]'
                }`}
                title="Toggle Positive Signed Rectification |Δq(t)| (Abs) on Vertical Y Axis"
              >
                |q|
              </button>
            </div>

            <button
              id="btn-swap-axes"
              type="button"
              onClick={handleSwapAxes}
              className="px-1.5 h-[24px] bg-white hover:bg-[#F8FAFC] border border-[#CBD5E1] rounded-[3px] text-[11px] font-semibold text-[#1E293B] flex items-center justify-center transition-colors shrink-0"
              title="Swap Horizontal (X) and Vertical (Y) Graph Axes"
            >
              <ArrowLeftRight className="w-3 h-3 text-[#2563EB]" />
            </button>

            <div className="flex items-center gap-0.5 bg-white border border-[#CBD5E1] rounded-[3px] px-1 h-[24px]">
              <span className="text-[10px] font-mono font-bold text-[#475569]">X:</span>
              <select
                id="plot-x-var-select"
                value={varX}
                onChange={(e) =>
                  updateConfig({
                    varX: e.target.value as GraphAxisVariable,
                    zoomDomainX: null,
                  })
                }
                className="bg-transparent text-[#1E293B] font-semibold focus:outline-none cursor-pointer text-[11px] max-w-[104px] truncate"
                title="Select Horizontal (X) Axis Variable (supports Time or any 6-DOF / Kinematic channel)"
              >
                <optgroup label="Time">
                  <option value="t">Time Δt (s)</option>
                </optgroup>
                <optgroup label="Translational Channels (m)">
                  <option value="x">ΔX Displacement (m)</option>
                  <option value="y">ΔY Displacement (m)</option>
                  {is3DOr6DofMode && <option value="z">ΔZ Displacement (m)</option>}
                  <option value="dropDepth">Vertical Drop Depth (m)</option>
                  <option value="xGlobal">Global X Position (m)</option>
                  <option value="yGlobal">Global Y Position (m)</option>
                  {is3DOr6DofMode && <option value="zGlobal">Global Z Position (m)</option>}
                </optgroup>
                {isSixDofMode && (
                  <>
                    <optgroup label="Rotational Channels (Attitude)">
                      <option value="roll">Roll φ ({angleUnit === 'rad' ? 'rad' : '°'})</option>
                      <option value="pitch">Pitch θ ({angleUnit === 'rad' ? 'rad' : '°'})</option>
                      <option value="yaw">Yaw ψ ({angleUnit === 'rad' ? 'rad' : '°'})</option>
                    </optgroup>
                    <optgroup label="Angular Rates & Acceleration">
                      <option value="omegaRoll">ω_Roll ({angleUnit === 'rad' ? 'rad/s' : '°/s'})</option>
                      <option value="omegaPitch">ω_Pitch ({angleUnit === 'rad' ? 'rad/s' : '°/s'})</option>
                      <option value="omegaYaw">ω_Yaw ({angleUnit === 'rad' ? 'rad/s' : '°/s'})</option>
                      <option value="alphaRoll">α_Roll ({angleUnit === 'rad' ? 'rad/s²' : '°/s²'})</option>
                      <option value="alphaPitch">α_Pitch ({angleUnit === 'rad' ? 'rad/s²' : '°/s²'})</option>
                      <option value="alphaYaw">α_Yaw ({angleUnit === 'rad' ? 'rad/s²' : '°/s²'})</option>
                    </optgroup>
                  </>
                )}
                <optgroup label="Derived Distance & Path Metrics (m)">
                  <option value="distX">|ΔX(t)| Distance (m)</option>
                  <option value="distY">|ΔY(t)| Distance (m)</option>
                  {is3DOr6DofMode && <option value="distZ">|ΔZ(t)| Distance (m)</option>}
                  {is3DOr6DofMode && <option value="slantRange">D₃D(t) 3D Magnitude (m)</option>}
                  <option value="pathLength">L(t) Path Length (m)</option>
                </optgroup>
                <optgroup label={is3DOr6DofMode ? '3D Velocity & Acceleration' : '2D Velocity & Acceleration'}>
                  <option value="vx">vx Velocity (m/s)</option>
                  <option value="vy">vy Velocity (m/s)</option>
                  {is3DOr6DofMode && <option value="vz">vz Velocity (m/s)</option>}
                  <option value="v">{is3DOr6DofMode ? 'v 3D Speed (m/s)' : 'v Speed (m/s)'}</option>
                  <option value="ax">ax Accel (m/s²)</option>
                  <option value="ay">ay Accel (m/s²)</option>
                  {is3DOr6DofMode && <option value="az">az Accel (m/s²)</option>}
                  <option value="a">{is3DOr6DofMode ? 'a 3D Accel (m/s²)' : 'a Accel (m/s²)'}</option>
                </optgroup>
                <optgroup label="Ballistics & Mechanical Energy">
                  <option value="mach">Mach Number (M)</option>
                  <option value="gForce">G-Force (g)</option>
                  <option value="kineticEnergy">Kinetic Energy K (J)</option>
                  <option value="potentialEnergy">Potential Energy U (J)</option>
                  <option value="totalEnergy">Total Energy E (J)</option>
                </optgroup>
                <optgroup label="Metrology & Error Diagnostics">
                  <option value="errorPct">Instantaneous Error (%)</option>
                  <option value="reprojResidualPx">Reprojection Residual (px)</option>
                  {is3DOr6DofMode && <option value="triangulationSkewMm">3D Triangulation Skew (mm)</option>}
                </optgroup>
              </select>

              <button
                id="btn-quick-invert-x"
                type="button"
                onClick={() => updateConfig({ invertVarX: !invertVarX, zoomDomainX: null })}
                className={`px-1 h-[18px] rounded-[2px] font-mono text-[10px] font-bold transition-colors ${
                  invertVarX
                    ? 'bg-[#DC2626] text-white'
                    : 'text-[#475569] hover:bg-[#F1F5F9]'
                }`}
                title="Invert Horizontal (X) Axis Sign (±)"
              >
                ±
              </button>

              <button
                id="btn-quick-abs-x"
                type="button"
                onClick={() =>
                  updateConfig({
                    transformModeX: transformModeX === 'abs' ? 'signed' : 'abs',
                    zoomDomainX: null,
                  })
                }
                className={`px-1 h-[18px] rounded-[2px] font-mono text-[10px] font-bold transition-colors ${
                  transformModeX === 'abs'
                    ? 'bg-[#2563EB] text-white'
                    : 'text-[#475569] hover:bg-[#F1F5F9]'
                }`}
                title="Toggle Positive Magnitude |q| on Horizontal (X) Axis"
              >
                |q|
              </button>
            </div>

            {/* Quick Research Plot Presets Selector */}
            <div className="hidden sm:flex items-center bg-white border border-[#CBD5E1] rounded-[3px] px-1 h-[24px]">
              <select
                id="research-plot-preset-select"
                value=""
                onChange={(e) => {
                  const preset = RESEARCH_PLOT_PRESETS.find((p) => p.id === e.target.value);
                  if (preset) {
                    updateConfig(preset.configUpdates);
                  }
                }}
                className="bg-transparent text-[#1E293B] font-semibold focus:outline-none cursor-pointer text-[10.5px] max-w-[118px] truncate"
                title="Quick Research Plot Presets (1-Click Aerospace & Parametric Plots)"
              >
                <option value="" disabled>
                  Presets...
                </option>
                {RESEARCH_PLOT_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id} title={preset.description}>
                    {preset.shortLabel}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Right: Active 6-DOF Quick Pills (X Y Z R P Y) + Parameters & Filter Popover Button + Export + Zoom */}
        <div className="flex items-center gap-1 shrink-0">
          <div
            id="six-channel-selector-bar"
            className="flex items-center border border-[#CBD5E1] rounded-[3px] bg-white p-0.5 gap-0.5 h-[24px]"
          >
            {visibleQuickChannels.map((ch) => {
              const isSelected =
                viewMode === 'multi-stack' ? selectedChannels.includes(ch) : varY === ch;
              const info = CHANNEL_DISPLAY_NAMES[ch];
              const shortChar =
                ch === 'roll' ? 'R' : ch === 'pitch' ? 'P' : ch === 'yaw' ? 'Y' : info.short;
              return (
                <button
                  key={ch}
                  id={`btn-channel-${ch}`}
                  type="button"
                  onClick={() => {
                    if (viewMode === 'multi-stack') {
                      handleToggleChannelInMultiStack(ch);
                    } else {
                      updateConfig({ varY: ch });
                    }
                  }}
                  className={`px-1.5 h-[18px] rounded-[2px] text-[10.5px] font-mono font-bold transition-colors whitespace-nowrap shrink-0 ${
                    isSelected
                      ? 'bg-[#2563EB] text-white'
                      : 'text-[#334155] hover:bg-[#F1F5F9]'
                  }`}
                  title={`${info.full} (${info.axis})`}
                >
                  {shortChar}
                </button>
              );
            })}
          </div>

          <button
            id="btn-toggle-graph-settings-drawer"
            type="button"
            onClick={() => updateConfig({ showSettingsDrawer: !showSettingsDrawer })}
            className={`px-2 h-[24px] rounded-[3px] border text-[11px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap ${
              showSettingsDrawer
                ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                : 'bg-white text-[#1E293B] border-[#CBD5E1] hover:bg-[#F8FAFC]'
            }`}
            title="Open Floating Parameters & Filter Inspector (Transform Mode, t0 Tare, NED/ENU Frame, Virtual Points, Savitzky-Golay / Butterworth Filter)"
          >
            <Sliders className="w-3 h-3" />
            <span>Parameters &amp; Filter</span>
          </button>

          {onSnapToReport && (
            <button
              id="btn-snap-plot-to-report"
              type="button"
              onClick={async () => {
                const snaps = await capturePublicationLightGraphSnapshots();
                if (snaps[0]) {
                  const { id: _id, included: _inc, layout: _lay, ...rest } = snaps[0];
                  onSnapToReport(rest);
                }
              }}
              className="px-2 h-[24px] rounded-[3px] bg-white hover:bg-blue-50 text-[#1E293B] hover:text-[#1D4ED8] border border-[#CBD5E1] hover:border-[#2563EB] text-[11px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap"
              title="Queue current graph in crisp Publication-Light white theme for the Official PDF Report"
            >
              <Camera className="w-3 h-3 text-[#2563EB]" />
              <span>+ Snap Graph</span>
            </button>
          )}

          {/* 1-Click Publication Plot Exporter */}
          <div className="relative">
            <button
              id="btn-export-publication-plot"
              type="button"
              onClick={() => setIsExportMenuOpen((prev) => !prev)}
              className="px-2 h-[24px] rounded-[3px] bg-white hover:bg-[#F8FAFC] text-[#1E293B] border border-[#CBD5E1] text-[11px] font-semibold flex items-center gap-1 transition-colors whitespace-nowrap"
              title="Export Publication-Grade Figure (High-Res 300 DPI PNG or Vector SVG in IEEE Light or Tactical Dark theme)"
            >
              <Download className="w-3 h-3 text-[#2563EB]" />
              <span>Export</span>
            </button>

            <div
              id="publication-export-popover"
              className={`${
                isExportMenuOpen ? 'block' : 'hidden'
              } absolute right-0 top-full mt-1 w-72 bg-white border border-[#CBD5E1] rounded-[3px] shadow-2xl p-2.5 z-50 text-[11px] text-[#1E293B]`}
            >
              <div className="flex items-center justify-between pb-1.5 mb-2 border-b border-[#E2E8F0]">
                <span className="font-bold text-[#0F172A]">Publication Figure Exporter</span>
                <button
                  type="button"
                  onClick={() => setIsExportMenuOpen(false)}
                  className="p-0.5 hover:bg-[#F1F5F9] rounded-[2px]"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="mb-2.5">
                <div className="font-semibold text-[10px] text-[#64748B] mb-1">
                  Select Figure Theme:
                </div>
                <div className="flex flex-col gap-1">
                  <label className="flex items-center gap-1.5 cursor-pointer p-1 rounded-[2px] hover:bg-[#F8FAFC]">
                    <input
                      type="radio"
                      name="pub-theme"
                      checked={publicationTheme === 'publication-light'}
                      onChange={() => updateConfig({ publicationTheme: 'publication-light' })}
                    />
                    <span className="font-semibold">
                      Publication Light (IEEE / Defense Report)
                    </span>
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer p-1 rounded-[2px] hover:bg-[#F8FAFC]">
                    <input
                      type="radio"
                      name="pub-theme"
                      checked={publicationTheme === 'tactical-dark'}
                      onChange={() => updateConfig({ publicationTheme: 'tactical-dark' })}
                    />
                    <span className="font-semibold">Tactical Dark (Workstation HUD)</span>
                  </label>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <button
                  id="btn-download-plot-png-300dpi"
                  type="button"
                  onClick={() => handleExportPNG300DPI(publicationTheme)}
                  className="w-full py-1.5 px-2 bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold rounded-[3px] flex items-center justify-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export High-Res PNG (300 DPI)</span>
                </button>
                <button
                  id="btn-download-plot-svg"
                  type="button"
                  onClick={() => handleExportSVG(publicationTheme)}
                  className="w-full py-1.5 px-2 bg-[#1E293B] hover:bg-[#0F172A] text-white font-semibold rounded-[3px] flex items-center justify-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export Vector SVG (Scalable)</span>
                </button>
              </div>
            </div>
          </div>

          <div className="flex items-center bg-white border border-[#CBD5E1] rounded-[3px] p-0.5 h-[24px]">
            <button
              id="btn-zoom-in"
              type="button"
              onClick={() => handleZoomX(0.75)}
              className="p-0.5 hover:bg-[#F1F5F9] text-[#1E293B] rounded-[2px]"
              title="Zoom In Horizontal Axis"
            >
              <ZoomIn className="w-3 h-3" />
            </button>
            <button
              id="btn-zoom-out"
              type="button"
              onClick={() => handleZoomX(1.35)}
              className="p-0.5 hover:bg-[#F1F5F9] text-[#1E293B] rounded-[2px]"
              title="Zoom Out Horizontal Axis"
            >
              <ZoomOut className="w-3 h-3" />
            </button>
            <button
              id="btn-pan-left"
              type="button"
              onClick={() => handlePanX(-1)}
              className="p-0.5 hover:bg-[#F1F5F9] text-[#1E293B] rounded-[2px]"
              title="Pan Left"
            >
              <ChevronLeft className="w-3 h-3" />
            </button>
            <button
              id="btn-pan-right"
              type="button"
              onClick={() => handlePanX(1)}
              className="p-0.5 hover:bg-[#F1F5F9] text-[#1E293B] rounded-[2px]"
              title="Pan Right"
            >
              <ChevronRight className="w-3 h-3" />
            </button>
            <button
              id="btn-reset-zoom"
              type="button"
              onClick={handleResetZoom}
              className="px-1 hover:bg-[#F1F5F9] text-[#1E293B] font-semibold text-[10px] flex items-center gap-0.5 rounded-[2px] whitespace-nowrap"
              title="Zoom to Fit / Reset Graph View"
            >
              <Maximize2 className="w-2.5 h-2.5" />
              <span>Fit</span>
            </button>
          </div>
        </div>
      </div>

      {/* ======================== BAR 2: ULTRA-SLIM TELEMETRY CONTEXT STRIP (24px, 11px Monospace) ======================== */}
      <div className="h-[24px] bg-[#F8FAFC] border-b border-[#DEE2E6] px-2.5 flex items-center justify-between gap-2 text-[10.5px] font-mono tabular-nums text-[#1E293B] shrink-0 overflow-x-auto">
        <div className="flex items-center gap-1.5 whitespace-nowrap">
          {/* One-Click Test Profile Selector */}
          <div
            id="plot-test-profile-group"
            className="flex items-center border border-[#CBD5E1] rounded-[2px] bg-white p-0.5 gap-0.5"
            title="Apply one-click Test Profile (Coordinate preset, Release boundary, Filter & default verification suite)"
          >
            {(
              [
                { id: 'drop_test', label: 'Drop' },
                { id: 'ballistic', label: 'Ballistic' },
                { id: 'six_dof', label: '6-DOF' },
              ] as const
            ).map((prof) => (
              <button
                key={prof.id}
                id={`btn-test-profile-${prof.id}`}
                type="button"
                onClick={() => handleSelectTestProfile(prof.id)}
                className={`px-1.5 rounded-[2px] text-[9.5px] font-sans font-bold transition-colors cursor-pointer ${
                  activeTestProfile === prof.id
                    ? 'bg-[#0F172A] text-white'
                    : 'text-[#475569] hover:bg-[#F1F5F9]'
                }`}
              >
                {prof.label}
              </button>
            ))}
          </div>

          {/* Live Coordinate & Sign Convention Preset Selector */}
          <select
            id="select-quick-coord-preset"
            value={activeCoordConv.preset}
            onChange={(e) => handleSelectCoordinatePreset(e.target.value as CoordinateConventionPreset)}
            className="h-[19px] bg-white border border-[#CBD5E1] rounded-[2px] px-1 text-[10px] font-mono font-bold text-[#0F172A] cursor-pointer"
            title={`Coordinate & Sign Convention: ${activeCoordConv.label} (${activeCoordConv.shortTag})`}
          >
            <option value="AEROSPACE_NED">NED (+Z↓)</option>
            <option value="RANGE_ENU">ENU (+Z↑)</option>
            <option value="OPTICAL_2D_Y_DOWN">2D Y-Down (+Y↓)</option>
            <option value="OPTICAL_2D_Y_UP">2D Y-Up (+Y↑)</option>
            <option value="CUSTOM">Custom ({activeCoordConv.shortTag})</option>
          </select>

          {/* Kinematic vs Onboard IMU Specific Force (a - g) Toggle */}
          <button
            id="btn-toggle-accel-frame-mode"
            type="button"
            onClick={() =>
              updateConfig({
                accelFrameMode:
                  activeAccelMode === 'specific_force_imu' ? 'kinematic' : 'specific_force_imu',
              })
            }
            className={`px-1.5 h-[19px] rounded-[2px] border text-[9.5px] font-bold transition-colors cursor-pointer ${
              activeAccelMode === 'specific_force_imu'
                ? 'bg-[#7C3AED] text-white border-[#6D28D9]'
                : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F1F5F9]'
            }`}
            title="Toggle Inertial Kinematic Acceleration (0g at rest, ±1g in free-fall) vs. Onboard IMU Specific Force (a − g: +1g at rest, 0g in free-fall)"
          >
            {activeAccelMode === 'specific_force_imu' ? 'IMU (a−g)' : 'Kinematic a'}
          </button>

          <span className="text-[#CBD5E1]">|</span>
          <span className="flex items-center gap-1">
            <span>
              t0: <strong className="text-[#0F172A]">F#{effectiveT0Frame} ({effectiveT0Time.toFixed(3)}s)</strong>
            </span>
            <button
              type="button"
              onClick={() =>
                updateConfig({
                  referenceFrameT0: currentFrame,
                  relativeToOrigin: true,
                  useRelativeTime: true,
                })
              }
              className="px-1 bg-[#E2E8F0] hover:bg-[#2563EB] hover:text-white text-[#1E293B] rounded-[2px] text-[10px] font-semibold transition-colors"
              title="Tare / Re-zero telemetry to current video frame"
            >
              [Set t0]
            </button>
            <button
              id="btn-toggle-drop-rest-t0"
              type="button"
              onClick={() => {
                const nextMode: ReleaseBoundaryMode = isRestClamped ? 'free' : 'rest_clamped';
                updateConfig({
                  releaseMode: nextMode,
                  releaseFromRestAtT0: nextMode === 'rest_clamped',
                });
              }}
              className={`px-1.5 rounded-[2px] text-[10px] font-semibold transition-colors cursor-pointer ${
                isRestClamped
                  ? 'bg-[#0F172A] text-white'
                  : 'bg-[#E2E8F0] hover:bg-[#CBD5E1] text-[#1E293B]'
              }`}
              title="Release Boundary Mode (independent of Origin Tare): Free uses 2nd-order forward difference; Rest-Clamped enforces v(t0)=0 with spike-free quadratic boundary acceleration"
            >
              Release: {isRestClamped ? 'Rest v(t₀)=0' : 'Free (2nd-Ord)'}
            </button>
            {!isRestClamped &&
              activeSnapshot &&
              activeSnapshot.firstStepRawSpeedMps !== null &&
              activeSnapshot.firstStepRawSpeedMps > 0.01 && (
                <span
                  id="badge-free-release-v0-diag"
                  className="px-1.5 py-0.2 bg-[#FEF3C7] border border-[#F59E0B] text-[#92400E] rounded-[2px] text-[9.5px] font-mono"
                  title="Why v(t₀) ≠ 0 in Free mode: 2nd-order finite difference across initial frames reflects raw 1st-step motion plus sub-pixel click jitter (±σv). Switch to 'Rest v(t₀)=0' for stationary drop releases."
                >
                  v₀={activeSnapshot.firstStepRawSpeedMps.toFixed(2)} m/s
                  {activeSnapshot.summary.velocityJitterUncertaintyMps != null
                    ? ` (±σv ${activeSnapshot.summary.velocityJitterUncertaintyMps.toFixed(2)})`
                    : ''}
                </span>
              )}
          </span>
          <span className="text-[#CBD5E1]">|</span>
          <button
            type="button"
            onClick={() => updateConfig({ showSettingsDrawer: !showSettingsDrawer })}
            className="hover:text-[#2563EB] transition-colors cursor-pointer"
            title="Click to configure Savitzky-Golay, Zero-Phase Butterworth, or SAE J211/1 CFC signal filter"
          >
            Filter:{' '}
            <strong className="text-[#0F172A]">
              {activeSnapshot?.filter.basisLabel ?? 'Raw'}
            </strong>
          </button>
          {filterConfig?.type !== 'raw' && (
            <button
              id="btn-toggle-raw-overlay"
              type="button"
              onClick={() => updateConfig({ showRawOverlay: !showRawOverlay })}
              className={`px-1.5 rounded-[2px] text-[10px] font-semibold transition-colors cursor-pointer ${
                showRawOverlay
                  ? 'bg-[#475569] text-white'
                  : 'bg-[#E2E8F0] hover:bg-[#CBD5E1] text-[#334155]'
              }`}
              title="Overlay faint unfiltered RAW trace behind active filtered engineering trace"
            >
              Raw: {showRawOverlay ? 'ON' : 'OFF'}
            </button>
          )}
          <span className="text-[#CBD5E1]">|</span>
          <button
            id="btn-toggle-error-envelope"
            type="button"
            onClick={() => updateConfig({ showUncertaintyBand: !showUncertaintyBand })}
            className="hover:text-[#2563EB] transition-colors cursor-pointer"
            title="Show Error % Envelope (±1σ / %) & Parametric Uncertainty Crosshairs"
          >
            ±1σ: <strong className="text-[#0F172A]">{showUncertaintyBand ? 'ON' : 'OFF'}</strong>
          </button>

          {activeTrack?.overallMinClearance && (
            <>
              <span className="text-[#CBD5E1]">|</span>
              <button
                id="badge-min-store-clearance"
                type="button"
                onClick={() => handleSelectPointOrFrame(activeTrack.overallMinClearance!.closestApproachFrame)}
                className="text-[#D97706] hover:underline font-semibold cursor-pointer"
                title="Minimum Store-to-Pylon Clearance Envelope — Click to jump to Frame of Closest Approach"
              >
                Min Clear: {(activeTrack.overallMinClearance.minDistanceMeters * 1000).toFixed(1)}mm @F#
                {activeTrack.overallMinClearance.closestApproachFrame}
              </button>
            </>
          )}
        </div>

        {/* Live Cursor Readout on Right */}
        <div className="hidden xl:flex items-center gap-1.5 whitespace-nowrap text-[10.5px] text-[#475569]">
          {inspectedPoint ? (
            <>
              <span>
                F#{inspectedPoint.frame} ({inspectedPoint.relTime?.toFixed(3) ?? '0.000'}s)
              </span>
              <span>·</span>
              <span>
                Signed:{' '}
                <strong className="text-[#0F172A]">
                  {inspectedPoint.ySigned !== null ? inspectedPoint.ySigned.toFixed(4) : 'GAP'} {yUnit}
                </strong>
              </span>
              <span>·</span>
              <span>
                |{varY.toUpperCase()}|:{' '}
                <strong className="text-[#2563EB]">
                  {inspectedPoint.yAbs !== null ? inspectedPoint.yAbs.toFixed(4) : 'GAP'} {yUnit}
                </strong>
              </span>
              {inspectedPoint.rmsePx !== null && (
                <>
                  <span>·</span>
                  <span>RMS: {inspectedPoint.rmsePx.toFixed(2)}px</span>
                </>
              )}
            </>
          ) : (
            <span>Hover chart to inspect</span>
          )}
        </div>
      </div>

      {/* ======================== BAR 3: 1-CLICK TRANSLATIONAL QUICK-GRAPH BAR + LIVE KPI STRIP ======================== */}
      <div
        id="plot-translational-quick-bar"
        className="min-h-[24px] bg-white border-b border-[#DEE2E6] px-2.5 py-0.5 flex items-center justify-between gap-2 text-[10px] shrink-0 overflow-x-auto"
      >
        <div className="flex items-center gap-1 whitespace-nowrap">
          {(
            [
              { id: 'pathLength', label: 'Path s(t)', varY: 'pathLength' as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              { id: 'netDisp', label: 'Net |Δr|', varY: 'slantRange' as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              { id: 'dropDepth', label: 'Drop Depth', varY: 'dropDepth' as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              { id: 'speed', label: 'Speed |v|', varY: 'v' as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              { id: 'velComp', label: is3DOr6DofMode ? 'Vel Vz' : 'Vel Vy', varY: (is3DOr6DofMode ? 'vz' : 'vy') as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              { id: 'accelG', label: 'Accel / G', varY: 'gForce' as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              { id: 'compG', label: is3DOr6DofMode ? 'Comp Gz' : 'Comp Gy', varY: (is3DOr6DofMode ? 'gz' : 'gy') as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              { id: 'speedDrop', label: 'Speed vs Drop', varY: 'v' as PlotVariable, varX: 'dropDepth' as GraphAxisVariable, mode: 'single' as GraphViewLayout },
              ...(activeReferenceSensor?.active
                ? [{ id: 'sensorRes', label: 'Sensor Residual', varY: 'sensorResidual' as PlotVariable, varX: 't' as GraphAxisVariable, mode: 'single' as GraphViewLayout }]
                : []),
            ]
          ).map((q) => {
            const isSelected = varY === q.varY && varX === q.varX && viewMode === q.mode;
            return (
              <button
                key={q.id}
                id={`btn-quick-graph-${q.id}`}
                type="button"
                onClick={() =>
                  updateConfig({
                    varY: q.varY,
                    varX: q.varX,
                    viewMode: q.mode,
                    transformMode: 'signed',
                    zoomDomainX: null,
                    zoomDomainY: null,
                  })
                }
                className={`px-1.5 py-0.5 rounded-[2px] border font-semibold transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                    : 'bg-[#F8FAFC] text-[#334155] border-[#CBD5E1] hover:bg-[#EFF6FF] hover:text-[#1D4ED8]'
                }`}
              >
                {q.label}
              </button>
            );
          })}
        </div>

        {activeSnapshot && (
          <div
            id="plot-translational-kpi-strip"
            className="flex items-center gap-2 font-mono tabular-nums text-[10px] text-[#334155] whitespace-nowrap"
          >
            <span>
              Path s: <strong className="text-[#0F172A]">{activeSnapshot.summary.pathLengthM.toFixed(3)}m</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Net |Δr|: <strong className="text-[#1D4ED8]">{activeSnapshot.summary.netDisplacementM.toFixed(3)}m</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Drop: <strong className="text-[#047857]">{activeSnapshot.summary.dropHeightM.toFixed(3)}m</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Drift: <strong className="text-[#B45309]">{activeSnapshot.summary.horizontalDriftM.toFixed(3)}m</strong>
            </span>
          </div>
        )}
      </div>

      {/* ======================== FLOATING PARAMETERS & FILTER POPOVER OVERLAY (MOUNTED IN DOM, z-50 max-h-[75vh]) ======================== */}
      <div
        id="graph-settings-drawer"
        className={`${
          showSettingsDrawer ? 'block' : 'hidden'
        } absolute right-2 top-[56px] w-[720px] max-w-[calc(100%-16px)] max-h-[75vh] overflow-y-auto bg-white border border-[#CBD5E1] rounded-[3px] shadow-2xl p-3 z-50 text-[11px] text-[#1E293B]`}
      >
        <div className="flex items-center justify-between pb-2 mb-2.5 border-b border-[#E2E8F0]">
          <div className="flex items-center gap-2">
            <Sliders className="w-3.5 h-3.5 text-[#2563EB]" />
            <span className="font-bold text-[12px] text-[#0F172A]">
              Telemetry Parameters, Reference Frame &amp; Signal Conditioning
            </span>
          </div>
          <button
            type="button"
            onClick={() => updateConfig({ showSettingsDrawer: false })}
            className="px-2 py-0.5 bg-[#F1F3F5] hover:bg-[#E2E8F0] border border-[#CBD5E1] rounded-[2px] text-[10.5px] font-semibold text-[#1E293B] flex items-center gap-1"
          >
            <X className="w-3 h-3" />
            <span>Close</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {/* SECTION 1: TRANSFORM MODE & ROTATIONAL / FIT OPTIONS */}
          <div className="bg-[#F8FAFC] border border-[#DEE2E6] rounded-[3px] p-2.5 flex flex-col gap-2">
            <div className="font-bold text-[#0F172A] border-b border-[#E2E8F0] pb-1">
              1. Transform Mode &amp; Curve Fit
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-[10px] font-semibold text-[#475569]">
                Position-to-Distance Transformation:
              </span>
              <div
                id="plot-transform-mode-group"
                className="grid grid-cols-2 gap-1 bg-white border border-[#CBD5E1] rounded-[3px] p-1"
              >
                <button
                  id="btn-transform-signed"
                  type="button"
                  onClick={() => updateConfig({ transformMode: 'signed' })}
                  className={`px-2 py-1 rounded-[2px] text-[10.5px] font-semibold transition-colors ${
                    transformMode === 'signed'
                      ? 'bg-[#2563EB] text-white'
                      : 'text-[#1E293B] hover:bg-[#F1F5F9]'
                  }`}
                >
                  Signed (+/-)
                </button>
                <button
                  id="btn-transform-abs"
                  type="button"
                  onClick={() => updateConfig({ transformMode: 'abs', panel2TransformMode: 'abs' })}
                  className={`px-2 py-1 rounded-[2px] text-[10.5px] font-semibold transition-colors ${
                    transformMode === 'abs'
                      ? 'bg-[#2563EB] text-white'
                      : 'text-[#1E293B] hover:bg-[#F1F5F9]'
                  }`}
                >
                  |Δq(t)| Abs
                </button>
                <button
                  id="btn-transform-magnitude"
                  type="button"
                  disabled={!isVectorOrPathTransformAllowed(varY, 'magnitude')}
                  onClick={() =>
                    updateConfig({ transformMode: 'magnitude', panel2TransformMode: 'magnitude' })
                  }
                  className={`px-2 py-1 rounded-[2px] text-[10.5px] font-semibold transition-colors ${
                    !isVectorOrPathTransformAllowed(varY, 'magnitude')
                      ? 'text-[#94A3B8] cursor-not-allowed bg-[#F8FAFC]'
                      : transformMode === 'magnitude'
                      ? 'bg-[#2563EB] text-white'
                      : 'text-[#1E293B] hover:bg-[#F1F5F9]'
                  }`}
                >
                  3D Mag D₃D(t)
                </button>
                <button
                  id="btn-transform-path-length"
                  type="button"
                  disabled={!isVectorOrPathTransformAllowed(varY, 'path_length')}
                  onClick={() =>
                    updateConfig({ transformMode: 'path_length', panel2TransformMode: 'path_length' })
                  }
                  className={`px-2 py-1 rounded-[2px] text-[10.5px] font-semibold transition-colors ${
                    !isVectorOrPathTransformAllowed(varY, 'path_length')
                      ? 'text-[#94A3B8] cursor-not-allowed bg-[#F8FAFC]'
                      : transformMode === 'path_length'
                      ? 'bg-[#2563EB] text-white'
                      : 'text-[#1E293B] hover:bg-[#F1F5F9]'
                  }`}
                >
                  Path Length L(t)
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1.5 items-center pt-1">
              <span className="font-semibold text-[#475569]">Angle Wrapping:</span>
              <div className="flex items-center gap-1">
                <select
                  id="select-angle-wrap-mode"
                  value={angleWrapMode}
                  onChange={(e) => updateConfig({ angleWrapMode: e.target.value as AngleWrapMode })}
                  className="flex-1 bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
                >
                  <option value="unwrapped">Unwrapped (±180° Cont.)</option>
                  <option value="shortest">Shortest [-180°,+180°]</option>
                </select>
                <button
                  id="btn-toggle-angle-unit"
                  type="button"
                  onClick={() => updateConfig({ angleUnit: angleUnit === 'deg' ? 'rad' : 'deg' })}
                  className="px-1.5 py-0.5 bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] rounded-[2px] font-mono font-bold text-[#1E293B]"
                >
                  {angleUnit === 'deg' ? 'deg' : 'rad'}
                </button>
              </div>

              <span className="font-semibold text-[#475569]">Polynomial Curve Fit:</span>
              <select
                id="plot-fit-type-select"
                value={fitType}
                onChange={(e) => updateConfig({ fitType: e.target.value as FitType })}
                className="bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
              >
                <option value="none">None</option>
                <option value="linear">Linear</option>
                <option value="parabolic">Parabolic</option>
                <option value="cubic">Cubic</option>
              </select>
            </div>
          </div>

          {/* SECTION 2: REFERENCE ORIGIN (t0 TARE) */}
          <div
            id="plot-t0-reference-bar"
            className="bg-[#F8FAFC] border border-[#DEE2E6] rounded-[3px] p-2.5 flex flex-col gap-2"
          >
            <div className="font-bold text-[#0F172A] border-b border-[#E2E8F0] pb-1 flex items-center justify-between">
              <span>2. Reference Origin (t₀ Tare)</span>
              <label className="flex items-center gap-1 cursor-pointer text-[10.5px] font-semibold text-[#1E293B]">
                <input
                  id="chk-relative-to-origin"
                  type="checkbox"
                  checked={relativeToOrigin}
                  onChange={(e) => updateConfig({ relativeToOrigin: e.target.checked })}
                />
                <span>Rel Δq(t)</span>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-1.5 items-center">
              <span className="font-semibold text-[#475569]">Reference Frame t₀:</span>
              <select
                id="select-reference-frame-t0"
                value={referenceFrameT0 === null ? 'auto' : String(referenceFrameT0)}
                onChange={(e) => {
                  const val = e.target.value;
                  updateConfig({
                    referenceFrameT0: val === 'auto' ? null : parseInt(val, 10),
                    relativeToOrigin: true,
                  });
                }}
                className="bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-mono font-semibold text-[#1E293B]"
              >
                <option value="auto">
                  Start (F#{availableFrames[0]?.frame ?? 0},{' '}
                  {availableFrames[0]?.time?.toFixed(3) ?? '0.000'}s)
                </option>
                {availableFrames.map((s) => (
                  <option key={s.frame} value={String(s.frame)}>
                    Frame #{s.frame} ({s.time.toFixed(3)}s)
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1.5 pt-1">
              <button
                id="btn-set-t0-current"
                type="button"
                onClick={() =>
                  updateConfig({
                    referenceFrameT0: currentFrame,
                    relativeToOrigin: true,
                    useRelativeTime: true,
                  })
                }
                className="flex-1 py-1 px-2 bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-[3px] text-[10.5px] font-semibold transition-colors"
              >
                Set t₀ = Current (#{currentFrame})
              </button>

              <button
                id="btn-reset-t0"
                type="button"
                onClick={() =>
                  updateConfig({
                    referenceFrameT0: null,
                    relativeToOrigin: true,
                    useRelativeTime: true,
                  })
                }
                className="py-1 px-2 bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] text-[#1E293B] rounded-[3px] text-[10.5px] font-semibold flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset t₀</span>
              </button>
            </div>
            <div className="pt-1.5 border-t border-[#E2E8F0] flex flex-col gap-1.5 text-[10.5px] text-[#1E293B]">
              <div className="font-bold text-[#0F172A]">Release Boundary Condition (Independent of Tare):</div>
              <div className="grid grid-cols-2 gap-1">
                <button
                  id="btn-release-mode-free"
                  type="button"
                  onClick={() => updateConfig({ releaseMode: 'free', releaseFromRestAtT0: false })}
                  className={`py-1 px-1.5 rounded-[2px] border text-[10px] font-semibold transition-colors ${
                    !isRestClamped
                      ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                      : 'bg-white text-[#1E293B] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                  }`}
                >
                  Free (2nd-Order Diff)
                </button>
                <button
                  id="chk-release-from-rest-t0"
                  type="button"
                  onClick={() => updateConfig({ releaseMode: 'rest_clamped', releaseFromRestAtT0: true })}
                  className={`py-1 px-1.5 rounded-[2px] border text-[10px] font-semibold transition-colors ${
                    isRestClamped
                      ? 'bg-[#0F172A] text-white border-[#0F172A]'
                      : 'bg-white text-[#1E293B] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                  }`}
                >
                  Rest-Clamped v(t₀)=0
                </button>
              </div>
              <span className="text-[9.5px] text-[#475569] leading-tight">
                {isRestClamped
                  ? 'Stationary drop-test mode: enforces v(t₀)=0 with spike-free constrained quadratic acceleration across [t₀, t₀+1, t₀+2].'
                  : 'Moving / mid-flight mode: never clamps v(t₀); computes 2nd-order forward difference with ±σv jitter uncertainty.'}
              </span>
            </div>
          </div>

          {/* SECTION 3: AEROSPACE FRAME & 6-DOF SIGN & DIRECTION MATRIX */}
          <div className="bg-[#F8FAFC] border border-[#DEE2E6] rounded-[3px] p-2.5 flex flex-col gap-2 md:col-span-2">
            <div className="font-bold text-[#0F172A] border-b border-[#E2E8F0] pb-1 flex flex-wrap items-center justify-between gap-2">
              <span>3. Aerospace Frame &amp; 6-DOF Missile Body Sign &amp; Direction Matrix</span>
              <div className="flex items-center gap-1">
                <button
                  id="btn-preset-missile-ned"
                  type="button"
                  onClick={() => handleApplySignConventionPreset('NED_Z_DOWN')}
                  className={`px-2 py-0.5 rounded-[2px] font-semibold border text-[10px] transition-colors ${
                    coordConvention === 'NED_Z_DOWN'
                      ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                      : 'bg-white text-[#1E293B] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                  }`}
                  title="Aerospace Missile Body (NED: X+ Towards Nose, Y+ Towards Right, Z+ Downwards, Roll+ Right, Pitch+ Nose Up, Yaw+ Right)"
                >
                  Missile Body NED (Default)
                </button>
                <button
                  id="btn-preset-cartesian-enu"
                  type="button"
                  onClick={() => handleApplySignConventionPreset('ENU_Z_UP')}
                  className={`px-2 py-0.5 rounded-[2px] font-semibold border text-[10px] transition-colors ${
                    coordConvention === 'ENU_Z_UP'
                      ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                      : 'bg-white text-[#1E293B] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                  }`}
                  title="Standard Cartesian / ENU (X+ Forward, Y+ Left/Up, Z+ Up)"
                >
                  Standard Cartesian (ENU)
                </button>
                <button
                  id="btn-invert-channel-polarity"
                  type="button"
                  onClick={handleToggleChannelPolarity}
                  className={`px-2 py-0.5 rounded-[2px] font-semibold border text-[10px] transition-colors ${
                    isCurrentChannelInverted
                      ? 'bg-[#DC2626] text-white border-[#B91C1C]'
                      : 'bg-white text-[#1E293B] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                  }`}
                >
                  Invert {activeChannelKey.toUpperCase()} (±)
                  {isCurrentChannelInverted ? ' [ON]' : ''}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-center pb-1">
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-[#475569] whitespace-nowrap">Sign Preset:</span>
                <select
                  id="select-coord-convention"
                  value={activeCoordConv.preset}
                  onChange={(e) =>
                    handleSelectCoordinatePreset(e.target.value as CoordinateConventionPreset)
                  }
                  className="flex-1 bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
                >
                  <option value="AEROSPACE_NED">Aerospace NED (+X Fwd, +Z Down)</option>
                  <option value="RANGE_ENU">Range ENU (+X Fwd, +Z Up)</option>
                  <option value="OPTICAL_2D_Y_DOWN">Optical 2D (+X Right, +Y Down)</option>
                  <option value="OPTICAL_2D_Y_UP">Optical 2D (+X Right, +Y Up)</option>
                  <option value="CUSTOM">Custom Axis Sign Overrides</option>
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-[#475569] whitespace-nowrap">Accel Mode:</span>
                <select
                  id="select-accel-frame-mode"
                  value={activeAccelMode}
                  onChange={(e) => updateConfig({ accelFrameMode: e.target.value as AccelFrameMode })}
                  className="flex-1 bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
                >
                  <option value="kinematic">Kinematic a (0g rest, ±1g free-fall)</option>
                  <option value="specific_force_imu">Onboard IMU (a − g: +1g rest, 0g free-fall)</option>
                </select>
              </div>

              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1 cursor-pointer font-semibold text-[#1E293B] text-[10px]">
                  <input
                    id="chk-theoretical-freefall-ref"
                    type="checkbox"
                    checked={showTheoreticalFreeFallRef}
                    onChange={(e) => updateConfig({ showTheoreticalFreeFallRef: e.target.checked })}
                  />
                  <span>½gt² / √(2gh) Vacuum Ref</span>
                </label>
              </div>
            </div>

            {/* Custom Axis Polarity & Vertical Drop Axis Controls */}
            <div className="flex flex-wrap items-center gap-2 bg-white border border-[#CBD5E1] rounded-[2px] px-2 py-1 text-[10px]">
              <span className="font-bold text-[#0F172A]">Axis Polarity ({activeCoordConv.shortTag}):</span>
              {(
                [
                  { key: 'signX', label: 'X' },
                  { key: 'signY', label: 'Y' },
                  { key: 'signZ', label: 'Z' },
                ] as const
              ).map((ax) => (
                <button
                  key={ax.key}
                  id={`btn-custom-${ax.key}`}
                  type="button"
                  onClick={() =>
                    handleUpdateCustomCoordinateConvention({
                      [ax.key]: activeCoordConv[ax.key] === 1 ? -1 : 1,
                    })
                  }
                  className={`px-1.5 py-0.5 rounded-[2px] font-mono font-bold border cursor-pointer ${
                    activeCoordConv[ax.key] === -1
                      ? 'bg-[#DC2626] text-white border-[#B91C1C]'
                      : 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]'
                  }`}
                >
                  {activeCoordConv[ax.key] === 1 ? `+${ax.label}` : `-${ax.label}`}
                </button>
              ))}
              <span className="text-[#CBD5E1]">|</span>
              <span className="font-semibold text-[#475569]">Drop Axis:</span>
              <button
                type="button"
                onClick={() =>
                  handleUpdateCustomCoordinateConvention({
                    verticalAxis: activeCoordConv.verticalAxis === 'Y' ? 'Z' : 'Y',
                  })
                }
                className="px-1.5 py-0.5 rounded-[2px] font-mono font-bold bg-[#F1F5F9] border border-[#CBD5E1] text-[#0F172A] cursor-pointer"
              >
                {activeCoordConv.verticalAxis} ({activeCoordConv.positiveDown ? '+Down' : '+Up'})
              </button>
              <button
                type="button"
                onClick={() =>
                  handleUpdateCustomCoordinateConvention({
                    positiveDown: !activeCoordConv.positiveDown,
                  })
                }
                className="px-1.5 py-0.5 rounded-[2px] font-semibold bg-[#F1F5F9] border border-[#CBD5E1] text-[#0F172A] cursor-pointer"
              >
                Flip Drop Sign
              </button>
            </div>

              {isSixDofMode && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-center">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-[#475569] whitespace-nowrap">Ref Frame:</span>
                    <select
                      id="select-relative-reference-frame"
                      value={referenceFrameMode}
                      onChange={(e) =>
                        updateConfig({
                          referenceFrameMode: e.target.value as
                            | 'M_wrt_L'
                            | 'M_wrt_A'
                            | 'L_wrt_A'
                            | 'camera_world',
                        })
                      }
                      className="flex-1 bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
                    >
                      <option value="M_wrt_L">Missile rel. Launcher (M wrt L)</option>
                      <option value="M_wrt_A">Missile rel. Aircraft (M wrt A)</option>
                      <option value="L_wrt_A">Launcher rel. Aircraft (L wrt A)</option>
                      <option value="camera_world">Camera / World Frame</option>
                    </select>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-[#475569] whitespace-nowrap">Virtual Pt:</span>
                    <select
                      id="select-virtual-critical-point"
                      value={activeVirtualPointId || 'vp-cg'}
                      onChange={(e) => updateConfig({ activeVirtualPointId: e.target.value })}
                      className="flex-1 bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
                    >
                      {(
                        activeTrack?.virtualPointsCatalog || [
                          { id: 'vp-cg', name: 'Missile CG', x: 0, y: 0, z: 0 },
                          { id: 'vp-nose', name: 'Nose Tip', x: 1.85, y: 0, z: 0 },
                          { id: 'vp-fin-upper', name: 'Aft Upper Fin Tip', x: -1.45, y: 0.28, z: 0 },
                          { id: 'vp-tail', name: 'Tail Boattail', x: -1.6, y: 0, z: 0 },
                        ]
                      ).map((vp) => (
                        <option key={vp.id} value={vp.id}>
                          {vp.name} ({vp.x.toFixed(2)}, {vp.y.toFixed(2)}, {vp.z.toFixed(2)} m)
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

            {/* 6-DOF Sign & Direction Matrix Table */}
            <div className="overflow-x-auto border border-[#CBD5E1] rounded-[2px] bg-white">
              <table id="six-dof-sign-matrix-table" className="w-full text-left border-collapse text-[10.5px]">
                <thead className="bg-[#E2E8F0] text-[#0F172A] font-bold border-b border-[#CBD5E1]">
                  <tr>
                    <th className="py-1 px-2 border-r border-[#CBD5E1]">Channel</th>
                    <th className="py-1 px-2 border-r border-[#CBD5E1]">Positive (+ve) Physical Direction</th>
                    <th className="py-1 px-2 border-r border-[#CBD5E1]">Derivatives Inherited</th>
                    <th className="py-1 px-2 text-center">Active Sign &amp; Rectification Rule</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E8F0] font-mono">
                  {(
                    [
                      { ch: 'x' as SixDofChannel, label: 'X (Forward)', derivs: 'vx, ax' },
                      { ch: 'y' as SixDofChannel, label: 'Y (Lateral)', derivs: 'vy, ay' },
                      { ch: 'z' as SixDofChannel, label: 'Z (Vertical)', derivs: 'vz, az' },
                      { ch: 'roll' as SixDofChannel, label: 'Roll (φ)', derivs: 'ω_Roll, α_Roll' },
                      { ch: 'pitch' as SixDofChannel, label: 'Pitch (θ)', derivs: 'ω_Pitch, α_Pitch' },
                      { ch: 'yaw' as SixDofChannel, label: 'Yaw (ψ)', derivs: 'ω_Yaw, α_Yaw' },
                    ] as const
                  ).map((row) => {
                    const rule = effectiveSignMatrix[row.ch];
                    const activeMode: ChannelSignMode =
                      rule?.mode === 'abs_positive'
                        ? 'abs_positive'
                        : rule?.mode === 'inverted' || invertChannels?.[row.ch]
                        ? 'inverted'
                        : 'standard';
                    return (
                      <tr key={row.ch} className="hover:bg-[#F8FAFC]">
                        <td className="py-1 px-2 font-bold text-[#0F172A] border-r border-[#E2E8F0]">
                          {row.label}
                        </td>
                        <td className="py-1 px-2 text-[#334155] font-sans border-r border-[#E2E8F0]">
                          +ve: <strong>{rule?.directionLabel}</strong>
                        </td>
                        <td className="py-1 px-2 text-[#64748B] border-r border-[#E2E8F0]">
                          {row.derivs}
                        </td>
                        <td className="py-1 px-2">
                          <div className="flex items-center justify-center gap-1">
                            <button
                              id={`btn-sign-${row.ch}-standard`}
                              type="button"
                              onClick={() => handleSetChannelSignMode(row.ch, 'standard')}
                              className={`px-1.5 py-0.5 rounded-[2px] font-sans font-semibold text-[10px] border transition-colors ${
                                activeMode === 'standard'
                                  ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                                  : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                              }`}
                            >
                              Standard (+)
                            </button>
                            <button
                              id={`btn-sign-${row.ch}-inverted`}
                              type="button"
                              onClick={() => handleSetChannelSignMode(row.ch, 'inverted')}
                              className={`px-1.5 py-0.5 rounded-[2px] font-sans font-semibold text-[10px] border transition-colors ${
                                activeMode === 'inverted'
                                  ? 'bg-[#DC2626] text-white border-[#B91C1C]'
                                  : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                              }`}
                            >
                              Inverted (-)
                            </button>
                            <button
                              id={`btn-sign-${row.ch}-abs`}
                              type="button"
                              onClick={() => handleSetChannelSignMode(row.ch, 'abs_positive')}
                              className={`px-1.5 py-0.5 rounded-[2px] font-sans font-semibold text-[10px] border transition-colors ${
                                activeMode === 'abs_positive'
                                  ? 'bg-[#047857] text-white border-[#065F46]'
                                  : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                              }`}
                            >
                              Always Positive (|q|)
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* SECTION 4: SIGNAL CONDITIONING & UNCERTAINTY */}
          <div className="bg-[#F8FAFC] border border-[#DEE2E6] rounded-[3px] p-2.5 flex flex-col gap-2">
            <div className="font-bold text-[#0F172A] border-b border-[#E2E8F0] pb-1 flex items-center justify-between">
              <span>4. Signal Conditioning &amp; Uncertainty</span>
              <button
                id="btn-toggle-uncertainty-band"
                type="button"
                onClick={() => updateConfig({ showUncertaintyBand: !showUncertaintyBand })}
                className={`px-2 py-0.5 rounded-[2px] font-semibold border text-[10px] transition-colors ${
                  showUncertaintyBand
                    ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                    : 'bg-white text-[#1E293B] border-[#CBD5E1] hover:bg-[#F1F5F9]'
                }`}
              >
                Show Error % Envelope (±1σ / %) {showUncertaintyBand ? '[ON]' : '[OFF]'}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1.5 items-center">
              <span className="font-semibold text-[#475569]">Zero-Phase Filter:</span>
              <select
                id="select-signal-filter-type"
                value={filterConfig?.type || 'raw'}
                onChange={(e) =>
                  updateConfig({
                    filterConfig: {
                      ...(filterConfig || { windowSize: 7, polyOrder: 2, cutoffHz: 45, cfcClass: 60 }),
                      type: e.target.value as SignalFilterType,
                    },
                  })
                }
                className="bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
              >
                <option value="raw">Raw (Unfiltered 2nd-Ord)</option>
                <option value="savgol">Savitzky-Golay Polynomial</option>
                <option value="butterworth_zp">Butterworth Zero-Phase (4th-Ord)</option>
                <option value="cfc_j211">SAE J211/1 CFC (Phaseless 4-Pole)</option>
              </select>

              {filterConfig?.type === 'savgol' && (
                <>
                  <span className="font-semibold text-[#475569]">SG Window &amp; Order:</span>
                  <div className="flex items-center gap-1">
                    <select
                      id="select-savgol-window"
                      value={filterConfig.windowSize || 7}
                      onChange={(e) =>
                        updateConfig({
                          filterConfig: {
                            ...filterConfig,
                            windowSize: parseInt(e.target.value, 10),
                          },
                        })
                      }
                      className="flex-1 bg-white border border-[#CBD5E1] rounded-[2px] px-1 py-0.5 font-mono font-semibold text-[#1E293B]"
                    >
                      <option value={5}>5 pts</option>
                      <option value={7}>7 pts</option>
                      <option value={9}>9 pts</option>
                      <option value={11}>11 pts</option>
                      <option value={15}>15 pts</option>
                      <option value={21}>21 pts</option>
                    </select>
                    <select
                      id="select-savgol-order"
                      value={filterConfig.polyOrder || 2}
                      onChange={(e) =>
                        updateConfig({
                          filterConfig: {
                            ...filterConfig,
                            polyOrder: parseInt(e.target.value, 10) as 2 | 3,
                          },
                        })
                      }
                      className="bg-white border border-[#CBD5E1] rounded-[2px] px-1 py-0.5 font-mono font-semibold text-[#1E293B]"
                    >
                      <option value={2}>Poly 2</option>
                      <option value={3}>Poly 3</option>
                    </select>
                  </div>
                </>
              )}

              {(filterConfig?.type === 'butterworth' || filterConfig?.type === 'butterworth_zp') && (
                <>
                  <span className="font-semibold text-[#475569]">Cutoff Frequency (Hz):</span>
                  <div className="flex items-center gap-1">
                    <input
                      id="input-butterworth-cutoff"
                      type="number"
                      min={1}
                      max={2000}
                      step={5}
                      value={filterConfig.cutoffHz || 45}
                      onChange={(e) =>
                        updateConfig({
                          filterConfig: {
                            ...filterConfig,
                            cutoffHz: Math.max(1, parseFloat(e.target.value) || 45),
                          },
                        })
                      }
                      className="w-20 bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-mono font-semibold text-[#1E293B]"
                    />
                    <span className="font-mono text-[#475569]">Hz</span>
                  </div>
                </>
              )}

              {filterConfig?.type === 'cfc_j211' && (
                <>
                  <span className="font-semibold text-[#475569]">SAE J211/1 Class:</span>
                  <select
                    id="select-sae-cfc-class"
                    value={filterConfig.cfcClass || 60}
                    onChange={(e) =>
                      updateConfig({
                        filterConfig: {
                          ...filterConfig,
                          cfcClass: parseInt(e.target.value, 10) as SaeCfcClass,
                        },
                      })
                    }
                    className="bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-mono font-semibold text-[#1E293B]"
                  >
                    <option value={60}>CFC 60 (fc = 100 Hz)</option>
                    <option value={180}>CFC 180 (fc = 300 Hz)</option>
                    <option value={600}>CFC 600 (fc = 1000 Hz)</option>
                    <option value={1000}>CFC 1000 (fc = 1650 Hz)</option>
                  </select>
                </>
              )}

              {filterConfig?.type !== 'raw' && (
                <>
                  <span className="font-semibold text-[#475569]">Raw Trace Overlay:</span>
                  <label className="flex items-center gap-1.5 cursor-pointer font-semibold text-[#1E293B]">
                    <input
                      type="checkbox"
                      checked={showRawOverlay}
                      onChange={(e) => updateConfig({ showRawOverlay: e.target.checked })}
                    />
                    <span>Show faint raw behind filtered</span>
                  </label>
                </>
              )}
            </div>

            {activeSnapshot?.filter.nyquistWarning && (
              <div className="bg-[#FEF3C7] border border-[#F59E0B] px-2 py-1 text-[10px] font-mono text-[#92400E] flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
                <span>{activeSnapshot.filter.nyquistWarning}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Warning Banners: Normalized Non-Absolute Notice & Nyquist Guard */}
      {isNormalizedMode && (
        <div
          id="normalized-mode-warning-banner"
          className="bg-[#FEF3C7] border-b border-[#F59E0B] px-2.5 py-1 flex items-center justify-between gap-2 text-[10.5px] font-mono font-bold text-[#92400E] shrink-0"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
            <span>
              NORMALIZED SHAPE MODE ({normalizedScaleMode === 'pct_peak' ? '% OF PEAK' : '0–1 SCALED'}) — NOT ABSOLUTE PHYSICAL MAGNITUDES
            </span>
          </span>
          <button
            type="button"
            onClick={() => updateConfig({ plotStyleMode: 'sensor' })}
            className="px-2 py-0.5 bg-[#0F172A] text-white rounded-[2px] text-[10px] font-sans font-semibold hover:bg-[#1E293B] cursor-pointer"
          >
            Return to SI Sensor Trace
          </button>
        </div>
      )}

      {!showSettingsDrawer && activeSnapshot?.filter.nyquistWarning && (
        <div
          id="nyquist-warning-banner"
          className="bg-[#FFFBEB] border-b border-[#F59E0B] px-2.5 py-1 flex items-center gap-1.5 text-[10px] font-mono text-[#92400E] shrink-0"
        >
          <AlertTriangle className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
          <span>{activeSnapshot.filter.nyquistWarning}</span>
        </div>
      )}

      {/* Compact Reference Onboard Sensor CSV Overlay Importer & Live Comparison Bar */}
      {showSensorOverlayPanel && (
        <div
          id="reference-sensor-csv-panel"
          className="bg-[#FAF5FF] border-b border-[#D8B4FE] px-2.5 py-2 flex flex-col gap-1.5 text-[10.5px] shrink-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-bold text-[#6B21A8]">
                Onboard Reference Sensor CSV Overlay (Optical vs. Sensor Validation)
              </span>
              <input
                ref={sensorFileInputRef}
                type="file"
                accept=".csv,.tsv,.txt"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => {
                    if (typeof reader.result === 'string') {
                      handleImportSensorCsvText(reader.result, file.name);
                    }
                  };
                  reader.readAsText(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => sensorFileInputRef.current?.click()}
                className="px-2 py-0.5 bg-[#7E22CE] hover:bg-[#6B21A8] text-white rounded-[2px] text-[10px] font-semibold flex items-center gap-1 cursor-pointer"
              >
                <Upload className="w-3 h-3" />
                <span>Load CSV File</span>
              </button>
              {activeReferenceSensor && (
                <button
                  type="button"
                  onClick={() => setActiveReferenceSensor(null)}
                  className="px-2 py-0.5 bg-white border border-[#D8B4FE] text-[#7E22CE] hover:bg-[#F3E8FF] rounded-[2px] text-[10px] font-semibold cursor-pointer"
                >
                  Clear Sensor
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setShowSensorOverlayPanel(false)}
              className="text-[#6B21A8] hover:text-[#3B0764] cursor-pointer"
              title="Close Reference Sensor panel"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {!activeReferenceSensor ? (
            <div className="flex items-center gap-2">
              <textarea
                id="textarea-paste-sensor-csv"
                value={sensorPasteText}
                onChange={(e) => setSensorPasteText(e.target.value)}
                rows={2}
                placeholder="Paste onboard IMU/sensor CSV here (e.g. time_s,speed_mps&#10;0.000,0.00&#10;0.010,0.098...)"
                className="flex-1 bg-white border border-[#D8B4FE] rounded-[2px] p-1 font-mono text-[10px] text-[#0F172A]"
              />
              <button
                type="button"
                onClick={() => handleImportSensorCsvText(sensorPasteText, 'Pasted Sensor CSV')}
                className="px-2.5 py-2 bg-[#0F172A] hover:bg-[#1E293B] text-white rounded-[2px] text-[10px] font-semibold shrink-0 cursor-pointer"
              >
                Parse &amp; Overlay
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 font-mono tabular-nums">
              <label className="flex items-center gap-1 text-[#3B0764]">
                <span className="font-sans font-semibold">Time Col:</span>
                <select
                  value={activeReferenceSensor.columnMap.timeCol}
                  onChange={(e) =>
                    setActiveReferenceSensor({
                      ...activeReferenceSensor,
                      columnMap: { ...activeReferenceSensor.columnMap, timeCol: e.target.value },
                    })
                  }
                  className="bg-white border border-[#D8B4FE] rounded-[2px] px-1 py-0.5 text-[10px]"
                >
                  {activeReferenceSensor.headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-1 text-[#3B0764]">
                <span className="font-sans font-semibold">Value Col:</span>
                <select
                  value={activeReferenceSensor.columnMap.valueCol}
                  onChange={(e) =>
                    setActiveReferenceSensor({
                      ...activeReferenceSensor,
                      columnMap: { ...activeReferenceSensor.columnMap, valueCol: e.target.value },
                    })
                  }
                  className="bg-white border border-[#D8B4FE] rounded-[2px] px-1 py-0.5 text-[10px]"
                >
                  {activeReferenceSensor.headers.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-1 text-[#3B0764]">
                <span className="font-sans font-semibold">Map To:</span>
                <select
                  value={activeReferenceSensor.columnMap.targetChannel}
                  onChange={(e) =>
                    setActiveReferenceSensor({
                      ...activeReferenceSensor,
                      columnMap: {
                        ...activeReferenceSensor.columnMap,
                        targetChannel: e.target.value as PlotVariable,
                      },
                    })
                  }
                  className="bg-white border border-[#D8B4FE] rounded-[2px] px-1 py-0.5 text-[10px]"
                >
                  <option value="y">ΔY Disp (m)</option>
                  <option value="x">ΔX Disp (m)</option>
                  <option value="slantRange">Net |Δr| (m)</option>
                  <option value="v">Speed |v| (m/s)</option>
                  <option value="vy">Vy (m/s)</option>
                  <option value="vx">Vx (m/s)</option>
                  <option value="a">Accel |a| (m/s²)</option>
                  <option value="ay">Ay (m/s²)</option>
                  <option value="gForce">Load Factor (g)</option>
                </select>
              </label>

              <label className="flex items-center gap-1.5 text-[#3B0764]">
                <span className="font-sans font-semibold">Δt Offset:</span>
                <input
                  id="slider-sensor-time-offset-ms"
                  type="range"
                  min={-500}
                  max={500}
                  step={1}
                  value={Math.round((activeReferenceSensor.timeOffsetSec || 0) * 1000)}
                  onChange={(e) =>
                    setActiveReferenceSensor({
                      ...activeReferenceSensor,
                      timeOffsetSec: Number(e.target.value) / 1000,
                    })
                  }
                  className="w-24 accent-[#9333EA]"
                />
                <span className="font-bold w-14">
                  {(activeReferenceSensor.timeOffsetSec * 1000).toFixed(0)} ms
                </span>
              </label>

              {activeSnapshot?.sensorComparison ? (
                <div
                  id="sensor-comparison-metrics-bar"
                  className="flex flex-wrap items-center gap-2 bg-white border border-[#D8B4FE] px-2 py-0.5 rounded-[2px] text-[10px] text-[#0F172A]"
                >
                  <span>RMSE: <strong className="text-[#7E22CE]">{activeSnapshot.sensorComparison.rmse.toFixed(4)} {activeSnapshot.sensorComparison.unit}</strong></span>
                  <span>·</span>
                  <span>MaxErr: <strong>{activeSnapshot.sensorComparison.maxAbsError.toFixed(4)}</strong></span>
                  <span>·</span>
                  <span>Peak Lag: <strong>{activeSnapshot.sensorComparison.peakTimingLagMs >= 0 ? '+' : ''}{activeSnapshot.sensorComparison.peakTimingLagMs.toFixed(1)} ms</strong></span>
                  <span>·</span>
                  <span>R²: <strong className="text-[#059669]">{activeSnapshot.sensorComparison.rSquared.toFixed(4)}</strong></span>
                </div>
              ) : (
                <span className="text-[#92400E] font-sans text-[10px]">
                  No time overlap on mapped channel ({activeReferenceSensor.columnMap.targetChannel}) — adjust Δt offset or channel.
                </span>
              )}
            </div>
          )}

          {sensorImportError && (
            <div className="text-[#DC2626] font-semibold text-[10px]">{sensorImportError}</div>
          )}
        </div>
      )}

      {/* Regression Fit Compact Strip (only when curve fit is active) */}
      {(viewMode === 'single' || viewMode === 'overlay') && fitResult && fitType !== 'none' && (
        <div className="bg-[#F1F5F9] border-b border-[#DEE2E6] px-2.5 py-0.5 flex items-center justify-between text-[10.5px] font-mono tabular-nums text-[#1E293B] shrink-0">
          <div className="flex items-center gap-2">
            <span className="font-bold">Fit:</span>
            <span>{fitResult.equation}</span>
          </div>
          <div className="flex items-center gap-3">
            <span>
              R²: <strong>{fitResult.rSquared.toFixed(4)}</strong>
            </span>
            {fitResult.rmse !== undefined && (
              <span>
                RMSE: <strong>{fitResult.rmse.toFixed(4)}</strong>
              </span>
            )}
          </div>
        </div>
      )}

      {/* ======================== MAIN GRAPH CANVAS AREA (>=82% PANEL HEIGHT) ======================== */}
      <div className="flex-1 w-full p-1.5 min-h-0 bg-white overflow-hidden flex flex-col">
        {chartData.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-[#64748B] text-xs">
            <Activity className="w-8 h-8 text-[#94A3B8] mb-2 stroke-1" />
            <p className="font-semibold text-[#1E293B]">No tracking points recorded yet</p>
            <p className="text-[11px] text-[#64748B] mt-1">
              Shift+Click on the video frame to digitize observations for 6-channel motion graphing
            </p>
          </div>
        ) : viewMode === 'dual-sync' ? (
          /* ======================== MODE B: SYNCHRONIZED DUAL PANELS (SIGNED TOP / DISTANCE BOTTOM) ======================== */
          <div
            id="dual-sync-panels-container"
            ref={dualContainerRef}
            className="flex-1 h-full flex flex-col min-h-0"
          >
            {/* PANEL 1: Raw Signed Position / Displacement */}
            {dualGraphSplitPct > 5 && (
              <div
                id="dual-panel-1-signed"
                style={{
                  height:
                    dualGraphSplitPct >= 95
                      ? '100%'
                      : `${dualGraphSplitPct}%`,
                }}
                className="flex flex-col border border-[#CBD5E1] rounded-[3px] bg-white p-1 min-h-0 overflow-hidden"
              >
                <div className="h-[22px] flex items-center justify-between border-b border-[#E2E8F0] px-1.5 shrink-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-bold text-[10.5px] text-[#0F172A] truncate">
                      Panel 1 — Signed{' '}
                      {isRotationalChannel(varY) ? 'Angular' : 'Displacement'}: {ySignedLabel}
                    </span>
                    <div className="flex items-center gap-0.5 bg-[#F1F5F9] border border-[#CBD5E1] rounded-[2px] p-0.5 text-[9px] font-semibold shrink-0">
                      <button
                        type="button"
                        onClick={() => updateConfig({ dualGraphSplitPct: 100 })}
                        className={`px-1.5 rounded-[2px] ${
                          dualGraphSplitPct >= 95
                            ? 'bg-[#2563EB] text-white'
                            : 'text-[#475569] hover:bg-white'
                        }`}
                        title="Expand Top Signed Panel Only"
                      >
                        Top
                      </button>
                      <button
                        type="button"
                        onClick={() => updateConfig({ dualGraphSplitPct: 50 })}
                        className={`px-1.5 rounded-[2px] ${
                          dualGraphSplitPct > 5 && dualGraphSplitPct < 95
                            ? 'bg-[#2563EB] text-white'
                            : 'text-[#475569] hover:bg-white'
                        }`}
                        title="Balanced 50/50 Dual Panel Split"
                      >
                        50/50
                      </button>
                      <button
                        type="button"
                        onClick={() => updateConfig({ dualGraphSplitPct: 0 })}
                        className={`px-1.5 rounded-[2px] ${
                          dualGraphSplitPct <= 5
                            ? 'bg-[#2563EB] text-white'
                            : 'text-[#475569] hover:bg-white'
                        }`}
                        title="Expand Bottom Distance Panel Only"
                      >
                        Bottom
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 font-mono tabular-nums text-[10px] text-[#475569] shrink-0">
                    <span className="hidden sm:inline">Signed (±)</span>
                    {inspectedPoint && inspectedPoint.ySigned !== null && (
                      <span className="font-bold text-[#0F172A] bg-[#F8FAFC] border border-[#CBD5E1] px-1.5 rounded-[2px]">
                        {inspectedPoint.ySigned >= 0 ? '+' : ''}
                        {inspectedPoint.ySigned.toFixed(4)} {yUnit}
                      </span>
                    )}
                  </div>
                </div>
                {renderMetrologyHudStrip(panel1ErrorReport, 'panel1')}
                {isSensorMode && signedExtrema && (
                  <div
                    id="sensor-extrema-strip-panel1"
                    className="min-h-[20px] bg-white border-b border-[#CBD5E1] px-2 py-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] font-mono tabular-nums text-[#334155] shrink-0"
                  >
                    <span>
                      t₀: <strong className="text-[#0F172A]">{signedExtrema.firstVal?.toFixed(3)} {yUnit}</strong>
                    </span>
                    <span className="text-[#CBD5E1]">·</span>
                    <span>
                      Mean: <strong className="text-[#0F172A]">{signedExtrema.mean.toFixed(3)} {yUnit}</strong>
                    </span>
                    <span className="text-[#CBD5E1]">·</span>
                    <button
                      type="button"
                      onClick={() => signedExtrema.maxPt && handleSelectPointOrFrame(signedExtrema.maxPt)}
                      className="text-[#B91C1C] hover:underline font-semibold cursor-pointer"
                      title="Click to jump playhead to Peak sample"
                    >
                      Peak: {signedExtrema.maxVal?.toFixed(3)} {yUnit} @ {signedExtrema.maxPt?.xVal?.toFixed(3)}
                      {varX === 't' ? 's' : ''}
                    </button>
                    <span className="text-[#CBD5E1]">·</span>
                    <button
                      type="button"
                      onClick={() => signedExtrema.minPt && handleSelectPointOrFrame(signedExtrema.minPt)}
                      className="text-[#0369A1] hover:underline font-semibold cursor-pointer"
                      title="Click to jump playhead to Minimum sample"
                    >
                      Min: {signedExtrema.minVal?.toFixed(3)} {yUnit} @ {signedExtrema.minPt?.xVal?.toFixed(3)}
                      {varX === 't' ? 's' : ''}
                    </button>
                    <span className="text-[#CBD5E1]">·</span>
                    <span>
                      End: <strong className="text-[#0F172A]">{signedExtrema.lastVal?.toFixed(3)} {yUnit}</strong>
                    </span>
                  </div>
                )}

                <div className="relative flex-1 min-h-0">
                  <MemoizedStaticTraceLayer
                    traceRevision={staticTraceRevision}
                    render={() => (
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart
                          data={chartData}
                          syncId="tracker-dual-sync"
                          margin={{ top: isSensorMode ? 16 : 6, right: 20, left: 0, bottom: 2 }}
                          onMouseMove={(e: any) => {
                            const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                            if (pt?.stepKey) {
                              setHoveredStepKey(pt.stepKey);
                            }
                          }}
                          onMouseLeave={() => setHoveredStepKey(null)}
                          onClick={(e: any) => {
                            const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                            if (pt) {
                              handleSelectPointOrFrame(pt);
                            }
                          }}
                        >
                          <CartesianGrid
                            strokeDasharray={isSensorMode ? '2 2' : '3 3'}
                            stroke={isSensorMode ? '#CBD5E1' : '#e2e8f0'}
                          />
                          <XAxis
                            type="number"
                            dataKey="xVal"
                            domain={zoomDomainX || (varX !== 't' ? ['auto', 'auto'] : ['dataMin', 'dataMax'])}
                            allowDataOverflow={Boolean(zoomDomainX)}
                            allowDuplicatedCategory={false}
                            stroke="#334155"
                            fontSize={10}
                            tickFormatter={(v) => Number(v).toFixed(2)}
                          />
                          <YAxis
                            type="number"
                            dataKey="ySigned"
                            domain={zoomDomainY || ['auto', 'auto']}
                            allowDataOverflow={Boolean(zoomDomainY)}
                            stroke="#334155"
                            fontSize={10}
                            tickFormatter={(v) => Number(v).toFixed(2)}
                            label={{
                              value: ySignedLabel,
                              angle: -90,
                              position: 'insideLeft',
                              offset: 10,
                              fill: '#0f172a',
                              fontSize: 10,
                            }}
                          />
                          <ReferenceLine y={0} stroke="#64748b" strokeDasharray="4 2" strokeWidth={1} />
                          {varX === 't' && useRelativeTime && (
                            <ReferenceLine x={0} stroke="#dc2626" strokeDasharray="3 3" strokeWidth={1} />
                          )}
                          <Tooltip
                            content={({ active, payload }) => {
                              if (active && payload && payload.length) {
                                const d = payload[0].payload as DerivedGraphPoint;
                                return (
                                  <div className="bg-white border border-[#CBD5E1] rounded-[3px] p-1.5 text-[10px] font-mono tabular-nums text-[#0F172A] shadow-md">
                                    <div className="font-bold text-[#334155]">
                                      {formatPointTooltipHeader(d)}
                                    </div>
                                    <div className="text-[#2563EB] font-bold">
                                      Signed {varY.toUpperCase()}: {d.ySigned ?? 'GAP'} {yUnit}
                                    </div>
                                    {varX !== 't' && d.xErrorPct != null ? (
                                      <div className="text-[#0F172A] font-semibold">
                                        X_err: ±{d.xErrorPct.toFixed(2)}% | Y_err: ±{(d.errorPct ?? 0).toFixed(2)}% | Combined: ±{(d.errorPct ?? 0).toFixed(2)}%
                                      </div>
                                    ) : (
                                      <div className="text-[#0F172A] font-semibold">
                                        Error: ±{(d.errorPct ?? 0).toFixed(2)}% ({formatCompactAbsoluteError(d.ySigma ?? 0, yUnit)}) | Accuracy: {(d.accuracyPct ?? 100).toFixed(2)}%
                                      </div>
                                    )}
                                    <div className="text-[#64748B]">
                                      Status: {d.observationStatus}
                                      {d.isOutlier2Sigma ? ' • >2σ Outlier' : ''}
                                      {d.isReferenceT0 ? ' • Reference Origin t₀' : ''}
                                    </div>
                                  </div>
                                );
                              }
                              return null;
                            }}
                          />
                          {showLegend && <Legend verticalAlign="top" height={18} wrapperStyle={{ fontSize: '10px' }} />}
                          {showUncertaintyBand && (
                            <>
                              <Line
                                type="linear"
                                dataKey="ySignedUpper"
                                name="+1σ Bound"
                                stroke="#94a3b8"
                                strokeWidth={1}
                                strokeDasharray="3 3"
                                dot={false}
                                connectNulls={false}
                                isAnimationActive={false}
                              />
                              <Line
                                type="linear"
                                dataKey="ySignedLower"
                                name="-1σ Bound"
                                stroke="#94a3b8"
                                strokeWidth={1}
                                strokeDasharray="3 3"
                                dot={false}
                                connectNulls={false}
                                isAnimationActive={false}
                              />
                            </>
                          )}
                          <Line
                            type="linear"
                            dataKey="ySigned"
                            name={`Signed ${ySignedLabel}`}
                            stroke={CHANNEL_COLORS[varY] || '#2563EB'}
                            strokeWidth={2}
                            connectNulls={false}
                            dot={renderCustomDot(CHANNEL_COLORS[varY] || '#2563EB')}
                            activeDot={{ r: 5, stroke: '#0f172a', strokeWidth: 1.5 }}
                            isAnimationActive={false}
                          />
                          {referenceT0Point &&
                            referenceT0Point.xVal !== null &&
                            referenceT0Point.ySigned !== null && (
                              <ReferenceDot
                                x={referenceT0Point.xVal}
                                y={referenceT0Point.ySigned}
                                r={6}
                                fill="#ffffff"
                                stroke="#dc2626"
                                strokeWidth={2}
                              />
                            )}
                          {isSensorMode && signedExtrema && (
                            <>
                              <ReferenceLine
                                y={signedExtrema.mean}
                                stroke="#475569"
                                strokeDasharray="5 3"
                                strokeWidth={1.1}
                                label={{
                                  value: `MEAN ${signedExtrema.mean.toFixed(2)}`,
                                  position: 'insideTopLeft',
                                  fill: '#334155',
                                  fontSize: 9,
                                }}
                              />
                              {signedExtrema.maxPt &&
                                signedExtrema.maxPt.xVal !== null &&
                                signedExtrema.maxVal !== null && (
                                  <ReferenceDot
                                    x={signedExtrema.maxPt.xVal}
                                    y={signedExtrema.maxVal}
                                    r={4.5}
                                    fill="#B91C1C"
                                    stroke="#FFFFFF"
                                    strokeWidth={1.5}
                                    label={{
                                      value: `PEAK ${signedExtrema.maxVal.toFixed(2)}`,
                                      position: 'top',
                                      fill: '#B91C1C',
                                      fontSize: 9.5,
                                      fontWeight: 700,
                                    }}
                                  />
                                )}
                              {signedExtrema.minPt &&
                                signedExtrema.minPt.xVal !== null &&
                                signedExtrema.minVal !== null &&
                                signedExtrema.maxVal !== null &&
                                Math.abs(signedExtrema.maxVal - signedExtrema.minVal) > 1e-6 && (
                                  <ReferenceDot
                                    x={signedExtrema.minPt.xVal}
                                    y={signedExtrema.minVal}
                                    r={4}
                                    fill="#0369A1"
                                    stroke="#FFFFFF"
                                    strokeWidth={1.5}
                                    label={{
                                      value: `MIN ${signedExtrema.minVal.toFixed(2)}`,
                                      position: 'bottom',
                                      fill: '#0369A1',
                                      fontSize: 9,
                                      fontWeight: 700,
                                    }}
                                  />
                                )}
                            </>
                          )}
                        </LineChart>
                      </ResponsiveContainer>
                    )}
                  />
                  <PlotPlayheadOverlay
                    xVal={activePoint?.xVal ?? null}
                    yVal={activePoint?.ySigned ?? null}
                    xDomain={effectiveDomainX}
                    yDomain={signedDomainY}
                    layoutKey={staticTraceRevision}
                  />
                </div>
              </div>
            )}

            {/* Interactive Horizontal Resizer Divider between Top Signed & Bottom Distance Panels */}
            {dualGraphSplitPct > 5 && dualGraphSplitPct < 95 && (
              <div
                id="dual-panel-horizontal-resizer"
                onMouseDown={handleStartDualSplitDrag}
                onDoubleClick={() => updateConfig({ dualGraphSplitPct: 50 })}
                className="h-1.5 my-0.5 cursor-row-resize bg-[#E2E8F0] hover:bg-[#2563EB] transition-colors flex items-center justify-center rounded-[1px] shrink-0 group"
                title="Drag to resize Top Signed vs Bottom Distance panel ratio (Double-click to reset to 50% / 50%)"
              >
                <GripHorizontal className="w-3.5 h-3 text-[#64748B] group-hover:text-white" />
              </div>
            )}

            {/* PANEL 2: Non-Negative Calculated Distance from Reference Position t0 */}
            {dualGraphSplitPct < 95 && (
              <div
                id="dual-panel-2-distance"
                style={{
                  height:
                    dualGraphSplitPct <= 5
                      ? '100%'
                      : `${100 - dualGraphSplitPct}%`,
                }}
                className="flex flex-col border border-[#CBD5E1] rounded-[3px] bg-white p-1 min-h-0 overflow-hidden"
              >
                <div className="h-[22px] flex items-center justify-between border-b border-[#E2E8F0] px-1.5 shrink-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-bold text-[10.5px] text-[#0F172A] truncate">
                      Panel 2 — Distance from t₀: {yDistanceLabel}
                    </span>
                    {dualGraphSplitPct <= 5 && (
                      <div className="flex items-center gap-0.5 bg-[#F1F5F9] border border-[#CBD5E1] rounded-[2px] p-0.5 text-[9px] font-semibold shrink-0">
                        <button
                          type="button"
                          onClick={() => updateConfig({ dualGraphSplitPct: 100 })}
                          className="px-1.5 rounded-[2px] text-[#475569] hover:bg-white"
                        >
                          Top
                        </button>
                        <button
                          type="button"
                          onClick={() => updateConfig({ dualGraphSplitPct: 50 })}
                          className="px-1.5 rounded-[2px] text-[#475569] hover:bg-white"
                        >
                          50/50
                        </button>
                        <button
                          type="button"
                          onClick={() => updateConfig({ dualGraphSplitPct: 0 })}
                          className="px-1.5 rounded-[2px] bg-[#2563EB] text-white"
                        >
                          Bottom
                        </button>
                      </div>
                    )}
                    <div className="flex items-center gap-0.5 bg-[#F1F5F9] border border-[#CBD5E1] rounded-[2px] p-0.5 text-[9.5px] shrink-0">
                      <button
                        id="btn-panel2-abs"
                        type="button"
                        onClick={() => updateConfig({ panel2TransformMode: 'abs' })}
                        className={`px-1.5 rounded-[2px] font-semibold transition-colors ${
                          effectivePanel2Mode === 'abs'
                            ? 'bg-[#2563EB] text-white'
                            : 'text-[#475569] hover:bg-white'
                        }`}
                        title="Positive Signed / Rectified Curve |Δq(t)|"
                      >
                        |Δ{varY.toUpperCase()}(t)|
                      </button>
                      {isVectorOrPathTransformAllowed(varY, 'magnitude') && (
                        <button
                          id="btn-panel2-d3d"
                          type="button"
                          onClick={() => updateConfig({ panel2TransformMode: 'magnitude' })}
                          className={`px-1.5 rounded-[2px] font-semibold transition-colors ${
                            effectivePanel2Mode === 'magnitude'
                              ? 'bg-[#2563EB] text-white'
                              : 'text-[#475569] hover:bg-white'
                          }`}
                          title="3D Euclidean Radial Displacement Magnitude D3D(t)"
                        >
                          D₃D(t)
                        </button>
                      )}
                      {isVectorOrPathTransformAllowed(varY, 'path_length') && (
                        <button
                          id="btn-panel2-path"
                          type="button"
                          onClick={() => updateConfig({ panel2TransformMode: 'path_length' })}
                          className={`px-1.5 rounded-[2px] font-semibold transition-colors ${
                            effectivePanel2Mode === 'path_length'
                              ? 'bg-[#2563EB] text-white'
                              : 'text-[#475569] hover:bg-white'
                          }`}
                          title="Cumulative 3D Travelled Path Length L(t)"
                        >
                          Path L(t)
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 font-mono tabular-nums text-[10px] text-[#475569] shrink-0">
                    <span className="hidden sm:inline">Non-negative (≥ 0)</span>
                    {inspectedPoint && inspectedPoint.yPanel2Distance !== null && (
                      <span className="font-bold text-[#0F172A] bg-[#F8FAFC] border border-[#CBD5E1] px-1.5 rounded-[2px]">
                        {inspectedPoint.yPanel2Distance.toFixed(4)} {yUnit}
                      </span>
                    )}
                  </div>
                </div>
                {renderMetrologyHudStrip(panel2ErrorReport, 'panel2')}
                {isSensorMode && distExtrema && distExtrema.maxPt && distExtrema.maxVal !== null && (
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 px-2 py-0.5 bg-[#F8FAFC] border-b border-[#E2E8F0] font-mono tabular-nums text-[9.5px] text-[#334155] shrink-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-[#0F172A]">SENSOR TRACE</span>
                      <span>·</span>
                      <span>
                        Peak:{' '}
                        <strong className="text-[#047857]">
                          {distExtrema.maxVal.toFixed(3)} {yUnit}
                        </strong>
                        {distExtrema.maxPt.xVal !== null && (
                          <>
                            {' '}@{distExtrema.maxPt.xVal.toFixed(3)}
                            {xUnit}
                          </>
                        )}
                      </span>
                      <span>·</span>
                      <span>
                        Mean: <strong className="text-[#0F172A]">{distExtrema.mean.toFixed(3)} {yUnit}</strong>
                      </span>
                      {distExtrema.firstVal !== null && (
                        <>
                          <span>·</span>
                          <span>
                            Start: <strong className="text-[#0F172A]">{distExtrema.firstVal.toFixed(3)}</strong>
                          </span>
                        </>
                      )}
                      {distExtrema.lastVal !== null && (
                        <>
                          <span>·</span>
                          <span>
                            End: <strong className="text-[#0F172A]">{distExtrema.lastVal.toFixed(3)}</strong>
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                )}

                <div className="relative flex-1 min-h-0">
                  <MemoizedStaticTraceLayer
                    traceRevision={staticTraceRevision}
                    render={() => (
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart
                          data={chartData}
                          syncId="tracker-dual-sync"
                          margin={{ top: 8, right: 20, left: 0, bottom: 16 }}
                          onMouseMove={(e: any) => {
                            const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                            if (pt?.stepKey) {
                              setHoveredStepKey(pt.stepKey);
                            }
                          }}
                          onMouseLeave={() => setHoveredStepKey(null)}
                          onClick={(e: any) => {
                            const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                            if (pt) {
                              handleSelectPointOrFrame(pt);
                            }
                          }}
                        >
                          <CartesianGrid strokeDasharray="3 3" stroke="#cbd5e1" />
                          <XAxis
                            type="number"
                            dataKey="xVal"
                            domain={zoomDomainX || (varX !== 't' ? ['auto', 'auto'] : ['dataMin', 'dataMax'])}
                            allowDataOverflow={Boolean(zoomDomainX)}
                            allowDuplicatedCategory={false}
                            stroke="#0f172a"
                            fontSize={10}
                            tickFormatter={(v) => Number(v).toFixed(2)}
                            label={{
                              value: xLabel,
                              position: 'insideBottom',
                              offset: -10,
                              fill: '#0f172a',
                              fontSize: 10,
                            }}
                          />
                          <YAxis
                            type="number"
                            dataKey="yPanel2Distance"
                            domain={[0, 'auto']}
                            stroke="#0f172a"
                            fontSize={10}
                            tickFormatter={(v) => Number(v).toFixed(2)}
                            label={{
                              value: yDistanceLabel,
                              angle: -90,
                              position: 'insideLeft',
                              offset: 10,
                              fill: '#0f172a',
                              fontSize: 10,
                            }}
                          />
                          <ReferenceLine y={0} stroke="#047857" strokeWidth={1} />
                          {varX === 't' && useRelativeTime && (
                            <ReferenceLine x={0} stroke="#dc2626" strokeDasharray="3 3" strokeWidth={1} />
                          )}
                          <Tooltip
                            content={({ active, payload }) => {
                              if (active && payload && payload.length) {
                                const d = payload[0].payload as DerivedGraphPoint;
                                return (
                                  <div className="bg-white border border-[#808080] rounded-[2px] p-1.5 text-[10px] font-mono tabular-nums text-black shadow-xs">
                                    <div className="font-bold text-slate-700">
                                      {formatPointTooltipHeader(d)}
                                    </div>
                                    <div className="text-[#047857] font-bold">
                                      {yDistanceLabel}: {d.yPanel2Distance ?? 'GAP'} {yUnit}
                                    </div>
                                    <div className="text-[#0F172A] font-semibold">
                                      Error: ±{(d.panel2ErrorPct ?? 0).toFixed(2)}% ({formatCompactAbsoluteError(d.ySigma ?? 0, yUnit)}) | Accuracy: {(d.panel2AccuracyPct ?? 100).toFixed(2)}%
                                    </div>
                                    {!isRotationalChannel(varY) && (
                                      <div className="text-slate-600">
                                        |Δ{varY.toUpperCase()}|: {d.yAbs ?? '—'}m · D₃D: {d.d3d ?? '—'}m · L(t): {d.pathLength ?? '—'}m
                                      </div>
                                    )}
                                  </div>
                                );
                              }
                              return null;
                            }}
                          />
                          {showLegend && <Legend verticalAlign="top" height={20} wrapperStyle={{ fontSize: '10px' }} />}
                          {showUncertaintyBand && (
                            <>
                              <Line
                                type="linear"
                                dataKey="yDistUpper"
                                name="+1σ Bound"
                                stroke="#94a3b8"
                                strokeWidth={1}
                                strokeDasharray="3 3"
                                dot={false}
                                connectNulls={false}
                                isAnimationActive={false}
                              />
                              <Line
                                type="linear"
                                dataKey="yDistLower"
                                name="-1σ Bound"
                                stroke="#94a3b8"
                                strokeWidth={1}
                                strokeDasharray="3 3"
                                dot={false}
                                connectNulls={false}
                                isAnimationActive={false}
                              />
                            </>
                          )}
                          <Line
                            type="linear"
                            dataKey="yPanel2Distance"
                            name={`Distance ${yDistanceLabel}`}
                            stroke="#047857"
                            strokeWidth={isSensorMode ? 1.85 : 2}
                            connectNulls={false}
                            dot={isSensorMode ? false : renderCustomDot('#047857')}
                            activeDot={{ r: 5, stroke: '#0f172a', strokeWidth: 1.5 }}
                            isAnimationActive={false}
                          />
                          {isSensorMode &&
                            distExtrema &&
                            distExtrema.maxPt &&
                            distExtrema.maxPt.xVal !== null &&
                            distExtrema.maxVal !== null && (
                              <>
                                <ReferenceLine
                                  y={distExtrema.mean}
                                  stroke="#64748B"
                                  strokeDasharray="4 4"
                                  strokeWidth={1}
                                />
                                <ReferenceDot
                                  x={distExtrema.maxPt.xVal}
                                  y={distExtrema.maxVal}
                                  r={4.5}
                                  fill="#047857"
                                  stroke="#ffffff"
                                  strokeWidth={1.5}
                                  label={{
                                    value: `PEAK ${distExtrema.maxVal.toFixed(2)}${yUnit ? ` ${yUnit}` : ''}`,
                                    position: 'top',
                                    fill: '#047857',
                                    fontSize: 9,
                                    fontWeight: 700,
                                  }}
                                />
                              </>
                            )}
                          {referenceT0Point &&
                            referenceT0Point.xVal !== null &&
                            referenceT0Point.yPanel2Distance !== null && (
                              <ReferenceDot
                                x={referenceT0Point.xVal}
                                y={referenceT0Point.yPanel2Distance}
                                r={6}
                                fill="#ffffff"
                                stroke="#dc2626"
                                strokeWidth={2}
                              />
                            )}
                        </LineChart>
                      </ResponsiveContainer>
                    )}
                  />
                  <PlotPlayheadOverlay
                    xVal={activePoint?.xVal ?? null}
                    yVal={activePoint?.yPanel2Distance ?? null}
                    xDomain={effectiveDomainX}
                    yDomain={distDomainY}
                    layoutKey={staticTraceRevision}
                  />
                </div>
              </div>
            )}
          </div>
        ) : viewMode === 'overlay' ? (
          /* ======================== MODE A: OVERLAY SIGNED & NON-NEGATIVE DISTANCE ======================== */
          <div id="overlay-panel-container" className="h-full flex flex-col border border-[#808080] rounded-[2px] bg-[#fcfcfd] p-2">
            <div className="flex flex-wrap items-center justify-between pb-1.5 mb-1 border-b border-[#e2e8f0] px-1 shrink-0">
              <div className="flex items-center gap-2">
                <span className="font-bold text-[11px] text-slate-900">
                  Mode A — Overlay: Signed {ySignedLabel} &amp; Non-Negative Distance {yDistanceLabel}
                </span>
              </div>
              <div className="flex items-center gap-2 text-[10px]">
                <label className="flex items-center gap-1 cursor-pointer font-semibold text-[#047857]">
                  <input
                    type="checkbox"
                    checked={showOverlayDistance}
                    onChange={(e) => updateConfig({ showOverlayDistance: e.target.checked })}
                  />
                  <span>Show Distance Curve ({yDistanceLabel})</span>
                </label>
              </div>
            </div>
            {renderMetrologyHudStrip(panel1ErrorReport, 'panel1')}

            <div className="flex-1 min-h-0">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={chartData}
                  margin={{ top: 10, right: 20, left: 0, bottom: 18 }}
                  onMouseMove={(e: any) => {
                    const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                    if (pt?.stepKey) {
                      setHoveredStepKey(pt.stepKey);
                    }
                  }}
                  onMouseLeave={() => setHoveredStepKey(null)}
                  onClick={(e: any) => {
                    const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                    if (pt) {
                      handleSelectPointOrFrame(pt);
                    }
                  }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#cbd5e1" />
                  <XAxis
                    type="number"
                    dataKey="xVal"
                    domain={zoomDomainX || (varX !== 't' ? ['auto', 'auto'] : ['dataMin', 'dataMax'])}
                    allowDataOverflow={Boolean(zoomDomainX)}
                    allowDuplicatedCategory={false}
                    stroke="#0f172a"
                    fontSize={10}
                    tickFormatter={(v) => Number(v).toFixed(2)}
                    label={{
                      value: xLabel,
                      position: 'insideBottom',
                      offset: -10,
                      fill: '#0f172a',
                      fontSize: 11,
                    }}
                  />
                  <YAxis
                    type="number"
                    domain={zoomDomainY || ['auto', 'auto']}
                    allowDataOverflow={Boolean(zoomDomainY)}
                    stroke="#0f172a"
                    fontSize={10}
                    tickFormatter={(v) => Number(v).toFixed(2)}
                    label={{
                      value: `${varY.toUpperCase()} (${yUnit})`,
                      angle: -90,
                      position: 'insideLeft',
                      offset: 12,
                      fill: '#0f172a',
                      fontSize: 11,
                    }}
                  />
                  <ReferenceLine y={0} stroke="#64748b" strokeDasharray="4 2" strokeWidth={1} />
                  {varX === 't' && useRelativeTime && (
                    <ReferenceLine x={0} stroke="#dc2626" strokeDasharray="3 3" strokeWidth={1} />
                  )}
                  <Tooltip
                    content={({ active, payload }) => {
                      if (active && payload && payload.length) {
                        const d = payload[0].payload as DerivedGraphPoint;
                        return (
                          <div className="bg-white border border-[#808080] rounded-[2px] p-2 text-[11px] font-mono tabular-nums text-black shadow-xs">
                            <div className="font-bold text-slate-800 mb-1">
                              {formatPointTooltipHeader(d)}
                            </div>
                            <div className="text-[#1e3a5f] font-bold">
                              Signed: {d.ySigned ?? 'GAP'} {yUnit}
                            </div>
                            {showOverlayDistance && (
                              <div className="text-[#047857] font-bold">
                                Distance: {d.yPanel2Distance ?? 'GAP'} {yUnit}
                              </div>
                            )}
                            <div className="text-[#0F172A] font-semibold">
                              Error: ±{(d.errorPct ?? 0).toFixed(2)}% ({formatCompactAbsoluteError(d.ySigma ?? 0, yUnit)}) | Accuracy: {(d.accuracyPct ?? 100).toFixed(2)}%
                            </div>
                          </div>
                        );
                      }
                      return null;
                    }}
                  />
                  <Legend verticalAlign="top" height={24} wrapperStyle={{ fontSize: '11px' }} />
                  {showUncertaintyBand && (
                    <>
                      <Line
                        type="linear"
                        dataKey="ySignedUpper"
                        name="+1σ Bound"
                        stroke="#94a3b8"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        dot={false}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                      <Line
                        type="linear"
                        dataKey="ySignedLower"
                        name="-1σ Bound"
                        stroke="#94a3b8"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        dot={false}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                    </>
                  )}
                  <Line
                    type="linear"
                    dataKey="ySigned"
                    name={`Signed ${ySignedLabel}`}
                    stroke={CHANNEL_COLORS[varY] || '#1e3a5f'}
                    strokeWidth={2}
                    connectNulls={false}
                    dot={renderCustomDot(CHANNEL_COLORS[varY] || '#1e3a5f')}
                    isAnimationActive={false}
                  />
                  {showOverlayDistance && (
                    <Line
                      type="linear"
                      dataKey="yPanel2Distance"
                      name={`Non-Negative Distance ${yDistanceLabel}`}
                      stroke="#047857"
                      strokeWidth={2}
                      strokeDasharray="5 3"
                      connectNulls={false}
                      dot={renderCustomDot('#047857')}
                      isAnimationActive={false}
                    />
                  )}
                  {fitType !== 'none' && (
                    <Line
                      type="monotone"
                      dataKey="fitY"
                      name="Fitted Curve"
                      stroke="#b45309"
                      strokeWidth={2}
                      dot={false}
                      isAnimationActive={false}
                    />
                  )}
                  {referenceT0Point &&
                    referenceT0Point.xVal !== null &&
                    referenceT0Point.ySigned !== null && (
                      <ReferenceDot
                        x={referenceT0Point.xVal}
                        y={referenceT0Point.ySigned}
                        r={6}
                        fill="#ffffff"
                        stroke="#dc2626"
                        strokeWidth={2}
                      />
                    )}
                  {activePoint && activePoint.xVal !== null && activePoint.ySigned !== null && (
                    <ReferenceDot
                      x={activePoint.xVal}
                      y={activePoint.ySigned}
                      r={5.5}
                      fill="#dc2626"
                      stroke="#ffffff"
                      strokeWidth={1.5}
                    />
                  )}
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        ) : viewMode === 'multi-stack' ? (
          /* ======================== SYNCHRONIZED MULTI-CHANNEL STACK BY UNIT FAMILY ======================== */
          <div id="multi-stack-container" className="h-full flex flex-col gap-2 min-h-0">
            {/* Sub-Plot 1: Translational Channels (meters) */}
            {selectedTranslationalChannels.length > 0 && (
              <div
                id="multi-stack-translational"
                className="flex-1 flex flex-col border border-[#808080] rounded-[2px] bg-[#fcfcfd] p-1.5 min-h-[120px]"
              >
                <div className="flex items-center justify-between pb-1 mb-1 border-b border-[#e2e8f0] px-1.5 shrink-0">
                  <span className="font-bold text-[11px] text-[#1e3a5f] flex items-center gap-1.5">
                    <Move className="w-3.5 h-3.5" />
                    <span>
                      Translational Channels ({selectedTranslationalChannels.map((c) => c.toUpperCase()).join(', ')}) — Unit: meters (m)
                    </span>
                  </span>
                  <span className="font-mono text-[10px] text-slate-600">
                    Mode: {transformMode.toUpperCase()}
                  </span>
                </div>
                <div className="flex-1 min-h-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={chartData}
                      syncId="tracker-multi-stack"
                      margin={{ top: 6, right: 20, left: 0, bottom: 8 }}
                      onMouseMove={(e: any) => {
                        const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                        if (pt?.stepKey) setHoveredStepKey(pt.stepKey);
                      }}
                      onMouseLeave={() => setHoveredStepKey(null)}
                      onClick={(e: any) => {
                        const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                        if (pt) {
                          handleSelectPointOrFrame(pt);
                        }
                      }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#cbd5e1" />
                      <XAxis
                        type="number"
                        dataKey="plotTime"
                        domain={zoomDomainX || ['dataMin', 'dataMax']}
                        allowDataOverflow={Boolean(zoomDomainX)}
                        stroke="#0f172a"
                        fontSize={10}
                        tickFormatter={(v) => Number(v).toFixed(2)}
                      />
                      <YAxis
                        type="number"
                        domain={transformMode !== 'signed' ? [0, 'auto'] : ['auto', 'auto']}
                        stroke="#0f172a"
                        fontSize={10}
                        tickFormatter={(v) => Number(v).toFixed(2)}
                        label={{
                          value: 'Displacement (m)',
                          angle: -90,
                          position: 'insideLeft',
                          offset: 10,
                          fill: '#0f172a',
                          fontSize: 10,
                        }}
                      />
                      <ReferenceLine y={0} stroke="#64748b" strokeDasharray="4 2" />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (active && payload && payload.length) {
                            const d = payload[0].payload as DerivedGraphPoint;
                            return (
                              <div className="bg-white border border-[#808080] rounded-[2px] p-1.5 text-[10px] font-mono tabular-nums text-black shadow-xs">
                                <div className="font-bold text-slate-800 mb-0.5">
                                  {formatPointTooltipHeader(d)}
                                </div>
                                {payload.map((entry: any) => (
                                  <div key={entry.dataKey} style={{ color: entry.color }} className="font-semibold">
                                    {entry.name}: {entry.value !== null && entry.value !== undefined ? Number(entry.value).toFixed(4) : 'GAP'}
                                  </div>
                                ))}
                              </div>
                            );
                          }
                          return null;
                        }}
                      />
                      <Legend verticalAlign="top" height={20} wrapperStyle={{ fontSize: '10px' }} />
                      {selectedTranslationalChannels.includes('x') && (
                        <Line
                          type="linear"
                          dataKey="xActive"
                          name="X (m)"
                          stroke={CHANNEL_COLORS.x}
                          strokeWidth={2}
                          connectNulls={false}
                          dot={{ r: 2.5 }}
                          isAnimationActive={false}
                        />
                      )}
                      {selectedTranslationalChannels.includes('y') && (
                        <Line
                          type="linear"
                          dataKey="yActiveCh"
                          name="Y (m)"
                          stroke={CHANNEL_COLORS.y}
                          strokeWidth={2}
                          connectNulls={false}
                          dot={{ r: 2.5 }}
                          isAnimationActive={false}
                        />
                      )}
                      {selectedTranslationalChannels.includes('z') && (
                        <Line
                          type="linear"
                          dataKey="zActive"
                          name="Z (m)"
                          stroke={CHANNEL_COLORS.z}
                          strokeWidth={2}
                          connectNulls={false}
                          dot={{ r: 2.5 }}
                          isAnimationActive={false}
                        />
                      )}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}

            {/* Sub-Plot 2: Rotational Channels (deg or rad) */}
            {selectedRotationalChannels.length > 0 && (
              <div
                id="multi-stack-rotational"
                className="flex-1 flex flex-col border border-[#808080] rounded-[2px] bg-[#fcfcfd] p-1.5 min-h-[120px]"
              >
                <div className="flex items-center justify-between pb-1 mb-1 border-b border-[#e2e8f0] px-1.5 shrink-0">
                  <span className="font-bold text-[11px] text-[#b45309] flex items-center gap-1.5">
                    <Compass className="w-3.5 h-3.5" />
                    <span>
                      Rotational Channels ({selectedRotationalChannels.map((c) => c.toUpperCase()).join(', ')}) — Unit: {angleUnit === 'rad' ? 'radians (rad)' : 'degrees (°)'}
                    </span>
                  </span>
                  <span className="font-mono text-[10px] text-slate-600">
                    Wrap: {angleWrapMode === 'unwrapped' ? 'Continuous Unwrapped' : 'Shortest [-180°,+180°]'}
                  </span>
                </div>
                <div className="flex-1 min-h-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={chartData}
                      syncId="tracker-multi-stack"
                      margin={{ top: 6, right: 20, left: 0, bottom: 14 }}
                      onMouseMove={(e: any) => {
                        const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                        if (pt?.stepKey) setHoveredStepKey(pt.stepKey);
                      }}
                      onMouseLeave={() => setHoveredStepKey(null)}
                      onClick={(e: any) => {
                        const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                        if (pt) {
                          handleSelectPointOrFrame(pt);
                        }
                      }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#cbd5e1" />
                      <XAxis
                        type="number"
                        dataKey="plotTime"
                        domain={zoomDomainX || ['dataMin', 'dataMax']}
                        allowDataOverflow={Boolean(zoomDomainX)}
                        stroke="#0f172a"
                        fontSize={10}
                        tickFormatter={(v) => Number(v).toFixed(2)}
                        label={{
                          value: useRelativeTime ? 'Relative Time Δt (s)' : 'Time t (s)',
                          position: 'insideBottom',
                          offset: -8,
                          fill: '#0f172a',
                          fontSize: 10,
                        }}
                      />
                      <YAxis
                        type="number"
                        domain={transformMode === 'abs' ? [0, 'auto'] : ['auto', 'auto']}
                        stroke="#0f172a"
                        fontSize={10}
                        tickFormatter={(v) => Number(v).toFixed(1)}
                        label={{
                          value: `Angle (${angleUnit === 'rad' ? 'rad' : '°'})`,
                          angle: -90,
                          position: 'insideLeft',
                          offset: 10,
                          fill: '#0f172a',
                          fontSize: 10,
                        }}
                      />
                      <ReferenceLine y={0} stroke="#64748b" strokeDasharray="4 2" />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (active && payload && payload.length) {
                            const d = payload[0].payload as DerivedGraphPoint;
                            return (
                              <div className="bg-white border border-[#808080] rounded-[2px] p-1.5 text-[10px] font-mono tabular-nums text-black shadow-xs">
                                <div className="font-bold text-slate-800 mb-0.5">
                                  {formatPointTooltipHeader(d)}
                                </div>
                                {payload.map((entry: any) => (
                                  <div key={entry.dataKey} style={{ color: entry.color }} className="font-semibold">
                                    {entry.name}: {entry.value !== null && entry.value !== undefined ? Number(entry.value).toFixed(3) : 'GAP'}
                                  </div>
                                ))}
                              </div>
                            );
                          }
                          return null;
                        }}
                      />
                      <Legend verticalAlign="top" height={20} wrapperStyle={{ fontSize: '10px' }} />
                      {selectedRotationalChannels.includes('roll') && (
                        <Line
                          type="linear"
                          dataKey="rollActive"
                          name={`Roll φ (${angleUnit === 'rad' ? 'rad' : '°'})`}
                          stroke={CHANNEL_COLORS.roll}
                          strokeWidth={2}
                          connectNulls={false}
                          dot={{ r: 2.5 }}
                          isAnimationActive={false}
                        />
                      )}
                      {selectedRotationalChannels.includes('pitch') && (
                        <Line
                          type="linear"
                          dataKey="pitchActive"
                          name={`Pitch θ (${angleUnit === 'rad' ? 'rad' : '°'})`}
                          stroke={CHANNEL_COLORS.pitch}
                          strokeWidth={2}
                          connectNulls={false}
                          dot={{ r: 2.5 }}
                          isAnimationActive={false}
                        />
                      )}
                      {selectedRotationalChannels.includes('yaw') && (
                        <Line
                          type="linear"
                          dataKey="yawActive"
                          name={`Yaw ψ (${angleUnit === 'rad' ? 'rad' : '°'})`}
                          stroke={CHANNEL_COLORS.yaw}
                          strokeWidth={2}
                          connectNulls={false}
                          dot={{ r: 2.5 }}
                          isAnimationActive={false}
                        />
                      )}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}
          </div>
        ) : viewMode === 'telemetry-6dof' ? (
          /* ======================== 6-DOF TELEMETRY MULTI-CHART GRID (ALL 6 CHANNELS) ======================== */
          <div className="h-full grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 overflow-y-auto p-1">
            {[
              { key: 'xActive', ch: 'x' as SixDofChannel, title: 'X Displacement', unit: 'm', color: CHANNEL_COLORS.x },
              { key: 'yActiveCh', ch: 'y' as SixDofChannel, title: 'Y Displacement', unit: 'm', color: CHANNEL_COLORS.y },
              { key: 'zActive', ch: 'z' as SixDofChannel, title: 'Z Displacement', unit: 'm', color: CHANNEL_COLORS.z },
              { key: 'rollActive', ch: 'roll' as SixDofChannel, title: 'Roll (φ — About X)', unit: angleUnit === 'rad' ? 'rad' : '°', color: CHANNEL_COLORS.roll },
              { key: 'pitchActive', ch: 'pitch' as SixDofChannel, title: 'Pitch (θ — About Y)', unit: angleUnit === 'rad' ? 'rad' : '°', color: CHANNEL_COLORS.pitch },
              { key: 'yawActive', ch: 'yaw' as SixDofChannel, title: 'Yaw (ψ — About Z)', unit: angleUnit === 'rad' ? 'rad' : '°', color: CHANNEL_COLORS.yaw },
            ].map((plot) => {
              const curVal = inspectedPoint ?? activePoint;
              const activeVal = curVal ? (curVal as any)[plot.key] : null;
              const isNonNeg =
                transformMode !== 'signed' &&
                !(isRotationalChannel(plot.ch) && transformMode !== 'abs');

              return (
                <div
                  key={plot.key}
                  className="flex flex-col border border-[#808080] rounded-[2px] bg-[#f8f9fa] p-1.5 min-h-[165px]"
                >
                  <div className="flex items-center justify-between pb-1 mb-1 border-b border-[#d0d0d0] px-1">
                    <button
                      type="button"
                      onClick={() => updateConfig({ varY: plot.ch, viewMode: 'dual-sync' })}
                      className="font-bold text-[11px] text-black hover:underline flex items-center gap-1"
                      title={`Inspect ${plot.title} in Synchronized Dual-Panel mode`}
                    >
                      <span
                        className="w-2.5 h-2.5 rounded-full inline-block"
                        style={{ backgroundColor: plot.color }}
                      />
                      {plot.title}
                    </button>
                    {activeVal !== null && activeVal !== undefined && (
                      <span className="font-mono tabular-nums text-[10px] font-bold bg-white border border-[#808080] px-1 rounded-[2px] text-black">
                        {Number(activeVal).toFixed(3)} {plot.unit}
                      </span>
                    )}
                  </div>

                  <div className="flex-1 w-full min-h-[115px]">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart
                        data={chartData}
                        syncId="tracker-6dof-grid"
                        margin={{ top: 5, right: 12, left: -12, bottom: 5 }}
                        onMouseMove={(e: any) => {
                          const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                          if (pt?.stepKey) setHoveredStepKey(pt.stepKey);
                        }}
                        onMouseLeave={() => setHoveredStepKey(null)}
                        onClick={(e: any) => {
                          const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                          if (pt) {
                            handleSelectPointOrFrame(pt);
                          }
                        }}
                      >
                        <CartesianGrid strokeDasharray="2 2" stroke="#e0e0e0" />
                        <XAxis
                          type="number"
                          dataKey="plotTime"
                          stroke="#555"
                          fontSize={9}
                          tickFormatter={(v) => Number(v).toFixed(2)}
                        />
                        <YAxis
                          type="number"
                          dataKey={plot.key}
                          stroke="#555"
                          fontSize={9}
                          tickFormatter={(v) => Number(v).toFixed(1)}
                          domain={isNonNeg ? [0, 'auto'] : ['auto', 'auto']}
                        />
                        <ReferenceLine y={0} stroke="#94a3b8" strokeDasharray="2 2" />
                        <Tooltip
                          content={({ active, payload }) => {
                            if (active && payload && payload.length) {
                              const d = payload[0].payload as DerivedGraphPoint;
                              const val = (d as any)[plot.key];
                              return (
                                <div className="bg-white border border-[#808080] rounded-[2px] p-1.5 text-[10px] font-mono tabular-nums text-black shadow-xs">
                                  <div className="font-bold text-slate-800">
                                    {formatPointTooltipHeader(d)}
                                  </div>
                                  <div style={{ color: plot.color }} className="font-bold">
                                    {plot.title}: {val !== null && val !== undefined ? Number(val).toFixed(4) : 'GAP'} {plot.unit}
                                  </div>
                                </div>
                              );
                            }
                            return null;
                          }}
                        />
                        <Line
                          type="linear"
                          dataKey={plot.key}
                          stroke={plot.color}
                          strokeWidth={1.8}
                          connectNulls={false}
                          dot={{ r: 2, fill: plot.color }}
                          isAnimationActive={false}
                        />
                        {curVal && curVal.plotTime !== null && (curVal as any)[plot.key] !== null && (
                          <ReferenceDot
                            x={curVal.plotTime}
                            y={(curVal as any)[plot.key]}
                            r={4.5}
                            fill="#dc2626"
                            stroke="#ffffff"
                            strokeWidth={1.2}
                          />
                        )}
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              );
            })}
          </div>
        ) : viewMode === 'sensor-strip' ? (
          /* ======================== FLIGHT-TEST ONBOARD SENSOR TELEMETRY STRIP (3-CHANNEL SYNCHRONIZED RECORDER) ======================== */
          <div id="sensor-strip-container" className="h-full flex flex-col gap-1.5 min-h-0 overflow-hidden">
            {/* Compact Top Sensor Recorder Header */}
            <div className="bg-[#F8FAFC] border border-[#CBD5E1] px-2.5 py-1 flex flex-wrap items-center justify-between gap-2 text-[10.5px] font-mono tabular-nums text-[#0F172A] shrink-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-sans font-bold text-[#0F172A]">
                  Flight-Test Sensor Strip
                </span>
                <span className="text-[#CBD5E1]">·</span>
                <span className="text-[#475569]">
                  {relativeToOrigin ? `Origin Tare t₀=F#${effectiveT0Frame} (0,0)` : 'World Coordinates'}
                </span>
                <span className="text-[#CBD5E1]">·</span>
                <span className="text-[#475569]">
                  v(t₀)=0: <strong className="text-[#0F172A]">{releaseFromRestAtT0 ? 'ON' : 'OFF'}</strong>
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                {sensorStripData.peakSpeed && (
                  <button
                    type="button"
                    onClick={() => handleSelectPointOrFrame(sensorStripData.peakSpeed!.frame)}
                    className="text-[#0F766E] hover:underline font-semibold cursor-pointer"
                    title="Jump to Peak Velocity frame"
                  >
                    Peak |v|: {sensorStripData.peakSpeed.v.toFixed(3)} m/s @ {sensorStripData.peakSpeed.t.toFixed(3)}s
                  </button>
                )}
                {sensorStripData.meanSpeed !== null && (
                  <>
                    <span className="text-[#CBD5E1]">·</span>
                    <span>
                      Mean |v|: <strong>{sensorStripData.meanSpeed.toFixed(3)} m/s</strong>
                    </span>
                  </>
                )}
                {sensorStripData.peakAccel && sensorStripData.peakG !== null && (
                  <>
                    <span className="text-[#CBD5E1]">·</span>
                    <button
                      type="button"
                      onClick={() => handleSelectPointOrFrame(sensorStripData.peakAccel!.frame)}
                      className="text-[#B91C1C] hover:underline font-semibold cursor-pointer"
                      title="Jump to Peak Acceleration frame"
                    >
                      Peak |a|: {sensorStripData.peakAccel.v.toFixed(2)} m/s² ({sensorStripData.peakG.toFixed(2)} G)
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Channel 1: Displacement Trace (m) */}
            <div className="flex-1 min-h-[82px] flex flex-col border border-[#CBD5E1] bg-white px-1.5 py-1">
              <div className="flex items-center justify-between text-[10px] font-mono tabular-nums border-b border-[#E2E8F0] pb-0.5 mb-0.5 shrink-0">
                <span className="font-sans font-bold text-[#1D4ED8]">
                  CH1 · {sensorStripData.dispLabel} &amp; Net |Δr| (m)
                </span>
                {sensorStripData.peakDisp && (
                  <span className="text-[#334155]">
                    Peak: <strong>{sensorStripData.peakDisp.v.toFixed(4)} m</strong> @ {sensorStripData.peakDisp.t.toFixed(3)}s (F#{sensorStripData.peakDisp.frame})
                  </span>
                )}
              </div>
              <div className="relative flex-1 min-h-0">
                <MemoizedStaticTraceLayer
                  traceRevision={staticTraceRevision}
                  render={() => (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={sensorStripData.points}
                    syncId="tracker-sensor-strip"
                    margin={{ top: 10, right: 18, left: 0, bottom: 2 }}
                    onClick={(e: any) => {
                      const pt = e?.activePayload?.[0]?.payload;
                      if (pt && typeof pt.frame === 'number') handleSelectPointOrFrame(pt.frame);
                    }}
                  >
                    <CartesianGrid strokeDasharray="2 2" stroke="#CBD5E1" />
                    <XAxis
                      type="number"
                      dataKey="t"
                      domain={zoomDomainX || ['dataMin', 'dataMax']}
                      allowDataOverflow={Boolean(zoomDomainX)}
                      stroke="#334155"
                      fontSize={9}
                      tickFormatter={(v) => Number(v).toFixed(2)}
                    />
                    <YAxis
                      type="number"
                      stroke="#334155"
                      fontSize={9}
                      tickFormatter={(v) => Number(v).toFixed(2)}
                      width={48}
                    />
                    <ReferenceLine y={0} stroke="#64748B" strokeWidth={1} />
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload?.length) return null;
                        const d = payload[0].payload;
                        return (
                          <div className="bg-white border border-[#94A3B8] p-1.5 text-[10px] font-mono tabular-nums text-[#0F172A] shadow-sm">
                            <div className="font-bold">F#{d.frame} · t = {Number(d.t).toFixed(4)} s</div>
                            <div className="text-[#1D4ED8]">Vertical: {d.dispVert?.toFixed(4)} m</div>
                            <div className="text-[#475569]">Net |Δr|: {d.dispMag?.toFixed(4)} m</div>
                            {d.sensorDisp != null && (
                              <div className="text-[#A21CAF] font-bold">Ref Sensor: {d.sensorDisp.toFixed(4)} m</div>
                            )}
                          </div>
                        );
                      }}
                    />
                    {showRawOverlay && (
                      <Line
                        type="linear"
                        dataKey="rawDispVert"
                        name="Raw Vertical (m)"
                        stroke="#94A3B8"
                        strokeWidth={1.1}
                        dot={false}
                        isAnimationActive={false}
                      />
                    )}
                    <Line
                      type="linear"
                      dataKey="dispVert"
                      name={sensorStripData.dispLabel}
                      stroke="#1D4ED8"
                      strokeWidth={2}
                      dot={{ r: 2, fill: '#1D4ED8' }}
                      isAnimationActive={false}
                    />
                    <Line
                      type="linear"
                      dataKey="dispMag"
                      name="Net |Δr| (m)"
                      stroke="#64748B"
                      strokeWidth={1.3}
                      strokeDasharray="4 3"
                      dot={false}
                      isAnimationActive={false}
                    />
                    {activeReferenceSensor?.active && (
                      <Line
                        type="linear"
                        dataKey="sensorDisp"
                        name="Ref Sensor (m)"
                        stroke="#C026D3"
                        strokeWidth={1.8}
                        strokeDasharray="5 3"
                        dot={false}
                        isAnimationActive={false}
                      />
                    )}
                    {sensorStripData.peakDisp && (
                      <ReferenceDot
                        x={sensorStripData.peakDisp.t}
                        y={sensorStripData.peakDisp.v}
                        r={4.5}
                        fill="#1D4ED8"
                        stroke="#FFFFFF"
                        strokeWidth={1.5}
                        label={{
                          value: `PEAK ${sensorStripData.peakDisp.v.toFixed(3)}m`,
                          position: 'top',
                          fill: '#1D4ED8',
                          fontSize: 9,
                          fontWeight: 700,
                        }}
                      />
                    )}
                  </LineChart>
                </ResponsiveContainer>
                  )}
                />
                <PlotPlayheadOverlay
                  xVal={activePoint && activePoint.relTime != null ? (useRelativeTime ? activePoint.relTime : activePoint.rawTime ?? 0) : null}
                  xDomain={sensorTimeDomainX}
                  layoutKey={staticTraceRevision}
                />
              </div>
            </div>

            {/* Channel 2: Total / Resultant Velocity |v| (m/s) */}
            <div className="flex-1 min-h-[82px] flex flex-col border border-[#CBD5E1] bg-white px-1.5 py-1">
              <div className="flex items-center justify-between text-[10px] font-mono tabular-nums border-b border-[#E2E8F0] pb-0.5 mb-0.5 shrink-0">
                <span className="font-sans font-bold text-[#0F766E]">
                  CH2 · Resultant Speed |v| (m/s)
                </span>
                <span className="text-[#334155]">
                  Mean: <strong>{sensorStripData.meanSpeed?.toFixed(3) ?? '—'} m/s</strong>
                  {sensorStripData.peakSpeed && (
                    <>
                      {' '}· Peak: <strong className="text-[#B91C1C]">{sensorStripData.peakSpeed.v.toFixed(3)} m/s</strong> @ {sensorStripData.peakSpeed.t.toFixed(3)}s (F#{sensorStripData.peakSpeed.frame})
                    </>
                  )}
                </span>
              </div>
              <div className="relative flex-1 min-h-0">
                <MemoizedStaticTraceLayer
                  traceRevision={staticTraceRevision}
                  render={() => (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={sensorStripData.points}
                    syncId="tracker-sensor-strip"
                    margin={{ top: 10, right: 18, left: 0, bottom: 2 }}
                    onClick={(e: any) => {
                      const pt = e?.activePayload?.[0]?.payload;
                      if (pt && typeof pt.frame === 'number') handleSelectPointOrFrame(pt.frame);
                    }}
                  >
                    <CartesianGrid strokeDasharray="2 2" stroke="#CBD5E1" />
                    <XAxis
                      type="number"
                      dataKey="t"
                      domain={zoomDomainX || ['dataMin', 'dataMax']}
                      allowDataOverflow={Boolean(zoomDomainX)}
                      stroke="#334155"
                      fontSize={9}
                      tickFormatter={(v) => Number(v).toFixed(2)}
                    />
                    <YAxis
                      type="number"
                      domain={[0, 'auto']}
                      stroke="#334155"
                      fontSize={9}
                      tickFormatter={(v) => Number(v).toFixed(2)}
                      width={48}
                    />
                    <ReferenceLine y={0} stroke="#64748B" strokeWidth={1} />
                    {sensorStripData.meanSpeed !== null && (
                      <ReferenceLine
                        y={sensorStripData.meanSpeed}
                        stroke="#475569"
                        strokeDasharray="5 3"
                        strokeWidth={1.1}
                        label={{
                          value: `MEAN ${sensorStripData.meanSpeed.toFixed(2)} m/s`,
                          position: 'insideTopLeft',
                          fill: '#334155',
                          fontSize: 9,
                        }}
                      />
                    )}
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload?.length) return null;
                        const d = payload[0].payload;
                        return (
                          <div className="bg-white border border-[#94A3B8] p-1.5 text-[10px] font-mono tabular-nums text-[#0F172A] shadow-sm">
                            <div className="font-bold">F#{d.frame} · t = {Number(d.t).toFixed(4)} s</div>
                            <div className="text-[#0F766E] font-bold">Speed |v|: {d.speed !== null ? `${d.speed.toFixed(3)} m/s` : '—'}</div>
                            {d.sensorSpeed != null && (
                              <div className="text-[#A21CAF] font-bold">Ref Sensor: {d.sensorSpeed.toFixed(3)} m/s</div>
                            )}
                          </div>
                        );
                      }}
                    />
                    {showRawOverlay && (
                      <Line
                        type="linear"
                        dataKey="rawSpeed"
                        name="Raw Speed |v| (m/s)"
                        stroke="#94A3B8"
                        strokeWidth={1.1}
                        dot={false}
                        isAnimationActive={false}
                      />
                    )}
                    <Line
                      type="linear"
                      dataKey="speed"
                      name="Total Speed |v| (m/s)"
                      stroke="#0F766E"
                      strokeWidth={2}
                      dot={{ r: 2, fill: '#0F766E' }}
                      isAnimationActive={false}
                    />
                    {activeReferenceSensor?.active && (
                      <Line
                        type="linear"
                        dataKey="sensorSpeed"
                        name="Ref Sensor (m/s)"
                        stroke="#C026D3"
                        strokeWidth={1.8}
                        strokeDasharray="5 3"
                        dot={false}
                        isAnimationActive={false}
                      />
                    )}
                    {sensorStripData.peakSpeed && (
                      <ReferenceDot
                        x={sensorStripData.peakSpeed.t}
                        y={sensorStripData.peakSpeed.v}
                        r={4.5}
                        fill="#B91C1C"
                        stroke="#FFFFFF"
                        strokeWidth={1.5}
                        label={{
                          value: `PEAK ${sensorStripData.peakSpeed.v.toFixed(2)} m/s`,
                          position: 'top',
                          fill: '#B91C1C',
                          fontSize: 9.5,
                          fontWeight: 700,
                        }}
                      />
                    )}
                  </LineChart>
                </ResponsiveContainer>
                  )}
                />
                <PlotPlayheadOverlay
                  xVal={activePoint && activePoint.relTime != null ? (useRelativeTime ? activePoint.relTime : activePoint.rawTime ?? 0) : null}
                  xDomain={sensorTimeDomainX}
                  layoutKey={staticTraceRevision}
                />
              </div>
            </div>

            {/* Channel 3: Acceleration |a| (m/s²) & 1g Reference */}
            <div className="flex-1 min-h-[82px] flex flex-col border border-[#CBD5E1] bg-white px-1.5 py-1">
              <div className="flex items-center justify-between text-[10px] font-mono tabular-nums border-b border-[#E2E8F0] pb-0.5 mb-0.5 shrink-0">
                <span className="font-sans font-bold text-[#B91C1C]">
                  CH3 · Resultant Acceleration |a| (m/s²) · 1g Ref (9.81 m/s²)
                </span>
                {sensorStripData.peakAccel && sensorStripData.peakG !== null && (
                  <span className="text-[#334155]">
                    Peak: <strong className="text-[#B91C1C]">{sensorStripData.peakAccel.v.toFixed(2)} m/s² ({sensorStripData.peakG.toFixed(2)} G)</strong> @ {sensorStripData.peakAccel.t.toFixed(3)}s (F#{sensorStripData.peakAccel.frame})
                  </span>
                )}
              </div>
              <div className="relative flex-1 min-h-0">
                <MemoizedStaticTraceLayer
                  traceRevision={staticTraceRevision}
                  render={() => (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={sensorStripData.points}
                    syncId="tracker-sensor-strip"
                    margin={{ top: 10, right: 18, left: 0, bottom: 12 }}
                    onClick={(e: any) => {
                      const pt = e?.activePayload?.[0]?.payload;
                      if (pt && typeof pt.frame === 'number') handleSelectPointOrFrame(pt.frame);
                    }}
                  >
                    <CartesianGrid strokeDasharray="2 2" stroke="#CBD5E1" />
                    <XAxis
                      type="number"
                      dataKey="t"
                      domain={zoomDomainX || ['dataMin', 'dataMax']}
                      allowDataOverflow={Boolean(zoomDomainX)}
                      stroke="#334155"
                      fontSize={9}
                      tickFormatter={(v) => Number(v).toFixed(2)}
                      label={{
                        value: useRelativeTime ? 'Elapsed Time Δt from t₀ (s)' : 'Physical Time t (s)',
                        position: 'insideBottom',
                        offset: -8,
                        fill: '#334155',
                        fontSize: 9.5,
                      }}
                    />
                    <YAxis
                      type="number"
                      domain={[0, 'auto']}
                      stroke="#334155"
                      fontSize={9}
                      tickFormatter={(v) => Number(v).toFixed(1)}
                      width={48}
                    />
                    <ReferenceLine y={0} stroke="#64748B" strokeWidth={1} />
                    <ReferenceLine
                      y={9.80665}
                      stroke="#0369A1"
                      strokeDasharray="4 3"
                      strokeWidth={1.1}
                      label={{
                        value: '1g (9.81)',
                        position: 'insideTopRight',
                        fill: '#0369A1',
                        fontSize: 9,
                      }}
                    />
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload?.length) return null;
                        const d = payload[0].payload;
                        return (
                          <div className="bg-white border border-[#94A3B8] p-1.5 text-[10px] font-mono tabular-nums text-[#0F172A] shadow-sm">
                            <div className="font-bold">F#{d.frame} · t = {Number(d.t).toFixed(4)} s</div>
                            <div className="text-[#B91C1C] font-bold">
                              |a|: {d.accel !== null ? `${d.accel.toFixed(2)} m/s² (${d.gForce?.toFixed(2)} G)` : '—'}
                            </div>
                            {d.sensorAccel != null && (
                              <div className="text-[#A21CAF] font-bold">Ref Sensor: {d.sensorAccel.toFixed(2)} m/s²</div>
                            )}
                          </div>
                        );
                      }}
                    />
                    {showRawOverlay && (
                      <Line
                        type="linear"
                        dataKey="rawAccel"
                        name="Raw |a| (m/s²)"
                        stroke="#94A3B8"
                        strokeWidth={1.1}
                        dot={false}
                        isAnimationActive={false}
                      />
                    )}
                    <Line
                      type="linear"
                      dataKey="accel"
                      name="Resultant |a| (m/s²)"
                      stroke="#B91C1C"
                      strokeWidth={2}
                      dot={{ r: 2, fill: '#B91C1C' }}
                      isAnimationActive={false}
                    />
                    {activeReferenceSensor?.active && (
                      <Line
                        type="linear"
                        dataKey="sensorAccel"
                        name="Ref Sensor (m/s²)"
                        stroke="#C026D3"
                        strokeWidth={1.8}
                        strokeDasharray="5 3"
                        dot={false}
                        isAnimationActive={false}
                      />
                    )}
                    {sensorStripData.peakAccel && (
                      <ReferenceDot
                        x={sensorStripData.peakAccel.t}
                        y={sensorStripData.peakAccel.v}
                        r={4.5}
                        fill="#B91C1C"
                        stroke="#FFFFFF"
                        strokeWidth={1.5}
                        label={{
                          value: `PEAK ${sensorStripData.peakAccel.v.toFixed(1)}`,
                          position: 'top',
                          fill: '#B91C1C',
                          fontSize: 9.5,
                          fontWeight: 700,
                        }}
                      />
                    )}
                  </LineChart>
                </ResponsiveContainer>
                  )}
                />
                <PlotPlayheadOverlay
                  xVal={activePoint && activePoint.relTime != null ? (useRelativeTime ? activePoint.relTime : activePoint.rawTime ?? 0) : null}
                  xDomain={sensorTimeDomainX}
                  layoutKey={staticTraceRevision}
                />
              </div>
            </div>
          </div>
        ) : (
          /* ======================== SINGLE HIGH-RESOLUTION CONFIGURABLE PLOT ======================== */
          <div id="single-panel-container" className="h-full flex flex-col border border-[#CBD5E1] rounded-[3px] bg-white overflow-hidden">
            {renderMetrologyHudStrip(panel1ErrorReport, 'panel1')}
            {isSensorMode && activeExtrema && (
              <div
                id="sensor-extrema-strip-single"
                className="min-h-[20px] bg-white border-b border-[#CBD5E1] px-2 py-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] font-mono tabular-nums text-[#334155] shrink-0"
              >
                <span>
                  t₀: <strong className="text-[#0F172A]">{activeExtrema.firstVal?.toFixed(3)} {yUnit}</strong>
                </span>
                <span className="text-[#CBD5E1]">·</span>
                <span>
                  Mean: <strong className="text-[#0F172A]">{activeExtrema.mean.toFixed(3)} {yUnit}</strong>
                </span>
                <span className="text-[#CBD5E1]">·</span>
                <button
                  type="button"
                  onClick={() => activeExtrema.maxPt && handleSelectPointOrFrame(activeExtrema.maxPt)}
                  className="text-[#B91C1C] hover:underline font-semibold cursor-pointer"
                >
                  Peak: {activeExtrema.maxVal?.toFixed(3)} {yUnit} @ {activeExtrema.maxPt?.xVal?.toFixed(3)}
                  {varX === 't' ? 's' : ''}
                </button>
                <span className="text-[#CBD5E1]">·</span>
                <button
                  type="button"
                  onClick={() => activeExtrema.minPt && handleSelectPointOrFrame(activeExtrema.minPt)}
                  className="text-[#0369A1] hover:underline font-semibold cursor-pointer"
                >
                  Min: {activeExtrema.minVal?.toFixed(3)} {yUnit} @ {activeExtrema.minPt?.xVal?.toFixed(3)}
                  {varX === 't' ? 's' : ''}
                </button>
                <span className="text-[#CBD5E1]">·</span>
                <span>
                  End: <strong className="text-[#0F172A]">{activeExtrema.lastVal?.toFixed(3)} {yUnit}</strong>
                </span>
              </div>
            )}
            <div className="relative flex-1 min-h-0">
              <MemoizedStaticTraceLayer
                traceRevision={staticTraceRevision}
                render={() => (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={chartData}
                  margin={{ top: isSensorMode ? 18 : 12, right: 22, left: 0, bottom: 20 }}
                  onMouseMove={(e: any) => {
                    const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                    if (pt?.stepKey) {
                      setHoveredStepKey(pt.stepKey);
                    }
                  }}
                  onMouseLeave={() => setHoveredStepKey(null)}
                  onClick={(e: any) => {
                    const pt = e?.activePayload?.[0]?.payload as DerivedGraphPoint | undefined;
                    if (pt) {
                      handleSelectPointOrFrame(pt);
                    }
                  }}
                >
                  <CartesianGrid
                    strokeDasharray={isSensorMode ? '2 2' : '3 3'}
                    stroke={isSensorMode ? '#CBD5E1' : '#cccccc'}
                  />
                  <XAxis
                    type="number"
                    dataKey="xVal"
                    domain={zoomDomainX || (varX !== 't' ? ['auto', 'auto'] : ['dataMin', 'dataMax'])}
                    allowDataOverflow={Boolean(zoomDomainX)}
                    allowDuplicatedCategory={false}
                    stroke="#000000"
                    fontSize={10}
                    tickFormatter={(val) => Number(val).toFixed(2)}
                    label={{
                      value: xLabel,
                      position: 'insideBottom',
                      offset: -12,
                      fill: '#000000',
                      fontSize: 11,
                    }}
                  />
                  <YAxis
                    type="number"
                    dataKey="yActive"
                    stroke="#000000"
                    fontSize={10}
                    tickFormatter={(val) => Number(val).toFixed(2)}
                    domain={
                      zoomDomainY ||
                      (transformMode !== 'signed' &&
                      !(isRotationalChannel(varY) && transformMode !== 'abs')
                        ? [0, 'auto']
                        : ['auto', 'auto'])
                    }
                    allowDataOverflow={Boolean(zoomDomainY)}
                    label={{
                      value: yActiveLabel,
                      angle: -90,
                      position: 'insideLeft',
                      offset: 12,
                      fill: '#000000',
                      fontSize: 11,
                    }}
                  />
                  <ReferenceLine y={0} stroke="#64748b" strokeDasharray="4 2" />
                  {isSensorMode && activeExtrema && (
                    <ReferenceLine
                      y={activeExtrema.mean}
                      stroke="#475569"
                      strokeDasharray="5 3"
                      strokeWidth={1.2}
                      label={{
                        value: `MEAN ${activeExtrema.mean.toFixed(2)} ${yUnit}`,
                        position: 'insideTopLeft',
                        fill: '#334155',
                        fontSize: 9.5,
                      }}
                    />
                  )}
                  <Tooltip
                    content={({ active, payload }) => {
                      if (active && payload && payload.length) {
                        const data = payload[0].payload as DerivedGraphPoint;
                        return (
                          <div className="bg-white border border-[#808080] rounded-[2px] p-2 text-xs font-mono tabular-nums text-black shadow-xs">
                            <div className="text-[#333333] mb-1 font-semibold">
                              {formatPointTooltipHeader(data)}
                            </div>
                            <div className="text-black font-bold">
                              {xLabel}: <strong>{data.xVal}</strong>
                            </div>
                            <div className="text-[#1e3a5f] font-bold">
                              {yActiveLabel}: <strong>{data.yActive}</strong>
                            </div>
                            {varX !== 't' && data.xErrorPct != null ? (
                              <div className="text-[#0F172A] text-[10.5px] font-semibold mt-0.5">
                                (X_err: ±{data.xErrorPct.toFixed(2)}%, Y_err: ±{(data.errorPct ?? 0).toFixed(2)}%, Combined: ±{(data.errorPct ?? 0).toFixed(2)}%)
                              </div>
                            ) : (
                              <div className="text-[#0F172A] text-[10.5px] font-semibold mt-0.5">
                                Error: ±{(data.errorPct ?? 0).toFixed(2)}% ({formatCompactAbsoluteError(data.ySigma ?? 0, yUnit)}) | Accuracy: {(data.accuracyPct ?? 100).toFixed(2)}%
                              </div>
                            )}
                            {data.fitY !== null && data.fitY !== undefined && (
                              <div className="text-[#b45309] text-[10px] font-medium">
                                Fit: {data.fitY}
                              </div>
                            )}
                          </div>
                        );
                      }
                      return null;
                    }}
                  />
                  {showLegend && <Legend verticalAlign="top" height={24} wrapperStyle={{ fontSize: '11px' }} />}
                  {showUncertaintyBand && (
                    <>
                      <Line
                        type="linear"
                        dataKey="yActiveUpper"
                        name="+1σ Bound"
                        stroke="#94a3b8"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        dot={false}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                      <Line
                        type="linear"
                        dataKey="yActiveLower"
                        name="-1σ Bound"
                        stroke="#94a3b8"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        dot={false}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                    </>
                  )}
                  {fitType !== 'none' && (
                    <Line
                      type="monotone"
                      dataKey="fitY"
                      stroke="#b45309"
                      strokeWidth={2}
                      dot={false}
                      name="Fitted Curve"
                      isAnimationActive={false}
                    />
                  )}
                  {!isNormalizedMode && (varY === 'a' || varY === 'ax' || varY === 'ay' || varY === 'az') && (
                    <>
                      <ReferenceLine
                        y={STANDARD_GRAVITY_MPS2}
                        stroke="#0369A1"
                        strokeDasharray="4 3"
                        strokeWidth={1}
                        label={{ value: '+1g', position: 'insideTopRight', fill: '#0369A1', fontSize: 9 }}
                      />
                      <ReferenceLine
                        y={-STANDARD_GRAVITY_MPS2}
                        stroke="#0369A1"
                        strokeDasharray="4 3"
                        strokeWidth={1}
                        label={{ value: '-1g', position: 'insideBottomRight', fill: '#0369A1', fontSize: 9 }}
                      />
                    </>
                  )}
                  {!isNormalizedMode && varY === 'gForce' && (
                    <ReferenceLine
                      y={1.0}
                      stroke="#0369A1"
                      strokeDasharray="4 3"
                      strokeWidth={1}
                      label={{ value: '1.0g', position: 'insideTopRight', fill: '#0369A1', fontSize: 9 }}
                    />
                  )}
                  {showRawOverlay && activeSnapshot && activeSnapshot.filter.filterType !== 'raw' && (
                    <Line
                      type="linear"
                      dataKey="yPlotRaw"
                      stroke="#94A3B8"
                      strokeWidth={1.2}
                      dot={false}
                      connectNulls={false}
                      name="Unfiltered Raw"
                      isAnimationActive={false}
                    />
                  )}
                  {activeReferenceSensor?.active && activeReferenceSensor.columnMap.targetChannel === varY && varX === 't' && (
                    <Line
                      type="linear"
                      dataKey="yPlotSensor"
                      stroke="#C026D3"
                      strokeWidth={2}
                      strokeDasharray="5 3"
                      dot={false}
                      connectNulls={false}
                      name={`Ref Sensor (${activeReferenceSensor.name})`}
                      isAnimationActive={false}
                    />
                  )}
                  <Line
                    type="linear"
                    dataKey={isNormalizedMode ? 'yPlotActive' : 'yActive'}
                    stroke={CHANNEL_COLORS[varY] || activeTrack?.color || '#1e3a5f'}
                    strokeWidth={2}
                    connectNulls={false}
                    dot={renderCustomDot(CHANNEL_COLORS[varY] || activeTrack?.color || '#1e3a5f')}
                    activeDot={{ r: 5.5, stroke: '#1e3a5f', strokeWidth: 2 }}
                    name={
                      isNormalizedMode
                        ? `${yActiveLabel} (${normalizedScaleMode === 'pct_peak' ? '% peak' : '0–1'})`
                        : yActiveLabel
                    }
                    isAnimationActive={false}
                  />
                  {isSensorMode && activeExtrema?.maxPt && activeExtrema.maxPt.xVal !== null && activeExtrema.maxVal !== null && (
                    <ReferenceDot
                      x={activeExtrema.maxPt.xVal}
                      y={activeExtrema.maxVal}
                      r={5}
                      fill="#B91C1C"
                      stroke="#FFFFFF"
                      strokeWidth={1.5}
                      label={{
                        value: `PEAK ${activeExtrema.maxVal.toFixed(2)} ${yUnit}`,
                        position: 'top',
                        fill: '#B91C1C',
                        fontSize: 10,
                        fontWeight: 700,
                      }}
                    />
                  )}
                  {isSensorMode &&
                    activeExtrema?.minPt &&
                    activeExtrema.minPt.xVal !== null &&
                    activeExtrema.minVal !== null &&
                    activeExtrema.maxVal !== null &&
                    Math.abs(activeExtrema.maxVal - activeExtrema.minVal) > 1e-6 && (
                      <ReferenceDot
                        x={activeExtrema.minPt.xVal}
                        y={activeExtrema.minVal}
                        r={4.5}
                        fill="#0369A1"
                        stroke="#FFFFFF"
                        strokeWidth={1.5}
                        label={{
                          value: `MIN ${activeExtrema.minVal.toFixed(2)} ${yUnit}`,
                          position: 'bottom',
                          fill: '#0369A1',
                          fontSize: 9.5,
                          fontWeight: 700,
                        }}
                      />
                    )}
                  {referenceT0Point &&
                    referenceT0Point.xVal !== null &&
                    referenceT0Point.yActive !== null && (
                      <ReferenceDot
                        x={referenceT0Point.xVal}
                        y={referenceT0Point.yActive}
                        r={6.5}
                        fill="#ffffff"
                        stroke="#dc2626"
                        strokeWidth={2}
                      />
                    )}
                </LineChart>
              </ResponsiveContainer>
                )}
              />
              <PlotPlayheadOverlay
                xVal={activePoint?.xVal ?? null}
                yVal={isNormalizedMode ? (activePoint?.yPlotActive ?? null) : (activePoint?.yActive ?? null)}
                xDomain={effectiveDomainX}
                yDomain={activeDomainY}
                layoutKey={staticTraceRevision}
                dotColor="#B91C1C"
              />
            </div>
          </div>
        )}
      </div>

      {/* Standalone Metrology Audit Modal fallback when triggered inside PlotView */}
      {localAuditModalPanel !== null && (
        <MetrologyAuditModal
          isOpen={true}
          onClose={() => setLocalAuditModalPanel(null)}
          panel1Report={panel1ErrorReport}
          panel2Report={panel2ErrorReport}
          initialPanel={localAuditModalPanel}
          onSelectFrame={handleSelectPointOrFrame}
          trackName={activeTrack?.name}
          fps={fps}
          metrologyProfile={metrologyProfile}
          traceability={traceability}
          ambientEnvironment={ambientEnvironment}
          provenanceHashes={provenanceHashes}
          auditTrail={auditTrail}
        />
      )}
    </div>
  );
});
PlotView.displayName = 'PlotView';
