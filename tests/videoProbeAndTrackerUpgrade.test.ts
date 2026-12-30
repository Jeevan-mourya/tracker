import { describe, expect, it } from 'vitest';
import {
  AutoTrackerConfig,
  SampledTrackingFrame,
  initializeTrackerSessionOnSeedFrame,
  stepTrackerSessionOnFrame,
} from '../src/math/autoTracker';
import {
  applyContainerProbeToClip,
  formatContainerFpsSourceBadge,
  parseAviContainerFramerate,
  parseMp4ContainerFramerate,
  parseWebmContainerFramerate,
  resolveEffectiveCaptureFps,
  resolveEffectiveContainerFps,
  resolveFrameSeekTimeSec,
} from '../src/utils/videoFramerateProbe';
import {
  MIN_SEARCH_EXTRA_PADDING,
  MIN_TEMPLATE_BOX_SIZE,
  applyBoxDragDelta,
  applyKeyboardBoxAction,
  createInteractiveBoxStateFromCenter,
  getSearchRect,
  getTemplateRect,
  hitTestInteractiveBoxes,
  interactiveBoxesToTrackerConfigPatch,
} from '../src/utils/autoTrackBoxControls';
import {
  decodeLosslessValue,
  encodeLosslessValue,
  upgradeProjectDataToSchemaV2,
  validateProjectSchemaStrict,
} from '../src/utils/projectSerializer';
import type { ClipSettings, SavedProjectData } from '../src/types';

// ============================================================================
// Binary Container Fixtures (MP4/MOV ISO BMFF, RIFF/AVI, WebM/EBML)
// ============================================================================

function writeFourCC(bytes: Uint8Array, offset: number, fourcc: string): void {
  for (let i = 0; i < 4; i++) {
    bytes[offset + i] = fourcc.charCodeAt(i) & 0xff;
  }
}

function makeIsoBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  writeFourCC(out, 4, type);
  out.set(payload, 8);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function buildSyntheticMp4Buffer(
  timescale: number,
  sttsEntries: Array<{ count: number; delta: number }>,
  width = 1280,
  height = 720
): ArrayBuffer {
  const ftypPayload = new Uint8Array(12);
  writeFourCC(ftypPayload, 0, 'isom');
  writeFourCC(ftypPayload, 8, 'mp42');
  const ftyp = makeIsoBox('ftyp', ftypPayload);

  // tkhd v0 (84 bytes payload -> width at offset 76, height at offset 80 as 16.16 fixed-point)
  const tkhdPayload = new Uint8Array(84);
  const tkhdView = new DataView(tkhdPayload.buffer);
  tkhdView.setUint32(76, (width << 16) >>> 0, false);
  tkhdView.setUint32(80, (height << 16) >>> 0, false);
  const tkhd = makeIsoBox('tkhd', tkhdPayload);

  // hdlr (vide at payload offset 8)
  const hdlrPayload = new Uint8Array(24);
  writeFourCC(hdlrPayload, 8, 'vide');
  const hdlr = makeIsoBox('hdlr', hdlrPayload);

  // mdhd v0 (timescale at payload offset 12, duration at offset 16)
  let totalTicks = 0;
  let totalSamples = 0;
  for (const e of sttsEntries) {
    totalTicks += e.count * e.delta;
    totalSamples += e.count;
  }
  const mdhdPayload = new Uint8Array(24);
  const mdhdView = new DataView(mdhdPayload.buffer);
  mdhdView.setUint32(12, timescale, false);
  mdhdView.setUint32(16, totalTicks, false);
  const mdhd = makeIsoBox('mdhd', mdhdPayload);

  // stts
  const sttsPayload = new Uint8Array(8 + sttsEntries.length * 8);
  const sttsView = new DataView(sttsPayload.buffer);
  sttsView.setUint32(4, sttsEntries.length, false);
  for (let i = 0; i < sttsEntries.length; i++) {
    sttsView.setUint32(8 + i * 8, sttsEntries[i].count, false);
    sttsView.setUint32(12 + i * 8, sttsEntries[i].delta, false);
  }
  const stts = makeIsoBox('stts', sttsPayload);

  // stsz (uniform sample size=1024, sampleCount=totalSamples)
  const stszPayload = new Uint8Array(12);
  const stszView = new DataView(stszPayload.buffer);
  stszView.setUint32(4, 1024, false);
  stszView.setUint32(8, totalSamples, false);
  const stsz = makeIsoBox('stsz', stszPayload);

  const stbl = makeIsoBox('stbl', concatBytes([stts, stsz]));
  const minf = makeIsoBox('minf', stbl);
  const mdia = makeIsoBox('mdia', concatBytes([mdhd, hdlr, minf]));
  const trak = makeIsoBox('trak', concatBytes([tkhd, mdia]));
  const moov = makeIsoBox('moov', trak);
  const full = concatBytes([ftyp, moov]);
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}

