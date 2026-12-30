/**
 * @module telemetryParametersSummary
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard ISO 1151-1; NABL-141 Issue 04; IS/ISO/IEC 17025:2017 Cl. 7.8.2.1
 * @req REQ-GEO-005, REQ-GEO-006, REQ-MET-006
 * @determinism 100% Deterministic (Delegates to Single-Source TelemetryRunSnapshot; Zero Duplicated Math)
 * @units Length: m | Time: s | Velocity: m/s | Accel: m/s^2 | Angle: deg | Mass: kg | Energy: J
 */
import type {
  AnalysisMode,
  Calibration,
  ClipSettings,
  GraphConfig,
  ReferenceSensorCsvDataset,
  Track,
} from '../types';
import { DEFAULT_GRAPH_CONFIG } from './sixChannelGraphing';
import {
  buildTelemetrySnapshot,
  type SnapshotParameterRow,
  type TelemetryRunSummary,
} from './telemetrySnapshot';

export type ChannelParameterRow = SnapshotParameterRow;
export type OfficialFlightTestSummary = TelemetryRunSummary;

/**
 * Computes the complete, official tabular flight-test & drop-test kinematics parameter
 * summary strictly from the single-source-of-truth buildTelemetrySnapshot engine.
 */
export function computeOfficialParameterSummary(params: {
  track: Track | null | undefined;
  graphConfig?: GraphConfig;
  analysisMode?: AnalysisMode;
  clip?: Partial<ClipSettings> | null;
  calibration?: Partial<Calibration> | null;
  gravityAxis?: 'Y' | 'Z';
  soundSpeedMps?: number;
  referenceSensor?: ReferenceSensorCsvDataset | null;
}): OfficialFlightTestSummary | null {
  const snapshot = buildTelemetrySnapshot({
    track: params.track,
    graphConfig: params.graphConfig ?? DEFAULT_GRAPH_CONFIG,
    analysisMode: params.analysisMode ?? '2D',
    clip: params.clip,
    calibration: params.calibration,
    gravityAxis: params.gravityAxis,
    soundSpeedMps: params.soundSpeedMps,
    referenceSensor: params.referenceSensor,
  });

  return snapshot ? snapshot.summary : null;
}

/**
 * Formats the Official Flight-Test Parameter Summary into Excel/MATLAB-ready TSV.
 * Preserves legacy 10-column prefix while appending RMS and Signal Basis for audit completeness.
 */
export function formatOfficialParameterSummaryTSV(summary: OfficialFlightTestSummary): string {
  const fmt = (v: number | null, d: number): string =>
    v !== null && Number.isFinite(v) ? v.toFixed(d) : '—';

  const lines: string[] = [
    `# Official Flight-Test Kinematics Parameter Summary`,
    `# Track: ${summary.trackName} | Mass: ${summary.massKg.toFixed(3)} kg | Valid Samples: ${summary.validCount}/${summary.totalCount}`,
    `# Origin Tare (t0): ${summary.originTareActive ? `ON (F#${summary.t0Frame}, t0=${summary.t0TimeSec.toFixed(4)} s)` : 'OFF (World Coordinates)'} | Release v(t0)=0 Boundary: ${summary.releaseFromRestActive ? 'ON' : 'OFF'} (${summary.releaseMode}) | Signal Basis: ${summary.filterBasisLabel}`,
    `# Duration: ${summary.durationSec.toFixed(4)} s | Drop (${summary.gravityAxis}): ${summary.dropHeightM.toFixed(4)} m | Net Disp |Δr|: ${summary.netDisplacementM.toFixed(4)} m | Path L: ${summary.pathLengthM.toFixed(4)} m | Avg |Δr|/Δt: ${summary.avgVelocityMagMps.toFixed(3)} m/s | Mean |v|: ${summary.meanSpeedMps.toFixed(3)} m/s`,
    `Parameter\tUnit\tRelease (t0)\tMean\tMin\tMin @ t(s)\tPeak\tPeak @ t(s)\tTerminal (t_end)\tNet Delta\tRMS\tBasis`,
  ];

  for (const row of summary.rows) {
    lines.push(
      [
        row.label,
        row.unit,
        fmt(row.initial, row.decimals),
        fmt(row.mean, row.decimals),
        fmt(row.min, row.decimals),
        row.minTimeSec !== null ? row.minTimeSec.toFixed(4) : '—',
        fmt(row.peak, row.decimals),
        row.peakTimeSec !== null ? row.peakTimeSec.toFixed(4) : '—',
        fmt(row.terminal, row.decimals),
        fmt(row.netDelta, row.decimals),
        fmt(row.rms, row.decimals),
        row.basis,
      ].join('\t')
    );
  }

  return lines.join('\n');
}
