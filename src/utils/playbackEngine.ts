/**
 * @module playbackEngine
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Deterministic Media Clock & Seek-vs-Play Isolation Engine
 * @determinism 100% Deterministic (Explicit User Seek Gate, VFR/CFR Frame Mapping, Stall-Fallback Stepper)
 * @units Seconds | Frame Index | Frames Per Second (fps) | Milliseconds
 */

import { resolveFrameSeekTimeSec } from './videoFramerateProbe';

export interface PlaybackSeekGateInput {
  isPlaying: boolean;
  isSynthetic: boolean;
  isChunkedSource: boolean;
  currentFrame: number;
  lastPlaybackReportedFrame: number;
  lastHandledSeekNonce: number;
  pendingSeekNonce: number;
}

/**
 * Strictly separates User-Initiated Seeks (frame step, slider scrub, table row click,
 * jump-to-peak) from Active Playback Clock echoes so `useEffect([currentFrame])`
 * NEVER fights an actively playing `<video>` element with backward `video.currentTime = ...` seeks.
 */
export function shouldPerformImperativeVideoSeek(input: PlaybackSeekGateInput): boolean {
  if (input.isSynthetic || input.isChunkedSource) return false;
  // Critical invariant: while active native playback owns the media clock, NEVER perform
  // an imperative seek in response to `currentFrame` state echoes.
  if (input.isPlaying) return false;
  if (input.pendingSeekNonce !== input.lastHandledSeekNonce) return true;
  if (input.currentFrame !== input.lastPlaybackReportedFrame) return true;
  return false;
}

/**
 * Determines the starting frame when the operator clicks Play:
 * If parked at or past `endFrame` (or media has ended), auto-rewinds to `startFrame`
 * BEFORE starting playback so clicking Play at EOF never immediately stops.
 */
export function resolvePlayStartFrame(
  currentFrame: number,
  startFrame: number,
  endFrame: number,
  videoEnded = false
): { startFromFrame: number; didAutoRewind: boolean } {
  const safeStart = Math.max(0, Math.floor(startFrame));
  const safeEnd = Math.max(safeStart, Math.floor(endFrame));
  if (videoEnded || currentFrame >= safeEnd || currentFrame < safeStart) {
    return { startFromFrame: safeStart, didAutoRewind: true };
  }
  return { startFromFrame: Math.floor(currentFrame), didAutoRewind: false };
}

/**
 * Maps HTML5 `<video>` `mediaTime` (seconds) strictly to an integer frame index in `[startFrame, endFrame]`.
 * Uses exact binary search over `frameTimestampsSec` when VFR/stts timestamps are available,
 * otherwise uses exact `containerFps` with small epsilon tolerance against IEEE-754 boundary jitter.
 */
export function resolveMediaTimeToFrame(
  mediaTimeSec: number,
  containerFps: number,
  frameTimestampsSec: number[] | undefined,
  startFrame: number,
  endFrame: number
): number {
  const safeStart = Math.max(0, Math.floor(startFrame));
  const safeEnd = Math.max(safeStart, Math.floor(endFrame));
  const safeTime = Number.isFinite(mediaTimeSec) && mediaTimeSec >= 0 ? mediaTimeSec : 0;

  if (frameTimestampsSec && frameTimestampsSec.length > 0) {
    const n = frameTimestampsSec.length;
    if (safeTime <= frameTimestampsSec[0]) {
      return safeStart;
    }
    if (safeTime >= frameTimestampsSec[n - 1]) {
      return Math.min(safeEnd, Math.max(safeStart, n - 1));
    }
    // Binary search for largest index i with frameTimestampsSec[i] <= safeTime + 0.25ms
    let lo = 0;
    let hi = n - 1;
    const eps = 0.00025;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (frameTimestampsSec[mid] <= safeTime + eps) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return Math.min(safeEnd, Math.max(safeStart, lo));
  }

  const safeFps = Number.isFinite(containerFps) && containerFps > 0.01 ? containerFps : 30;
  // Add tiny 1e-4 frame tolerance so exact frame timestamps (e.g. 2 / 15.152) do not floor down by 1
  const rawIndex = Math.floor(safeTime * safeFps + 1e-4);
  return Math.min(safeEnd, Math.max(safeStart, rawIndex));
}

