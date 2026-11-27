import { describe, it, expect } from 'vitest';
import {
  type DLT11,
  project3DToDLT,
  rowNormalizeLinearSystem4x3,
  triangulateDLT,
  triangulateDLTRobust,
} from '../src/utils/triangulation';
import {
  computeEventTimeSpanInfo,
  mapEventTimeToCameraFrames,
  cameraFrameToEventTime,
} from '../src/utils/stereoSync';
import { fuseStereoCameraStreams } from '../src/utils/stereoTemporalFusion';
import {
  NABL141_DEFAULT_PROFILE,
  STRICT_AEROSPACE_OPTICAL_PROFILE,
  resolveMetrologyStandardsProfile,
} from '../src/config/metrologyStandardsProfile';
import {
  evaluateModeMetrologyReport,
  lookupGumCoverageFactorK9545,
} from '../src/utils/metrologyErrorEngine';
import { upgradeProjectDataToSchemaV2 } from '../src/utils/projectSerializer';
import type {
  CameraMetricCalibration,
  ClipSettings,
  PointStep,
  SavedProjectData,
  TriangulationConfig,
} from '../src/types';

/**
 * Builds an exact pinhole DLT projection matrix with standard image-v-down / world-Y-up
 * convention (det(K) < 0) so we directly validate Revision 1 orientation sign invariance.
 */
function buildImageVDownPinholeDLT(params: {
  camPos: [number, number, number];
  lookAt: [number, number, number];
  fx: number;
  fy: number;
  cx: number;
  cy: number;
}): DLT11 {
  const [cxW, cyW, czW] = params.camPos;
  const [lx, ly, lz] = params.lookAt;

  // Forward axis (+Z_cam pointing toward lookAt)
  let fxv = lx - cxW;
  let fyv = ly - cyW;
  let fzv = lz - czW;
  const fn = Math.hypot(fxv, fyv, fzv);
  fxv /= fn;
  fyv /= fn;
  fzv /= fn;

  // World up = (0, 1, 0)
  const up = [0, 1, 0];
  // Right axis = normalize(forward x up)
  let rx = fyv * up[2] - fzv * up[1];
  let ry = fzv * up[0] - fxv * up[2];
  let rz = fxv * up[1] - fyv * up[0];
  const rn = Math.hypot(rx, ry, rz);
  rx /= rn;
  ry /= rn;
  rz /= rn;

  // Camera +Y_cam = up_cam = right x forward (world-Y-up, so image v = cy - fy * y_cam/z_cam gives det(K) < 0)
  const ux = ry * fzv - rz * fyv;
  const uy = rz * fxv - rx * fzv;
  const uz = rx * fyv - ry * fxv;

  // Camera coordinates:
  // x_c = R_row0 . (X - C)
  // y_c = R_row1 . (X - C)   (points up in world)
  // z_c = R_row2 . (X - C)   (points forward)
  // Pixel coordinates (image v-down):
  // u = (fx * x_c + cx * z_c) / z_c
  // v = (-fy * y_c + cy * z_c) / z_c  --> det(K) = -fx * fy < 0
  const tx = -(rx * cxW + ry * cyW + rz * czW);
  const ty = -(ux * cxW + uy * cyW + uz * czW);
  const tz = -(fxv * cxW + fyv * cyW + fzv * czW);

  // Normalize by P[2][3] = tz so L12 === 1 (standard 11-param DLT); preserves sign flip when tz < 0
  const scale = 1 / (Math.abs(tz) > 1e-6 ? tz : 1);

  const l1 = (params.fx * rx + params.cx * fxv) * scale;
  const l2 = (params.fx * ry + params.cx * fyv) * scale;
  const l3 = (params.fx * rz + params.cx * fzv) * scale;
  const l4 = (params.fx * tx + params.cx * tz) * scale;

  const l5 = (-params.fy * ux + params.cy * fxv) * scale;
  const l6 = (-params.fy * uy + params.cy * fyv) * scale;
  const l7 = (-params.fy * uz + params.cy * fzv) * scale;
  const l8 = (-params.fy * ty + params.cy * tz) * scale;

  const l9 = fxv * scale;
  const l10 = fyv * scale;
  const l11 = fzv * scale;

  return [l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11];
}

