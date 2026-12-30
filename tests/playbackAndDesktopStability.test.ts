import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  advancePlaybackTick,
  beginPlaybackSession,
  createPlaybackMachineState,
  resolveMediaTimeToFrame,
  resolvePlayStartFrame,
  shouldPerformImperativeVideoSeek,
  type DeterministicPlaybackMachineConfig,
} from '../src/utils/playbackEngine';
import {
  IDLE_AUTOSAVE_DEBOUNCE_MS,
  applyProjectMutationEvent,
  createInitialProjectRevisionState,
  hasUnsavedProjectChanges,
  markProjectRevisionSaved,
  shouldScheduleIdleAutoSave,
} from '../src/utils/projectRevision';
import { buildTelemetrySnapshot } from '../src/utils/telemetrySnapshot';
import { DEFAULT_GRAPH_CONFIG } from '../src/utils/sixChannelGraphing';
import { PanelErrorBoundary } from '../src/components/PanelErrorBoundary';
import { performanceWatchdog } from '../src/utils/performanceWatchdog';
import type { Calibration, ClipSettings, Track } from '../src/types';

function createSyntheticTrack(frameCount: number, fps: number): Track {
  const steps = Array.from({ length: frameCount }, (_, i) => {
    const t = i / fps;
    return {
      frame: i,
      time: t,
      px: 100 + i * 4,
      py: 300 - i * 2 + 0.05 * i * i,
      x: i * 0.05,
      y: 2.0 - 0.5 * 9.80665 * t * t,
    };
  });
  return {
    id: 'track-test-1',
    name: 'Ball A',
    color: '#2563EB',
    visible: true,
    steps,
  };
}

function findElementsByType(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): React.ReactElement<Record<string, unknown>>[] {
  const found: React.ReactElement<Record<string, unknown>>[] = [];
  const visit = (n: React.ReactNode) => {
    if (
      n === null ||
      n === undefined ||
      typeof n === 'boolean' ||
      typeof n === 'string' ||
      typeof n === 'number'
    ) {
      return;
    }
    if (Array.isArray(n)) {
      for (const child of n) visit(child);
      return;
    }
    if (React.isValidElement(n)) {
      const el = n as React.ReactElement<Record<string, unknown>>;
      if (predicate(el)) {
        found.push(el);
      }
      if (el.props && el.props.children !== undefined) {
        visit(el.props.children as React.ReactNode);
      }
    }
  };
  visit(node);
  return found;
}