export interface DeterministicPlaybackMachineConfig {
  startFrame: number;
  endFrame: number;
  stepSize: number;
  containerFps: number;
  playbackRate: number;
  isLooping: boolean;
  frameTimestampsSec?: number[];
  /** Stall threshold in ms before native playback seamlessly falls back to rAF frame-stepping */
  stallThresholdMs?: number;
}

export interface PlaybackMachineState {
  isPlaying: boolean;
  mode: 'idle' | 'native' | 'fallback_raf';
  currentFrame: number;
  lastReportedFrame: number;
  lastMediaTimeSec: number;
  lastMediaProgressMs: number;
  lastStepTimeMs: number;
  accumulatorMs: number;
  /** Number of backward seek-pin events detected (must stay 0) */
  backwardPinCount: number;
}

export function createPlaybackMachineState(initialFrame: number, nowMs = 0): PlaybackMachineState {
  const f = Math.max(0, Math.floor(initialFrame));
  return {
    isPlaying: false,
    mode: 'idle',
    currentFrame: f,
    lastReportedFrame: f,
    lastMediaTimeSec: -1,
    lastMediaProgressMs: nowMs,
    lastStepTimeMs: nowMs,
    accumulatorMs: 0,
    backwardPinCount: 0,
  };
}

export interface PlaybackTickResult {
  nextFrame: number | null;
  shouldSeekVideoToSec: number | null;
  reachedEndStop: boolean;
  didLoopRewind: boolean;
  activatedStallFallback: boolean;
}

/**
 * Starts playback deterministically, handling EOF auto-rewind and resetting stall timers.
 */
export function beginPlaybackSession(
  state: PlaybackMachineState,
  cfg: DeterministicPlaybackMachineConfig,
  nowMs: number,
  preferNative: boolean,
  videoEnded = false
): { startFrame: number; seekTimeSec: number | null; didAutoRewind: boolean } {
  const { startFromFrame, didAutoRewind } = resolvePlayStartFrame(
    state.currentFrame,
    cfg.startFrame,
    cfg.endFrame,
    videoEnded
  );
  state.isPlaying = true;
  state.mode = preferNative ? 'native' : 'fallback_raf';
  state.currentFrame = startFromFrame;
  state.lastReportedFrame = startFromFrame;
  state.lastMediaTimeSec = -1;
  state.lastMediaProgressMs = nowMs;
  state.lastStepTimeMs = nowMs;
  state.accumulatorMs = 0;

  const seekTimeSec = didAutoRewind
    ? Math.max(0.001, resolveFrameSeekTimeSec(startFromFrame, cfg.containerFps, cfg.frameTimestampsSec))
    : null;

  return { startFrame: startFromFrame, seekTimeSec, didAutoRewind };
}

/**
 * Advances one frame-monitor tick during active playback:
 * - In `native` mode, reads `mediaTimeSec` (master video clock). If `mediaTimeSec` stalls for
 *   more than `stallThresholdMs` (default 250 ms) while playing, seamlessly switches to
 *   `fallback_raf` deterministic stepping so Play ALWAYS advances frames.
 * - In `fallback_raf` (or synthetic/chunked) mode, uses accumulated delta-time at
 *   `containerFps * playbackRate` with exact monotonic clamping and EOF/Loop handling.
 */
