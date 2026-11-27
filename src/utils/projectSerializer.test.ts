import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import {
  PROJECT_FORMAT_ID,
  PROJECT_SCHEMA_VERSION,
  MAX_TOTAL_ZIP_VIDEO_BYTES,
  deepSanitizeForJson,
  migrateTrackToSeparatedStereoStreams,
  upgradeProjectDataToSchemaV2,
  findBestProjectEntryInZip,
  checkZipBundleRamBudget,
} from './projectSerializer';
import {
  serializeProject,
  serializeAndValidateTrk,
  validateAndParseProject,
  ingestWorkstationFile,
} from './projectPersistence';
import type { Calibration, ClipSettings, CoordinateAxes, Track, TriangulationConfig } from '../types';

function makeBaseCalibration(): Calibration {
  return {
    active: true,
    pointA: { x: 100, y: 200 },
    pointB: { x: 340, y: 200 },
    realLength: 1.0,
    unit: 'm',
    scale: 240,
    visible: true,
    locked: false,
  };
}

function makeBaseAxes(): CoordinateAxes {
  return {
    origin: { x: 100, y: 400 },
    angle: 0,
    visible: true,
    gridVisible: false,
    locked: false,
  };
}

function makeClip(overrides: Partial<ClipSettings>): ClipSettings {
  const fps = overrides.fps ?? 60;
  const totalFrames = overrides.totalFrames ?? 120;
  return {
    startFrame: overrides.startFrame ?? 5,
    endFrame: overrides.endFrame ?? 45,
    stepSize: overrides.stepSize ?? 1,
    fps,
    startTime: 0,
    frameDt: 1 / fps,
    dt: 1 / fps,
    totalFrames,
    playbackFps: 30,
    ...overrides,
  };
}

