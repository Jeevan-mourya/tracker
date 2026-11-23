import { describe, it, expect } from 'vitest';
import {
  createIndependentDefaultClip,
  normalizeStereoSyncConfig,
  resolveEffectiveClipCam2,
  computeEventTimeSpanInfo,
  detectStereoSpanMismatch,
  mapEventTimeToCameraFrames,
  cameraFrameToEventTime,
  DualFrameDecodeBarrier,
  SeekController,
  type SeekableVideoLike,
} from './stereoSync';
import type { ClipSettings, TriangulationConfig } from '../types';

function makeClip(overrides: Partial<ClipSettings>): ClipSettings {
  const fps = overrides.fps ?? 30;
  const totalFrames = overrides.totalFrames ?? 120;
  return {
    startFrame: overrides.startFrame ?? 0,
    endFrame: overrides.endFrame ?? totalFrames - 1,
    stepSize: overrides.stepSize ?? 1,
    fps,
    startTime: overrides.startTime ?? 0,
    frameDt: 1 / fps,
    dt: 1 / fps,
    totalFrames,
    playbackFps: fps > 240 ? 30 : fps,
    ...overrides,
  };
}

describe('Isolated Per-Camera Clip Settings & Lockstep Dual Playback', () => {
  it('strictly isolates Camera 1 clip edits from Camera 2 clip settings and vice versa', () => {
    const cam1Initial = makeClip({ startFrame: 5, endFrame: 19, fps: 60, stepSize: 1, totalFrames: 100 });
    const cam2Initial = makeClip({ startFrame: 71, endFrame: 88, fps: 30, stepSize: 2, totalFrames: 120 });

    const tri: TriangulationConfig = {
      method: 'orthogonal-front-side',
      pixelsPerMeterCam1: 600,
      pixelsPerMeterCam2: 150,
      originCam1: { x: 100, y: 400 },
      originCam2: { x: 80, y: 360 },
      baselineMeters: 1.5,
      convergenceAngleDeg: 90,
      fpsCam1: 60,
      fpsCam2: 30,
      calibrated: true,
      meanResidualMeters: 0,
      clipCam2: cam2Initial,
      syncConfig: normalizeStereoSyncConfig({ anchorFrameCam1: 5, anchorFrameCam2: 71, fpsCam1: 60, fpsCam2: 30 }),
    };

    // Mutate Cam 1 clip dramatically -> Cam 2 must stay completely untouched
    const cam1Updated = { ...cam1Initial, startFrame: 10, endFrame: 40, fps: 120, stepSize: 3 };
    const resolvedCam2AfterCam1Edit = resolveEffectiveClipCam2(tri, cam1Updated);

    expect(resolvedCam2AfterCam1Edit.startFrame).toBe(71);
    expect(resolvedCam2AfterCam1Edit.endFrame).toBe(88);
    expect(resolvedCam2AfterCam1Edit.fps).toBe(30);
    expect(resolvedCam2AfterCam1Edit.stepSize).toBe(2);
    expect(resolvedCam2AfterCam1Edit.totalFrames).toBe(120);

    // Mutate Cam 2 clip -> Cam 1 must stay completely untouched
    const cam2Updated = { ...cam2Initial, startFrame: 60, endFrame: 110, fps: 50, stepSize: 1 };
    const triAfterCam2Edit: TriangulationConfig = { ...tri, clipCam2: cam2Updated, fpsCam2: 50 };
    const resolvedCam2AfterEdit = resolveEffectiveClipCam2(triAfterCam2Edit, cam1Updated);

    expect(resolvedCam2AfterEdit.startFrame).toBe(60);
    expect(resolvedCam2AfterEdit.endFrame).toBe(110);
    expect(resolvedCam2AfterEdit.fps).toBe(50);
    expect(cam1Updated.startFrame).toBe(10);
    expect(cam1Updated.endFrame).toBe(40);
    expect(cam1Updated.fps).toBe(120);

    // Default independent factory creates clean non-aliased clip objects
    const defA = createIndependentDefaultClip(240, 500);
    const defB = createIndependentDefaultClip(60, 200);
    expect(defA.fps).toBe(240);
    expect(defB.fps).toBe(60);
    expect(defA).not.toBe(defB);
  });

  it('defaults syncMode to Exact FPS Lock anchored at startFrameCam1 <-> startFrameCam2 (tau = 0)', () => {
    const sync = normalizeStereoSyncConfig(undefined, 60, 30);
    expect(sync.syncMode).toBe('exact-fps');

    const cam1 = makeClip({ startFrame: 10, endFrame: 70, fps: 60, totalFrames: 100 }); // T1 = 1.0 s
    const cam2 = makeClip({ startFrame: 71, endFrame: 101, fps: 30, totalFrames: 150 }); // T2 = 1.0 s

    // At tau = 0, both cameras start strictly at their own startFrame
    const m0 = mapEventTimeToCameraFrames(0, cam1, cam2, 'exact-fps');
    expect(m0.frameCam1).toBe(10);
    expect(m0.frameCam2).toBe(71);

    // At tau = 0.5 s, 60 fps Cam 1 advances +30 frames (to 40), 30 fps Cam 2 advances +15 frames (to 86)
    const mHalf = mapEventTimeToCameraFrames(0.5, cam1, cam2, 'exact-fps');
    expect(mHalf.frameCam1).toBe(40);
    expect(mHalf.frameCam2).toBe(86);

    // High-speed 10,000 fps vs 5,000 fps ratio check
    const hs1 = makeClip({ startFrame: 100, endFrame: 1100, fps: 10000, totalFrames: 2000 }); // 0.1 s
    const hs2 = makeClip({ startFrame: 50, endFrame: 550, fps: 5000, totalFrames: 1000 }); // 0.1 s
    const mHs = mapEventTimeToCameraFrames(0.05, hs1, hs2, 'exact-fps');
    expect(mHs.frameCam1).toBe(600);
    expect(mHs.frameCam2).toBe(300);

    // Inverse mapping round-trip
    expect(cameraFrameToEventTime('cam1', 40, cam1, cam2, 'exact-fps')).toBeCloseTo(0.5, 6);
    expect(cameraFrameToEventTime('cam2', 86, cam1, cam2, 'exact-fps')).toBeCloseTo(0.5, 6);
  });

  it('Event Span Lock maps u = 0 to (start1, start2) and u = 1 to (end1, end2) simultaneously', () => {
    const cam1 = makeClip({ startFrame: 5, endFrame: 19, fps: 30, totalFrames: 100 }); // 14 frames (0.467 s)
    const cam2 = makeClip({ startFrame: 71, endFrame: 99, fps: 30, totalFrames: 150 }); // 28 frames (0.933 s)

    const span = computeEventTimeSpanInfo(cam1, cam2, 'span-lock');
    expect(span.masterDurationSec).toBeCloseTo(28 / 30, 6);

    const startMap = mapEventTimeToCameraFrames(0, cam1, cam2, 'span-lock');
    expect(startMap.frameCam1).toBe(5);
    expect(startMap.frameCam2).toBe(71);

    const midMap = mapEventTimeToCameraFrames(span.masterDurationSec * 0.5, cam1, cam2, 'span-lock');
    expect(midMap.frameCam1).toBe(12);
    expect(midMap.frameCam2).toBe(85);

    const endMap = mapEventTimeToCameraFrames(span.masterDurationSec, cam1, cam2, 'span-lock');
    expect(endMap.frameCam1).toBe(19);
    expect(endMap.frameCam2).toBe(99);
    expect(endMap.isEndOfEvent).toBe(true);
  });

  it('Revision #5: detectStereoSpanMismatch flags > 1 slow-camera frame duration mismatch under exact-fps only', () => {
    // Cam 1: 14 frames @ 30fps = 0.4667s; Cam 2: 20 frames @ 30fps = 0.6667s -> diff = 0.20s > 1/30s (0.0333s)
    const cam1 = makeClip({ startFrame: 5, endFrame: 19, fps: 30, totalFrames: 100 });
    const cam2Mismatch = makeClip({ startFrame: 71, endFrame: 91, fps: 30, totalFrames: 120 });

    const mismatch = detectStereoSpanMismatch(cam1, cam2Mismatch, 'exact-fps');
    expect(mismatch.hasMismatch).toBe(true);
    expect(mismatch.diffSec).toBeCloseTo(6 / 30, 5);
    expect(mismatch.thresholdSec).toBeCloseTo(1 / 30, 5);

    // Under span-lock, mismatch warning is suppressed because user already selected span-lock
    const inSpanLock = detectStereoSpanMismatch(cam1, cam2Mismatch, 'span-lock');
    expect(inSpanLock.hasMismatch).toBe(false);

    // When durations match within 1 slow-camera frame (e.g. 14 vs 15 frames @ 30fps), no mismatch
    const cam2Match = makeClip({ startFrame: 71, endFrame: 86, fps: 30, totalFrames: 120 });
    const matched = detectStereoSpanMismatch(cam1, cam2Match, 'exact-fps');
    expect(matched.hasMismatch).toBe(false);
  });

  it('DualFrameDecodeBarrier awaits both fast and slow cameras, triggers watchdog on hung decode, and supports immediate abort()', async () => {
    const barrier = new DualFrameDecodeBarrier(60);

    // 1. Awaits BOTH fast (5 ms) and slow (25 ms) decode before settling
    const settledOrder: string[] = [];
    const resBoth = await barrier.acquireAndDecode(
      12,
      78,
      async () => {
        await new Promise((r) => setTimeout(r, 5));
        settledOrder.push('cam1');
        return 'decoded';
      },
      async () => {
        await new Promise((r) => setTimeout(r, 25));
        settledOrder.push('cam2');
        return 'decoded';
      }
    );

    expect(resBoth.aborted).toBe(false);
    expect(resBoth.cam1Outcome).toBe('decoded');
    expect(resBoth.cam2Outcome).toBe('decoded');
    expect(settledOrder).toEqual(['cam1', 'cam2']);

    // 2. Watchdog rescues a hung Cam 2 without freezing Cam 1
    const resWatchdog = await barrier.acquireAndDecode(
      13,
      79,
      async () => 'decoded',
      () => new Promise<'decoded'>(() => {}) // never resolves
    );
    expect(resWatchdog.aborted).toBe(false);
    expect(resWatchdog.cam1Outcome).toBe('decoded');
    expect(resWatchdog.cam2Outcome).toBe('watchdog');

    // 3. abort() immediately invalidates an in-flight decode cycle
    const inFlightPromise = barrier.acquireAndDecode(
      14,
      80,
      () => new Promise<'decoded'>(() => {}),
      () => new Promise<'decoded'>(() => {})
    );
    barrier.abort();
    const resAborted = await inFlightPromise;
    expect(resAborted.aborted).toBe(true);
  });

  it('Fix C4: Cam 1 loadedmetadata / clip updates NEVER clone into or truncate Cam 2 when clipCam2 is uninitialized or independent', () => {
    const cam1Short = makeClip({
      startFrame: 0,
      endFrame: 29,
      fps: 120,
      totalFrames: 30,
      initialized: true,
    });

    // When Cam 2 has not loaded yet (clipCam2 === undefined), resolveEffectiveClipCam2 must NOT
    // clone Cam 1's fps=120 or totalFrames=30/endFrame=29 into Cam 2!
    const triBeforeCam2: TriangulationConfig = {
      method: 'orthogonal-front-side',
      pixelsPerMeterCam1: 500,
      pixelsPerMeterCam2: 500,
      originCam1: { x: 100, y: 100 },
      originCam2: { x: 100, y: 100 },
      baselineMeters: 1,
      convergenceAngleDeg: 90,
      fpsCam1: 120,
      fpsCam2: 60,
      calibrated: false,
      meanResidualMeters: 0,
    };

    const effectiveBeforeCam2 = resolveEffectiveClipCam2(triBeforeCam2, cam1Short);
    expect(effectiveBeforeCam2.fps).toBe(60);
    expect(effectiveBeforeCam2.totalFrames).toBe(10000);
    expect(effectiveBeforeCam2.endFrame).toBe(9999);
    expect(effectiveBeforeCam2.userTrimmed).toBeUndefined();

    // Once Cam 2 loads a longer 300-frame clip, Cam 1's 30-frame metadata must never truncate Cam 2
    const cam2Long = makeClip({
      startFrame: 0,
      endFrame: 299,
      fps: 60,
      totalFrames: 300,
      initialized: true,
    });
    const triWithCam2: TriangulationConfig = {
      ...triBeforeCam2,
      clipCam2: cam2Long,
    };
    const resolvedCam2 = resolveEffectiveClipCam2(triWithCam2, cam1Short);
    expect(resolvedCam2.totalFrames).toBe(300);
    expect(resolvedCam2.endFrame).toBe(299);
    expect(resolvedCam2.fps).toBe(60);
    expect(resolvedCam2.initialized).toBe(true);
  });

  it('Fix C3: DualFrameDecodeBarrier cancels attached SeekControllers on abort() and timeout, and SeekController awaits readyState >= 2', async () => {
    function createMockVideo(initialReadyState: number): {
      video: SeekableVideoLike;
      emit: (event: string) => void;
      setSeeking: (v: boolean) => void;
      setReadyState: (r: number) => void;
      setCurrentTimeRaw: (t: number) => void;
    } {
      const listeners = new Map<string, Set<() => void>>();
      let _currentTime = 0;
      let _readyState = initialReadyState;
      let _seeking = false;

      const video: SeekableVideoLike = {
        get currentTime() {
          return _currentTime;
        },
        set currentTime(val: number) {
          _currentTime = val;
          _seeking = true;
        },
        duration: 10,
        get readyState() {
          return _readyState;
        },
        get seeking() {
          return _seeking;
        },
        addEventListener(type: string, listener: () => void) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(listener);
        },
        removeEventListener(type: string, listener: () => void) {
          listeners.get(type)?.delete(listener);
        },
      };

      return {
        video,
        emit(event: string) {
          if (event === 'seeked') _seeking = false;
          for (const fn of Array.from(listeners.get(event) ?? [])) {
            fn();
          }
        },
        setSeeking(v: boolean) {
          _seeking = v;
        },
        setReadyState(r: number) {
          _readyState = r;
        },
        setCurrentTimeRaw(t: number) {
          _currentTime = t;
        },
      };
    }

    // 1. SeekController must NOT return 'skipped' in 0ms when readyState < 2; it awaits loadeddata/canplay
    const mock1 = createMockVideo(1);
    const ctrl1 = new SeekController(200);
    ctrl1.attach(mock1.video);

    const pendingReadySeek = ctrl1.seek(1.5);
    expect(ctrl1.isBusy).toBe(true);
    setTimeout(() => {
      mock1.setReadyState(2);
      mock1.emit('loadeddata');
      setTimeout(() => mock1.emit('seeked'), 5);
    }, 10);
    const readyOutcome = await pendingReadySeek;
    expect(readyOutcome).toBe('seeked');

    // 2. DualFrameDecodeBarrier cancels attached SeekControllers on abort()
    const mock2 = createMockVideo(4);
    const ctrl2 = new SeekController(450);
    ctrl2.attach(mock2.video);
    const barrier = new DualFrameDecodeBarrier(80, ctrl1, ctrl2);

    const seek1Promise = ctrl1.seek(2.0); // hangs until cancelled
    const seek2Promise = ctrl2.seek(2.0); // hangs until cancelled
    const cyclePromise = barrier.acquireAndDecode(
      20,
      20,
      async () => ((await seek1Promise) === 'seeked' ? 'decoded' : 'skipped'),
      async () => ((await seek2Promise) === 'seeked' ? 'decoded' : 'skipped')
    );

    barrier.abort();
    const [s1Out, s2Out, cycleOut] = await Promise.all([seek1Promise, seek2Promise, cyclePromise]);
    expect(s1Out).toBe('cancelled');
    expect(s2Out).toBe('cancelled');
    expect(cycleOut.aborted).toBe(true);
    expect(ctrl1.isBusy).toBe(false);
    expect(ctrl2.isBusy).toBe(false);

    // 3. DualFrameDecodeBarrier cancels stuck Cam 2 SeekController when barrier watchdog expires
    const stuckCam2Seek = ctrl2.seek(3.5);
    const timeoutCycle = await barrier.acquireAndDecode(
      21,
      21,
      async () => 'decoded',
      async () => ((await stuckCam2Seek) === 'seeked' ? 'decoded' : 'skipped')
    );
    expect(timeoutCycle.aborted).toBe(false);
    expect(timeoutCycle.cam1Outcome).toBe('decoded');
    expect(timeoutCycle.cam2Outcome).toBe('watchdog');
    expect(await stuckCam2Seek).toBe('cancelled');
    expect(ctrl2.isBusy).toBe(false);

    // 4. Sequential frame updates through barrier do not tear down or abort
    const genBeforeSeq = barrier.currentGeneration;
    const seq1 = await barrier.acquireAndDecode(
      22,
      22,
      async () => 'decoded',
      async () => 'decoded'
    );
    const seq2 = await barrier.acquireAndDecode(
      23,
      23,
      async () => 'decoded',
      async () => 'decoded'
    );
    expect(seq1.aborted).toBe(false);
    expect(seq2.aborted).toBe(false);
    expect(barrier.currentGeneration).toBe(genBeforeSeq);

    ctrl1.dispose();
    ctrl2.dispose();
  });
});