function buildSyntheticAviBuffer(
  dwScale: number,
  dwRate: number,
  dwLength: number,
  width = 1024,
  height = 768
): ArrayBuffer {
  const makeChunk = (id: string, payload: Uint8Array): Uint8Array => {
    const pad = payload.length & 1;
    const out = new Uint8Array(8 + payload.length + pad);
    const dv = new DataView(out.buffer);
    writeFourCC(out, 0, id);
    dv.setUint32(4, payload.length, true);
    out.set(payload, 8);
    return out;
  };
  const makeList = (listType: string, children: Uint8Array): Uint8Array => {
    const body = new Uint8Array(4 + children.length);
    writeFourCC(body, 0, listType);
    body.set(children, 4);
    return makeChunk('LIST', body);
  };

  const avihPayload = new Uint8Array(56);
  const avihView = new DataView(avihPayload.buffer);
  const usPerFrame = Math.round((1e6 * dwScale) / dwRate);
  avihView.setUint32(0, usPerFrame, true);
  avihView.setUint32(16, dwLength, true);
  avihView.setUint32(32, width, true);
  avihView.setUint32(36, height, true);
  const avih = makeChunk('avih', avihPayload);

  const strhPayload = new Uint8Array(56);
  const strhView = new DataView(strhPayload.buffer);
  writeFourCC(strhPayload, 0, 'vids');
  strhView.setUint32(20, dwScale, true);
  strhView.setUint32(24, dwRate, true);
  strhView.setUint32(32, dwLength, true);
  const strh = makeChunk('strh', strhPayload);

  const strl = makeList('strl', strh);
  const hdrl = makeList('hdrl', concatBytes([avih, strl]));

  const riffBody = new Uint8Array(4 + hdrl.length);
  writeFourCC(riffBody, 0, 'AVI ');
  riffBody.set(hdrl, 4);
  const riff = makeChunk('RIFF', riffBody);
  return riff.buffer.slice(riff.byteOffset, riff.byteOffset + riff.byteLength);
}

