import { describe, it, expect } from 'vitest';
import {
  svd3x3,
  projectToSO3,
  solveKabschRigidBody3D,
  solveIterativePnPLM,
  verifyMarkerCheirality,
  eulerZYXToMatrix,
  projectPoint3DToPixel,
  mat3Mul,
  mat3Transpose,
  mat3Det,
  mat3VecMul,
  vec3Add,
  computeUnwrappedBodyAngularRatesZYX,
  evaluateVirtualPointsAtFrame,
  solveMonocular6DoFSequence,
  createSampleStoreSeparationDataset,
  DEFAULT_CAMERA_INTRINSICS,
  DEFAULT_VIRTUAL_POINTS,
  SurveyMarker3D,
  Vec3,
  Mat3,
} from '../math/monocular6DoF';
import {
  buildDefaultDLT,
  project3DToDLT,
  triangulateDLT,
  resolveCalibratedDLTMatrices,
} from './triangulation';
import { fuseStereoCameraStreams } from './stereoTemporalFusion';
import {
  refineParabolicSubPixelOffset,
  extractTemplatePatch,
  evaluateZNCCAtPoint,
  matchTemplateZNCCSubPixel,
  DEFAULT_AUTO_TRACKER_CONFIG,
} from '../math/autoTracker';
import {
  CameraMetricCalibration,
  ClipSettings,
  PointStep,
  StereoSyncConfig,
  TriangulationConfig,
} from '../types';

function mat3FrobeniusDiff(A: Mat3, B: Mat3): number {
  let sum = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const d = A[i][j] - B[i][j];
      sum += d * d;
    }
  }
  return Math.sqrt(sum);
}