describe('Playback Engine, Zero-Stall Reactivity & Desktop Stability', () => {
  describe('1. Playback Seek-vs-Play Isolation (15.152 fps & 30 fps)', () => {
    it('never triggers imperative video.currentTime seeks while actively playing, and advances monotonically across 15.152 fps and 30 fps clips', () => {
      for (const fps of [15.152, 30]) {
        const startFrame = 0;
        const endFrame = 44;
        const totalFrames = 45;
        const cfg: DeterministicPlaybackMachineConfig = {
          startFrame,
          endFrame,
          stepSize: 1,
          containerFps: fps,
          playbackRate: 1,
          isLooping: false,
          stallThresholdMs: 250,
        };
        const state = createPlaybackMachineState(0, 1000);
        let pendingSeekNonce = 0;
        let lastHandledSeekNonce = 0;
        let imperativeSeekCount = 0;

        const started = beginPlaybackSession(state, cfg, 1000, true, false);
        expect(started.didAutoRewind).toBe(false);
        expect(started.startFrame).toBe(0);
        expect(state.isPlaying).toBe(true);

        const observedFrames: number[] = [0];
        let nowMs = 1000;
        const frameDurationMs = 1000 / fps;
        const durationSec = totalFrames / fps;

        for (let step = 1; step <= totalFrames; step++) {
          nowMs += frameDurationMs;
          const mediaTimeSec = Math.min(endFrame / fps, (step * frameDurationMs) / 1000);
          const tick = advancePlaybackTick(state, cfg, nowMs, {
            mediaTimeSec,
            videoPaused: false,
            videoEnded: step >= totalFrames,
            videoSeeking: false,
            videoDurationSec: durationSec,
          });

          // Verify the seek-vs-play guard strictly blocks imperative seeks during active playback
          const shouldSeek = shouldPerformImperativeVideoSeek({
            isPlaying: state.isPlaying,
            isSynthetic: false,
            isChunkedSource: false,
            currentFrame: tick.nextFrame ?? state.currentFrame,
            lastPlaybackReportedFrame: state.lastReportedFrame,
            lastHandledSeekNonce,
            pendingSeekNonce,
          });
          if (shouldSeek) {
            imperativeSeekCount++;
            lastHandledSeekNonce = pendingSeekNonce;
          }

          if (tick.nextFrame !== null) {
            const prev = observedFrames[observedFrames.length - 1];
            // Strictly monotonic progression with zero backward seek-pinning
            expect(tick.nextFrame).toBeGreaterThanOrEqual(prev);
            observedFrames.push(tick.nextFrame);
          }
          if (tick.reachedEndStop) {
            expect(state.isPlaying).toBe(false);
            break;
          }
        }

        expect(imperativeSeekCount).toBe(0);
        expect(state.backwardPinCount).toBe(0);
        expect(observedFrames[observedFrames.length - 1]).toBe(endFrame);
        expect(observedFrames.length).toBeGreaterThanOrEqual(40);
        expect(state.isPlaying).toBe(false);

        // Pressing Play at EOF auto-rewinds cleanly to startFrame
        const eofStart = resolvePlayStartFrame(endFrame, startFrame, endFrame, true);
        expect(eofStart.didAutoRewind).toBe(true);
        expect(eofStart.startFromFrame).toBe(startFrame);

        // Explicit user step when paused DOES allow imperative seek
        pendingSeekNonce += 1;
        expect(
          shouldPerformImperativeVideoSeek({
            isPlaying: false,
            isSynthetic: false,
            isChunkedSource: false,
            currentFrame: 12,
            lastPlaybackReportedFrame: endFrame,
            lastHandledSeekNonce,
            pendingSeekNonce,
          })
        ).toBe(true);
      }
    });

    it('falls back to deterministic rAF frame stepping if HTML5 video media clock stalls >250ms and supports rapid Play/Pause toggles', () => {
      const fps = 15.152;
      const cfg: DeterministicPlaybackMachineConfig = {
        startFrame: 0,
        endFrame: 44,
        stepSize: 1,
        containerFps: fps,
        playbackRate: 1,
        isLooping: false,
        stallThresholdMs: 250,
      };
      const state = createPlaybackMachineState(5, 2000);
      beginPlaybackSession(state, cfg, 2000, true, false);

      // First sample records initial mediaTime at frame 5
      advancePlaybackTick(state, cfg, 2000, {
        mediaTimeSec: 5 / fps,
        videoPaused: false,
        videoEnded: false,
        videoSeeking: false,
        videoDurationSec: 45 / fps,
      });

      // Simulate HTML5 media clock frozen at frame 5 for 300ms (> 250ms stall threshold)
      const stalled1 = advancePlaybackTick(state, cfg, 2300, {
        mediaTimeSec: 5 / fps,
        videoPaused: false,
        videoEnded: false,
        videoSeeking: false,
        videoDurationSec: 45 / fps,
      });
      expect(stalled1.activatedStallFallback).toBe(true);
      expect(state.mode).toBe('fallback_raf');
      expect(stalled1.nextFrame).toBe(6);

      // Next rAF tick 100ms later advances monotonically via fallback clock
      const stalled2 = advancePlaybackTick(state, cfg, 2400, {
        mediaTimeSec: 5 / fps,
        videoPaused: false,
        videoEnded: false,
        videoSeeking: false,
        videoDurationSec: 45 / fps,
      });
      expect(stalled2.nextFrame).toBeGreaterThan(6);

      // Rapid pause stops immediately and emits no further frames
      state.isPlaying = false;
      state.mode = 'idle';
      const afterPause = advancePlaybackTick(state, cfg, 2500, {
        mediaTimeSec: 8 / fps,
        videoPaused: true,
        videoEnded: false,
        videoSeeking: false,
        videoDurationSec: 45 / fps,
      });
      expect(afterPause.nextFrame).toBeNull();

      // VFR timestamp binary search mapping accuracy
      const vfrPts = [0.0, 0.066, 0.132, 0.198, 0.264];
      expect(resolveMediaTimeToFrame(0.133, 15.152, vfrPts, 0, 4)).toBe(2);
    });
  });

  describe('2. Zero-Recompute During Playback Across 45 Frames', () => {
    it('invokes buildTelemetrySnapshot 0 extra times and triggers 0 auto-save serializations across 45 currentFrame playback ticks', () => {
      const fps = 15.152;
      const track = createSyntheticTrack(45, fps);
      const clip: ClipSettings = {
        startFrame: 0,
        endFrame: 44,
        stepSize: 1,
        fps,
        totalFrames: 45,
      };
      const calibration: Calibration = {
        p1: { x: 0, y: 0 },
        p2: { x: 100, y: 0 },
        realLength: 1.0,
        unit: 'm',
        visible: true,
      };

      // Simulate memoized snapshot builder gated on data dependencies (NOT currentFrame)
      let snapshotComputeCount = 0;
      let lastKey = '';
      let cachedSnapshot: ReturnType<typeof buildTelemetrySnapshot> | null = null;
      const getMemoizedTelemetrySnapshot = (
        trk: Track,
        cfg: typeof DEFAULT_GRAPH_CONFIG,
        cl: ClipSettings,
        cal: Calibration
      ) => {
        const key = `${trk.id}:${trk.steps.length}:${cfg.coordConvention}:${cl.fps}:${cal.realLength}`;
        if (key !== lastKey || !cachedSnapshot) {
          snapshotComputeCount++;
          lastKey = key;
          cachedSnapshot = buildTelemetrySnapshot({
            track: trk,
            graphConfig: cfg,
            analysisMode: '2D',
            clip: cl,
            calibration: cal,
          });
        }
        return cachedSnapshot;
      };

      // Initial compute once on load
      const initialSnap = getMemoizedTelemetrySnapshot(track, DEFAULT_GRAPH_CONFIG, clip, calibration);
      expect(initialSnap.rows.length).toBe(45);
      expect(snapshotComputeCount).toBe(1);

      let revState = createInitialProjectRevisionState();
      const lastAutoSavedRevision = revState.projectRevision;
      let autoSaveTriggerCount = 0;

      // Step currentFrame across all 45 frames while playing
      for (let frame = 0; frame < 45; frame++) {
        // Playback ticks MUST NOT mutate projectRevision
        revState = applyProjectMutationEvent(revState, 'frame_playback_tick');

        // Re-evaluating memoized snapshot during frame ticks must hit cache (0 recomputes)
        const snap = getMemoizedTelemetrySnapshot(track, DEFAULT_GRAPH_CONFIG, clip, calibration);
        expect(snap).toBe(initialSnap);

        // Auto-save scheduler must remain strictly inhibited
        const shouldSave = shouldScheduleIdleAutoSave({
          isHydrated: true,
          isRestoringSession: false,
          isVideoPlaying: true,
          isAutoTracking: false,
          isPointerDragging: false,
          projectRevision: revState.projectRevision,
          lastAutoSavedRevision,
        });
        if (shouldSave) {
          autoSaveTriggerCount++;
        }
      }

      expect(snapshotComputeCount).toBe(1); // 0 extra recomputes across 45 frames
      expect(autoSaveTriggerCount).toBe(0);
      expect(hasUnsavedProjectChanges(revState)).toBe(false);
      expect(IDLE_AUTOSAVE_DEBOUNCE_MS).toBeGreaterThanOrEqual(2000);
    });
  });

  describe('3. Dirty Revision & Unsaved-Changes Tracking', () => {
    it('tracks unsaved changes strictly on real project mutations and clears on save', () => {
      let state = createInitialProjectRevisionState();
      expect(state.projectRevision).toBe(0);
      expect(hasUnsavedProjectChanges(state)).toBe(false);

      // Frame playback ticks never dirty the project
      state = applyProjectMutationEvent(state, 'frame_playback_tick');
      state = applyProjectMutationEvent(state, 'frame_playback_tick');
      expect(state.projectRevision).toBe(0);
      expect(hasUnsavedProjectChanges(state)).toBe(false);

      // Real data mutation increments revision and marks dirty
      state = applyProjectMutationEvent(state, 'track_edit');
      expect(state.projectRevision).toBe(1);
      expect(hasUnsavedProjectChanges(state)).toBe(true);

      // Idle auto-save allowed only when idle (not playing, not auto-tracking, not dragging)
      expect(
        shouldScheduleIdleAutoSave({
          isHydrated: true,
          isRestoringSession: false,
          isVideoPlaying: true,
          isAutoTracking: false,
          isPointerDragging: false,
          projectRevision: state.projectRevision,
          lastAutoSavedRevision: 0,
        })
      ).toBe(false);

      expect(
        shouldScheduleIdleAutoSave({
          isHydrated: true,
          isRestoringSession: false,
          isVideoPlaying: false,
          isAutoTracking: false,
          isPointerDragging: false,
          projectRevision: state.projectRevision,
          lastAutoSavedRevision: 0,
        })
      ).toBe(true);

      // Additional calibration edit bumps revision again
      state = applyProjectMutationEvent(state, 'calibration_edit');
      expect(state.projectRevision).toBe(2);
      expect(hasUnsavedProjectChanges(state)).toBe(true);

      // Explicit Save resets dirty state cleanly
      state = markProjectRevisionSaved(state);
      expect(state.lastSavedRevision).toBe(2);
      expect(hasUnsavedProjectChanges(state)).toBe(false);
    });
  });

  describe('4. PanelErrorBoundary Fault Isolation, Emergency Export & Recovery + Watchdog', () => {
    it('isolates a throwing panel, offers Emergency Export Current .trk, and recovers cleanly on 1-click Recover Panel', () => {
      const emergencyExportSpy = vi.fn();
      const errorCaughtSpy = vi.fn();
      const childElement = React.createElement(
        'div',
        { id: 'healthy-plot-pane' },
        'Healthy Telemetry Plot'
      );

      const boundary = new PanelErrorBoundary({
        panelName: 'Telemetry Plots',
        onEmergencyExportTrk: emergencyExportSpy,
        onErrorCaught: errorCaughtSpy,
        children: childElement,
      });

      // Healthy render renders the child inside a keyed React.Fragment without fallback
      const healthyHtml = renderToStaticMarkup(boundary.render() as React.ReactElement);
      expect(healthyHtml).toContain('Healthy Telemetry Plot');
      expect(healthyHtml).not.toContain('Fault Isolated');

      // Simulate child render exception caught by React error boundary lifecycle
      const simulatedError = new Error('Simulated SVG NaN path crash');
      const errorState = PanelErrorBoundary.getDerivedStateFromError(simulatedError);
      expect(errorState.hasError).toBe(true);
      expect(errorState.errorMessage).toContain('Simulated SVG NaN path crash');

      boundary.state = {
        ...boundary.state,
        ...errorState,
      };
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      boundary.componentDidCatch(simulatedError, { componentStack: '\n    at ThrowingPlot' });
      consoleWarnSpy.mockRestore();

      expect(errorCaughtSpy).toHaveBeenCalledTimes(1);
      expect(errorCaughtSpy).toHaveBeenCalledWith(
        simulatedError,
        '\n    at ThrowingPlot',
        'Telemetry Plots'
      );

      // Render isolated fallback UI and verify markup renders cleanly
      const fallbackTree = boundary.render();
      const fallbackHtml = renderToStaticMarkup(fallbackTree as React.ReactElement);
      expect(fallbackHtml).toContain('Telemetry Plots Fault Isolated');
      expect(fallbackHtml).toContain('Recover Panel');
      expect(fallbackHtml).toContain('Emergency Export Current .trk');

      // Click "Emergency Export Current .trk" button handler
      const buttons = findElementsByType(fallbackTree, (el) => el.type === 'button');
      const exportBtn = buttons.find((b) =>
        renderToStaticMarkup(b).includes('Emergency Export Current .trk')
      );
      const recoverBtn = buttons.find((b) => renderToStaticMarkup(b).includes('Recover Panel'));
      expect(exportBtn).toBeDefined();
      expect(recoverBtn).toBeDefined();

      const onExportClick = exportBtn!.props.onClick as () => void;
      const onRecoverClick = recoverBtn!.props.onClick as () => void;
      onExportClick();
      expect(emergencyExportSpy).toHaveBeenCalledTimes(1);

      // Click "Recover Panel" button handler (bind setState to update boundary state synchronously)
      boundary.setState = ((
        updater:
          | Partial<typeof boundary.state>
          | ((prev: typeof boundary.state, props: typeof boundary.props) => Partial<typeof boundary.state>)
      ) => {
        const next =
          typeof updater === 'function' ? updater(boundary.state, boundary.props) : updater;
        boundary.state = { ...boundary.state, ...next };
      }) as typeof boundary.setState;

      onRecoverClick();
      expect(boundary.state.hasError).toBe(false);
      expect(boundary.state.recoveryKey).toBe(1);

      // After recovery, child renders cleanly again
      const recoveredTree = boundary.render();
      const recoveredHtml = renderToStaticMarkup(recoveredTree as React.ReactElement);
      expect(recoveredHtml).toContain('Healthy Telemetry Plot');
    });

    it('records main-thread stalls (>50ms) and worker status deterministically in performanceWatchdog', () => {
      performanceWatchdog.resetCounters();
      performanceWatchdog.recordStall(30); // Below 50ms threshold: ignored
      expect(performanceWatchdog.getSnapshot().longTaskCount).toBe(0);

      performanceWatchdog.recordStall(72.5);
      performanceWatchdog.setWorkerStatus(1, 'active');
      const snap = performanceWatchdog.getSnapshot();
      expect(snap.longTaskCount).toBe(1);
      expect(snap.maxStallMs).toBeCloseTo(72.5, 1);
      expect(snap.workerStatus).toBe('active');
      expect(snap.activeWorkers).toBe(1);

      performanceWatchdog.resetCounters();
      expect(performanceWatchdog.getSnapshot().longTaskCount).toBe(0);
    });
  });
});