function buildSyntheticWebmBuffer(defaultDurationNs: number, durationMs = 2000): ArrayBuffer {
  const bytes: number[] = [
    // EBML Header magic + minimal payload
    0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01,
    // TimecodeScale (0x2AD7B1) = 1,000,000 ns (0x0F4240, 3 bytes)
    0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40,
    // Duration (0x4489) float32 (4 bytes)
    0x44, 0x89, 0x84,
  ];
  const durBuf = new ArrayBuffer(4);
  new DataView(durBuf).setFloat32(0, durationMs, false);
  const durBytes = new Uint8Array(durBuf);
  bytes.push(durBytes[0], durBytes[1], durBytes[2], durBytes[3]);

  // DefaultDuration (0x23E383) 4-byte uint32 big-endian
  bytes.push(0x23, 0xe3, 0x83, 0x84);
  bytes.push(
    (defaultDurationNs >>> 24) & 0xff,
    (defaultDurationNs >>> 16) & 0xff,
    (defaultDurationNs >>> 8) & 0xff,
    defaultDurationNs & 0xff
  );
  // PixelWidth = 1280 (0x0500), PixelHeight = 720 (0x02D0)
  bytes.push(0xb0, 0x82, 0x05, 0x00);
  bytes.push(0xba, 0x82, 0x02, 0xd0);

  const out = new Uint8Array(bytes);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

// ============================================================================
// Synthetic Releasing-Hand Ball-Drop Generator (45 frames, 640x480)
// ============================================================================

function synthesizeReleasingHandBallDropFrame(
  width: number,
  height: number,
  ballCx: number,
  ballCy: number,
  ballRadius: number,
  vyPxPerFrame: number,
  handAnchorX: number,
  handAnchorY: number,
  lightingScale: number,
  frameIdx: number
): SampledTrackingFrame {
  const lum = new Float32Array(width * height);
  const rgba = new Uint8ClampedArray(width * height * 4);

  // Motion-blur supersampling along vertical drop velocity
  const blurSamples = Math.abs(vyPxPerFrame) > 0.8 ? 5 : 1;
  const blurSpan = Math.min(6.0, Math.abs(vyPxPerFrame) * 0.45);
  const ballMinX = Math.max(0, Math.floor(ballCx - ballRadius - 2));
  const ballMaxX = Math.min(width - 1, Math.ceil(ballCx + ballRadius + 2));
  const ballMinY = Math.max(0, Math.floor(ballCy - ballRadius - blurSpan * 0.5 - 2));
  const ballMaxY = Math.min(height - 1, Math.ceil(ballCy + ballRadius + blurSpan * 0.5 + 2));

  // Precompute sin/cos lookup along X and Y to keep 45x640x480 synthesis ultra-fast
  const sinX = new Float32Array(width);
  for (let x = 0; x < width; x++) sinX[x] = Math.sin(x * 0.045);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const cosY = Math.cos(y * 0.045);
    const hy = y - handAnchorY;
    const inHandY = hy >= -14 && hy <= 30;
    const inBallY = y >= ballMinY && y <= ballMaxY;

    for (let x = 0; x < width; x++) {
      const wall =
        34 +
        8 * sinX[x] * cosY +
        (((x * 37 + y * 17 + frameIdx * 13) % 7) - 3) * 0.45;

      let intensity = wall;

      if (inHandY) {
        const hx = x - handAnchorX;
        const inFinger1 = hx >= 6 && hx <= 34 && hy >= -4 && hy <= 9;
        const inFinger2 = hx >= 3 && hx <= 36 && hy >= 9 && hy <= 22;
        const inPalm = hx >= 14 && hx <= 62;
        if (inFinger1 || inFinger2 || inPalm) {
          intensity = 138 + 26 * Math.sin(x * 0.55 + y * 0.35);
        }
      }

      let finalVal = intensity;
      if (inBallY && x >= ballMinX && x <= ballMaxX) {
        let ballAccum = 0;
        const dx = x - ballCx;
        for (let s = 0; s < blurSamples; s++) {
          const frac = blurSamples === 1 ? 0 : s / (blurSamples - 1) - 0.5;
          const dy = y - (ballCy + frac * blurSpan);
          const r = Math.hypot(dx, dy);
          if (r < ballRadius + 1.2) {
            const edgeAlpha = Math.max(0, Math.min(1, (ballRadius + 0.6 - r) / 1.4));
            const shade =
              1.0 - 0.22 * (r / Math.max(1, ballRadius)) * (r / Math.max(1, ballRadius));
            const spec = Math.exp(-((dx + 3) * (dx + 3) + (dy + 3) * (dy + 3)) / 18) * 28;
            const ballVal = Math.min(252, (226 * shade + spec) * lightingScale);
            ballAccum += edgeAlpha * ballVal + (1 - edgeAlpha) * intensity;
          } else {
            ballAccum += intensity;
          }
        }
        finalVal = ballAccum / blurSamples;
      }

      finalVal = Math.max(0, Math.min(255, finalVal));
      lum[rowOff + x] = finalVal;
      const p4 = (rowOff + x) * 4;
      const byte = Math.round(finalVal);
      rgba[p4] = byte;
      rgba[p4 + 1] = byte;
      rgba[p4 + 2] = byte;
      rgba[p4 + 3] = 255;
    }
  }

  return {
    width,
    height,
    luminance: lum,
    rgba,
    isRawLuma: false,
  };
}

