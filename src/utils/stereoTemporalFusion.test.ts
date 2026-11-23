import { describe, it, expect } from 'vitest';
import {
  evaluateNonUniformPchip,
  interpolateCameraPchip,
  pixelToCameraMetric,
  cameraMetricToPixel,
  computeSharedAxisWeights,
  estimateLocalStepMultiplicities,
  applyLocalCadenceRecoveryTimes,
  detectIrregularCadence,
  autoAlignCam2OriginToCam1AtTau0,
  computeMetricScaleParity,
  fuseStereoCameraStreams,
} from './stereoTemporalFusion';
import type {
  CameraMetricCalibration,
  CameraObservationStep,
  ClipSettings,
  TriangulationConfig,
} from '../types';

function makeClip(overrides: Partial<ClipSettings>): ClipSettings {
  const fps = overrides.fps ?? 30;
  const totalFrames = overrides.totalFrames ?? 200;
  return {
    startFrame: overrides.startFrame ?? 0,
    endFrame: overrides.endFrame ?? totalFrames - 1,
    stepSize: overrides.stepSize ?? 1,
    fps,
    startTime: overrides.startTime ?? 0,
    frameDt: 1 / fps,
    dt: 1 / fps,
    totalFrames,
    playbackFps: 30,
    ...overrides,
  };
}

function makeMetric(
  pxPerMeter: number,
  originPx: { x: number; y: number },
  axisAngleRad = 0
): CameraMetricCalibration {
  return {
    originPx: { ...originPx },
    axisAngleRad,
    stickP1: { x: originPx.x, y: originPx.y },
    stickP2: { x: originPx.x + pxPerMeter, y: originPx.y },
    stickLengthM: 1.0,
    pxPerMeter,
    visible: true,
    locked: true,
    unit: 'm',
  };
}

