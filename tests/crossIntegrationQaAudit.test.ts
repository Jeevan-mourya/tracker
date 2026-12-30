/**
 * @module crossIntegrationQaAudit.test
 * Cross-Integration QA Audit Regression Suite:
 * 1. Occlusion-Safe SAE J211 CFC 180 Filtering, Kinematics & SVG Gap Breaking
 * 2. High-Speed Capture FPS (1000 fps) vs Container Playback FPS (30 fps) Separation & Brand-Leak Audit
 * 3. Auto-Save Recovery Round-Trip Fidelity (isSynthetic, mediaRef, PointStep.tracking, referenceSensorCsv)
 * 4. Edge-Frame Peak/Min Callout Clamping & AABB Collision Avoidance in renderTelemetryChartSVG
 * 5. Multi-Marker Circular + 2D Kalman Mahalanobis Gate Protection (No Silent Sticker Hopping)
 * 6. Deterministic Frame Pixel-Fingerprint MAD Duplicate-Frame Detection
 */
import { describe, expect, it } from 'vitest';
import type {
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  PointStep,
  ReferenceSensorCsvDataset,
  Track,
} from '../src/types';
import { DEFAULT_GRAPH_CONFIG, conditionStepsForGraphing } from '../src/utils/sixChannelGraphing';
import { buildTelemetrySnapshot } from '../src/utils/telemetrySnapshot';
import {
  buildTelemetryChartModel,
  renderTelemetryChartSVG,
} from '../src/utils/telemetryChartRenderer';
import {
  loadSynchronousSessionSnapshot,
  saveSessionToLocalStorage,
  type SavedProjectData,
} from '../src/utils/projectPersistence';
import { buildDefenseTechnicalPdfBytes } from '../src/utils/generatePdfReport';
import { createDefaultDefenseReportConfig } from '../src/utils/reportNarrativeBuilder';
import {
  buildCanonicalTemplate,
  trackQuadrantMarkerSingleFrame,
  DEFAULT_QUADRANT_FRAME_CONFIG,
  type ChromaticityAnalysis,
} from '../src/math/quadrantSubpixelEngine';
import {
  areFramesPixelDuplicates,
  computeFrameFingerprintMad,
  computeFramePixelFingerprint,
} from '../src/workers/autoTrackWorkerClient';

const DEFAULT_AXES: CoordinateAxes = {
  origin: { x: 100, y: 100 },
  angle: 0,
  visible: true,
};

const DEFAULT_CALIBRATION: Calibration = {
  pointA: { x: 0, y: 0 },
  pointB: { x: 200, y: 0 },
  worldLength: 1.0,
  realLength: 1.0,
  pixelsPerMeter: 200,
  scale: 200,
  unit: 'm',
  visible: true,
};

/**
 * Generates a synthetic 1000 fps vertical drop test (y(t) = -0.5 * g * t^2)
 * with optional interior occluded frame(s) having tracking.status === 'occluded'.
 */
function buildDropTestTrack(
  frameCount: number,
  captureFps: number,
  occludedFrames: number[] = []
): Track {
  const g = 9.80665;
  const occSet = new Set(occludedFrames);
  const steps: PointStep[] = [];
  for (let f = 0; f < frameCount; f++) {
    const t = f / captureFps;
    const isOcc = occSet.has(f);
    const yTrue = -0.5 * g * t * t;
    steps.push({
      frame: f,
      time: t,
      px: 100,
      py: 100 - yTrue * 200,
      x: 0,
      y: isOcc ? Number.NaN : yTrue,
      valid: !isOcc,
      ...(isOcc
        ? {
            rejected: true,
            tracking: {
              source: 'predicted_hold',
              confidence: 0.12,
              zncc: 0.18,
              psr: 1.4,
              saddleScore: 0,
              angleDeg: 0,
              radiusPx: 14,
              status: 'occluded',
              subpixelMethod: 'predicted_hold',
              warning: 'Target occluded behind launch rail',
            },
          }
        : {
            tracking: {
              source: 'auto',
              confidence: 0.96,
              zncc: 0.97,
              psr: 18.5,
              saddleScore: 0.91,
              angleDeg: 0.25,
              radiusPx: 14,
              status: 'ok',
              subpixelMethod: 'quadrant_saddle_tls',
            },
          }),
    });
  }
  return {
    id: 'trk-drop-qa',
    name: 'Store Drop Article A',
    color: '#2563EB',
    mass: 12.5,
    visible: true,
    steps,
  };
}

function renderSyntheticQuadrantMarker(
  field: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number
): void {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const r = Math.hypot(dx, dy);
      if (r <= radius) {
        const quadBright = (dx >= 0 && dy < 0) || (dx < 0 && dy >= 0);
        field[y * width + x] = quadBright ? 240 : 18;
      }
    }
  }
}