// ============================================================================
// TEST SUITE
// ============================================================================

describe('Part 1 — Deterministic Container FPS Probe, Capture FPS Separation & .trk Persistence', () => {
  it('parses CFR 29.97 fps (30000/1001) MP4 moov->trak(vide)->mdhd+stts+stsz accurately', () => {
    const buf = buildSyntheticMp4Buffer(30000, [{ count: 120, delta: 1001 }], 1920, 1080);
    const res = parseMp4ContainerFramerate(buf);
    expect(res).not.toBeNull();
    expect(res!.containerFps).toBeCloseTo(30000 / 1001, 4);
    expect(res!.source).toBe('mp4-stts');
    expect(res!.isVfr).toBe(false);
    expect(res!.frameCount).toBe(120);
    expect(res!.width).toBe(1920);
    expect(res!.height).toBe(1080);
    expect(res!.frameTimestampsSec?.length).toBe(120);
    expect(res!.frameTimestampsSec![0]).toBe(0);
    expect(res!.frameTimestampsSec![1]).toBeCloseTo(1001 / 30000, 6);
    expect(formatContainerFpsSourceBadge(res!.source, true)).toBe('Auto [MP4 stts]');
  });

  it('detects VFR MP4 stts streams and emits exact monotonic per-frame timestamps', () => {
    const buf = buildSyntheticMp4Buffer(30000, [
      { count: 10, delta: 1001 },
      { count: 10, delta: 2002 },
      { count: 10, delta: 1001 },
    ]);
    const res = parseMp4ContainerFramerate(buf);
    expect(res).not.toBeNull();
    expect(res!.isVfr).toBe(true);
    expect(res!.frameTimestampsSec?.length).toBe(30);
    for (let i = 1; i < res!.frameTimestampsSec!.length; i++) {
      expect(res!.frameTimestampsSec![i]).toBeGreaterThan(res!.frameTimestampsSec![i - 1]);
    }
    // resolveFrameSeekTimeSec must honor exact PTS with a small interior nudge
    const seekF12 = resolveFrameSeekTimeSec(12, res!.containerFps, res!.frameTimestampsSec);
    expect(seekF12).toBeGreaterThanOrEqual(res!.frameTimestampsSec![12]);
    expect(seekF12).toBeLessThan(res!.frameTimestampsSec![13]);
  });

  it('parses RIFF/AVI avih + video strh (dwRate/dwScale = 60000/1001 -> 59.94 fps)', () => {
    const buf = buildSyntheticAviBuffer(1001, 60000, 240, 1024, 768);
    const res = parseAviContainerFramerate(buf);
    expect(res).not.toBeNull();
    expect(res!.containerFps).toBeCloseTo(60000 / 1001, 4);
    expect(res!.source).toBe('avi-strh');
    expect(res!.frameCount).toBe(240);
    expect(res!.width).toBe(1024);
    expect(res!.height).toBe(768);
    expect(formatContainerFpsSourceBadge(res!.source, true)).toBe('Auto [AVI strh]');
  });

  it('parses WebM/EBML DefaultDuration (41,666,667 ns -> 24.000 fps)', () => {
    const buf = buildSyntheticWebmBuffer(41666667, 2000);
    const res = parseWebmContainerFramerate(buf);
    expect(res).not.toBeNull();
    expect(res!.containerFps).toBeCloseTo(24, 3);
    expect(res!.source).toBe('webm-ebml');
    expect(res!.width).toBe(1280);
    expect(res!.height).toBe(720);
    expect(formatContainerFpsSourceBadge(res!.source, true)).toBe('Auto [WebM]');
  });

  it('NEVER guesses high-speed Capture FPS from filenames; honors Auto ON default & manual overrides', () => {
    const baseClip: ClipSettings = {
      startFrame: 0,
      endFrame: 100,
      stepSize: 1,
      fps: 30,
      playbackFps: 30,
      containerFps: 30,
      containerFpsAuto: true,
      captureFps: 30,
      captureFpsManual: false,
      startTime: 0,
      frameDt: 1 / 30,
      dt: 1 / 30,
      totalFrames: 101,
    };

    const probed2997 = parseMp4ContainerFramerate(
      buildSyntheticMp4Buffer(30000, [{ count: 90, delta: 1001 }])
    )!;

    // Auto ON + Capture NOT manual => both track 29.97 exactly (zero filename guessing)
    const afterAuto = applyContainerProbeToClip(baseClip, probed2997);
    expect(afterAuto.containerFpsAuto).toBe(true);
    expect(afterAuto.containerFps).toBeCloseTo(29.97, 2);
    expect(afterAuto.captureFps).toBeCloseTo(29.97, 2);
    expect(afterAuto.captureFpsManual).toBe(false);
    expect(resolveEffectiveContainerFps(afterAuto)).toBeCloseTo(29.97, 2);
    expect(resolveEffectiveCaptureFps(afterAuto)).toBeCloseTo(29.97, 2);

    // Operator sets explicit manual high-speed Capture FPS = 1000 Hz while keeping Container FPS = 29.97
    const withManualCapture: ClipSettings = {
      ...afterAuto,
      captureFps: 1000,
      captureFpsManual: true,
      fps: 1000,
      frameDt: 1 / 1000,
      dt: 1 / 1000,
    };
    const afterReprobe = applyContainerProbeToClip(withManualCapture, probed2997);
    expect(afterReprobe.containerFps).toBeCloseTo(29.97, 2);
    expect(afterReprobe.captureFps).toBe(1000);
    expect(afterReprobe.captureFpsManual).toBe(true);
    expect(resolveEffectiveContainerFps(afterReprobe)).toBeCloseTo(29.97, 2);
    expect(resolveEffectiveCaptureFps(afterReprobe)).toBe(1000);

    // Operator disables Auto Container FPS and overrides to 60 fps => probe MUST NOT overwrite it
    const withManualContainer: ClipSettings = {
      ...afterReprobe,
      containerFpsAuto: false,
      containerFps: 60,
      playbackFps: 60,
      containerFpsSource: 'manual',
    };
    const afterLockedProbe = applyContainerProbeToClip(withManualContainer, probed2997);
    expect(afterLockedProbe.containerFpsAuto).toBe(false);
    expect(afterLockedProbe.containerFps).toBe(60);
    expect(afterLockedProbe.captureFps).toBe(1000);
    expect(formatContainerFpsSourceBadge(afterLockedProbe.containerFpsSource, false)).toBe(
      'Manual Override'
    );
  });

  it('persists containerFps, containerFpsAuto, containerFpsSource, isVfr, captureFps, captureFpsManual losslessly in .trk round-trip', () => {
    const project: SavedProjectData = {
      format: 'TRACKER_6DOF_PROJECT',
      schemaVersion: 2,
      version: '2.0.0',
      timestamp: Date.now(),
      analysisMode: '2D',
      clip: {
        startFrame: 0,
        endFrame: 89,
        stepSize: 1,
        fps: 1000,
        captureFps: 1000,
        captureFpsManual: true,
        playbackFps: 29.97003,
        containerFps: 29.97003,
        containerFpsAuto: false,
        containerFpsSource: 'mp4-stts',
        isVfr: true,
        startTime: 0,
        frameDt: 0.001,
        dt: 0.001,
        totalFrames: 90,
      },
      calibration: {
        p1: { x: 100, y: 100 },
        p2: { x: 300, y: 100 },
        worldLength: 1.0,
        unit: 'm',
        scale: 200,
        visible: true,
      },
      axes: {
        origin: { x: 100, y: 100 },
        angle: 0,
        visible: true,
      },
      tracks: [],
    };

    const upgraded = upgradeProjectDataToSchemaV2(project);
    const json = JSON.stringify(encodeLosslessValue(upgraded));
    const restored = decodeLosslessValue<SavedProjectData>(JSON.parse(json));
    const validation = validateProjectSchemaStrict(restored);
    expect(validation.valid).toBe(true);
    expect(restored.cam1Clip?.containerFps).toBeCloseTo(29.97003, 5);
    expect(restored.cam1Clip?.containerFpsAuto).toBe(false);
    expect(restored.cam1Clip?.containerFpsSource).toBe('mp4-stts');
    expect(restored.cam1Clip?.isVfr).toBe(true);
    expect(restored.cam1Clip?.captureFps).toBe(1000);
    expect(restored.cam1Clip?.captureFpsManual).toBe(true);
  });
});

