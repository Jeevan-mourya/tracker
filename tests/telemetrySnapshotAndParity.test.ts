import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { inflateSync } from 'zlib';
import type {
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  PointStep,
  Track,
} from '../src/types';
import { DEFAULT_GRAPH_CONFIG } from '../src/utils/sixChannelGraphing';
import {
  STANDARD_GRAVITY_MPS2,
  buildTelemetrySnapshot,
  parseReferenceSensorCsv,
} from '../src/utils/telemetrySnapshot';
import {
  buildTelemetryChartModel,
  renderTelemetryChartSVG,
} from '../src/utils/telemetryChartRenderer';
import { computeOfficialParameterSummary } from '../src/utils/telemetryParametersSummary';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';
import {
  buildReportNarrativePackage,
  createDefaultDefenseReportConfig,
} from '../src/utils/reportNarrativeBuilder';
import { buildDefenseTechnicalPdfBytes } from '../src/utils/generatePdfReport';

const BASE_CLIP: ClipSettings = {
  fps: 1000,
  startFrame: 0,
  endFrame: 200,
  stepSize: 1,
  timeUnit: 'ms',
};

const BASE_CALIBRATION: Calibration = {
  pixelsPerMeter: 100,
  scale: 100,
  unit: 'm',
  pointA: { x: 0, y: 0 },
  pointB: { x: 100, y: 0 },
  worldLength: 1.0,
  realLength: 1.0,
};

const BASE_AXES: CoordinateAxes = {
  origin: { x: 0, y: 0 },
  angle: 0,
  visible: true,
};

function buildFreeFallTrack(params: {
  fps: number;
  t0Frame: number;
  dropSamples: number;
  y0Meters: number;
  x0Meters?: number;
  noiseAmpM?: number;
}): Track {
  const { fps, t0Frame, dropSamples, y0Meters, x0Meters = 3.5, noiseAmpM = 0 } = params;
  const dt = 1 / fps;
  const steps: PointStep[] = [];
  for (let i = 0; i < dropSamples; i++) {
    const frame = t0Frame + i;
    const tAbs = frame * dt;
    const tau = i * dt;
    // Deterministic sinusoidal micro-ripple when noiseAmpM > 0 (zero Math.random)
    const ripple = noiseAmpM > 0 ? noiseAmpM * Math.sin(2 * Math.PI * 180 * tau) : 0;
    const x = x0Meters;
    const y = y0Meters - 0.5 * STANDARD_GRAVITY_MPS2 * tau * tau + ripple;
    steps.push({
      frame,
      time: tAbs,
      eventTimeSec: tAbs,
      px: x * 100,
      py: y * 100,
      x,
      y,
      valid: true,
    });
  }
  return {
    id: 'drop-1000fps',
    name: 'Store Drop Test 1000fps',
    color: '#0F766E',
    mass: 120.0,
    steps,
  };
}

function buildMovingInitialVelocityTrack(params: {
  fps: number;
  samples: number;
  v0Mps: number;
  accelMps2: number;
}): Track {
  const { fps, samples, v0Mps, accelMps2 } = params;
  const dt = 1 / fps;
  const steps: PointStep[] = [];
  for (let i = 0; i < samples; i++) {
    const t = i * dt;
    const x = 5.0 + v0Mps * t + 0.5 * accelMps2 * t * t;
    const y = 2.0;
    steps.push({
      frame: i,
      time: t,
      eventTimeSec: t,
      px: x * 100,
      py: y * 100,
      x,
      y,
      valid: true,
    });
  }
  return {
    id: 'moving-v0',
    name: 'Ejected Store Moving Initial Velocity',
    color: '#1D4ED8',
    mass: 85.0,
    steps,
  };
}

function decodePdfText(pdfBytes: Uint8Array): Promise<string> {
  return PDFDocument.load(pdfBytes).then((doc) => {
    const decodePdfHexTj = (streamStr: string): string => {
      const chunks: string[] = [];
      const hexRe = /<([0-9A-Fa-f]+)>\s*Tj/g;
      let m: RegExpExecArray | null;
      while ((m = hexRe.exec(streamStr)) !== null) {
        chunks.push(Buffer.from(m[1], 'hex').toString('latin1'));
      }
      return chunks.join('\n');
    };
    const parts: string[] = [];
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFRawStream) {
        const filter = obj.dict.get(PDFName.of('Filter'));
        const bytes = obj.getContents();
        let rawStr = '';
        if (filter && filter.toString().includes('FlateDecode')) {
          try {
            rawStr = inflateSync(Buffer.from(bytes)).toString('latin1');
          } catch {
            rawStr = '';
          }
        } else {
          rawStr = Buffer.from(bytes).toString('latin1');
        }
        if (rawStr) parts.push(decodePdfHexTj(rawStr));
      }
    }
    return parts.join('\n');
  });
}

