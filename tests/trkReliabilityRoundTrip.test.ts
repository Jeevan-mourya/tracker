import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  PROJECT_FORMAT_ID,
  PROJECT_SCHEMA_VERSION,
  encodeLosslessValue,
  decodeLosslessValue,
  migrateProjectFile,
  validateProjectSchemaStrict,
} from '../src/utils/projectSerializer';
import {
  serializeProject,
  serializeProjectToTrk,
  serializeAndValidateTrk,
  validateAndParseProject,
  exportProjectToOspXml,
  ingestWorkstationFile,
} from '../src/utils/projectPersistence';
import { DEFAULT_GRAPH_CONFIG } from '../src/utils/sixChannelGraphing';
import { APP_VERSION } from '../src/config/appReleaseMeta';
import type {
  Calibration,
  ClipSettings,
  CoordinateAxes,
  ReferenceSensorCsvDataset,
  Track,
  TriangulationConfig,
} from '../src/types';

const ROOT_DIR = path.resolve(__dirname, '..');

function makeFullPopulatedOptions() {
  const clip1: ClipSettings = {
    startFrame: 10,
    endFrame: 210,
    stepSize: 1,
    fps: 1000,
    startTime: 0,
    frameDt: 0.001,
    dt: 0.001,
    totalFrames: 250,
    userTrimmed: true,
  };
  const clip2: ClipSettings = {
    startFrame: 20,
    endFrame: 120,
    stepSize: 1,
    fps: 500,
    startTime: 0,
    frameDt: 0.002,
    dt: 0.002,
    totalFrames: 150,
    userTrimmed: true,
  };
  const cal: Calibration = {
    active: true,
    pointA: { x: 100, y: 200 },
    pointB: { x: 500, y: 200 },
    realLength: 1.0,
    unit: 'm',
    scale: 400,
    visible: true,
    locked: true,
  };
  const axes: CoordinateAxes = {
    origin: { x: 100, y: 400 },
    angle: 1.25,
    visible: true,
    locked: true,
    gridVisible: true,
  };
  const tri: TriangulationConfig = {
    method: 'dlt-2cam',
    pixelsPerMeterCam1: 400,
    pixelsPerMeterCam2: 380,
    originCam1: { x: 100, y: 400 },
    originCam2: { x: 120, y: 390 },
    baselineMeters: 2.5,
    convergenceAngleDeg: 72.5,
    fpsCam1: 1000,
    fpsCam2: 500,
    calibrated: true,
    meanResidualMeters: 0.00042,
    dltCam1: [1200.123456789012, 0, 640, 0, 0, 1200.987654321098, 360, 0, 0, 0, 1, 0],
    dltCam2: [1180.555555555555, 0, 642, -2950, 0, 1180.444444444444, 358, 0, 0, 0, 1, 0],
    clipCam2: clip2,
    syncConfig: {
      anchorFrameCam1: 10,
      anchorFrameCam2: 20,
      fpsCam1: 1000,
      fpsCam2: 500,
      toleranceSec: 0.002,
      playbackMaster: 'both',
      syncMode: 'exact-fps',
    },
  };
  const sensorCsv: ReferenceSensorCsvDataset = {
    name: 'Onboard_IMU_Accel.csv',
    headers: ['time_s', 'vel_mps', 'acc_mps2'],
    rows: [
      { time_s: 0.0, vel_mps: 0.0, acc_mps2: -9.80665 },
      { time_s: 0.001, vel_mps: -0.00980665, acc_mps2: -9.80665 },
      { time_s: 0.002, vel_mps: -0.0196133, acc_mps2: -9.80665 },
    ],
    columnMap: {
      timeCol: 'time_s',
      valueCol: 'vel_mps',
      targetChannel: 'vy',
      scaleFactor: 1.0,
    },
    timeOffsetSec: -0.0005,
    active: true,
  };
  const track: Track = {
    id: 'trk-store-cg',
    name: 'Store CG Fiducial',
    color: '#2563EB',
    mass: 12.5,
    footprint: 'diamond',
    visible: true,
    showVectors: true,
    showTrails: true,
    showLabels: true,
    steps: [
      {
        frame: 10,
        time: 0.0,
        eventTimeSec: 0.0,
        px: 200.125,
        py: 300.875,
        x: 0.2503125,
        y: 0.2478125,
        z: 4.123456789012,
        tracking: {
          source: 'auto',
          confidence: 0.9876,
          zncc: 0.9912,
          psr: 24.5,
          saddleScore: 0.96,
          angleDeg: 14.25,
          radiusPx: 18.4,
          status: 'ok',
          subpixelMethod: 'quadrant-saddle',
        },
      },
      {
        frame: 11,
        time: 0.001,
        eventTimeSec: 0.001,
        px: 201.0,
        py: 302.0,
        x: Number.NaN,
        y: Number.NaN,
        z: Number.NaN,
        rejected: true,
        valid: false,
        tracking: {
          source: 'auto',
          confidence: 0.12,
          zncc: 0.21,
          psr: 2.1,
          saddleScore: 0.05,
          angleDeg: 0,
          radiusPx: 18.4,
          status: 'occluded',
          subpixelMethod: 'quadrant-saddle',
          warning: 'Target occluded by pylon fairing',
        },
      },
      {
        frame: 12,
        time: 0.002,
        eventTimeSec: 0.002,
        px: 202.375,
        py: 305.625,
        x: 0.2559375,
        y: 0.2359375,
        z: 4.128901234567,
        tracking: {
          source: 'auto',
          confidence: 0.974,
          zncc: 0.981,
          psr: 21.8,
          saddleScore: 0.94,
          angleDeg: 14.5,
          radiusPx: 18.4,
          status: 'ok',
          subpixelMethod: 'quadrant-saddle',
        },
      },
    ],
    stepsCam1: [
      { frame: 10, px: 200.125, py: 300.875, eventTimeSec: 0.0, confidence: 0.9876, valid: true },
      { frame: 12, px: 202.375, py: 305.625, eventTimeSec: 0.002, confidence: 0.974, valid: true },
    ],
    stepsCam2: [
      { frame: 20, px: 310.5, py: 295.25, eventTimeSec: 0.0, confidence: 0.96, valid: true },
      { frame: 21, px: 312.75, py: 299.5, eventTimeSec: 0.002, confidence: 0.95, valid: true },
    ],
  };

  return {
    analysisMode: '3D' as const,
    experimentTitle: 'Drop_Test_Rigorous_RoundTrip',
    currentExpId: 'drop-test-custom-01',
    activeTrackId: 'trk-store-cg',
    currentFrame: 12,
    currentFrameCam2: 21,
    isSynthetic: false,
    videoUrl: 'blob:http://localhost:3000/ephemeral-cam1-id',
    videoUrlCam2: 'blob:http://localhost:3000/ephemeral-cam2-id',
    videoNameCam1: 'phantom_cam1_1000fps.cine',
    videoNameCam2: 'phantom_cam2_500fps.cine',
    mediaRefCam1: {
      fileName: 'phantom_cam1_1000fps.cine',
      expectedFileSize: 84_200_192,
      durationSec: 0.25,
      frameCount: 250,
      width: 1280,
      height: 720,
      sensorFps: 1000,
      sha256Partial: 'a1b2c3d4e5f60718',
      relativePath: './footage/phantom_cam1_1000fps.cine',
      absolutePath: 'blob:http://localhost:3000/must-be-stripped',
    },
    mediaRefCam2: {
      fileName: 'phantom_cam2_500fps.cine',
      expectedFileSize: 42_100_096,
      durationSec: 0.3,
      frameCount: 150,
      width: 1280,
      height: 720,
      sensorFps: 500,
    },
    referenceSensorCsv: sensorCsv,
    triangulation: tri,
    calibration: cal,
    axes,
    clip: clip1,
    tracks: [track],
    graphConfig: {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      releaseMode: 'rest_clamped' as const,
      plotStyleMode: 'sensor' as const,
      filterConfig: {
        type: 'butterworth_zero_phase' as const,
        windowSize: 7,
        cutoffHz: 60,
        cfcClass: 'CFC60' as const,
      },
    },
    extensions: {
      homographyMatrix: new Float64Array([1.0, 1e-9, -4.5e-12, 0.0, 1.0, 3.141592653589793]),
      LUT32: new Float32Array([0.25, Number.NaN, Number.POSITIVE_INFINITY]),
      markerLookup: new Map<string, number>([
        ['M1', 101],
        ['M2', 202],
      ]),
      activeFlags: new Set<string>(['stereo-lock', 'subpixel-saddle']),
      capturedAt: new Date('2026-11-26T04:00:00.000Z'),
      counterBig: BigInt('9007199254740995123'),
      gapSentinel: Number.NaN,
      posInf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      ephemeralBlobRef: 'blob:http://localhost:3000/should-disappear',
    },
  };
}