describe('Unified Event-Time Stereo Temporal Fusion, PCHIP, Cadence Recovery & Metric Normalization', () => {
  it('eliminates the Frame 19 -> Frame 71 jump bug by fusing separated Cam 1 (5..19) & Cam 2 (71..88) on monotonic tau', () => {
    const cam1Clip = makeClip({ startFrame: 5, endFrame: 19, fps: 30, totalFrames: 100 });
    const cam2Clip = makeClip({ startFrame: 71, endFrame: 85, fps: 30, totalFrames: 150 });
    const cam1Metric = makeMetric(400, { x: 200, y: 500 });
    const cam2Metric = makeMetric(200, { x: 150, y: 400 });

    const stepsCam1: CameraObservationStep[] = [];
    const stepsCam2: CameraObservationStep[] = [];

    // Linear physical motion: X(t) = 1.5*t, Y(t) = 2.0*t, Z(t) = -0.8*t over 15 frames (0..14)
    for (let k = 0; k <= 14; k++) {
      const tau = k / 30;
      const x = 1.5 * tau;
      const y = 2.0 * tau;
      const z = -0.8 * tau;
      const p1 = cameraMetricToPixel(x, y, cam1Metric);
      const p2 = cameraMetricToPixel(z, y, cam2Metric);
      stepsCam1.push({ frame: 5 + k, px: p1.px, py: p1.py });
      stepsCam2.push({ frame: 71 + k, px: p2.px, py: p2.py });
    }

    const tri: TriangulationConfig = {
      method: 'orthogonal-front-side',
      pixelsPerMeterCam1: 400,
      pixelsPerMeterCam2: 200,
      originCam1: cam1Metric.originPx,
      originCam2: cam2Metric.originPx,
      baselineMeters: 1.5,
      convergenceAngleDeg: 90,
      fpsCam1: 30,
      fpsCam2: 30,
      temporalInterpolation: 'pchip',
      sharedAxisFusionMode: 'precision-weighted',
      calibrated: true,
      meanResidualMeters: 0,
      clipCam2: cam2Clip,
      cam1Metric,
      cam2Metric,
      syncConfig: {
        anchorFrameCam1: 5,
        anchorFrameCam2: 71,
        fpsCam1: 30,
        fpsCam2: 30,
        toleranceSec: 0.005,
        playbackMaster: 'both',
        syncMode: 'exact-fps',
      },
    };

    const result = fuseStereoCameraStreams({
      stepsCam1,
      stepsCam2,
      cam1Clip,
      cam2Clip,
      cam1Metric,
      cam2Metric,
      triangulation: tri,
      syncConfig: tri.syncConfig,
    });

    expect(result.steps.length).toBe(15);

    // Strictly monotonic eventTimeSec with zero backward jumps or raw frame collisions
    for (let i = 1; i < result.steps.length; i++) {
      const prevTau = result.steps[i - 1].eventTimeSec ?? result.steps[i - 1].time;
      const currTau = result.steps[i].eventTimeSec ?? result.steps[i].time;
      expect(currTau).toBeGreaterThan(prevTau);
    }

    // Verify Cam 1 frame 19 is paired with Cam 2 frame 85 at tau = 14/30 (no jump to frame 71)
    const last = result.steps[result.steps.length - 1];
    expect(last.sourceCam1Frame).toBe(19);
    expect(last.sourceCam2Frame).toBe(85);
    expect(last.eventTimeSec).toBeCloseTo(14 / 30, 5);
    expect(last.x).toBeCloseTo(1.5 * (14 / 30), 3);
    expect(last.y).toBeCloseTo(2.0 * (14 / 30), 3);
    expect(last.z).toBeCloseTo(-0.8 * (14 / 30), 3);
  });

  it('Non-Uniform Fritsch-Carlson PCHIP preserves exact knots, enforces monotonicity (zero overshoot), and strictly forbids extrapolation', () => {
    // Non-uniform 4+1 cadence timestamps (every 5th gap is 2x)
    const ts = [0, 0.033, 0.066, 0.099, 0.132, 0.198, 0.231, 0.264, 0.297, 0.363];
    // Step-like monotone rise that causes cubic splines to ring/overshoot, but PCHIP stays strictly bounded
    const ys = [0, 0, 0, 0.1, 0.9, 1.0, 1.0, 1.0, 1.0, 1.0];

    // Exact knot preservation
    for (let i = 0; i < ts.length; i++) {
      const ev = evaluateNonUniformPchip(ts, ys, ts[i]);
      expect(ev).not.toBeNull();
      expect(ev!.isExact).toBe(true);
      expect(ev!.value).toBeCloseTo(ys[i], 10);
    }

    // Dense interior check: strictly monotone non-decreasing, zero overshoot outside [0, 1]
    let prevVal = -Infinity;
    for (let k = 0; k <= 200; k++) {
      const t = (k / 200) * ts[ts.length - 1];
      const ev = evaluateNonUniformPchip(ts, ys, t);
      expect(ev).not.toBeNull();
      expect(ev!.value).toBeGreaterThanOrEqual(-1e-9);
      expect(ev!.value).toBeLessThanOrEqual(1 + 1e-9);
      expect(ev!.value).toBeGreaterThanOrEqual(prevVal - 1e-9);
      prevVal = ev!.value;
    }

    // Strict zero extrapolation outside [t_min, t_max]
    expect(evaluateNonUniformPchip(ts, ys, -0.001)).toBeNull();
    expect(evaluateNonUniformPchip(ts, ys, ts[ts.length - 1] + 0.001)).toBeNull();

    // Camera wrapper tags interpolated vs exact properly
    const samples = ts.map((time, i) => ({ time, px: 100 + ys[i] * 50, py: 200 - ys[i] * 80, frame: i }));
    const mid = interpolateCameraPchip(samples, 0.165);
    expect(mid).not.toBeNull();
    expect(mid!.isExact).toBe(false);
    expect(mid!.px).toBeGreaterThanOrEqual(100);
    expect(mid!.px).toBeLessThanOrEqual(150);
    expect(interpolateCameraPchip(samples, 0.5)).toBeNull();
  });

  it('Revision #1 (MANDATORY): Local Step-Ratio Dropped-Frame Recovery preserves true parabolic gravitational acceleration (g ≈ 9.81 m/s²) on 4+1 cadence', () => {
    const g = 9.81;
    const baseDt = 1 / 60; // 60 Hz true sensor cadence
    const y0 = 5.0;

    // Simulate a falling object y(t) = y0 - 0.5*g*t^2 where every 5th physical frame is dropped
    // (kept indices: 0,1,2,3,4, 6,7,8,9,10, 12,13,14,15,16, 18,19,20,21,22, 24,25,26,27,28 -> 25 samples)
    // Re-encoded as CFR without true PTS so nominal timestamps are uniform over the same total span [0, T_end].
    const truePhysicalIndices: number[] = [];
    for (let block = 0; block < 5; block++) {
      for (let j = 0; j < 5; j++) {
        truePhysicalIndices.push(block * 6 + j);
      }
    }
    const trueTimes = truePhysicalIndices.map((idx) => idx * baseDt);
    const totalSpanSec = trueTimes[trueTimes.length - 1];

    // Physical trajectory (x = 0, y(t) = y0 - 0.5*g*t^2, starting with slight initial velocity v0 = -1.5 m/s so early steps are well-resolved)
    const v0 = -1.5;
    const points = trueTimes.map((t) => ({
      x: 0,
      y: y0 + v0 * t - 0.5 * g * t * t,
    }));

    // CFR nominal timestamps ignore the dropped frames and distribute uniformly over [0, totalSpanSec]
    const nominalTimes = points.map((_, idx) => (idx / (points.length - 1)) * totalSpanSec);

    // 1. Check multiplicity detector identifies m_k = 2 on every 5th gap (k = 4, 9, 14, 19) and m_k = 1 elsewhere
    const { multiplicities, droppedFrameCount } = estimateLocalStepMultiplicities(points);
    expect(droppedFrameCount).toBe(4);
    for (let k = 0; k < multiplicities.length; k++) {
      if ((k + 1) % 5 === 0) {
        expect(multiplicities[k]).toBe(2);
      } else {
        expect(multiplicities[k]).toBe(1);
      }
    }

    // 2. Check cadence diagnostic flags irregular 4+1 cadence
    const diag = detectIrregularCadence('cam1', nominalTimes, points, 'nominal-fps', false);
    expect(diag.irregularCadenceDetected).toBe(true);
    expect(diag.droppedFrameCount).toBe(4);

    // 3. Recover timestamps via applyLocalCadenceRecoveryTimes
    const recovered = applyLocalCadenceRecoveryTimes(nominalTimes, points);
    expect(recovered.droppedFrameCount).toBe(4);

    // Recovered timestamps must match true physical timestamps to sub-microsecond accuracy
    for (let i = 0; i < trueTimes.length; i++) {
      expect(recovered.recoveredTimes[i]).toBeCloseTo(trueTimes[i], 6);
    }

    // 4. Verify second finite difference of y(t_recovered) recovers true gravitational acceleration a_y ≈ -9.81 m/s²
    //    (whereas linear arc-length parameterization would have flattened acceleration to ~0 m/s²!)
    const accelSamples: number[] = [];
    for (let i = 1; i < points.length - 1; i++) {
      const dt1 = recovered.recoveredTimes[i] - recovered.recoveredTimes[i - 1];
      const dt2 = recovered.recoveredTimes[i + 1] - recovered.recoveredTimes[i];
      const v1 = (points[i].y - points[i - 1].y) / dt1;
      const v2 = (points[i + 1].y - points[i].y) / dt2;
      const ay = (v2 - v1) / (0.5 * (dt1 + dt2));
      accelSamples.push(ay);
    }
    const meanAy = accelSamples.reduce((acc, v) => acc + v, 0) / accelSamples.length;
    expect(meanAy).toBeCloseTo(-g, 3);
    for (const ay of accelSamples) {
      expect(Math.abs(ay - -g)).toBeLessThan(0.05);
    }
  });

  it('Close (600 px/m) vs Far (150 px/m) cameras with independent origins & axis tilt achieve exact metric parity & BLUE weights', () => {
    // Verify Precision-Weighted vs Equal Mean weights
    const pw = computeSharedAxisWeights(600, 150, 'precision-weighted');
    expect(pw.w1).toBeCloseTo(16 / 17, 6); // 600^2 / (600^2 + 150^2) = 360000 / 382500
    expect(pw.w2).toBeCloseTo(1 / 17, 6);

    const eq = computeSharedAxisWeights(600, 150, 'equal-mean');
    expect(eq.w1).toBeCloseTo(0.5, 6);
    expect(eq.w2).toBeCloseTo(0.5, 6);

    // Independent origins + 12 deg roll tilt on Far Cam 2
    const cam1Metric = makeMetric(600, { x: 320, y: 700 }, 0);
    const cam2Metric = makeMetric(150, { x: 180, y: 380 }, (12 * Math.PI) / 180);

    // Forward + inverse round-trip with tilt
    const px2 = cameraMetricToPixel(0.45, 0.85, cam2Metric);
    const back2 = pixelToCameraMetric(px2.px, px2.py, cam2Metric);
    expect(back2.x).toBeCloseTo(0.45, 6);
    expect(back2.y).toBeCloseTo(0.85, 6);

    // Both cameras observe the same 1.0 m vertical physical rise over 10 frames
    const cam1Clip = makeClip({ startFrame: 0, endFrame: 10, fps: 30, totalFrames: 30 });
    const cam2Clip = makeClip({ startFrame: 20, endFrame: 30, fps: 30, totalFrames: 60 });
    const stepsCam1: CameraObservationStep[] = [];
    const stepsCam2: CameraObservationStep[] = [];
    for (let k = 0; k <= 10; k++) {
      const yPhys = k * 0.1; // 0.0 -> 1.0 m
      const xPhys = k * 0.05;
      const zPhys = k * 0.03;
      const p1 = cameraMetricToPixel(xPhys, yPhys, cam1Metric);
      const p2 = cameraMetricToPixel(zPhys, yPhys, cam2Metric);
      stepsCam1.push({ frame: k, px: p1.px, py: p1.py });
      stepsCam2.push({ frame: 20 + k, px: p2.px, py: p2.py });
    }

    const tri: TriangulationConfig = {
      method: 'orthogonal-front-side',
      pixelsPerMeterCam1: 600,
      pixelsPerMeterCam2: 150,
      originCam1: cam1Metric.originPx,
      originCam2: cam2Metric.originPx,
      baselineMeters: 2.0,
      convergenceAngleDeg: 90,
      fpsCam1: 30,
      fpsCam2: 30,
      temporalInterpolation: 'pchip',
      sharedAxisFusionMode: 'precision-weighted',
      calibrated: true,
      meanResidualMeters: 0,
      clipCam2: cam2Clip,
      cam1Metric,
      cam2Metric,
    };

    const fused = fuseStereoCameraStreams({
      stepsCam1,
      stepsCam2,
      cam1Clip,
      cam2Clip,
      cam1Metric,
      cam2Metric,
      triangulation: tri,
    });

    expect(fused.metricParity.status).toBe('nominal');
    expect(fused.metricParity.sharedAxisRmsMm!).toBeLessThan(0.1);
    expect(fused.metricParity.displacementRmsMm!).toBeLessThan(0.1);
    expect(fused.metricParity.cam1Weight).toBeCloseTo(16 / 17, 5);
    expect(fused.metricParity.originOffsetOnly).toBe(false);
    expect(fused.steps[10].y).toBeCloseTo(1.0, 4);
  });

  it('Revision #3: Distinguishes origin-offset-only (Displacement RMS <= 5 mm, Absolute RMS > 5 mm) and Auto-Align Cam 2 Origin eliminates offset', () => {
    const cam1Metric = makeMetric(600, { x: 300, y: 700 }, 0);
    // Cam 2 has exact 150 px/m scale, but its origin Y is shifted by +4.5 px (= 30 mm offset)
    const cam2MetricOffset = makeMetric(150, { x: 160, y: 400 + 4.5 }, 0);
    const cam2TrueRef = makeMetric(150, { x: 160, y: 400 }, 0);

    const overlapPairs: Array<{ q1: number; q2: number }> = [];
    const cam1Obs: Array<{ px: number; py: number }> = [];
    const cam2Obs: Array<{ px: number; py: number }> = [];

    for (let k = 0; k <= 8; k++) {
      const yPhys = k * 0.12;
      const p1 = cameraMetricToPixel(0.1 * k, yPhys, cam1Metric);
      const p2 = cameraMetricToPixel(0.05 * k, yPhys, cam2TrueRef);
      cam1Obs.push(p1);
      cam2Obs.push(p2);
      const m1 = pixelToCameraMetric(p1.px, p1.py, cam1Metric);
      const m2 = pixelToCameraMetric(p2.px, p2.py, cam2MetricOffset);
      overlapPairs.push({ q1: m1.y, q2: m2.y });
    }

    const parityBefore = computeMetricScaleParity(overlapPairs, 600, 150, 'Y', 'precision-weighted');
    expect(parityBefore.sharedAxisRmsMm!).toBeCloseTo(30.0, 1);
    expect(parityBefore.displacementRmsMm!).toBeLessThan(0.05);
    expect(parityBefore.originOffsetOnly).toBe(true);

    // Call Revision #3 Auto-Align Cam 2 Origin to Cam 1 at tau = 0
    const alignedCam2 = autoAlignCam2OriginToCam1AtTau0(
      cam1Metric,
      cam2MetricOffset,
      cam1Obs[0],
      cam2Obs[0],
      'orthogonal-front-side'
    );

    const overlapAfter = cam1Obs.map((p1, i) => {
      const m1 = pixelToCameraMetric(p1.px, p1.py, cam1Metric);
      const m2 = pixelToCameraMetric(cam2Obs[i].px, cam2Obs[i].py, alignedCam2);
      return { q1: m1.y, q2: m2.y };
    });

    const parityAfter = computeMetricScaleParity(overlapAfter, 600, 150, 'Y', 'precision-weighted');
    expect(parityAfter.sharedAxisRmsMm!).toBeLessThan(0.1);
    expect(parityAfter.displacementRmsMm!).toBeLessThan(0.1);
    expect(parityAfter.originOffsetOnly).toBe(false);
    expect(parityAfter.status).toBe('nominal');
  });
});