export function advancePlaybackTick(
  state: PlaybackMachineState,
  cfg: DeterministicPlaybackMachineConfig,
  nowMs: number,
  nativeSample?: {
    mediaTimeSec: number;
    videoPaused: boolean;
    videoEnded: boolean;
    videoSeeking: boolean;
    videoDurationSec: number;
  }
): PlaybackTickResult {
  if (!state.isPlaying) {
    return {
      nextFrame: null,
      shouldSeekVideoToSec: null,
      reachedEndStop: false,
      didLoopRewind: false,
      activatedStallFallback: false,
    };
  }

  const safeStart = Math.max(0, Math.floor(cfg.startFrame));
  const safeEnd = Math.max(safeStart, Math.floor(cfg.endFrame));
  const safeStep = Math.max(1, Math.floor(cfg.stepSize || 1));
  const safeFps = Math.max(0.1, Number.isFinite(cfg.containerFps) ? cfg.containerFps : 30);
  const safeRate = Math.max(0.05, Number.isFinite(cfg.playbackRate) ? cfg.playbackRate : 1);
  const stallThresholdMs = cfg.stallThresholdMs ?? 250;

  if (state.mode === 'native' && nativeSample) {
    const { mediaTimeSec, videoPaused, videoEnded, videoSeeking, videoDurationSec } = nativeSample;

    // Natural end of HTML5 video stream
    if (
      videoEnded ||
      (videoPaused &&
        !videoSeeking &&
        Number.isFinite(videoDurationSec) &&
        videoDurationSec > 0 &&
        mediaTimeSec >= videoDurationSec - 0.03)
    ) {
      if (cfg.isLooping) {
        state.currentFrame = safeStart;
        state.lastReportedFrame = safeStart;
        state.lastMediaTimeSec = -1;
        state.lastMediaProgressMs = nowMs;
        return {
          nextFrame: safeStart,
          shouldSeekVideoToSec: Math.max(
            0.001,
            resolveFrameSeekTimeSec(safeStart, safeFps, cfg.frameTimestampsSec)
          ),
          reachedEndStop: false,
          didLoopRewind: true,
          activatedStallFallback: false,
        };
      }
      state.isPlaying = false;
      state.mode = 'idle';
      state.currentFrame = safeEnd;
      state.lastReportedFrame = safeEnd;
      return {
        nextFrame: safeEnd,
        shouldSeekVideoToSec: null,
        reachedEndStop: true,
        didLoopRewind: false,
        activatedStallFallback: false,
      };
    }

    // Check if media clock advanced
    const mediaAdvanced =
      state.lastMediaTimeSec < 0 || Math.abs(mediaTimeSec - state.lastMediaTimeSec) > 1e-4;
    if (mediaAdvanced) {
      state.lastMediaTimeSec = mediaTimeSec;
      state.lastMediaProgressMs = nowMs;
    } else if (!videoSeeking && nowMs - state.lastMediaProgressMs > stallThresholdMs) {
      // Seamless fallback to deterministic rAF stepping if native video.play() stalled
      state.mode = 'fallback_raf';
      state.lastStepTimeMs = nowMs;
      state.accumulatorMs = 0;
      const stepFrame = Math.min(safeEnd, state.currentFrame + safeStep);
      state.currentFrame = stepFrame;
      state.lastReportedFrame = stepFrame;
      return {
        nextFrame: stepFrame,
        shouldSeekVideoToSec: Math.max(
          0.001,
          resolveFrameSeekTimeSec(stepFrame, safeFps, cfg.frameTimestampsSec)
        ),
        reachedEndStop: false,
        didLoopRewind: false,
        activatedStallFallback: true,
      };
    }

    const derivedFrame = resolveMediaTimeToFrame(
      mediaTimeSec,
      safeFps,
      cfg.frameTimestampsSec,
      safeStart,
      safeEnd
    );

    // Protect against backward flicker while a rewind seek is still settling
    if (derivedFrame < state.lastReportedFrame && !videoSeeking) {
      // Only treat as genuine rewind if mediaTime actually jumped near startFrame during loop
      const nearStart = derivedFrame <= safeStart + 1;
      if (!nearStart) {
        return {
          nextFrame: null,
          shouldSeekVideoToSec: null,
          reachedEndStop: false,
          didLoopRewind: false,
          activatedStallFallback: false,
        };
      }
    }

    let emittedFrame: number | null = null;
    if (derivedFrame !== state.lastReportedFrame) {
      state.currentFrame = derivedFrame;
      state.lastReportedFrame = derivedFrame;
      emittedFrame = derivedFrame;
    }

    if (derivedFrame >= safeEnd && !videoSeeking) {
      if (cfg.isLooping) {
        state.currentFrame = safeStart;
        state.lastReportedFrame = safeStart;
        state.lastMediaTimeSec = -1;
        state.lastMediaProgressMs = nowMs;
        return {
          nextFrame: safeStart,
          shouldSeekVideoToSec: Math.max(
            0.001,
            resolveFrameSeekTimeSec(safeStart, safeFps, cfg.frameTimestampsSec)
          ),
          reachedEndStop: false,
          didLoopRewind: true,
          activatedStallFallback: false,
        };
      }
      state.isPlaying = false;
      state.mode = 'idle';
      return {
        nextFrame: emittedFrame,
        shouldSeekVideoToSec: null,
        reachedEndStop: true,
        didLoopRewind: false,
        activatedStallFallback: false,
      };
    }

    return {
      nextFrame: emittedFrame,
      shouldSeekVideoToSec: null,
      reachedEndStop: false,
      didLoopRewind: false,
      activatedStallFallback: false,
    };
  }

  // Deterministic delta-time accumulator mode (Synthetic, Chunked AVI/GIF/MRAW/TIFF, or Native Stall Fallback)
  const dtMs = Math.max(0, Math.min(250, nowMs - state.lastStepTimeMs));
  state.lastStepTimeMs = nowMs;
  const playFps = Math.min(120, Math.max(1, safeFps));
  const stepIntervalMs = (1000 / playFps) / safeRate;
  state.accumulatorMs += dtMs;

  if (state.accumulatorMs < stepIntervalMs) {
    return {
      nextFrame: null,
      shouldSeekVideoToSec: null,
      reachedEndStop: false,
      didLoopRewind: false,
      activatedStallFallback: false,
    };
  }

  const stepsToAdvance = Math.max(1, Math.min(4, Math.floor(state.accumulatorMs / stepIntervalMs)));
  state.accumulatorMs -= stepsToAdvance * stepIntervalMs;

  const candidateFrame = state.currentFrame + stepsToAdvance * safeStep;
  if (candidateFrame > safeEnd) {
    if (cfg.isLooping) {
      state.currentFrame = safeStart;
      state.lastReportedFrame = safeStart;
      return {
        nextFrame: safeStart,
        shouldSeekVideoToSec: Math.max(
          0.001,
          resolveFrameSeekTimeSec(safeStart, safeFps, cfg.frameTimestampsSec)
        ),
        reachedEndStop: false,
        didLoopRewind: true,
        activatedStallFallback: false,
      };
    }
    state.isPlaying = false;
    state.mode = 'idle';
    const clampedEnd = safeEnd;
    const changed = clampedEnd !== state.lastReportedFrame;
    state.currentFrame = clampedEnd;
    state.lastReportedFrame = clampedEnd;
    return {
      nextFrame: changed ? clampedEnd : null,
      shouldSeekVideoToSec: changed
        ? Math.max(0.001, resolveFrameSeekTimeSec(clampedEnd, safeFps, cfg.frameTimestampsSec))
        : null,
      reachedEndStop: true,
      didLoopRewind: false,
      activatedStallFallback: false,
    };
  }

  state.currentFrame = candidateFrame;
  state.lastReportedFrame = candidateFrame;
  return {
    nextFrame: candidateFrame,
    shouldSeekVideoToSec: Math.max(
      0.001,
      resolveFrameSeekTimeSec(candidateFrame, safeFps, cfg.frameTimestampsSec)
    ),
    reachedEndStop: false,
    didLoopRewind: false,
    activatedStallFallback: false,
  };
}