describe('.TRK Save/Load Reliability, Lossless Codec, Migration, Checksum, OSP XML & Electron Atomic IPC', () => {
  it('1. Full Populated Project Round-Trip: preserves stereo DLT, sub-pixel diagnostics, NaN gaps, originTare/rest_clamped/SAE filter, sensor CSV, mediaRef, and lossless TypedArray/Map/Set/Date/BigInt within 1e-12', () => {
    const opts = makeFullPopulatedOptions();
    const validated = serializeAndValidateTrk(opts);
    expect(validated.valid).toBe(true);
    if (!validated.valid) throw new Error(validated.error);

    // Must never persist ephemeral blob: URLs anywhere in serialized file
    expect(validated.trkString).not.toContain('blob:');
    expect(validated.checksumSha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify raw JSON has versioned envelope + checksum + RFC-8259 null for occluded step x
    const rawJson = JSON.parse(validated.trkString) as Record<string, unknown>;
    expect(rawJson.format).toBe(PROJECT_FORMAT_ID);
    expect(rawJson.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(rawJson.appVersion).toBe(APP_VERSION);
    expect(typeof rawJson.savedAtIST).toBe('string');
    expect(rawJson.payloadChecksumSha256).toBe(validated.checksumSha256);

    const parsed = validateAndParseProject(validated.trkString);
    expect(parsed.valid).toBe(true);
    expect(parsed.checksumStatus).toBe('verified');
    expect(parsed.detectedFormat).toBe('native-json-trk');
    expect(parsed.mediaNeedsRelink).toBe(true);

    const restored = parsed.data!;
    expect(restored.isSynthetic).toBe(false);
    expect(restored.mediaRefCam1?.fileName).toBe('phantom_cam1_1000fps.cine');
    expect(restored.mediaRefCam1?.expectedFileSize).toBe(84_200_192);
    expect(restored.mediaRefCam1?.absolutePath).toBeUndefined();
    expect(restored.mediaRefCam2?.fileName).toBe('phantom_cam2_500fps.cine');

    // Deep numeric equality within 1e-12 on DLT matrices and 3D positions
    expect(restored.triangulation?.dltCam1?.[0]).toBeCloseTo(1200.123456789012, 12);
    expect(restored.triangulation?.dltCam1?.[5]).toBeCloseTo(1200.987654321098, 12);
    expect(restored.tracks[0].steps[0].z).toBeCloseTo(4.123456789012, 12);
    expect(restored.tracks[0].steps[2].z).toBeCloseTo(4.128901234567, 12);

    // Exact NaN gap restoration on rejected/occluded step
    const occludedStep = restored.tracks[0].steps[1];
    expect(occludedStep.rejected).toBe(true);
    expect(occludedStep.valid).toBe(false);
    expect(Number.isNaN(occludedStep.x)).toBe(true);
    expect(Number.isNaN(occludedStep.y)).toBe(true);
    expect(Number.isNaN(occludedStep.z!)).toBe(true);
    expect(occludedStep.tracking?.status).toBe('occluded');
    expect(occludedStep.tracking?.warning).toContain('pylon fairing');

    // Origin tare, releaseMode, SAE filter, and Reference Sensor CSV overlay preserved
    expect(restored.graphConfig?.relativeToOrigin).toBe(true);
    expect(restored.graphConfig?.releaseMode).toBe('rest_clamped');
    expect(restored.graphConfig?.filterConfig?.cfcClass).toBe('CFC60');
    expect(restored.referenceSensorCsv?.name).toBe('Onboard_IMU_Accel.csv');
    expect(restored.referenceSensorCsv?.rows).toHaveLength(3);
    expect(restored.referenceSensorCsv?.timeOffsetSec).toBeCloseTo(-0.0005, 12);

    // Lossless extensions restored with exact runtime types
    const ext = restored.extensions!;
    expect(ext.homographyMatrix).toBeInstanceOf(Float64Array);
    expect((ext.homographyMatrix as Float64Array)[5]).toBeCloseTo(Math.PI, 12);
    expect(ext.LUT32).toBeInstanceOf(Float32Array);
    expect(Number.isNaN((ext.LUT32 as Float32Array)[1])).toBe(true);
    expect((ext.LUT32 as Float32Array)[2]).toBe(Number.POSITIVE_INFINITY);
    expect(ext.markerLookup).toBeInstanceOf(Map);
    expect((ext.markerLookup as Map<string, number>).get('M2')).toBe(202);
    expect(ext.activeFlags).toBeInstanceOf(Set);
    expect((ext.activeFlags as Set<string>).has('subpixel-saddle')).toBe(true);
    expect(ext.capturedAt).toBeInstanceOf(Date);
    expect((ext.capturedAt as Date).toISOString()).toBe('2026-11-26T04:00:00.000Z');
    expect(ext.counterBig).toBe(BigInt('9007199254740995123'));
    expect(Number.isNaN(ext.gapSentinel as number)).toBe(true);
    expect(ext.posInf).toBe(Number.POSITIVE_INFINITY);
    expect(ext.negInf).toBe(Number.NEGATIVE_INFINITY);
    expect(ext.ephemeralBlobRef).toBeUndefined();
  });

  it('2. Legacy v0 & v1 Migration: upgrades minimal v0 points[] and v1 alias/releaseFromRestAtT0 fixtures cleanly to Schema v2', () => {
    const legacyV0 = {
      experimentTitle: 'Old_V0_Drop',
      clip: { startFrame: 0, endFrame: 20, stepSize: 1, fps: 60, totalFrames: 21 },
      points: [
        { frame: 0, time: 0, px: 100, py: 200, x: 0, y: 0 },
        { frame: 1, time: 1 / 60, px: 110, py: 210, x: 0.1, y: -0.05 },
      ],
    };
    const migratedV0 = migrateProjectFile(legacyV0);
    expect(migratedV0.migratedFromVersion).toBe(0);
    expect(migratedV0.migrationNotes.length).toBeGreaterThan(0);

    const parsedV0 = validateAndParseProject(JSON.stringify(legacyV0));
    expect(parsedV0.valid).toBe(true);
    expect(parsedV0.checksumStatus).toBe('absent');
    expect(parsedV0.data?.schemaVersion).toBe(2);
    expect(parsedV0.data?.tracks).toHaveLength(1);
    expect(parsedV0.data?.tracks[0].steps).toHaveLength(2);
    expect(parsedV0.data?.axes.origin).toEqual({ x: 320, y: 240 });

    const legacyV1 = {
      format: 'tracker-video-analysis-project',
      schemaVersion: 1,
      version: '1.0.0',
      experimentTitle: 'Legacy_V1_Drop',
      graphConfig: {
        releaseFromRestAtT0: true,
      },
      clip: { startFrame: 0, endFrame: 30, stepSize: 1, fps: 100, totalFrames: 31 },
      tracks: [
        {
          id: 't1',
          name: 'Mass A',
          color: '#2563EB',
          mass: 1.0,
          steps: [{ frame: 0, time: 0, px: 200, py: 200, x: 0, y: 0 }],
        },
      ],
    };
    const parsedV1 = validateAndParseProject(JSON.stringify(legacyV1));
    expect(parsedV1.valid).toBe(true);
    expect(parsedV1.data?.format).toBe(PROJECT_FORMAT_ID);
    expect(parsedV1.data?.schemaVersion).toBe(2);
    expect(parsedV1.data?.graphConfig?.releaseMode).toBe('rest_clamped');
  });

  it('3. Corrupted, Truncated, Wrong-Format, Invalid-Field & Tampered-Checksum Fixtures return exact diagnostics & force-recover support', () => {
    // 3a. Corrupted JSON syntax (line/col diagnostic)
    const badJson = '{\n  "format": "TRACKER_6DOF_PROJECT",\n  "tracks": [BROKEN]\n}';
    const resBadJson = validateAndParseProject(badJson);
    expect(resBadJson.valid).toBe(false);
    expect(resBadJson.stage).toBe('JSON/ZIP Parse');
    expect(resBadJson.error).toContain('JSON syntax error');
    expect(resBadJson.diagnosticReport).toContain('Stage:           JSON/ZIP Parse');

    // 3b. Truncated JSON
    const validTrk = serializeProjectToTrk(makeFullPopulatedOptions());
    const truncated = validTrk.slice(0, Math.floor(validTrk.length / 2));
    const resTrunc = validateAndParseProject(truncated);
    expect(resTrunc.valid).toBe(false);
    expect(resTrunc.stage).toBe('JSON/ZIP Parse');

    // 3c. Wrong format header & unsupported future schemaVersion
    const wrongFormat = JSON.stringify({
      format: 'UNKNOWN_APP_FORMAT_V9',
      schemaVersion: 99,
      tracks: [],
    });
    const resWrong = validateAndParseProject(wrongFormat);
    expect(resWrong.valid).toBe(false);
    expect(resWrong.stage).toBe('Schema Validation');
    expect(resWrong.validationIssues?.some((i) => i.path === 'format')).toBe(true);
    expect(resWrong.validationIssues?.some((i) => i.path === 'schemaVersion')).toBe(true);

    // 3d. Invalid field path inside track steps & clip.fps
    const badFieldObj = {
      format: PROJECT_FORMAT_ID,
      schemaVersion: 2,
      clip: { startFrame: 0, endFrame: 10, fps: -25, stepSize: 1, totalFrames: 11 },
      tracks: [
        {
          id: 't1',
          name: 'Mass A',
          steps: [
            { frame: 0, time: 0, px: 10, py: 20, x: 0, y: 0 },
            { frame: 'not-a-number', time: 0.1, px: 11, py: 21, x: 0.1, y: 0.1 },
          ],
        },
      ],
    };
    const strictIssues = validateProjectSchemaStrict(badFieldObj);
    expect(strictIssues.valid).toBe(false);
    expect(strictIssues.issues.some((i) => i.path === 'clip.fps')).toBe(true);
    expect(strictIssues.issues.some((i) => i.path === 'tracks[0].steps[1].frame')).toBe(true);

    // 3e. Tampered SHA-256 payload checksum: rejected by default with recoverableData, recoverable on opt-in
    const rawObj = JSON.parse(validTrk) as Record<string, unknown>;
    rawObj.experimentTitle = 'EXTERNALLY_MODIFIED_TITLE';
    const tamperedStr = JSON.stringify(rawObj, null, 2);

    const resTampered = validateAndParseProject(tamperedStr);
    expect(resTampered.valid).toBe(false);
    expect(resTampered.stage).toBe('Checksum Verification');
    expect(resTampered.checksumStatus).toBe('mismatch');
    expect(resTampered.expectedChecksumSha256).not.toBe(resTampered.actualChecksumSha256);
    expect(resTampered.recoverableData?.experimentTitle).toBe('EXTERNALLY_MODIFIED_TITLE');
    expect(resTampered.diagnosticReport).toContain('Expected SHA256:');

    const resRecovered = validateAndParseProject(tamperedStr, { allowChecksumMismatch: true });
    expect(resRecovered.valid).toBe(true);
    expect(resRecovered.checksumStatus).toBe('mismatch');
    expect(resRecovered.data?.experimentTitle).toBe('EXTERNALLY_MODIFIED_TITLE');
    expect(resRecovered.warnings?.some((w) => /force-recover/i.test(w))).toBe(true);
  });

  it('4. Leading Whitespace (>16 bytes) & Missing Media Relink: routes cleanly to json-trk with mediaNeedsRelink=true and preserves isSynthetic=false', async () => {
    const trkString = serializeProjectToTrk(makeFullPopulatedOptions());
    const padded = '\uFEFF' + '   \n\t   '.repeat(12) + trkString; // > 80 bytes before '{'
    const file = new File([padded], 'padded_project.trk', { type: 'application/octet-stream' });

    const routed = await ingestWorkstationFile(file);
    expect(routed.kind).toBe('project');
    expect(routed.route).toBe('json-trk');
    expect(routed.valid).toBe(true);
    expect(routed.mediaNeedsRelink).toBe(true);
    expect(routed.data?.isSynthetic).toBe(false);
    expect(routed.data?.tracks[0].steps).toHaveLength(3);
  });

  it('5. OSP Tracker XML Interop: escapes/unescapes XML entities, supports decimal commas, and rejects non-OSP or truncated XML', async () => {
    const project = serializeProject({
      analysisMode: '2D',
      experimentTitle: 'Drop & Release <Test "A" \'1\'>',
      isSynthetic: false,
      videoNameCam1: 'missile & pylon <cam1>.mp4',
      clip: { startFrame: 0, endFrame: 20, stepSize: 1, fps: 50, startTime: 0, totalFrames: 21 },
      calibration: {
        active: true,
        pointA: { x: 100, y: 100 },
        pointB: { x: 300, y: 100 },
        realLength: 1.0,
        unit: 'm',
        scale: 200,
        visible: true,
        locked: false,
      },
      axes: { origin: { x: 100, y: 300 }, angle: 0, visible: true, locked: false, gridVisible: false },
      tracks: [
        {
          id: 'trk-1',
          name: 'Fin & Nose <A> "1" \'tip\'',
          color: '#2563EB',
          mass: 1.25,
          footprint: 'circle',
          visible: true,
          showVectors: true,
          showTrails: true,
          showLabels: true,
          steps: [
            { frame: 0, time: 0, px: 120.5, py: 280.25, x: 0.1025, y: 0.09875 },
            { frame: 1, time: 0.02, px: 130.5, py: 270.25, x: 0.1525, y: 0.14875 },
          ],
        },
      ],
    });

    const xml = exportProjectToOspXml(project);
    expect(xml).toContain('&amp;');
    expect(xml).toContain('&lt;');
    expect(xml).toContain('&gt;');
    expect(xml).toContain('&quot;');
    expect(xml).toContain('&apos;');

    const xmlFile = new File([xml], 'interop_export.trk', { type: 'application/xml' });
    const reimported = await ingestWorkstationFile(xmlFile);
    expect(reimported.route).toBe('osp-xml-trk');
    expect(reimported.valid).toBe(true);
    expect(reimported.detectedFormat).toBe('osp-xml-trk');
    expect(reimported.data?.experimentTitle).toBe('Drop & Release <Test "A" \'1\'>');
    expect(reimported.data?.tracks[0].name).toBe('Fin & Nose <A> "1" \'tip\'');
    expect(reimported.data?.tracks[0].mass).toBeCloseTo(1.25, 12);
    expect(reimported.data?.tracks[0].steps).toHaveLength(2);
    expect(reimported.data?.tracks[0].steps[0].px).toBeCloseTo(120.5, 12);

    // European locale decimal commas
    const euroXml = `<?xml version="1.0" encoding="UTF-8"?>
<object class="org.opensourcephysics.cabrillo.tracker.TrackerPanel">
  <property name="videoclip" type="object">
    <object class="org.opensourcephysics.media.core.VideoClip">
      <property name="startframe" type="int">0</property>
      <property name="stepsize" type="int">1</property>
      <property name="framecount" type="int">10</property>
      <property name="dt" type="double">0,02</property>
    </object>
  </property>
  <property name="tracks" type="collection" class="java.util.ArrayList">
    <property name="item" type="object">
      <object class="org.opensourcephysics.cabrillo.tracker.PointMass">
        <property name="name" type="string">Masse_A</property>
        <property name="mass" type="double">2,5</property>
        <property name="steps" type="array" class="[Lorg.opensourcephysics.cabrillo.tracker.Step;">
          <property name="[0]" type="object">
            <object class="org.opensourcephysics.cabrillo.tracker.PositionStep">
              <property name="x" type="double">125,75</property>
              <property name="y" type="double">240,25</property>
            </object>
          </property>
        </property>
      </object>
    </property>
  </property>
</object>`;
    const euroRes = validateAndParseProject(euroXml);
    expect(euroRes.valid).toBe(true);
    expect(euroRes.data?.clip.fps).toBe(50);
    expect(euroRes.data?.tracks[0].mass).toBeCloseTo(2.5, 12);
    expect(euroRes.data?.tracks[0].steps[0].px).toBeCloseTo(125.75, 12);
    expect(euroRes.data?.tracks[0].steps[0].py).toBeCloseTo(240.25, 12);

    // Reject arbitrary non-OSP XML (must NOT silently produce empty Mass A project)
    const svgRes = validateAndParseProject('<?xml version="1.0"?><svg><rect width="10" height="10"/></svg>');
    expect(svgRes.valid).toBe(false);
    expect(svgRes.stage).toBe('Schema Validation');

    // Reject truncated OSP XML with unbalanced <object> tags
    const truncXmlRes = validateAndParseProject(xml.slice(0, Math.floor(xml.length / 2)));
    expect(truncXmlRes.valid).toBe(false);
    expect(truncXmlRes.stage).toBe('JSON/ZIP Parse');
  });

  it('6. Lossless Codec & Electron Atomic Save/Open IPC Contract Verification', () => {
    // Verify circular reference safety inside encodeLosslessValue
    const cyclic: Record<string, unknown> = {
      vec: new Float64Array([1.25, -2.5]),
      map: new Map([['a', Number.NaN]]),
    };
    cyclic.self = cyclic;
    const encoded = encodeLosslessValue(cyclic);
    expect(() => JSON.stringify(encoded)).not.toThrow();
    const decoded = decodeLosslessValue<Record<string, unknown>>(JSON.parse(JSON.stringify(encoded)));
    expect(decoded.vec).toBeInstanceOf(Float64Array);
    expect(decoded.map).toBeInstanceOf(Map);
    expect(Number.isNaN((decoded.map as Map<string, number>).get('a')!)).toBe(true);
    expect(decoded.self).toBeUndefined();

    // Verify Electron atomic write-fsync-verify-rename & preload bridge contracts
    const mainCjs = fs.readFileSync(path.join(ROOT_DIR, 'electron/main.cjs'), 'utf8');
    const preloadCjs = fs.readFileSync(path.join(ROOT_DIR, 'electron/preload.cjs'), 'utf8');

    expect(mainCjs).toContain('atomicWriteAndVerifyProjectFile');
    expect(mainCjs).toContain('fs.fsyncSync');
    expect(mainCjs).toContain('fs.renameSync');
    expect(mainCjs).toContain("ipcMain.handle('project-save-atomic'");
    expect(mainCjs).toContain("ipcMain.handle('project-open-dialog'");
    expect(mainCjs).toContain("ipcMain.handle('project-read-path'");
    expect(mainCjs).toMatch(/sandbox:\s*true/);

    expect(preloadCjs).toContain("contextBridge.exposeInMainWorld('electronProjectBridge'");
    expect(preloadCjs).toContain('saveProjectAtomic');
    expect(preloadCjs).toContain('openProjectDialog');
    expect(preloadCjs).toContain('readRecentProject');
    expect(preloadCjs).not.toMatch(/require\(\s*['"](node:)?(fs|path|child_process)['"]\s*\)/);
  });
});