describe('Part 2 — Releasing-Hand Ball-Drop Synthetic Auto-Track Benchmark', () => {
  it('tracks >= 95% of 45 frames continuously through hand release, gravity acceleration, motion blur, and -25% lighting shift with RMSE < 0.5 px', () => {
    const width = 640;
    const height = 480;
    const totalFrames = 45;
    const ballRadius = 11;
    const x0 = 300.25;
    const y0 = 92.5;
    const gravityPxPerFrame2 = 0.38;

    const gtX: number[] = [];
    const gtY: number[] = [];
    const gtVy: number[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const tDrop = Math.max(0, f - 3);
      gtX.push(x0 + 0.08 * tDrop);
      gtY.push(y0 + 0.5 * gravityPxPerFrame2 * tDrop * tDrop);
      gtVy.push(f <= 3 ? 0 : gravityPxPerFrame2 * tDrop);
    }

    const frames: SampledTrackingFrame[] = [];
    for (let f = 0; f < totalFrames; f++) {
      // Lighting gradually shifts down by 25% over the 45-frame drop
      const lightingScale = 1.0 - (0.25 * f) / (totalFrames - 1);
      frames.push(
        synthesizeReleasingHandBallDropFrame(
          width,
          height,
          gtX[f],
          gtY[f],
          ballRadius,
          gtVy[f],
          x0,
          y0,
          lightingScale,
          f
        )
      );
    }

    const config: AutoTrackerConfig = {
      templateRadius: 18,
      templateWidth: 36,
      templateHeight: 36,
      searchRadius: 36,
      searchWidth: 72,
      searchHeight: 72,
      minCorrelationScore: 0.72,
      templateEvolutionRate: 0.12,
      useVelocityPrediction: true,
      useAccelerationPrediction: true,
      enableCoarseToFine: true,
      maskShape: 'circular_gaussian',
      targetMode: 'auto',
      roiBox: {
        x: x0 - 18,
        y: y0 - 18,
        width: 36,
        height: 36,
      },
      maxConsecutiveMisses: 6,
      pauseOnLost: true,
      pauseOnLowConfidence: false,
      emitOccludedHoldPoints: true,
    };

    const init = initializeTrackerSessionOnSeedFrame(frames[0], 0, x0, y0, config);
    expect('errorReason' in init).toBe(false);
    if ('errorReason' in init) return;

    const { session, seedPoint } = init;
    let trackedCount = 1;
    let sqErrSum = Math.hypot(seedPoint.u - gtX[0], seedPoint.v - gtY[0]) ** 2;
    let prematureStopFrame: number | null = null;

    for (let f = 1; f < totalFrames; f++) {
      const step = stepTrackerSessionOnFrame(session, frames[f], f);
      if (step.matched && step.point) {
        trackedCount += 1;
        const err = Math.hypot(step.point.u - gtX[f], step.point.v - gtY[f]);
        sqErrSum += err * err;
      }
      if (step.stopReason) {
        prematureStopFrame = f;
        break;
      }
    }

    const trackedRatio = trackedCount / totalFrames;
    const rmsePx = Math.sqrt(sqErrSum / Math.max(1, trackedCount));

    console.log(
      `[BENCHMARK] Releasing-Hand Ball-Drop (45 frames, 640x480): Tracked=${trackedCount}/${totalFrames} (${(trackedRatio * 100).toFixed(1)}%) | RMSE=${rmsePx.toFixed(4)} px`
    );

    expect(prematureStopFrame).toBeNull();
    expect(trackedRatio).toBeGreaterThanOrEqual(0.95);
    expect(rmsePx).toBeLessThan(0.5);
  }, 15000);
});