describe('Single-Source TelemetryRunSnapshot, Boundary Physics, SAE J211 Filtering & 1:1 PDF Parity', () => {
  it('verifies analytical 1000 fps free-fall drop with t0=frame 12, y0=+14.2m, origin tare, and spike-free rest-clamped boundary', () => {
    const track = buildFreeFallTrack({
      fps: 1000,
      t0Frame: 12,
      dropSamples: 101, // 0.100 s free fall
      y0Meters: 14.2,
    });
    const config: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      useRelativeTime: true,
      referenceFrameT0: 12,
      releaseMode: 'rest_clamped',
      releaseFromRestAtT0: true,
      filterConfig: { type: 'raw', savGolWindow: 7, butterworthCutoffHz: 50, cfcClass: 60 },
      terminalWindowSamples: 3,
    };

    const snap = buildTelemetrySnapshot({
      track,
      graphConfig: config,
      analysisMode: '2D',
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
    });
    expect(snap).not.toBeNull();
    const s = snap!;

    // 1. Origin tare zeroes (x, y) while preserving global coordinates (yGlobal = 14.2 m)
    expect(s.origin.frame0).toBe(12);
    expect(s.rows[0].displayTimeSec).toBeCloseTo(0, 9);
    expect(s.rows[0].xDisplay).toBeCloseTo(0, 9);
    expect(s.rows[0].yDisplay).toBeCloseTo(0, 9);
    expect(s.rows[0].yGlobal).toBeCloseTo(14.2, 6);
    expect(s.rows[0].boundaryFlags).toContain('T0/REST');

    // 2. Rest-clamped boundary: v(t0) === 0 AND zero artificial acceleration spike at t0 or t0+1
    expect(s.rows[0].speed).toBe(0);
    expect(s.rows[0].vx).toBe(0);
    expect(s.rows[0].vy).toBe(0);
    expect(Math.abs(s.rows[0].ay! + STANDARD_GRAVITY_MPS2)).toBeLessThan(0.05);
    expect(Math.abs(s.rows[1].ay! + STANDARD_GRAVITY_MPS2)).toBeLessThan(0.05);
    expect(Math.abs(s.rows[2].ay! + STANDARD_GRAVITY_MPS2)).toBeLessThan(0.05);
    expect(Math.abs(s.rows[0].accelMag! - STANDARD_GRAVITY_MPS2)).toBeLessThan(0.05);

    // 3. Analytical kinematics over 0.100 s drop: d = 0.5*g*0.01 = 0.049033 m, v_end = g*0.1 = 0.980665 m/s
    const expectedDrop = 0.5 * STANDARD_GRAVITY_MPS2 * 0.1 * 0.1;
    const expectedVEnd = STANDARD_GRAVITY_MPS2 * 0.1;
    expect(s.summary.dropHeightM).toBeCloseTo(expectedDrop, 5);
    expect(s.summary.netDisplacementM).toBeCloseTo(expectedDrop, 5);
    expect(s.summary.pathLengthM).toBeCloseTo(expectedDrop, 5);
    expect(s.summary.terminalSpeedMps).toBeCloseTo(expectedVEnd, 4);
    expect(s.summary.peakSpeedMps).toBeCloseTo(expectedVEnd, 4);
    // Average Velocity Magnitude |dr|/dt = 0.5 * g * T = 0.4903325 m/s
    expect(s.summary.avgVelocityMagMps).toBeCloseTo(expectedVEnd / 2, 4);
    expect(s.summary.meanSpeedMps).toBeCloseTo(expectedVEnd / 2, 3);
    expect(s.summary.peakGForce).toBeCloseTo(1.0, 2);
  });

  it('never clamps initial velocity in free mode (v0 = 25 m/s, a = -4 m/s^2) and reports finite click-jitter uncertainty', () => {
    const track = buildMovingInitialVelocityTrack({
      fps: 500,
      samples: 51,
      v0Mps: 25.0,
      accelMps2: -4.0,
    });
    const config: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      useRelativeTime: true,
      releaseMode: 'free',
      releaseFromRestAtT0: false,
      filterConfig: { type: 'raw', savGolWindow: 7, butterworthCutoffHz: 50, cfcClass: 60 },
    };

    const snap = buildTelemetrySnapshot({
      track,
      graphConfig: config,
      analysisMode: '2D',
      clip: { ...BASE_CLIP, fps: 500 },
      calibration: BASE_CALIBRATION,
    })!;

    // 2nd-order Lagrange forward difference is exact for quadratic motion
    expect(snap.rows[0].vx).toBeCloseTo(25.0, 5);
    expect(snap.rows[0].speed).toBeCloseTo(25.0, 5);
    expect(snap.rows[0].ax).toBeCloseTo(-4.0, 4);
    expect(snap.rows[0].boundaryFlags).toContain('T0');
    expect(snap.rows[0].boundaryFlags).not.toContain('T0/REST');
    expect(snap.summary.velocityJitterUncertaintyMps).not.toBeNull();
    expect(snap.summary.velocityJitterUncertaintyMps!).toBeGreaterThan(0);
    expect(Number.isFinite(snap.summary.velocityJitterUncertaintyMps!)).toBe(true);
  });

  it('applies zero-phase SAE J211/1 CFC filtering and triggers Nyquist guard when cutoff exceeds fs/2', () => {
    const noisyTrack = buildFreeFallTrack({
      fps: 1000,
      t0Frame: 0,
      dropSamples: 121,
      y0Meters: 10.0,
      noiseAmpM: 0.0008, // 180 Hz ripple
    });

    const rawSnap = buildTelemetrySnapshot({
      track: noisyTrack,
      graphConfig: {
        ...DEFAULT_GRAPH_CONFIG,
        releaseMode: 'rest_clamped',
        releaseFromRestAtT0: true,
        filterConfig: { type: 'raw', savGolWindow: 7, butterworthCutoffHz: 50, cfcClass: 60 },
      },
      analysisMode: '2D',
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
    })!;

    const cfcSnap = buildTelemetrySnapshot({
      track: noisyTrack,
      graphConfig: {
        ...DEFAULT_GRAPH_CONFIG,
        releaseMode: 'rest_clamped',
        releaseFromRestAtT0: true,
        filterConfig: { type: 'cfc_j211', savGolWindow: 7, butterworthCutoffHz: 50, cfcClass: 60 },
      },
      analysisMode: '2D',
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
    })!;

    // CFC 60 (fc = 100 Hz) at 1000 fps (Nyquist 500 Hz) passes Nyquist check and attenuates 180 Hz ripple in accel
    expect(cfcSnap.filter.nyquistWarning).toBeNull();
    expect(cfcSnap.filter.basisLabel).toContain('CFC 60');
    expect(cfcSnap.summary.peakAccelMps2).toBeLessThan(rawSnap.summary.peakAccelMps2);

    // CFC 1000 (fc = 1666.7 Hz) on a 100 fps clip (Nyquist 50 Hz) MUST trigger automatic Nyquist guard warning
    const lowFpsTrack = buildFreeFallTrack({
      fps: 100,
      t0Frame: 0,
      dropSamples: 31,
      y0Meters: 10.0,
    });
    const nyquistSnap = buildTelemetrySnapshot({
      track: lowFpsTrack,
      graphConfig: {
        ...DEFAULT_GRAPH_CONFIG,
        releaseMode: 'free',
        releaseFromRestAtT0: false,
        filterConfig: { type: 'cfc_j211', savGolWindow: 7, butterworthCutoffHz: 50, cfcClass: 1000 },
      },
      analysisMode: '2D',
      clip: { ...BASE_CLIP, fps: 100 },
      calibration: BASE_CALIBRATION,
    })!;

    expect(nyquistSnap.filter.nyquistWarning).not.toBeNull();
    expect(nyquistSnap.filter.nyquistWarning!).toContain('Nyquist');
  });

  it('parses Reference Sensor CSV and computes accurate RMSE, Max Abs Error, Peak Timing Lag (ms), and R^2', () => {
    const track = buildFreeFallTrack({
      fps: 1000,
      t0Frame: 0,
      dropSamples: 81,
      y0Meters: 12.0,
    });
    // Build synthetic IMU/encoder speed CSV matching v(t) = g*t with +0.015 m/s bias
    const csvLines = ['time_s,speed_mps'];
    for (let i = 0; i < 81; i++) {
      const t = i * 0.001;
      const vRef = STANDARD_GRAVITY_MPS2 * t + 0.015;
      csvLines.push(`${t.toFixed(6)},${vRef.toFixed(6)}`);
    }
    const dataset = parseReferenceSensorCsv(csvLines.join('\n'), 'IMU_Speed_Ref.csv', 'v');
    expect(dataset).not.toBeNull();
    expect(dataset!.rows.length).toBe(81);

    const snap = buildTelemetrySnapshot({
      track,
      graphConfig: {
        ...DEFAULT_GRAPH_CONFIG,
        relativeToOrigin: true,
        useRelativeTime: true,
        releaseMode: 'rest_clamped',
        releaseFromRestAtT0: true,
      },
      analysisMode: '2D',
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
      referenceSensor: dataset,
    })!;

    expect(snap.sensorComparison).not.toBeNull();
    expect(snap.sensorComparison!.overlapCount).toBe(81);
    expect(snap.sensorComparison!.rmse).toBeCloseTo(0.015, 3);
    expect(snap.sensorComparison!.maxAbsError).toBeCloseTo(0.015, 3);
    expect(Math.abs(snap.sensorComparison!.peakTimingLagMs)).toBeLessThan(0.5);
    expect(snap.sensorComparison!.rSquared).toBeGreaterThan(0.995);
  });

  it('guarantees 1:1 numeric parity across Snapshot, ChartRenderer SVG, Summary Table, CSV, Narrative, and PDF with zero third-party brand leaks', async () => {
    const track = buildFreeFallTrack({
      fps: 1000,
      t0Frame: 12,
      dropSamples: 61,
      y0Meters: 14.2,
    });
    const csvLines = ['time_s,speed_mps'];
    for (let i = 0; i < 61; i++) {
      const t = i * 0.001;
      csvLines.push(`${t.toFixed(6)},${(STANDARD_GRAVITY_MPS2 * t).toFixed(6)}`);
    }
    const refSensor = parseReferenceSensorCsv(csvLines.join('\n'), 'Encoder_Ref.csv', 'v');

    const config: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      plotStyleMode: 'sensor',
      relativeToOrigin: true,
      useRelativeTime: true,
      referenceFrameT0: 12,
      releaseMode: 'rest_clamped',
      releaseFromRestAtT0: true,
      filterConfig: { type: 'raw', savGolWindow: 7, butterworthCutoffHz: 50, cfcClass: 60 },
    };

    const snap = buildTelemetrySnapshot({
      track,
      graphConfig: config,
      analysisMode: '2D',
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
      referenceSensor: refSensor,
    })!;

    // 1. Official Parameter Summary delegates 1:1 to Snapshot
    const summaryObj = computeOfficialParameterSummary({
      track,
      graphConfig: config,
      analysisMode: '2D',
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
    })!;
    expect(summaryObj.peakSpeedMps).toBeCloseTo(snap.summary.peakSpeedMps, 9);
    expect(summaryObj.meanSpeedMps).toBeCloseTo(snap.summary.meanSpeedMps, 9);
    expect(summaryObj.netDisplacementM).toBeCloseTo(snap.summary.netDisplacementM, 9);

    // 2. Shared Chart Renderer SVG uses exact Snapshot data & includes Reference Sensor overlay
    const chartModel = buildTelemetryChartModel(snap, {
      channel: 'v',
      plotStyleMode: 'sensor',
      referenceSensor: refSensor,
    });
    const svg = renderTelemetryChartSVG(chartModel, 960, 540, 'publication-light');
    expect(svg).toContain('<svg');
    expect(svg).toContain('Encoder_Ref.csv');
    expect(svg).toContain(snap.snapshotHash);

    // 3. CSV export matches Snapshot origin tare & rest boundary
    const csv = buildCertifiedDefenseTelemetryCSV(
      track,
      BASE_CLIP,
      '2D',
      config,
      undefined,
      BASE_CALIBRATION
    );
    expect(csv).toContain(snap.snapshotHash);
    expect(csv).toContain('Release-From-Rest Boundary Condition: ACTIVE (v(t0) = 0.0000 m/s');

    // 4. Narrative & PDF export read exclusively from Snapshot
    const narrative = buildReportNarrativePackage({
      track,
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
      axes: BASE_AXES,
      analysisMode: '2D',
      graphConfig: config,
      referenceSensor: refSensor,
      telemetrySnapshot: snap,
    });
    expect(narrative.telemetrySnapshot?.snapshotHash).toBe(snap.snapshotHash);
    expect(narrative.section4OfficialParameterRows.length).toBe(snap.summary.rows.length);
    expect(narrative.section4SensorAgreementRows).not.toBeNull();

    const pdfConfig = createDefaultDefenseReportConfig({
      experimentTitle: 'Drop Test Telemetry Parity Verification',
      testId: 'PARITY-DROP-1000',
      analysisMode: '2D',
    });
    const pdfRes = await buildDefenseTechnicalPdfBytes({
      config: pdfConfig,
      track,
      clip: BASE_CLIP,
      calibration: BASE_CALIBRATION,
      axes: BASE_AXES,
      analysisMode: '2D',
      graphConfig: config,
      referenceSensor: refSensor,
      telemetrySnapshot: snap,
      now: () => new Date('2026-06-15T10:00:00Z'),
    });

    const pdfText = await decodePdfText(pdfRes.pdfBytes);
    expect(pdfText).toContain('Test Conditions & Metrological Traceability Box');
    expect(pdfText).toContain('Official Engineering Parameter Summary');
    expect(pdfText).toContain('Reference Sensor vs. Optical Telemetry Agreement Summary');
    expect(pdfText).toContain('[T0/REST]');
    expect(pdfText).toContain(snap.snapshotHash);
    // Strict zero third-party brand attribution check (no TrackEye / Tracker branding)
    expect(pdfText).not.toMatch(/trackeye/i);
  });
});