describe('Batch 3 Regressions: Photogrammetric & Photometric Hardening (C8, C9, C10, H4, M3)', () => {
  it('(a) C9: Slender anisotropic missile Kabsch SVD recovers exact SO(3) rotation with zero 180° flip', () => {
    // 50:1 slender missile geometry along body X-axis (4.0 m length, 0.08 m radius)
    const missileBodyPoints: Vec3[] = [
      [-2.0, 0.0, 0.0],
      [-1.5, 0.08, 0.0],
      [-1.0, 0.0, 0.08],
      [-0.5, -0.08, 0.0],
      [0.0, 0.0, -0.08],
      [0.8, 0.06, 0.05],
      [1.4, -0.06, 0.05],
      [2.0, 0.02, -0.04],
    ];

    const Rtrue = eulerZYXToMatrix(135, -25, 70);
    const tTrue: Vec3 = [1.25, -0.65, 6.4];

    const observedWorldPoints: Vec3[] = missileBodyPoints.map((p) =>
      vec3Add(mat3VecMul(Rtrue, p), tTrue)
    );

    const solved = solveKabschRigidBody3D(missileBodyPoints, observedWorldPoints);
    expect(solved.valid).toBe(true);
    expect(solved.rmsePx).toBeLessThan(1e-5);
    expect(mat3Det(solved.R)).toBeCloseTo(1.0, 8);
    expect(mat3FrobeniusDiff(solved.R, Rtrue)).toBeLessThan(1e-6);
    expect(
      Math.hypot(solved.t[0] - tTrue[0], solved.t[1] - tTrue[1], solved.t[2] - tTrue[2])
    ).toBeLessThan(1e-6);

    // Direct 3x3 SVD reconstruction check on an anisotropic matrix with small singular value
    const A: Mat3 = [
      [12.4, -0.03, 0.01],
      [-4.2, 0.08, -0.02],
      [7.1, 0.01, 0.004],
    ];
    const { U, S, V } = svd3x3(A);
    expect(S[0]).toBeGreaterThanOrEqual(S[1]);
    expect(S[1]).toBeGreaterThanOrEqual(S[2]);
    const diagS: Mat3 = [
      [S[0], 0, 0],
      [0, S[1], 0],
      [0, 0, S[2]],
    ];
    const reconstructed = mat3Mul(mat3Mul(U, diagS), mat3Transpose(V));
    expect(mat3FrobeniusDiff(A, reconstructed)).toBeLessThan(1e-10);

    // projectToSO3 must preserve det = +1 even for reflected / anisotropic inputs
    const reflected = mat3Mul(Rtrue, [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, -1],
    ]);
    const projSO3 = projectToSO3(reflected);
    expect(mat3Det(projSO3)).toBeCloseTo(1.0, 8);
  });

  it('(b) C9: Iterative PnP converges with valid=true when ACS origin has t[2] = -2.5 m while all markers have Z_cam > 1.0 m', () => {
    const K = {
      ...DEFAULT_CAMERA_INTRINSICS,
      distortion: { ...DEFAULT_CAMERA_INTRINSICS.distortion, enabled: false },
    };

    // Rigid body markers defined in Aircraft Coordinate System (ACS) far ahead of ACS origin (+4.5..6.5 m)
    const acsMarkers: Vec3[] = [
      [-0.4, -0.3, 4.5],
      [0.45, -0.3, 4.6],
      [0.45, 0.35, 4.55],
      [-0.4, 0.35, 4.7],
      [-0.25, -0.15, 5.4],
      [0.3, 0.25, 5.5],
    ];

    // True pose places ACS origin BEHIND the camera at t[2] = -2.5 m, while all markers remain at Z_cam >= +2.0 m
    const Rtrue = eulerZYXToMatrix(8, -6, 12);
    const tTrue: Vec3 = [0.12, -0.08, -2.5];

    expect(verifyMarkerCheirality(acsMarkers, Rtrue, tTrue, 1.0).allPositive).toBe(true);

    const observations = acsMarkers.map((p) => {
      const proj = projectPoint3DToPixel(p, Rtrue, tTrue, K);
      expect(proj).not.toBeNull();
      return { u: proj!.u, v: proj!.v };
    });

    const solved = solveIterativePnPLM(acsMarkers, observations, K);
    expect(solved.valid).toBe(true);
    expect(solved.rmsePx).toBeLessThan(0.05);
    expect(solved.t[2]).toBeCloseTo(-2.5, 2);
    expect(mat3FrobeniusDiff(solved.R, Rtrue)).toBeLessThan(1e-2);
    expect(verifyMarkerCheirality(acsMarkers, solved.R, solved.t, 1.0).allPositive).toBe(true);

    // Negative check: verifyMarkerCheirality strictly rejects a marker behind the camera
    expect(
      verifyMarkerCheirality([[0, 0, -0.5]], eulerZYXToMatrix(0, 0, 0), [0, 0, 0], 0.05)
        .allPositive
    ).toBe(false);
  });

  it('(c) C8: triangulateDLT returns null for parallel rays < 2°, project3DToDLT returns null on principal plane, and stereo fusion rejects uncalibrated convergent DLT', () => {
    // 1. Nearly parallel cameras (~0.8 deg ray convergence < 2 deg threshold)
    const { dltCam1, dltCam2 } = buildDefaultDLT(
      'convergent-stereo',
      400,
      400,
      { x: 320, y: 240 },
      { x: 320, y: 240 },
      0.08,
      0.8
    );
    const pt = { x: 0.1, y: 0.2, z: 3.0 };
    const p1 = project3DToDLT(pt.x, pt.y, pt.z, dltCam1);
    const p2 = project3DToDLT(pt.x, pt.y, pt.z, dltCam2);
    expect(p1).not.toBeNull();
    expect(p2).not.toBeNull();

    // Must return null (strict rejection of degenerate rays < 2 deg), never bogus 3D coords
    const tri = triangulateDLT(p1!.u, p1!.v, dltCam1, p2!.u, p2!.v, dltCam2);
    expect(tri).toBeNull();

    // 2. Principal-plane projection degeneracy (|L9*X + L10*Y + L11*Z + 1| < 1e-9 -> null)
    const dltPrincipal = [400, 0, 0, 320, 0, -400, 0, 240, 0, 0, 0.5] as [
      number, number, number, number,
      number, number, number, number,
      number, number, number
    ];
    expect(project3DToDLT(0, 0, -2.0, dltPrincipal)).toBeNull();

    // 3. Uncalibrated convergent-stereo config MUST NOT silently fabricate L11=0.05 DLT or fall back to orthogonal
    const uncalibratedTri: TriangulationConfig = {
      method: 'convergent-stereo',
      calibrationMode: 'empirical_measured',
      pixelsPerMeterCam1: 300,
      pixelsPerMeterCam2: 300,
      originCam1: { x: 320, y: 240 },
      originCam2: { x: 320, y: 240 },
      baselineMeters: 2.0,
      convergenceAngleDeg: 35,
      calibrated: false,
      meanResidualMeters: 0,
    };

    const resolved = resolveCalibratedDLTMatrices(uncalibratedTri);
    expect(resolved.valid).toBe(false);
    expect(resolved.error).toBeTruthy();

    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 20,
      stepSize: 1,
      startTime: 0,
      fps: 100,
      playbackFps: 30,
      frameDt: 0.01,
      dt: 0.01,
      totalFrames: 21,
    };

    const cam1Metric: CameraMetricCalibration = {
      pxPerMeter: 300,
      originPx: { x: 320, y: 240 },
      axisAngleRad: 0,
      stickP1: { x: 220, y: 240 },
      stickP2: { x: 520, y: 240 },
      stickLengthM: 1.0,
      unit: 'm',
      visible: true,
      locked: false,
    };
    const cam2Metric: CameraMetricCalibration = {
      pxPerMeter: 300,
      originPx: { x: 320, y: 240 },
      axisAngleRad: 0,
      stickP1: { x: 220, y: 240 },
      stickP2: { x: 520, y: 240 },
      stickLengthM: 1.0,
      unit: 'm',
      visible: true,
      locked: false,
    };
    const syncConfig: StereoSyncConfig = {
      anchorFrameCam1: 0,
      anchorFrameCam2: 0,
      fpsCam1: 100,
      fpsCam2: 100,
      toleranceSec: 0.01,
      playbackMaster: 'both',
      syncMode: 'exact-fps',
    };

    const fused = fuseStereoCameraStreams({
      stepsCam1: [
        { frame: 0, px: 320, py: 240 },
        { frame: 1, px: 340, py: 230 },
      ],
      stepsCam2: [
        { frame: 0, px: 320, py: 240 },
        { frame: 1, px: 330, py: 225 },
      ],
      cam1Clip: clip,
      cam2Clip: clip,
      cam1Metric,
      cam2Metric,
      triangulation: uncalibratedTri,
      syncConfig,
      massKg: 1.0,
    });

    expect(fused.calibrationWarning).toBeTruthy();
    expect(fused.rejectedStepCount).toBeGreaterThan(0);
    expect(fused.steps.every((s) => s.rejected === true && Number.isNaN(s.x))).toBe(true);
  });

  it('(d) C10: ZNCC parabolic sub-pixel refinement clamps strictly to [-0.5, +0.5] and never returns NaN on flat patches', () => {
    // 1. Parabolic sub-pixel clamping & concavity enforcement
    expect(refineParabolicSubPixelOffset(0.8, 0.8, 0.8)).toBe(0); // flat
    expect(refineParabolicSubPixelOffset(0.95, 0.8, 0.95)).toBe(0); // convex valley (not a peak)
    expect(refineParabolicSubPixelOffset(Number.NaN, 0.9, 0.8)).toBe(0); // non-finite guard

    const steepRight = refineParabolicSubPixelOffset(0.1, 0.9, 0.899999);
    expect(steepRight).toBeGreaterThanOrEqual(-0.5);
    expect(steepRight).toBeLessThanOrEqual(0.5);

    const steepLeft = refineParabolicSubPixelOffset(0.899999, 0.9, 0.1);
    expect(steepLeft).toBeGreaterThanOrEqual(-0.5);
    expect(steepLeft).toBeLessThanOrEqual(0.5);

    const symPeak = refineParabolicSubPixelOffset(0.7, 0.95, 0.7);
    expect(symPeak).toBeCloseTo(0, 6);

    // 2. Zero-variance flat patch must never produce NaN or a false-positive match
    const w = 64;
    const h = 64;
    const flatImg = new Float32Array(w * h).fill(128);
    const flatTemplate = extractTemplatePatch(flatImg, w, h, 32, 32, 7);
    expect(flatTemplate.stdDev).toBe(0);
    expect(evaluateZNCCAtPoint(flatTemplate, flatImg, w, h, 32, 32)).toBe(0);

    const flatMatch = matchTemplateZNCCSubPixel(
      flatTemplate,
      flatImg,
      w,
      h,
      32,
      32,
      DEFAULT_AUTO_TRACKER_CONFIG
    );
    expect(flatMatch.matched).toBe(false);
    expect(flatMatch.znccScore).toBe(0);
    expect(Number.isFinite(flatMatch.u)).toBe(true);
    expect(Number.isFinite(flatMatch.v)).toBe(true);

    // 3. Textured Gaussian blob shifted by sub-pixel delta (+0.35, -0.25)
    const makeBlob = (cx: number, cy: number) => {
      const img = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
          img[y * w + x] = 20 + 220 * Math.exp(-d2 / 14);
        }
      }
      return img;
    };

    const img0 = makeBlob(30.0, 30.0);
    const img1 = makeBlob(32.35, 28.75);
    const tpl = extractTemplatePatch(img0, w, h, 30.0, 30.0, 7);
    const match = matchTemplateZNCCSubPixel(
      tpl,
      img1,
      w,
      h,
      30.0,
      30.0,
      DEFAULT_AUTO_TRACKER_CONFIG
    );
    expect(match.matched).toBe(true);
    expect(match.znccScore).toBeGreaterThan(0.95);
    expect(Math.abs(match.u - 32.35)).toBeLessThan(0.08);
    expect(Math.abs(match.v - 28.75)).toBeLessThan(0.08);
    expect(Math.abs(match.u - match.intU)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(match.v - match.intV)).toBeLessThanOrEqual(0.5);
  });

  it('(e) H4 & M3: Euler rates remain spike-free across +179° -> -179° roll wrap, occlusions emit valid=false, and missing L pose returns null clearance', () => {
    // 1. Constant roll rate of +200 deg/s (2 deg per 0.01s step) crossing +179° -> -179°
    const dt = 0.01;
    const rawRolls = [175, 177, 179, -179, -177, -175];
    const steps: PointStep[] = rawRolls.map((roll, idx) => ({
      frame: idx,
      time: idx * dt,
      eventTimeSec: idx * dt,
      px: 100,
      py: 100,
      x: 0,
      y: 0,
      z: 0,
      roll,
      pitch: 0,
      yaw: 0,
    }));

    computeUnwrappedBodyAngularRatesZYX(steps);

    for (const s of steps) {
      expect(s.omegaRoll).toBeDefined();
      expect(Math.abs((s.omegaRoll ?? 0) - 200)).toBeLessThan(1e-3);
      expect(Math.abs(s.omegaPitch ?? 0)).toBeLessThan(1e-3);
      expect(Math.abs(s.omegaYaw ?? 0)).toBeLessThan(1e-3);
    }

    // 2. evaluateVirtualPointsAtFrame MUST return null when poseLFromM is absent/invalid (never ptBody fallback)
    const dummyLauncherMarkers: SurveyMarker3D[] = [
      { id: 'L7', group: 'L', x: -0.9, y: 0, z: 0 },
      { id: 'L8', group: 'L', x: 0.9, y: 0, z: 0 },
    ];
    const missingClearance = evaluateVirtualPointsAtFrame(
      DEFAULT_VIRTUAL_POINTS,
      null,
      null,
      [0, 0, 0],
      [0, 0, 0],
      dummyLauncherMarkers
    );
    expect(missingClearance).toBeNull();

    // 3. Occlusion gap (< 3 Missile markers visible on frame 3) MUST emit valid=false, NOT repeat priorPose
    const sample = createSampleStoreSeparationDataset(8, 250);
    // Drop Missile ('M') observations to only 2 markers on frame 3
    let keptMissileTracks = 0;
    const occludedTracks = sample.markerTracks.map((trk) => {
      if (trk.name.startsWith('M') || trk.id.includes('M')) {
        keptMissileTracks += 1;
        if (keptMissileTracks <= 2) return trk;
        return {
          ...trk,
          steps: trk.steps.filter((s) => s.frame !== 3),
        };
      }
      return trk;
    });

    const seq = solveMonocular6DoFSequence(occludedTracks, sample.config, 250);

    const frame3 = seq.frameResults.find((f) => f.frame === 3);
    expect(frame3).toBeDefined();
    expect(frame3!.poseCamFromMissile?.valid).toBe(false);
    expect(frame3!.relMissileWrtLauncher).toBeNull();
    expect(frame3!.virtualPoints).toBeUndefined();
  });
});