describe('Part 3 — Interactive Template & Search Box Mouse Drag & Keyboard Arrow-Key Controls', () => {
  it('hit-tests Template 8 handles, Search 8 handles, top SEARCH drag-tab, Template interior, and Search border', () => {
    const state = createInteractiveBoxStateFromCenter(320, 240, 36, 36, 96, 96, 640, 480, 'template');
    const tpl = getTemplateRect(state);
    const sr = getSearchRect(state);

    // Template NW corner handle
    const hitTplNw = hitTestInteractiveBoxes(tpl.x, tpl.y, state, 5);
    expect(hitTplNw).toEqual({ box: 'template', handle: 'nw', cursor: 'nwse-resize' });

    // Search SE corner handle
    const hitSrSe = hitTestInteractiveBoxes(sr.x + sr.width, sr.y + sr.height, state, 5);
    expect(hitSrSe).toEqual({ box: 'search', handle: 'se', cursor: 'nwse-resize' });

    // Search top "SEARCH" drag-tab
    const hitTab = hitTestInteractiveBoxes(sr.x + 20, sr.y - 6, state, 5);
    expect(hitTab).toEqual({ box: 'search', handle: 'move', cursor: 'move' });

    // Template interior move
    const hitTplCenter = hitTestInteractiveBoxes(tpl.cx, tpl.cy, state, 5);
    expect(hitTplCenter).toEqual({ box: 'template', handle: 'move', cursor: 'move' });

    // Search right border move
    const hitSrRightBorder = hitTestInteractiveBoxes(sr.x + sr.width, sr.cy + 15, state, 5);
    expect(hitSrRightBorder).toEqual({ box: 'search', handle: 'move', cursor: 'move' });
  });

  it('supports asymmetric Search Box offset, preserves offset on Template move, and enforces min dimensions on 8-handle resize', () => {
    const base = createInteractiveBoxStateFromCenter(300, 200, 36, 36, 90, 90, 640, 480, 'template');

    // Drag Search Box downward by +40 px for free-fall look-ahead; Template MUST NOT move
    const offsetSearch = applyBoxDragDelta(base, { box: 'search', handle: 'move' }, 0, 40, 640, 480);
    expect(offsetSearch.template.cx).toBe(300);
    expect(offsetSearch.template.cy).toBe(200);
    expect(offsetSearch.search.offsetX).toBe(0);
    expect(offsetSearch.search.offsetY).toBe(40);

    // Drag Template Box by (+15, -10); Search Box keeps its +40 px relative offset
    const movedTpl = applyBoxDragDelta(offsetSearch, { box: 'template', handle: 'move' }, 15, -10, 640, 480);
    expect(movedTpl.template.cx).toBe(315);
    expect(movedTpl.template.cy).toBe(190);
    expect(movedTpl.search.offsetX).toBe(0);
    expect(movedTpl.search.offsetY).toBe(40);

    // Attempt to shrink Template below MIN_TEMPLATE_BOX_SIZE via SE handle -> clamped to 12x12
    const shrunkTpl = applyBoxDragDelta(base, { box: 'template', handle: 'se' }, -200, -200, 640, 480);
    expect(shrunkTpl.template.width).toBe(MIN_TEMPLATE_BOX_SIZE);
    expect(shrunkTpl.template.height).toBe(MIN_TEMPLATE_BOX_SIZE);

    // Attempt to shrink Search below Template + MIN_SEARCH_EXTRA_PADDING -> clamped
    const shrunkSr = applyBoxDragDelta(base, { box: 'search', handle: 'se' }, -200, -200, 640, 480);
    expect(shrunkSr.search.width).toBe(base.template.width + MIN_SEARCH_EXTRA_PADDING);
    expect(shrunkSr.search.height).toBe(base.template.height + MIN_SEARCH_EXTRA_PADDING);

    // Config patch reflects asymmetric search offset & dimensions cleanly
    const patch = interactiveBoxesToTrackerConfigPatch(movedTpl);
    expect(patch.searchOffsetX).toBe(0);
    expect(patch.searchOffsetY).toBe(40);
    expect(patch.templateWidth).toBe(36);
    expect(patch.searchHeight).toBe(90);
  });

  it('handles full keyboard arrow-key nudging (1px / Shift 10px / Alt 0.25px), Ctrl+Arrow & +/- resizing, Tab, R, S, ,/., Enter', () => {
    let state = createInteractiveBoxStateFromCenter(200, 150, 32, 32, 80, 80, 640, 480, 'template');

    // ArrowRight => +1 px on Template
    let res = applyKeyboardBoxAction(state, { key: 'ArrowRight' }, 640, 480);
    expect(res.handled).toBe(true);
    expect(res.nextState.template.cx).toBe(201);
    state = res.nextState;

    // Shift+ArrowDown => +10 px on Template
    res = applyKeyboardBoxAction(state, { key: 'ArrowDown', shiftKey: true }, 640, 480);
    expect(res.nextState.template.cy).toBe(160);
    state = res.nextState;

    // Alt+ArrowLeft => -0.25 px sub-pixel nudge on Template
    res = applyKeyboardBoxAction(state, { key: 'ArrowLeft', altKey: true }, 640, 480);
    expect(res.nextState.template.cx).toBe(200.75);
    state = res.nextState;

    // Ctrl+ArrowRight => +2 px width on Template; Ctrl+Shift+ArrowDown => +10 px height
    res = applyKeyboardBoxAction(state, { key: 'ArrowRight', ctrlKey: true }, 640, 480);
    expect(res.nextState.template.width).toBe(34);
    state = res.nextState;
    res = applyKeyboardBoxAction(state, { key: 'ArrowDown', ctrlKey: true, shiftKey: true }, 640, 480);
    expect(res.nextState.template.height).toBe(42);
    state = res.nextState;

    // '+' uniform resize (+2 px W & H)
    res = applyKeyboardBoxAction(state, { key: '+' }, 640, 480);
    expect(res.nextState.template.width).toBe(36);
    expect(res.nextState.template.height).toBe(44);
    state = res.nextState;

    // Tab switches activeBox -> 'search'
    res = applyKeyboardBoxAction(state, { key: 'Tab' }, 640, 480);
    expect(res.nextState.activeBox).toBe('search');
    state = res.nextState;

    // Shift+ArrowDown on Search Box shifts offsetY by +10 px while Template stays fixed
    const prevTplCy = state.template.cy;
    res = applyKeyboardBoxAction(state, { key: 'ArrowDown', shiftKey: true }, 640, 480);
    expect(res.nextState.template.cy).toBe(prevTplCy);
    expect(res.nextState.search.offsetY).toBe(10);
    state = res.nextState;

    // 'R' re-centers Search Box symmetrically around Template
    res = applyKeyboardBoxAction(state, { key: 'r' }, 640, 480);
    expect(res.nextState.search.offsetX).toBe(0);
    expect(res.nextState.search.offsetY).toBe(0);
    state = res.nextState;

    // Shortcut commands: S, ',', '.', Enter
    expect(applyKeyboardBoxAction(state, { key: 's' }, 640, 480).command).toBe('snap');
    expect(applyKeyboardBoxAction(state, { key: ',' }, 640, 480).command).toBe('step_prev');
    expect(applyKeyboardBoxAction(state, { key: '.' }, 640, 480).command).toBe('step_next');
    expect(applyKeyboardBoxAction(state, { key: 'Enter' }, 640, 480).command).toBe('track_forward');
  });
});