describe('Cross-Integration QA Audit — Regression Suite', () => {
  it('1. Occluded interior frame in 1000 fps drop test under SAE J211 CFC 180 causes zero NaN leakage and breaks SVG chart cleanly', () => {
    const captureFps = 1000;
    const occludedFrame = 25;
    const track = buildDropTestTrack(60, captureFps, [occludedFrame]);
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 59,
      stepSize: 1,
      fps: captureFps,
      playbackFps: 30,
      startTime: 0,
      totalFrames: 60,
    };
    const graphConfig: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      releaseMode: 'rest_clamped',
      releaseFromRest: true,
      signalFilter: {
        type: 'cfc_j211',
        windowSize: 7,
        polyOrder: 2,
        cutoffHz: 180,
        cfcClass: 180,
      },
    };

    // A. Single-source snapshot
    const snapshot = buildTelemetrySnapshot({
      track,
      graphConfig,
      analysisMode: '2D',
      clip,
      calibration: DEFAULT_CALIBRATION,
    });
    expect(snapshot).not.toBeNull();
    const snap = snapshot!;

    const occRow = snap.rows.find((r) => r.frame === occludedFrame);
    expect(occRow).toBeDefined();
    expect(occRow!.valid).toBe(false);
    expect(occRow!.boundaryFlags).toContain('OCCLUDED');
    expect(occRow!.speed).toBeNull();
    expect(occRow!.accelMag).toBeNull();

    // Adjacent valid frames must be flagged GAP_ADJ and contain strictly finite kinematics (zero NaN bleed)
    const prevRow = snap.rows.find((r) => r.frame === occludedFrame - 1)!;
    const nextRow = snap.rows.find((r) => r.frame === occludedFrame + 1)!;
    expect(prevRow.valid).toBe(true);
    expect(nextRow.valid).toBe(true);
    expect(prevRow.boundaryFlags).toContain('GAP_ADJ');
    expect(nextRow.boundaryFlags).toContain('GAP_ADJ');

    for (const row of snap.rows) {
      if (row.valid) {
        expect(Number.isFinite(row.xDisplay)).toBe(true);
        expect(Number.isFinite(row.yDisplay)).toBe(true);
        expect(row.speed !== null && Number.isFinite(row.speed)).toBe(true);
      }
    }

    // B. conditionStepsForGraphing must also preserve zero NaN leakage across occluded gap
    const conditioned = conditionStepsForGraphing(track.steps, graphConfig.signalFilter);
    expect(conditioned[occludedFrame].v).toBeNull();
    expect(Number.isFinite(conditioned[occludedFrame - 1].y)).toBe(true);
    expect(Number.isFinite(conditioned[occludedFrame + 1].y)).toBe(true);
    expect(conditioned[occludedFrame - 1].v !== null && Number.isFinite(conditioned[occludedFrame - 1].v!)).toBe(true);
    expect(conditioned[occludedFrame + 1].v !== null && Number.isFinite(conditioned[occludedFrame + 1].v!)).toBe(true);

    // C. Shared vector chart renderer must split polyline into 2 segments (zero false chord across gap)
    const chartModel = buildTelemetryChartModel(snap, {
      channel: 'v',
      plotStyleMode: 'sensor',
      showRawOverlay: true,
    });
    expect(chartModel.pointSegments.length).toBe(2);
    expect(chartModel.pointSegments[0].length).toBe(25);
    expect(chartModel.pointSegments[1].length).toBe(34);

    const svg = renderTelemetryChartSVG(chartModel, 920, 460, 'publication-light');
    const activeSegMatches = svg.match(/data-trace="active-segment"/g) ?? [];
    expect(activeSegMatches.length).toBe(2);
  });

  it('2. Separates 30 fps container playbackFps from 1000 fps capture fps across snapshot, plots, and PDF without third-party brand leaks', async () => {
    const captureFps = 1000;
    const containerPlaybackFps = 30;
    const track = buildDropTestTrack(51, captureFps);
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 50,
      stepSize: 1,
      fps: captureFps,
      playbackFps: containerPlaybackFps,
      startTime: 0,
      totalFrames: 51,
    };

    const snapshot = buildTelemetrySnapshot({
      track,
      graphConfig: {
        ...DEFAULT_GRAPH_CONFIG,
        relativeToOrigin: true,
        releaseMode: 'rest_clamped',
        releaseFromRest: true,
      },
      analysisMode: '2D',
      clip,
      calibration: DEFAULT_CALIBRATION,
    });
    expect(snapshot).not.toBeNull();
    const snap = snapshot!;

    expect(snap.fps).toBeCloseTo(1000, 1);
    expect(snap.playbackFps).toBe(30);
    // At t = 50 / 1000 = 0.050 s, v = g * t = 9.80665 * 0.05 = 0.4903 m/s (NOT 33x slower!)
    expect(snap.summary.durationSec).toBeCloseTo(0.05, 4);
    expect(snap.summary.peakSpeedMps).toBeGreaterThan(0.45);
    expect(snap.summary.peakSpeedMps).toBeLessThan(0.54);

    const model = buildTelemetryChartModel(snap, { channel: 'v', plotStyleMode: 'sensor' });
    expect(model.xMax).toBeLessThan(0.1);

    const pdfCfg = createDefaultDefenseReportConfig({
      trackName: track.name,
      analysisMode: '2D',
      includeDedicatedCoverPage: false,
    });
    const pdfRes = await buildDefenseTechnicalPdfBytes({
      config: pdfCfg,
      track,
      allTracks: [track],
      clip,
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      analysisMode: '2D',
      graphConfig: DEFAULT_GRAPH_CONFIG,
      telemetrySnapshot: snap,
    });

    expect(pdfRes.pdfBytes.byteLength).toBeGreaterThan(2000);
    // Verify PDF text stream / narrative contains zero third-party brand attribution
    const pdfText = new TextDecoder('latin1').decode(pdfRes.pdfBytes);
    expect(pdfText).not.toMatch(/TrackEye|Image Systems|TEMA|Open Source Physics/i);
  });

  it('3. Auto-save recovery round-trip preserves isSynthetic: false, mediaRefCam1, PointStep.tracking, and referenceSensorCsv', () => {
    const track = buildDropTestTrack(15, 500, [7]);
    const refSensor: ReferenceSensorCsvDataset = {
      id: 'imu-ref-01',
      name: 'Onboard IMU-Z',
      rawCsvText: 'time_s,speed_mps\n0,0\n0.01,0.098\n0.02,0.196',
      headers: ['time_s', 'speed_mps'],
      timeOffsetSec: 0.002,
      active: true,
      columnMap: {
        timeColumn: 'time_s',
        valueColumn: 'speed_mps',
        targetChannel: 'v',
        unit: 'm/s',
      },
      rows: [
        { time_s: 0, speed_mps: 0 },
        { time_s: 0.01, speed_mps: 0.098 },
        { time_s: 0.02, speed_mps: 0.196 },
      ],
    };

    const project: SavedProjectData = {
      schemaVersion: '3.2.0',
      version: '3.2',
      savedAt: '2026-03-01T10:00:00.000Z',
      isSynthetic: false,
      experimentId: 'real_drop_test_42',
      experimentName: 'Real Store Drop Test #42',
      analysisMode: '2D',
      videoFileName: 'drop_1000fps_cam1.mp4',
      mediaRefCam1: {
        fileName: 'drop_1000fps_cam1.mp4',
        expectedFileSize: 48_120_400,
        durationSec: 0.5,
        frameCount: 15,
        width: 1280,
        height: 720,
        sensorFps: 1000,
        sha256Partial: 'abc123def456',
      },
      clip: {
        startFrame: 0,
        endFrame: 14,
        stepSize: 1,
        fps: 1000,
        playbackFps: 30,
        startTime: 0,
        totalFrames: 15,
      },
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      tracks: [track],
      activeTrackId: track.id,
      referenceSensorCsv: refSensor,
    };

    expect(saveSessionToLocalStorage(project, true)).toBe(true);
    const restored = loadSynchronousSessionSnapshot();
    expect(restored).not.toBeNull();
    expect(restored!.isSynthetic).toBe(false);
    expect(restored!.mediaRefCam1?.fileName).toBe('drop_1000fps_cam1.mp4');
    expect(restored!.mediaRefCam1?.sensorFps).toBe(1000);
    expect(restored!.mediaRefCam1?.expectedFileSize).toBe(48_120_400);
    expect(restored!.clip.fps).toBe(1000);
    expect(restored!.clip.playbackFps).toBe(30);
    expect(restored!.referenceSensorCsv?.name).toBe('Onboard IMU-Z');
    expect(restored!.referenceSensorCsv?.rows.length).toBe(3);

    const restoredTrack = restored!.tracks[0];
    expect(restoredTrack.steps[0].tracking?.subpixelMethod).toBe('quadrant_saddle_tls');
    expect(restoredTrack.steps[7].tracking?.status).toBe('occluded');
    expect(restoredTrack.steps[7].valid).toBe(false);
  });

  it('4. Clamps edge-frame Peak/Min callouts strictly inside SVG viewBox with zero AABB overlap', () => {
    // Strictly rising drop speed -> Min is at frame 0 (left edge), Peak is at final frame (right edge)
    const track = buildDropTestTrack(40, 1000);
    const snapshot = buildTelemetrySnapshot({
      track,
      graphConfig: {
        ...DEFAULT_GRAPH_CONFIG,
        relativeToOrigin: true,
        releaseMode: 'rest_clamped',
        releaseFromRest: true,
      },
      analysisMode: '2D',
      clip: {
        startFrame: 0,
        endFrame: 39,
        stepSize: 1,
        fps: 1000,
        playbackFps: 30,
        startTime: 0,
        totalFrames: 40,
      },
      calibration: DEFAULT_CALIBRATION,
    })!;

    const width = 640;
    const height = 340;
    const model = buildTelemetryChartModel(snapshot, {
      channel: 'v',
      plotStyleMode: 'sensor',
    });
    const svg = renderTelemetryChartSVG(model, width, height, 'publication-light');

    const extractCalloutBox = (kind: 'peak' | 'min'): { x: number; y: number; w: number; h: number } => {
      const re = new RegExp(
        `<rect data-callout="${kind}" x="([0-9.-]+)" y="([0-9.-]+)" width="([0-9.-]+)" height="([0-9.-]+)"`,
        'm'
      );
      const match = svg.match(re);
      expect(match).not.toBeNull();
      return {
        x: parseFloat(match![1]),
        y: parseFloat(match![2]),
        w: parseFloat(match![3]),
        h: parseFloat(match![4]),
      };
    };

    const peakBox = extractCalloutBox('peak');
    const minBox = extractCalloutBox('min');

    for (const box of [peakBox, minBox]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.w).toBeLessThanOrEqual(width);
      expect(box.y + box.h).toBeLessThanOrEqual(height);
    }

    // Verify Peak and Min callout boxes do not collide
    const overlaps =
      peakBox.x < minBox.x + minBox.w &&
      peakBox.x + peakBox.w > minBox.x &&
      peakBox.y < minBox.y + minBox.h &&
      peakBox.y + peakBox.h > minBox.y;
    expect(overlaps).toBe(false);
  });

  it('5. Enforces 2D Kalman Mahalanobis gate to prevent silent track hopping onto an adjacent identical quadrant sticker', () => {
    const w = 180;
    const h = 120;
    const radius = 12;

    // Seed frame: marker #1 at (50, 60)
    const seedField = new Float32Array(w * h).fill(128);
    renderSyntheticQuadrantMarker(seedField, w, h, 50, 60, radius);

    const chroma: ChromaticityAnalysis = {
      chromaContrast: 0,
      lumaContrast: 100,
      opponentWeight: 0,
      useOpponent: false,
      resolvedMode: 'luminance',
    };
    const canonical = buildCanonicalTemplate(seedField, w, h, 50, 60, radius, 0, chroma);

    // Next frame: marker #1 at (50, 60) is completely occluded (flat background 128),
    // while an identical neighboring sticker #2 sits 30 px away at (80, 60) — strictly inside
    // searchRadius=38 (so an ungated search WOULD jump to u=80), but outside the warmed-up
    // 2D Kalman Mahalanobis ellipse (sigma=3 px, maxMahalanobisSigma=4.5 -> 13.5 px)!
    const nextField = new Float32Array(w * h).fill(128);
    renderSyntheticQuadrantMarker(nextField, w, h, 80, 60, radius);

    const gatedResult = trackQuadrantMarkerSingleFrame(
      canonical,
      null,
      nextField,
      w,
      h,
      50,
      60,
      0,
      1.0,
      38,
      {
        ...DEFAULT_QUADRANT_FRAME_CONFIG,
        searchRadius: 38,
        kalmanSigmaX: 3.0,
        kalmanSigmaY: 3.0,
        maxMahalanobisSigma: 4.5,
      }
    );

    // Must reject the neighboring sticker as occluded instead of hopping to u=80
    expect(gatedResult.valid).toBe(false);
    expect(gatedResult.diagnostics.status).toBe('occluded');
    expect(Math.hypot(gatedResult.u - 50, gatedResult.v - 60)).toBeLessThan(2.0);
  });

  it('6. Deterministic pixel-fingerprint MAD detector identifies repeated video decoder buffers vs distinct frames', () => {
    const w = 120;
    const h = 80;
    const frameA = new Float32Array(w * h).fill(40);
    renderSyntheticQuadrantMarker(frameA, w, h, 50, 40, 12);

    const frameADup = new Float32Array(frameA);
    const frameB = new Float32Array(w * h).fill(40);
    renderSyntheticQuadrantMarker(frameB, w, h, 56, 42, 12);

    const fpA = computeFramePixelFingerprint(frameA, w, h);
    const fpDup = computeFramePixelFingerprint(frameADup, w, h);
    const fpB = computeFramePixelFingerprint(frameB, w, h);

    expect(computeFrameFingerprintMad(fpA, fpDup)).toBe(0);
    expect(areFramesPixelDuplicates(fpA, fpDup)).toBe(true);
    expect(computeFrameFingerprintMad(fpA, fpB)).toBeGreaterThan(1.0);
    expect(areFramesPixelDuplicates(fpA, fpB)).toBe(false);
  });
});