describe('Schema v2 Bulletproof Project Serializer, ZIP Bundle & v1 Migration', () => {
  it('deepSanitizeForJson strips circular refs, runtime frame loaders, blob: URLs, converts Float64Array to number[] and NaN/Infinity to null', () => {
    const circular: Record<string, unknown> = {
      name: 'Stereo Test',
      badNan: Number.NaN,
      badInf: Number.POSITIVE_INFINITY,
      badNegInf: Number.NEGATIVE_INFINITY,
      expiredBlobUrl: 'blob:http://localhost:3000/abc-123',
      validHttpUrl: 'https://example.com/clip.mp4',
      matrix: new Float64Array([1.5, 2.5, Number.NaN, 4.0]),
      runtimeLoader: {
        getFrame: () => null,
        dispose: () => {},
        metadata: { width: 1280, height: 720 },
      },
      aviLoader: { anything: 123 },
      fnProp: () => 'strip me',
    };
    circular.self = circular;

    const sanitized = deepSanitizeForJson(circular) as Record<string, unknown>;
    expect(() => JSON.stringify(sanitized)).not.toThrow();

    expect(sanitized.name).toBe('Stereo Test');
    expect(sanitized.badNan).toBeNull();
    expect(sanitized.badInf).toBeNull();
    expect(sanitized.badNegInf).toBeNull();
    expect(sanitized.expiredBlobUrl).toBeUndefined();
    expect(sanitized.validHttpUrl).toBe('https://example.com/clip.mp4');
    expect(sanitized.matrix).toEqual([1.5, 2.5, null, 4.0]);
    expect(sanitized.runtimeLoader).toBeUndefined();
    expect(sanitized.aviLoader).toBeUndefined();
    expect(sanitized.fnProp).toBeUndefined();
    expect(sanitized.self).toBeUndefined();
  });

  it('Schema v2 round-trips separated stepsCam1/stepsCam2, cam1Metric/cam2Metric, clipCam2, syncMode, and layoutSplitRatios', () => {
    const cam1Clip = makeClip({ startFrame: 5, endFrame: 19, fps: 60, totalFrames: 100 });
    const cam2Clip = makeClip({ startFrame: 71, endFrame: 88, fps: 30, totalFrames: 140 });
    const tri: TriangulationConfig = {
      method: 'orthogonal-front-side',
      pixelsPerMeterCam1: 600,
      pixelsPerMeterCam2: 150,
      originCam1: { x: 200, y: 500 },
      originCam2: { x: 140, y: 360 },
      baselineMeters: 1.8,
      convergenceAngleDeg: 90,
      fpsCam1: 60,
      fpsCam2: 30,
      temporalInterpolation: 'pchip',
      sharedAxisFusionMode: 'precision-weighted',
      calibrated: true,
      meanResidualMeters: 0,
      clipCam2: cam2Clip,
      cam1Metric: {
        originPx: { x: 200, y: 500 },
        axisAngleRad: 0.05,
        stickP1: { x: 100, y: 200 },
        stickP2: { x: 700, y: 200 },
        stickLengthM: 1.0,
        pxPerMeter: 600,
        visible: true,
        locked: true,
        unit: 'm',
      },
      cam2Metric: {
        originPx: { x: 140, y: 360 },
        axisAngleRad: -0.08,
        stickP1: { x: 100, y: 200 },
        stickP2: { x: 250, y: 200 },
        stickLengthM: 1.0,
        pxPerMeter: 150,
        visible: true,
        locked: true,
        unit: 'm',
      },
      syncConfig: {
        anchorFrameCam1: 5,
        anchorFrameCam2: 71,
        fpsCam1: 60,
        fpsCam2: 30,
        toleranceSec: 0.005,
        playbackMaster: 'both',
        syncMode: 'span-lock',
        useLocalCadenceRecovery: true,
      },
    };

    const track: Track = {
      id: 'track-1',
      name: 'Store CG',
      color: '#2563EB',
      mass: 4.5,
      footprint: 'diamond',
      visible: true,
      showVectors: true,
      showTrails: true,
      showLabels: true,
      steps: [
        {
          frame: 5,
          time: 0,
          eventTimeSec: 0,
          sourceCam1Frame: 5,
          sourceCam2Frame: 71,
          px: 260,
          py: 440,
          cam1Px: 260,
          cam1Py: 440,
          cam2Px: 155,
          cam2Py: 345,
          x: 0.1,
          y: 0.1,
          z: 0.1,
        },
      ],
      stepsCam1: [
        { frame: 5, px: 260, py: 440, eventTimeSec: 0 },
        { frame: 19, px: 380, py: 320, eventTimeSec: 14 / 60 },
      ],
      stepsCam2: [
        { frame: 71, px: 155, py: 345, eventTimeSec: 0 },
        { frame: 88, px: 190, py: 295, eventTimeSec: 17 / 30 },
      ],
    };

    const snapshot = serializeProject({
      analysisMode: '3D',
      experimentTitle: 'Dual Stereo Drop Test',
      currentExpId: 'custom-stereo-1',
      activeTrackId: 'track-1',
      currentFrame: 5,
      isSynthetic: false,
      videoUrl: 'blob:http://localhost:3000/cam1-ephemeral',
      videoUrlCam2: 'blob:http://localhost:3000/cam2-ephemeral',
      videoNameCam1: 'close_cam1.mp4',
      videoNameCam2: 'far_cam2.mp4',
      triangulation: tri,
      calibration: makeBaseCalibration(),
      axes: makeBaseAxes(),
      clip: cam1Clip,
      tracks: [track],
      layoutSplitRatios: {
        leftPaneWidthPct: 58,
        topRightHeightPct: 62,
        leftTopHeightPct: 48,
      },
    });

    expect(snapshot.format).toBe(PROJECT_FORMAT_ID);
    expect(snapshot.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);

    const validated = serializeAndValidateTrk(snapshot);
    expect(validated.valid).toBe(true);
    if (!validated.valid) throw new Error('Expected valid serialization');
    expect(validated.trkString).not.toContain('blob:');

    const parsed = validateAndParseProject(validated.trkString);
    expect(parsed.valid).toBe(true);
    const restored = parsed.data!;
    expect(restored.format).toBe(PROJECT_FORMAT_ID);
    expect(restored.schemaVersion).toBe(2);
    expect(restored.triangulation?.clipCam2?.startFrame).toBe(71);
    expect(restored.triangulation?.clipCam2?.endFrame).toBe(88);
    expect(restored.triangulation?.syncConfig?.syncMode).toBe('span-lock');
    expect(restored.triangulation?.syncConfig?.useLocalCadenceRecovery).toBe(true);
    expect(restored.triangulation?.cam1Metric?.pxPerMeter).toBe(600);
    expect(restored.triangulation?.cam2Metric?.pxPerMeter).toBe(150);
    expect(restored.tracks[0].stepsCam1?.length).toBe(2);
    expect(restored.tracks[0].stepsCam2?.length).toBe(2);
    expect(restored.layoutSplitRatios?.leftPaneWidthPct).toBe(58);
    expect(restored.layoutSplitRatios?.topRightHeightPct).toBe(62);
    expect(restored.layoutSplitRatios?.leftTopHeightPct).toBe(48);
  });

  it('losslessly migrates legacy v1 stereo tracks into separated stepsCam1 & stepsCam2 and schemaVersion 2', () => {
    const legacyTrack: Track = {
      id: 'trk-legacy',
      name: 'Legacy Stereo',
      color: '#EF4444',
      mass: 1.0,
      footprint: 'diamond',
      visible: true,
      showVectors: true,
      showTrails: true,
      showLabels: true,
      steps: [
        {
          frame: 5,
          time: 0,
          px: 200,
          py: 300,
          cam1Px: 200,
          cam1Py: 300,
          cam2Px: 140,
          cam2Py: 260,
          cam2Frame: 71,
          x: 0.2,
          y: 0.3,
          z: 0.1,
        },
        {
          frame: 6,
          time: 1 / 30,
          px: 210,
          py: 290,
          cam1Px: 210,
          cam1Py: 290,
          cam2Px: 145,
          cam2Py: 255,
          cam2Frame: 72,
          x: 0.25,
          y: 0.35,
          z: 0.12,
        },
      ],
    };

    const migrated = migrateTrackToSeparatedStereoStreams(legacyTrack, true);
    expect(migrated.stepsCam1?.map((s) => s.frame)).toEqual([5, 6]);
    expect(migrated.stepsCam2?.map((s) => s.frame)).toEqual([71, 72]);

    const baseClip = makeClip({ startFrame: 5, endFrame: 20, fps: 30 });
    const baseCal = makeBaseCalibration();
    const legacyProject = {
      version: '1.0',
      timestamp: new Date().toISOString(),
      analysisMode: '3D' as const,
      experimentTitle: 'Legacy Project',
      currentExpId: 'legacy-1',
      activeTrackId: 'trk-legacy',
      currentFrame: 5,
      isSynthetic: false,
      calibration: baseCal,
      axes: makeBaseAxes(),
      clip: baseClip,
      camera1: {
        clip: baseClip,
        calibration: baseCal,
        origin: { x: 100, y: 400 },
      },
      triangulation: {
        method: 'orthogonal-front-side' as const,
        pixelsPerMeterCam1: 300,
        pixelsPerMeterCam2: 200,
        originCam1: { x: 100, y: 400 },
        originCam2: { x: 100, y: 380 },
        baselineMeters: 1.0,
        convergenceAngleDeg: 90,
        calibrated: true,
        meanResidualMeters: 0,
      },
      tracks: [legacyTrack],
    };

    const upgraded = upgradeProjectDataToSchemaV2(legacyProject);
    expect(upgraded.format).toBe(PROJECT_FORMAT_ID);
    expect(upgraded.schemaVersion).toBe(2);
    expect(upgraded.cam1Metric?.pxPerMeter).toBe(300);
    expect(upgraded.cam2Metric?.pxPerMeter).toBe(200);
    expect(upgraded.tracks[0].stepsCam1?.length).toBe(2);
    expect(upgraded.tracks[0].stepsCam2?.length).toBe(2);
  });

  it('findBestProjectEntryInZip selects nested subdir/project.trk over root calibration.json and ignores __MACOSX', async () => {
    const zip = new JSZip();
    zip.file('calibration.json', JSON.stringify({ lensK1: -0.02, focalLengthMm: 25 }));
    zip.file('__MACOSX/._project.trk', 'junk');
    const validTrk = serializeProject({
      analysisMode: '2D',
      experimentTitle: 'Nested Archive Project',
      currentExpId: 'nested-1',
      activeTrackId: 't1',
      currentFrame: 0,
      isSynthetic: true,
      calibration: makeBaseCalibration(),
      axes: makeBaseAxes(),
      clip: makeClip({ startFrame: 0, endFrame: 30, fps: 30 }),
      tracks: [
        {
          id: 't1',
          name: 'Mass A',
          color: '#2563EB',
          mass: 1,
          footprint: 'diamond',
          visible: true,
          showVectors: true,
          showTrails: true,
          showLabels: true,
          steps: [],
        },
      ],
    });
    zip.file('test_run_01/project.trk', JSON.stringify(validTrk));
    // Verify STORE compression option works cleanly for video blobs in ZIP bundles
    zip.file('test_run_01/cam1_video.mp4', new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), {
      compression: 'STORE',
    });

    const buf = await zip.generateAsync({ type: 'uint8array' });
    const reloaded = await JSZip.loadAsync(buf);
    const best = await findBestProjectEntryInZip(reloaded);
    expect(best).not.toBeNull();
    expect(best!.path).toBe('test_run_01/project.trk');

    // End-to-end ingestWorkstationFile on the zipped archive resolves the nested .trk and video
    const zipFile = new File([buf.slice().buffer], 'export_bundle.zip', { type: 'application/zip' });
    const routed = await ingestWorkstationFile(zipFile);
    expect(routed.kind).toBe('project');
    expect(routed.valid).toBe(true);
    expect(routed.data?.experimentTitle).toBe('Nested Archive Project');
  });

  it('Revision #4: checkZipBundleRamBudget flags total video bytes > 400 MB and allows <= 400 MB', () => {
    const makeSizedFile = (bytes: number, name: string): File => {
      const f = new File(['x'], name, { type: 'video/mp4' });
      Object.defineProperty(f, 'size', { value: bytes });
      return f;
    };

    const under = checkZipBundleRamBudget(
      makeSizedFile(180 * 1024 * 1024, 'cam1.mp4'),
      makeSizedFile(180 * 1024 * 1024, 'cam2.mp4')
    );
    expect(under.exceedsRamGuard).toBe(false);
    expect(under.totalVideoBytes).toBe(360 * 1024 * 1024);

    const over = checkZipBundleRamBudget(
      makeSizedFile(250 * 1024 * 1024, 'cam1.mp4'),
      makeSizedFile(200 * 1024 * 1024, 'cam2.mp4')
    );
    expect(over.exceedsRamGuard).toBe(true);
    expect(over.totalVideoBytes).toBeGreaterThan(MAX_TOTAL_ZIP_VIDEO_BYTES);
  });
});
