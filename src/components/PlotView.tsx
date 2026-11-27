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
} from '../utils/sixChannelGraphing';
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
} from 'lucide-react';
import type { ReportSnapshotItem } from '../utils/reportNarrativeBuilder';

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

export const PlotView: React.FC<PlotViewProps> = ({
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
}) => {
  const localSoundSpeedMps = resolveSoundSpeedMps(ambientEnvironment);
  const isSixDofMode = analysisMode === '6dof';
  const is3DOr6DofMode = analysisMode === '3d_stereo' || analysisMode === '6dof';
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
    angleWrapMode = 'unwrapped',
    angleUnit = 'deg',
    coordConvention = 'NED_Z_DOWN',
    channelSignConfig,
    referenceFrameMode = 'M_wrt_L',
    activeVirtualPointId = 'vp-cg',
    invertChannels = {},
    filterConfig = { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 45 },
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

  const handleApplySignConventionPreset = (convention: 'NED_Z_DOWN' | 'ENU_Z_UP') => {
    updateConfig({
      coordConvention: convention,
      channelSignConfig: getDefaultSignMatrixForConvention(convention),
      invertChannels: {},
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

  // Attach fitted values to derivedPoints
  const chartData = useMemo(() => {
    return derivedPoints.map((p) => {
      let fitY: number | null = null;
      if (fitResult && p.xVal !== null && Number.isFinite(p.xVal)) {
        const x = p.xVal;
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
      return {
        ...p,
        fitY: fitY !== null && Number.isFinite(fitY) ? Number(fitY.toFixed(5)) : null,
      };
    });
  }, [derivedPoints, fitResult]);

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

  // Horizontal X bounds for manual zoom & pan
  const dataBoundsX = useMemo((): [number, number] => {
    const xs = chartData
      .map((p) => p.xVal)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    if (xs.length === 0) return [0, 1];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    return minX === maxX ? [minX - 1, maxX + 1] : [minX, maxX];
  }, [chartData]);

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

  // Export Vector SVG
  const handleExportSVG = (themeOverride?: PublicationPlotTheme) => {
    const svgString = renderPublicationPlotSVG(
      activeTrack,
      internalConfig,
      derivedPoints,
      themeOverride || publicationTheme,
      panel1ErrorReport,
      panel2ErrorReport,
      analysisMode,
      { calibration, triangulation, fps }
    );
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${activeTrack?.name || 'telemetry'}_${varY}_vs_${varX}_${
      themeOverride || publicationTheme
    }.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setIsExportMenuOpen(false);
  };

  // Export High-Resolution PNG (300 DPI rasterization from Vector SVG)
  const handleExportPNG300DPI = (themeOverride?: PublicationPlotTheme) => {
    const chosenTheme = themeOverride || publicationTheme;
    const svgString = renderPublicationPlotSVG(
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
                  <option value="x">X Displacement (m)</option>
                  <option value="y">Y Displacement (m)</option>
                  {is3DOr6DofMode && <option value="z">Z Displacement (m)</option>}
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
                <optgroup label="Time">
                  <option value="t">t Relative Time (s)</option>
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
                  <option value="x">X Displacement (m)</option>
                  <option value="y">Y Displacement (m)</option>
                  {is3DOr6DofMode && <option value="z">Z Displacement (m)</option>}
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

      {/* ======================== BAR 2: ULTRA-SLIM TELEMETRY CONTEXT STRIP (22px, 11px Monospace) ======================== */}
      <div className="h-[22px] bg-[#F8FAFC] border-b border-[#DEE2E6] px-2.5 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#1E293B] shrink-0 overflow-x-auto">
        <div className="flex items-center gap-1.5 whitespace-nowrap">
          {isSixDofMode && (
            <>
              <button
                type="button"
                onClick={() => updateConfig({ showSettingsDrawer: !showSettingsDrawer })}
                className="hover:text-[#2563EB] transition-colors cursor-pointer"
                title="Click to configure Reference Frame"
              >
                Frame: <strong className="text-[#0F172A]">{referenceFrameMode.replace(/_/g, ' ')}</strong>
              </button>
              <span className="text-[#CBD5E1]">|</span>
            </>
          )}
          <button
            type="button"
            onClick={() => updateConfig({ showSettingsDrawer: !showSettingsDrawer })}
            className="hover:text-[#2563EB] transition-colors cursor-pointer"
            title="Click to open Sign & Direction Matrix"
          >
            Axes:{' '}
            <strong className="text-[#0F172A]">
              {formatSignMatrixSummary(coordConvention, channelSignConfig, invertChannels, true)}
            </strong>
          </button>
          {isSixDofMode && (
            <>
              <span className="text-[#CBD5E1]">|</span>
              <button
                type="button"
                onClick={() => updateConfig({ showSettingsDrawer: !showSettingsDrawer })}
                className="hover:text-[#2563EB] transition-colors cursor-pointer"
                title="Click to select Active Virtual Critical Point"
              >
                VP:{' '}
                <strong className="text-[#0F172A]">
                  {(
                    activeTrack?.virtualPointsCatalog || [
                      { id: 'vp-cg', name: 'Missile CG' },
                      { id: 'vp-nose', name: 'Nose Tip' },
                      { id: 'vp-fin-upper', name: 'Aft Upper Fin Tip' },
                      { id: 'vp-tail', name: 'Tail Boattail' },
                    ]
                  ).find((v) => v.id === (activeVirtualPointId || 'vp-cg'))?.name || 'Missile CG'}
                </strong>
              </button>
            </>
          )}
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
          </span>
          <span className="text-[#CBD5E1]">|</span>
          <button
            type="button"
            onClick={() => updateConfig({ showSettingsDrawer: !showSettingsDrawer })}
            className="hover:text-[#2563EB] transition-colors cursor-pointer"
            title="Click to configure Savitzky-Golay or Butterworth signal filter"
          >
            Filter:{' '}
            <strong className="text-[#0F172A]">
              {filterConfig?.type === 'savgol'
                ? `SG(${filterConfig.windowSize || 7})`
                : filterConfig?.type === 'butterworth'
                ? `BW(${filterConfig.cutoffHz || 45}Hz)`
                : 'Raw'}
            </strong>
          </button>
          <span className="text-[#CBD5E1]">|</span>
          <button
            id="btn-toggle-error-envelope"
            type="button"
            onClick={() => updateConfig({ showUncertaintyBand: !showUncertaintyBand })}
            className="hover:text-[#2563EB] transition-colors cursor-pointer"
            title="Show Error % Envelope (±1σ / %) & Parametric Uncertainty Crosshairs"
          >
            Error Envelope (±1σ): <strong className="text-[#0F172A]">{showUncertaintyBand ? 'ON' : 'OFF'}</strong>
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
                <span className="font-semibold text-[#475569] whitespace-nowrap">Axes Conv:</span>
                <select
                  id="select-coord-convention"
                  value={coordConvention}
                  onChange={(e) =>
                    handleApplySignConventionPreset(e.target.value as 'ENU_Z_UP' | 'NED_Z_DOWN')
                  }
                  className="flex-1 bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
                >
                  <option value="NED_Z_DOWN">Aerospace NED (+Z Down)</option>
                  <option value="ENU_Z_UP">Standard ENU (+Z Up)</option>
                </select>
              </div>

              {isSixDofMode && (
                <>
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
                </>
              )}
            </div>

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
              <span className="font-semibold text-[#475569]">Derivative Filter:</span>
              <select
                id="select-signal-filter-type"
                value={filterConfig?.type || 'raw'}
                onChange={(e) =>
                  updateConfig({
                    filterConfig: {
                      ...(filterConfig || { windowSize: 7, polyOrder: 2, cutoffHz: 45 }),
                      type: e.target.value as 'raw' | 'savgol' | 'butterworth',
                    },
                  })
                }
                className="bg-white border border-[#CBD5E1] rounded-[2px] px-1.5 py-0.5 font-semibold text-[#1E293B]"
              >
                <option value="raw">Raw (Unfiltered)</option>
                <option value="savgol">Savitzky-Golay Polynomial Smooth</option>
                <option value="butterworth">Zero-Phase 4th-Order Butterworth LP</option>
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

              {filterConfig?.type === 'butterworth' && (
                <>
                  <span className="font-semibold text-[#475569]">Cutoff Frequency (Hz):</span>
                  <div className="flex items-center gap-1">
                    <input
                      id="input-butterworth-cutoff"
                      type="number"
                      min={1}
                      max={500}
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
            </div>
          </div>
        </div>
      </div>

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

                <div className="flex-1 min-h-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={chartData}
                      syncId="tracker-dual-sync"
                      margin={{ top: 6, right: 16, left: 0, bottom: 2 }}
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
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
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
                      {activePoint && activePoint.xVal !== null && activePoint.ySigned !== null && (
                        <ReferenceDot
                          x={activePoint.xVal}
                          y={activePoint.ySigned}
                          r={5}
                          fill="#dc2626"
                          stroke="#ffffff"
                          strokeWidth={1.5}
                        />
                      )}
                    </LineChart>
                  </ResponsiveContainer>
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

                <div className="flex-1 min-h-0">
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
                        strokeWidth={2}
                        connectNulls={false}
                        dot={renderCustomDot('#047857')}
                        activeDot={{ r: 5, stroke: '#0f172a', strokeWidth: 1.5 }}
                        isAnimationActive={false}
                      />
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
                      {activePoint &&
                        activePoint.xVal !== null &&
                        activePoint.yPanel2Distance !== null && (
                          <ReferenceDot
                            x={activePoint.xVal}
                            y={activePoint.yPanel2Distance}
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
        ) : (
          /* ======================== SINGLE HIGH-RESOLUTION CONFIGURABLE PLOT ======================== */
          <div id="single-panel-container" className="h-full flex flex-col border border-[#CBD5E1] rounded-[3px] bg-white overflow-hidden">
            {renderMetrologyHudStrip(panel1ErrorReport, 'panel1')}
            <div className="flex-1 min-h-0">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={chartData}
                  margin={{ top: 12, right: 20, left: 0, bottom: 20 }}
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
                  <CartesianGrid strokeDasharray="3 3" stroke="#cccccc" />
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
                  <Line
                    type="linear"
                    dataKey="yActive"
                    stroke={CHANNEL_COLORS[varY] || activeTrack?.color || '#1e3a5f'}
                    strokeWidth={2}
                    connectNulls={false}
                    dot={renderCustomDot(CHANNEL_COLORS[varY] || activeTrack?.color || '#1e3a5f')}
                    activeDot={{ r: 5.5, stroke: '#1e3a5f', strokeWidth: 2 }}
                    name={yActiveLabel}
                    isAnimationActive={false}
                  />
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
                  {activePoint && activePoint.xVal !== null && activePoint.yActive !== null && (
                    <ReferenceDot
                      x={activePoint.xVal}
                      y={activePoint.yActive}
                      r={6}
                      fill="#b91c1c"
                      stroke="#ffffff"
                      strokeWidth={1.5}
                    />
                  )}
                </LineChart>
              </ResponsiveContainer>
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
};