function rawMatrixConditionNumber4x3(A: number[][]): number {
  const ata = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let r = 0; r < 4; r++) {
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        ata[i][j] += A[r][i] * A[r][j];
      }
    }
  }
  // Power iteration for largest & inverse via trace/det estimate using Jacobi eigenvalues on 3x3 symmetric
  const M = ata.map((row) => [...row]);
  for (let iter = 0; iter < 40; iter++) {
    let p = 0;
    let q = 1;
    let maxVal = Math.abs(M[0][1]);
    if (Math.abs(M[0][2]) > maxVal) {
      p = 0;
      q = 2;
      maxVal = Math.abs(M[0][2]);
    }
    if (Math.abs(M[1][2]) > maxVal) {
      p = 1;
      q = 2;
      maxVal = Math.abs(M[1][2]);
    }
    if (maxVal < 1e-18) break;
    const phi = 0.5 * Math.atan2(2 * M[p][q], M[q][q] - M[p][p]);
    const c = Math.cos(phi);
    const s = Math.sin(phi);
    const app = M[p][p];
    const aqq = M[q][q];
    const apq = M[p][q];
    M[p][p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    M[q][q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    M[p][q] = 0;
    M[q][p] = 0;
    const r = 3 - p - q;
    const apr = M[p][r];
    const aqr = M[q][r];
    M[p][r] = c * apr - s * aqr;
    M[r][p] = M[p][r];
    M[q][r] = s * apr + c * aqr;
    M[r][q] = M[q][r];
  }
  const eigs = [M[0][0], M[1][1], M[2][2]].map((v) => Math.max(1e-24, v));
  return Math.sqrt(Math.max(...eigs) / Math.min(...eigs));
}

describe('Workstream 1B: Row-Normalized Close+Wide DLT & Physical Ray Orientation', () => {
  const closeCam = buildImageVDownPinholeDLT({
    camPos: [-1.5, 0.2, 3.0],
    lookAt: [0, 0, 0],
    fx: 1800, // ~600 px/m at ~3m range
    fy: 1800,
    cx: 960,
    cy: 540,
  });

  const wideCam = buildImageVDownPinholeDLT({
    camPos: [2.2, 0.4, 3.8],
    lookAt: [0, 0, 0],
    fx: 600, // ~150 px/m at ~4m range
    fy: 600,
    cx: 640,
    cy: 360,
  });

  const target3D = { x: 0.35, y: -0.22, z: 0.18 };
  const calCentroid = { x: 0, y: 0, z: 0 };

  it('row-normalizes mixed Close (600 px/m) + Wide (150 px/m) DLT system with < 1e-6 m 3D error and dramatically lower kappa', () => {
    const p1 = project3DToDLT(target3D.x, target3D.y, target3D.z, closeCam)!;
    const p2 = project3DToDLT(target3D.x, target3D.y, target3D.z, wideCam)!;

    // Construct raw unnormalized 4x3 DLT matrix for comparison
    const [L1, L2, L3, L4, L5, L6, L7, L8, L9, L10, L11] = closeCam;
    const [M1, M2, M3, M4, M5, M6, M7, M8, M9, M10, M11] = wideCam;
    const rawA = [
      [L1 - p1.u * L9, L2 - p1.u * L10, L3 - p1.u * L11],
      [L5 - p1.v * L9, L6 - p1.v * L10, L7 - p1.v * L11],
      [M1 - p2.u * M9, M2 - p2.u * M10, M3 - p2.u * M11],
      [M5 - p2.v * M9, M6 - p2.v * M10, M7 - p2.v * M11],
    ];
    const rawB = [
      p1.u - L4,
      p1.v - L8,
      p2.u - M4,
      p2.v - M8,
    ];
    const rawKappa = rawMatrixConditionNumber4x3(rawA);
    const norm = rowNormalizeLinearSystem4x3(rawA, rawB);
    const normKappa = rawMatrixConditionNumber4x3(norm.A);

    // Every normalized row has unit L2 norm
    for (let r = 0; r < 4; r++) {
      const rowNorm = Math.hypot(norm.A[r][0], norm.A[r][1], norm.A[r][2]);
      expect(rowNorm).toBeCloseTo(1.0, 10);
    }
    expect(normKappa).toBeLessThan(rawKappa);

    const res = triangulateDLTRobust(p1.u, p1.v, closeCam, p2.u, p2.v, wideCam, {
      referencePoint3D: [calCentroid.x, calCentroid.y, calCentroid.z],
    });
    expect(res.valid).toBe(true);
    expect(res.rejectionCode).toBeUndefined();
    expect(Math.hypot(res.x - target3D.x, res.y - target3D.y, res.z - target3D.z)).toBeLessThan(1e-6);
    expect(res.residual).toBeLessThan(1e-6);
    expect(res.effectiveConvergenceDeg).toBeGreaterThan(45);
    expect(res.conditionMetric).toBeLessThan(100);
  });

  it('remains invariant to det(K) < 0 image-v-down handedness and negative tz projective sign, while rejecting points behind the principal plane', () => {
    const p1 = project3DToDLT(target3D.x, target3D.y, target3D.z, closeCam)!;
    const p2 = project3DToDLT(target3D.x, target3D.y, target3D.z, wideCam)!;

    // Confirm valid point in front of both det(K)<0 cameras is NOT flipped backward
    const okRes = triangulateDLTRobust(p1.u, p1.v, closeCam, p2.u, p2.v, wideCam, {
      referencePoint3D: [calCentroid.x, calCentroid.y, calCentroid.z],
    });
    expect(okRes.valid).toBe(true);

    // Shifted-origin stereo pair where world origin (0,0,0) is BEHIND both cameras (tz < 0 -> projective w_k < 0!)
    const shiftedTarget: [number, number, number] = [0.2, 0.1, 8.0];
    const shiftedCam1 = buildImageVDownPinholeDLT({
      camPos: [-1.5, 0.2, 4.0],
      lookAt: [0, 0, 8.0],
      fx: 1500,
      fy: 1500,
      cx: 640,
      cy: 360,
    });
    const shiftedCam2 = buildImageVDownPinholeDLT({
      camPos: [1.8, 0.2, 4.0],
      lookAt: [0, 0, 8.0],
      fx: 900,
      fy: 900,
      cx: 640,
      cy: 360,
    });
    const ps1 = project3DToDLT(shiftedTarget[0], shiftedTarget[1], shiftedTarget[2], shiftedCam1)!;
    const ps2 = project3DToDLT(shiftedTarget[0], shiftedTarget[1], shiftedTarget[2], shiftedCam2)!;
    const shiftedRes = triangulateDLTRobust(ps1.u, ps1.v, shiftedCam1, ps2.u, ps2.v, shiftedCam2, {
      referencePoint3D: [0, 0, 8.0],
    });
    expect(shiftedRes.valid).toBe(true);
    expect(
      Math.hypot(
        shiftedRes.x - shiftedTarget[0],
        shiftedRes.y - shiftedTarget[1],
        shiftedRes.z - shiftedTarget[2]
      )
    ).toBeLessThan(1e-6);

    // Point behind closeCam's principal plane (behind (-1.5, 0.2, 3.0) along backward ray)
    const behindPoint = { x: -3.2, y: 0.5, z: 6.5 };
    const p1Behind = project3DToDLT(behindPoint.x, behindPoint.y, behindPoint.z, closeCam)!;
    const p2Behind = project3DToDLT(behindPoint.x, behindPoint.y, behindPoint.z, wideCam)!;

    const behindRes = triangulateDLTRobust(
      p1Behind.u,
      p1Behind.v,
      closeCam,
      p2Behind.u,
      p2Behind.v,
      wideCam,
      { referencePoint3D: [calCentroid.x, calCentroid.y, calCentroid.z] }
    );
    expect(behindRes.valid).toBe(false);
    expect(behindRes.rejectionCode).toBe('PRINCIPAL_PLANE');
    expect(behindRes.rejectionReason).toContain('principal plane');
  });

  it('rejects opposing 180-degree collinear cameras with ANTI_PARALLEL_OPPOSING_CAMERAS', () => {
    const camLeft = buildImageVDownPinholeDLT({
      camPos: [-5.0, 0.0, 0.0],
      lookAt: [0, 0, 0],
      fx: 1000,
      fy: 1000,
      cx: 640,
      cy: 360,
    });
    const camRight = buildImageVDownPinholeDLT({
      camPos: [5.0, 0.0, 0.0],
      lookAt: [0, 0, 0],
      fx: 1000,
      fy: 1000,
      cx: 640,
      cy: 360,
    });

    const p1 = project3DToDLT(0.0, 0.0, 0.0, camLeft)!;
    const p2 = project3DToDLT(0.0, 0.0, 0.0, camRight)!;

    const res = triangulateDLTRobust(p1.u, p1.v, camLeft, p2.u, p2.v, camRight, {
      referencePoint3D: [0, 0, 0],
    });
    expect(res.valid).toBe(false);
    expect(res.rejectionCode).toBe('ANTI_PARALLEL_OPPOSING_CAMERAS');
    expect(res.rayDotProduct).toBeLessThan(-0.999);
  });

  it('rejects shallow 1.2 deg convergence with SHALLOW_CONVERGENCE and enforces profile-specific REPROJ_RESIDUAL cutoffs', () => {
    // 1.2 deg convergence angle at 10 m distance (~0.21 m baseline)
    const camA = buildImageVDownPinholeDLT({
      camPos: [-0.105, 0, 10.0],
      lookAt: [0, 0, 0],
      fx: 1200,
      fy: 1200,
      cx: 640,
      cy: 360,
    });
    const camB = buildImageVDownPinholeDLT({
      camPos: [0.105, 0, 10.0],
      lookAt: [0, 0, 0],
      fx: 1200,
      fy: 1200,
      cx: 640,
      cy: 360,
    });
    const pA = project3DToDLT(0, 0, 0, camA)!;
    const pB = project3DToDLT(0, 0, 0, camB)!;
    const shallowRes = triangulateDLTRobust(pA.u, pA.v, camA, pB.u, pB.v, camB);
    expect(shallowRes.valid).toBe(false);
    expect(shallowRes.rejectionCode).toBe('SHALLOW_CONVERGENCE');

    // Profile-specific REPROJ_RESIDUAL cutoff: ~12 px residual accepted under NABL141_DEFAULT (50 px)
    // and rejected under STRICT_AEROSPACE_OPTICAL (8 px)
    const p1 = project3DToDLT(target3D.x, target3D.y, target3D.z, closeCam)!;
    const p2 = project3DToDLT(target3D.x, target3D.y, target3D.z, wideCam)!;
    // Inject vertical epipolar mismatch (~30 px on Cam 1 -> ~12-15 px mean residual)
    const noisyV1 = p1.v + 30;

    const defaultRes = triangulateDLTRobust(p1.u, noisyV1, closeCam, p2.u, p2.v, wideCam, {
      profile: NABL141_DEFAULT_PROFILE,
    });
    expect(defaultRes.valid).toBe(true);
    expect(defaultRes.residual).toBeGreaterThan(8.0);
    expect(defaultRes.residual).toBeLessThan(50.0);

    const strictRes = triangulateDLTRobust(p1.u, noisyV1, closeCam, p2.u, p2.v, wideCam, {
      profile: STRICT_AEROSPACE_OPTICAL_PROFILE,
    });
    expect(strictRes.valid).toBe(false);
    expect(strictRes.rejectionCode).toBe('REPROJ_RESIDUAL');

    // Wrapper triangulateDLT also honors profile
    expect(
      triangulateDLT(p1.u, noisyV1, closeCam, p2.u, p2.v, wideCam, { profile: NABL141_DEFAULT_PROFILE })
    ).not.toBeNull();
    expect(
      triangulateDLT(p1.u, noisyV1, closeCam, p2.u, p2.v, wideCam, {
        profile: STRICT_AEROSPACE_OPTICAL_PROFILE,
      })
    ).toBeNull();
  });
});

describe('Workstream 1A: Anchor tau=0 Auto-Refusion & Negative Pre-Trigger Times (exact-fps & piecewise span-lock)', () => {
  const cam1Clip: ClipSettings = {
    startFrame: 0,
    endFrame: 60,
    stepSize: 1,
    fps: 30,
    startTime: 0,
    frameDt: 1 / 30,
    dt: 1 / 30,
    totalFrames: 61,
  };
  const cam2Clip: ClipSettings = {
    startFrame: 0,
    endFrame: 120,
    stepSize: 1,
    fps: 60,
    startTime: 0,
    frameDt: 1 / 60,
    dt: 1 / 60,
    totalFrames: 121,
  };

  it('preserves negative pre-trigger tau < 0 in exact-fps mode and re-fuses tracks around active anchor pair', () => {
    const anchors = { anchorFrameCam1: 15, anchorFrameCam2: 30 };
    const span = computeEventTimeSpanInfo(cam1Clip, cam2Clip, 'exact-fps', anchors);
    expect(span.minTauSec).toBeCloseTo(-0.5, 6);
    expect(span.maxTauSec).toBeCloseTo(1.5, 6);
    expect(span.anchorFrameCam1).toBe(15);
    expect(span.anchorFrameCam2).toBe(30);
    expect(span.hasExplicitAnchor).toBe(true);

    // Anchor frames sit strictly at tau = 0
    expect(cameraFrameToEventTime('cam1', 15, cam1Clip, cam2Clip, 'exact-fps', 0, anchors)).toBeCloseTo(0, 8);
    expect(cameraFrameToEventTime('cam2', 30, cam1Clip, cam2Clip, 'exact-fps', 0, anchors)).toBeCloseTo(0, 8);

    // Pre-trigger frames are strictly negative
    expect(cameraFrameToEventTime('cam1', 0, cam1Clip, cam2Clip, 'exact-fps', 0, anchors)).toBeCloseTo(-0.5, 8);
    const mappedPre = mapEventTimeToCameraFrames(-0.25, cam1Clip, cam2Clip, 'exact-fps', 0, anchors);
    expect(mappedPre.tauSec).toBeCloseTo(-0.25, 6);
    expect(mappedPre.frameCam1).toBe(8); // round(15 - 7.5) = 8
    expect(mappedPre.frameCam2).toBe(15); // round(30 - 15) = 15

    // Full fusion re-anchors eventTimeSec immediately
    const metric: CameraMetricCalibration = {
      originPx: { x: 0, y: 0 },
      axisAngleRad: 0,
      stickP1: { x: 0, y: 0 },
      stickP2: { x: 100, y: 0 },
      stickLengthM: 1,
      pxPerMeter: 100,
      visible: true,
      locked: false,
      unit: 'm',
    };
    const tri: TriangulationConfig = {
      method: 'orthogonal-front-side',
      pixelsPerMeterCam1: 100,
      pixelsPerMeterCam2: 100,
      originCam1: { x: 0, y: 0 },
      originCam2: { x: 0, y: 0 },
      syncConfig: {
        anchorFrameCam1: 15,
        anchorFrameCam2: 30,
        fpsCam1: 30,
        fpsCam2: 60,
        toleranceSec: 0.05,
        playbackMaster: 'both',
        syncMode: 'exact-fps',
      },
    };
    const fused = fuseStereoCameraStreams({
      stepsCam1: [
        { frame: 0, px: 0, py: 0 },
        { frame: 15, px: 100, py: 0 },
        { frame: 30, px: 200, py: 0 },
      ],
      stepsCam2: [
        { frame: 0, px: 0, py: 0 },
        { frame: 30, px: 100, py: 0 },
        { frame: 60, px: 200, py: 0 },
      ],
      cam1Clip,
      cam2Clip,
      cam1Metric: metric,
      cam2Metric: metric,
      triangulation: tri,
      syncConfig: tri.syncConfig,
    });

    const stepAtPre = fused.steps.find((s) => s.sourceCam1Frame === 0);
    const stepAtAnchor = fused.steps.find((s) => s.sourceCam1Frame === 15);
    const stepAtPost = fused.steps.find((s) => s.sourceCam1Frame === 30);

    expect(stepAtPre?.eventTimeSec).toBeCloseTo(-0.5, 5);
    expect(stepAtAnchor?.eventTimeSec).toBeCloseTo(0.0, 5);
    expect(stepAtPost?.eventTimeSec).toBeCloseTo(0.5, 5);
  });

  it('pins interior anchor strictly at tau = 0 under piecewise linear Event Span Lock', () => {
    const clipA: ClipSettings = {
      ...cam1Clip,
      startFrame: 0,
      endFrame: 50,
      fps: 30,
      totalFrames: 51,
    };
    const clipB: ClipSettings = {
      ...cam2Clip,
      startFrame: 0,
      endFrame: 60,
      fps: 60,
      totalFrames: 61,
    };
    const anchors = { anchorFrameCam1: 10, anchorFrameCam2: 24 };
    const span = computeEventTimeSpanInfo(clipA, clipB, 'span-lock', anchors);
    expect(span.minTauSec).toBeLessThan(0);
    expect(span.maxTauSec).toBeGreaterThan(0);

    // Interior anchor maps to tau = 0 on BOTH cameras
    expect(cameraFrameToEventTime('cam1', 10, clipA, clipB, 'span-lock', 0, anchors)).toBeCloseTo(0, 8);
    expect(cameraFrameToEventTime('cam2', 24, clipA, clipB, 'span-lock', 0, anchors)).toBeCloseTo(0, 8);

    // Mapping tau = 0 returns exact anchor pair
    const atZero = mapEventTimeToCameraFrames(0, clipA, clipB, 'span-lock', 0, anchors);
    expect(atZero.frameCam1).toBe(10);
    expect(atZero.frameCam2).toBe(24);

    // Full clip bounds map cleanly to minTauSec and maxTauSec
    const atStart = mapEventTimeToCameraFrames(span.minTauSec, clipA, clipB, 'span-lock', 0, anchors);
    expect(atStart.frameCam1).toBe(0);
    expect(atStart.frameCam2).toBe(0);
    expect(atStart.tauSec).toBeCloseTo(span.minTauSec, 6);

    const atEnd = mapEventTimeToCameraFrames(span.maxTauSec, clipA, clipB, 'span-lock', 0, anchors);
    expect(atEnd.frameCam1).toBe(50);
    expect(atEnd.frameCam2).toBe(60);
  });
});

describe('Workstream 2: Softcoded Metrology Standards Profile Registry & Table G.2 Reciprocal Interpolation', () => {
  it('enforces exact JCGM 100 Table G.2 knots, Clause G.4.1 floor truncation, and reciprocal 1/nu interpolation', () => {
    expect(lookupGumCoverageFactorK9545(10)).toBe(2.28);
    expect(lookupGumCoverageFactorK9545(12)).toBe(2.23);
    expect(lookupGumCoverageFactorK9545(14)).toBe(2.2);
    expect(lookupGumCoverageFactorK9545(15)).toBe(2.18);
    expect(lookupGumCoverageFactorK9545(20)).toBe(2.13);
    expect(lookupGumCoverageFactorK9545(50)).toBe(2.05);
    expect(lookupGumCoverageFactorK9545(100)).toBe(2.025);
    expect(lookupGumCoverageFactorK9545(200)).toBe(2.01);
    expect(lookupGumCoverageFactorK9545(Infinity)).toBe(2.0);

    // Clause G.4.1 conservative truncation: 12.9 -> floor(12.9) = 12 -> 2.23
    expect(lookupGumCoverageFactorK9545(12.9)).toBe(2.23);

    // Reciprocal 1/nu interpolation between 50 (2.05) and 100 (2.025) at nu = 75:
    // t = (1/50 - 1/75) / (1/50 - 1/100) = (1/150) / (1/100) = 2/3 -> 2.05 - 0.025 * (2/3) = 2.0333
    expect(lookupGumCoverageFactorK9545(75)).toBeCloseTo(2.0333, 4);
  });

  it('drives 3D grading deterministically from MetrologyStandardsProfile (NABL141_DEFAULT vs STRICT vs CUSTOM) and persists in SchemaV2', () => {
    // Track with 0.42 px reprojection RMS (passes NABL141_DEFAULT Grade A <= 0.50 px, but STRICT Grade A <= 0.30 px -> Grade B)
    const steps: PointStep[] = Array.from({ length: 40 }, (_, i) => ({
      frame: i,
      t: i / 30,
      x: i * 0.05,
      y: i * 0.04,
      z: i * 0.03,
      reprojErrorPx: 0.42,
      reconstructionError3D: 0.001,
      valid: true,
      rejected: false,
    }));

    const tri: TriangulationConfig = {
      method: 'dlt-parameters',
      calibrated: true,
      convergenceAngleDeg: 60,
      pixelsPerMeterCam1: 500,
      pixelsPerMeterCam2: 500,
    };

    const defaultReport = evaluateModeMetrologyReport({
      steps,
      context: { analysisMode: '3D', triangulation: tri, fps: 30, profile: NABL141_DEFAULT_PROFILE },
    });
    expect(defaultReport.grade).toBe('A');
    expect(defaultReport.profileId).toBe('NABL141_DEFAULT');

    const strictReport = evaluateModeMetrologyReport({
      steps,
      context: { analysisMode: '3D', triangulation: tri, fps: 30, profile: STRICT_AEROSPACE_OPTICAL_PROFILE },
    });
    expect(strictReport.grade).toBe('B');
    expect(strictReport.profileId).toBe('STRICT_AEROSPACE_OPTICAL');

    const customProfile = resolveMetrologyStandardsProfile({
      profileId: 'CUSTOM',
      version: '2026.1-TEST-CUSTOM',
      gates3D: {
        ...NABL141_DEFAULT_PROFILE.gates3D,
        gradeAReprojPx: 0.2,
        gradeBReprojPx: 0.35,
      },
    });
    const customReport = evaluateModeMetrologyReport({
      steps,
      context: { analysisMode: '3D', triangulation: tri, fps: 30, profile: customProfile },
    });
    expect(customReport.grade).toBe('C');
    expect(customReport.profileId).toBe('CUSTOM');
    expect(customReport.profileVersion).toBe('2026.1-TEST-CUSTOM');

    // Schema V2 round-trip persistence
    const saved: SavedProjectData = {
      version: '2.0',
      analysisMode: '3D',
      timestamp: '2026-11-25T00:00:00Z',
      experimentTitle: 'Profile Persistence Test',
      calibration: { scale: 500, unit: 'm' },
      axes: { origin: { x: 0, y: 0 }, angle: 0, visible: true, locked: false },
      clip: { startFrame: 0, endFrame: 39, stepSize: 1, fps: 30, startTime: 0, frameDt: 1 / 30, dt: 1 / 30, totalFrames: 40 },
      tracks: [],
      metrologyProfile: customProfile,
    };
    const upgraded = upgradeProjectDataToSchemaV2(saved);
    expect(upgraded.metrologyProfile?.profileId).toBe('CUSTOM');
    expect(upgraded.metrologyProfile?.version).toBe('2026.1-TEST-CUSTOM');
    expect(upgraded.metrologyProfile?.gates3D.gradeBReprojPx).toBe(0.35);
  });
});
