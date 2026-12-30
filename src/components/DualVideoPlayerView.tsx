import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import {
  Track,
  PointStep,
  CameraObservationStep,
  Calibration,
  CoordinateAxes,
  ClipSettings,
  TriangulationConfig,
  StereoSyncMode,
} from '../types';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  RotateCcw,
  Volume2,
  Camera,
  Maximize2,
  Sliders,
  Crosshair,
  CheckCircle2,
  Upload,
  Undo2,
  Redo2,
  Trash,
  AlertCircle,
  Film,
  Clock,
  Sparkles,
  Activity,
  Repeat,
  Ruler,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  triangulateDLT,
  resolveCalibratedDLTMatrices,
  calculateMultiRateFrameRatio,
  interpolateCameraCoordinates,
} from '../utils/triangulation';
import {
  mapCam1ToCam2,
  evaluateStereoSync,
  formatStereoTime,
  normalizeStereoSyncConfig,
  resolveEffectiveClipCam2,
  frameToPhysicalTestTime,
  computeStereoTimeWindow,
  computeAdaptiveClockStepSec,
  computeEventTimeSpanInfo,
  detectStereoSpanMismatch,
  mapEventTimeToCameraFrames,
  cameraFrameToEventTime,
  DualFrameDecodeBarrier,
  SeekController,
  type EventTimeAnchorPair,
} from '../utils/stereoSync';
import { ACCEPTED_VIDEO_ACCEPT_STRING, normalizeVideoUrl } from '../utils/videoFormats';
import { resolveEffectiveContainerFps } from '../utils/videoFramerateProbe';
import { formatHighSpeedTime } from '../utils/highSpeedCameras';
import { mediaDiagnostics } from '../utils/mediaDiagnostics';
import {
  CodecDiagnosticNotice,
  DisplayToneMapConfig,
  PendingMrawDescriptor,
  UnifiedFrameSource,
} from '../video/unifiedFrameSource';
import type { PhotronHeaderSpec } from '../video/photronMrawLoader';
import { createLinearToneMap } from '../video/rawToneMapper';
import { computeIrigStereoAutoSync } from '../utils/stereoSync';
import { CodecDiagnosticCard } from './CodecDiagnosticCard';
import { RawToneMapPopover } from './RawToneMapPopover';
import { PhotronMrawSidecarCard } from './PhotronMrawSidecarCard';

import { FormatsModalTab } from './SupportedFormatsModal';
import type { ReportSnapshotItem } from '../utils/reportNarrativeBuilder';
import {
  drawDetachedVideoFrameToContext,
  encodeCanvasToReportJpeg,
} from '../utils/reportSnapshotUtils';

interface DualVideoPlayerViewProps {
  tracks: Track[];
  activeTrackId: string;
  onAddPoint3D: (step: PointStep) => void;
  onRecordStereoObservation?: (camId: 'cam1' | 'cam2', obs: CameraObservationStep) => void;
  onAutoAlignCam2Origin?: () => void;
  stereoSeekRequest?: { id: number; tauSec: number; cam1Frame?: number; cam2Frame?: number } | null;
  restoredFrameCam2?: { id: number; frame: number } | null;
  onCurrentFrameCam2Change?: (frame: number) => void;
  onRegisterPlaybackAbort?: (abortFn: (() => void) | null) => void;
  onDeletePoint: (frame: number) => void;
  clip: ClipSettings;
  onUpdateClip: (clip: Partial<ClipSettings>) => void;
  onHydrateCameraMetadata?: (
    camId: 'cam1' | 'cam2',
    meta: { totalFrames: number; playbackFps?: number }
  ) => void;
  triangulation: TriangulationConfig;
  onUpdateTriangulation: (tri: Partial<TriangulationConfig>) => void;
  currentFrame: number;
  onFrameChange: (frame: number) => void;
  videoUrlCam1?: string;
  videoUrlCam2?: string;
  aviLoaderCam1?: UnifiedFrameSource | null;
  aviLoaderCam2?: UnifiedFrameSource | null;
  codecDiagnosticCam1?: CodecDiagnosticNotice | null;
  codecDiagnosticCam2?: CodecDiagnosticNotice | null;
  onClearCodecDiagnosticCam1?: () => void;
  onClearCodecDiagnosticCam2?: () => void;
  pendingMrawCam1?: PendingMrawDescriptor | null;
  pendingMrawCam2?: PendingMrawDescriptor | null;
  onAttachMrawSidecarCam1?: (cihFile: File) => void | Promise<void>;
  onAttachMrawSidecarCam2?: (cihFile: File) => void | Promise<void>;
  onApplyMrawManualSpecsCam1?: (specs: PhotronHeaderSpec) => void | Promise<void>;
  onApplyMrawManualSpecsCam2?: (specs: PhotronHeaderSpec) => void | Promise<void>;
  onDismissPendingMrawCam1?: () => void;
  onDismissPendingMrawCam2?: () => void;
  activePasteTargetCam?: 'cam1' | 'cam2';
  onActiveCameraChange?: (cam: 'cam1' | 'cam2') => void;
  onUploadCam1?: (files: File | File[]) => void;
  onUploadCam2?: (files: File | File[]) => void;
  showTrails?: boolean;
  showVectors?: boolean;
  showLoupe?: boolean;
  autoAdvance?: boolean;
  requireShiftToMark?: boolean;
  onUndoLastPoint?: () => void;
  onRedoLastPoint?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  undoCount?: number;
  redoCount?: number;
  onBeginHistoryAction?: (label: string) => void;
  onNudgeCurrentPoint?: (dpx: number, dpy: number, targetCam?: 1 | 2) => void;
  onOpenFormatsModal?: (tab?: FormatsModalTab) => void;
  onOpenTriangulationModal?: () => void;
  onRegisterSnapshotGetter?: (getter: () => string | null) => void;
  onRegisterBatchFrameExtractor?: (extractor: (frameIndex: number) => Promise<string | null>) => void;
  onSnapToReport?: (snap: Omit<ReportSnapshotItem, 'id' | 'included' | 'layout'>) => void;
  calibration?: Calibration;
  onPlayingChange?: (playing: boolean) => void;
}

type DualLayout = 'side-by-side' | 'cam1-focus' | 'cam2-focus';

/**
 * Pure stereo canvas hit-test helper (Fix C7):
 * Matches pointer coordinates against the camera's own separated observation stream
 * (`stepsCam1` for Cam 1, `stepsCam2` for Cam 2) first, returning the exact native
 * camera frame index (falling back to fused `steps` only for legacy tracks).
 */
export function resolveStereoHitTestPoint(
  camId: 'cam1' | 'cam2',
  px: number,
  py: number,
  hitRadiusPx: number,
  track: Pick<Track, 'steps' | 'stepsCam1' | 'stepsCam2'> | undefined
): { frame: number; px: number; py: number } | null {
  if (!track) return null;
  const rawStream = camId === 'cam1' ? track.stepsCam1 : track.stepsCam2;
  if (rawStream && rawStream.length > 0) {
    let best: { frame: number; px: number; py: number } | null = null;
    let bestDist = hitRadiusPx;
    for (const obs of rawStream) {
      const dist = Math.hypot(px - obs.px, py - obs.py);
      if (dist < bestDist) {
        bestDist = dist;
        best = { frame: obs.frame, px: obs.px, py: obs.py };
      }
    }
    return best;
  }

  let best: { frame: number; px: number; py: number } | null = null;
  let bestDist = hitRadiusPx;
  for (const s of track.steps || []) {
    const pt = camId === 'cam1' ? s.cam1 : s.cam2;
    if (!pt) continue;
    const dist = Math.hypot(px - pt.px, py - pt.py);
    if (dist < bestDist) {
      bestDist = dist;
      const nativeFrame =
        camId === 'cam1'
          ? (s.sourceCam1Frame ?? s.frame)
          : (s.sourceCam2Frame ?? s.cam2Frame ?? s.frame);
      best = { frame: nativeFrame, px: pt.px, py: pt.py };
    }
  }
  return best;
}

export const DualVideoPlayerView: React.FC<DualVideoPlayerViewProps> = ({
  tracks,
  activeTrackId,
  onAddPoint3D,
  onRecordStereoObservation,
  onAutoAlignCam2Origin,
  stereoSeekRequest = null,
  restoredFrameCam2 = null,
  onCurrentFrameCam2Change,
  onRegisterPlaybackAbort,
  onDeletePoint,
  clip,
  onUpdateClip,
  onHydrateCameraMetadata,
  triangulation,
  onUpdateTriangulation,
  currentFrame,
  onFrameChange,
  videoUrlCam1,
  videoUrlCam2,
  aviLoaderCam1 = null,
  aviLoaderCam2 = null,
  codecDiagnosticCam1 = null,
  codecDiagnosticCam2 = null,
  onClearCodecDiagnosticCam1,
  onClearCodecDiagnosticCam2,
  pendingMrawCam1 = null,
  pendingMrawCam2 = null,
  onAttachMrawSidecarCam1,
  onAttachMrawSidecarCam2,
  onApplyMrawManualSpecsCam1,
  onApplyMrawManualSpecsCam2,
  onDismissPendingMrawCam1,
  onDismissPendingMrawCam2,
  activePasteTargetCam = 'cam1',
  onActiveCameraChange,
  onUploadCam1,
  onUploadCam2,
  showTrails = true,
  showVectors = true,
  showLoupe = false,
  autoAdvance = true,
  requireShiftToMark = true,
  onUndoLastPoint,
  onRedoLastPoint,
  canUndo,
  canRedo = false,
  undoCount = 0,
  redoCount = 0,
  onBeginHistoryAction,
  onNudgeCurrentPoint,
  onOpenFormatsModal,
  onOpenTriangulationModal,
  onRegisterSnapshotGetter,
  onRegisterBatchFrameExtractor,
  onSnapToReport,
  calibration,
  onPlayingChange,
}) => {
  // Video, Canvas, Container, and Input references
  const containerRefCam1 = useRef<HTMLDivElement | null>(null);
  const containerRefCam2 = useRef<HTMLDivElement | null>(null);
  const videoRefCam1 = useRef<HTMLVideoElement | null>(null);
  const videoRefCam2 = useRef<HTMLVideoElement | null>(null);
  const canvasRefCam1 = useRef<HTMLCanvasElement | null>(null);
  const canvasRefCam2 = useRef<HTMLCanvasElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputCam1Ref = useRef<HTMLInputElement | null>(null);
  const fileInputCam2Ref = useRef<HTMLInputElement | null>(null);
  const aviBitmapCam1Ref = useRef<ImageBitmap | null>(null);
  const aviImageDataCam1Ref = useRef<ImageData | null>(null);
  const aviBitmapCam2Ref = useRef<ImageBitmap | null>(null);
  const aviImageDataCam2Ref = useRef<ImageData | null>(null);
  const isChunkedCam1 = Boolean(aviLoaderCam1 && aviLoaderCam1.metadata);
  const isChunkedCam2 = Boolean(aviLoaderCam2 && aviLoaderCam2.metadata);
  const [toneMapCam1, setToneMapCam1] = useState<DisplayToneMapConfig | null>(null);
  const [toneMapCam2, setToneMapCam2] = useState<DisplayToneMapConfig | null>(null);
  const [toneMapRevCam1, setToneMapRevCam1] = useState(0);
  const [toneMapRevCam2, setToneMapRevCam2] = useState(0);
  const [irigSyncNotice, setIrigSyncNotice] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(
    null
  );

  useEffect(() => {
    if (aviLoaderCam1?.supportsToneMapping && aviLoaderCam1.getToneMap) {
      setToneMapCam1(aviLoaderCam1.getToneMap());
    } else {
      setToneMapCam1(null);
    }
  }, [aviLoaderCam1]);

  useEffect(() => {
    if (aviLoaderCam2?.supportsToneMapping && aviLoaderCam2.getToneMap) {
      setToneMapCam2(aviLoaderCam2.getToneMap());
    } else {
      setToneMapCam2(null);
    }
  }, [aviLoaderCam2]);

  // Per-camera cancelable HTML5 <video> seek queues (450 ms) + Lockstep DualFrameDecodeBarrier (500 ms watchdog)
  const seekControllerCam1Ref = useRef<SeekController>(new SeekController(450));
  const seekControllerCam2Ref = useRef<SeekController>(new SeekController(450));
  const dualBarrierRef = useRef<DualFrameDecodeBarrier>(
    new DualFrameDecodeBarrier(500, seekControllerCam1Ref.current, seekControllerCam2Ref.current)
  );
  useEffect(() => {
    dualBarrierRef.current.attachSeekControllers(
      seekControllerCam1Ref.current,
      seekControllerCam2Ref.current
    );
  }, []);

  // Layout & Controls State
  const [dualLayout, setDualLayout] = useState<DualLayout>('side-by-side');
  // Three distinct playback modes driven by lockstep Master Event-Time Clock + DualFrameDecodeBarrier
  const [isPlayingBoth, setIsPlayingBoth] = useState<boolean>(false);
  const [isPlayingCam1, setIsPlayingCam1] = useState<boolean>(false);
  const [isPlayingCam2, setIsPlayingCam2] = useState<boolean>(false);
  const spaceUsedForPanRef = useRef<boolean>(false);
  const handleTogglePlayBothRef = useRef<() => void>(() => {});

  useEffect(() => {
    onPlayingChange?.(isPlayingBoth || isPlayingCam1 || isPlayingCam2);
  }, [isPlayingBoth, isPlayingCam1, isPlayingCam2, onPlayingChange]);

  useEffect(() => {
    return () => {
      onPlayingChange?.(false);
    };
  }, [onPlayingChange]);

  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1);
  const [isLooping, setIsLooping] = useState<boolean>(true);
  const lastReportedFrameRef = useRef<number>(currentFrame);
  const lastInternalCam1FrameRef = useRef<number>(currentFrame);
  const currentFrameRef = useRef<number>(currentFrame);
  currentFrameRef.current = currentFrame;
  const [activeCameraHover, setActiveCameraHover] = useState<'cam1' | 'cam2' | null>(null);
  const [mouseCoord, setMouseCoord] = useState<{ x: number; y: number } | null>(null);
  const [canvasSizeCam1, setCanvasSizeCam1] = useState<{ width: number; height: number }>({ width: 640, height: 480 });
  const [canvasSizeCam2, setCanvasSizeCam2] = useState<{ width: number; height: number }>({ width: 640, height: 480 });
  const [isShiftPressed, setIsShiftPressed] = useState<boolean>(false);
  const [showShiftWarning, setShowShiftWarning] = useState<boolean>(false);
  const [isDraggingCam1, setIsDraggingCam1] = useState<boolean>(false);
  const [isDraggingCam2, setIsDraggingCam2] = useState<boolean>(false);
  const [cam1Error, setCam1Error] = useState<string | null>(null);
  const [cam2Error, setCam2Error] = useState<string | null>(null);
  const [showSyncPopover, setShowSyncPopover] = useState<boolean>(false);
  const [anchorLockNotice, setAnchorLockNotice] = useState<{
    anchorCam1: number;
    anchorCam2: number;
    fusedCount: number;
  } | null>(null);

  // Memoize Cam 2 clip strictly on primitive fields so unrelated renders never invalidate effects (Fix C1)
  const rawCam2 = triangulation.clipCam2;
  const clipCam2 = useMemo<ClipSettings>(
    () =>
      resolveEffectiveClipCam2({
        clipCam2: rawCam2
          ? {
              ...rawCam2,
              startFrame: rawCam2.startFrame,
              endFrame: rawCam2.endFrame,
              stepSize: rawCam2.stepSize,
              fps: rawCam2.fps,
              playbackFps: rawCam2.playbackFps,
              containerFps: rawCam2.containerFps,
              containerFpsAuto: rawCam2.containerFpsAuto,
              containerFpsSource: rawCam2.containerFpsSource,
              captureFps: rawCam2.captureFps,
              captureFpsManual: rawCam2.captureFpsManual,
              isVfr: rawCam2.isVfr,
              totalFrames: rawCam2.totalFrames,
              startTime: rawCam2.startTime,
              userTrimmed: rawCam2.userTrimmed,
              initialized: rawCam2.initialized,
            }
          : undefined,
        fpsCam2: triangulation.fpsCam2,
      }),
    [
      rawCam2?.startFrame,
      rawCam2?.endFrame,
      rawCam2?.stepSize,
      rawCam2?.fps,
      rawCam2?.playbackFps,
      rawCam2?.containerFps,
      rawCam2?.containerFpsAuto,
      rawCam2?.containerFpsSource,
      rawCam2?.captureFps,
      rawCam2?.captureFpsManual,
      rawCam2?.isVfr,
      rawCam2?.totalFrames,
      rawCam2?.startTime,
      rawCam2?.userTrimmed,
      rawCam2?.initialized,
      rawCam2?.frameTimestampsSec,
      rawCam2?.ptsSource,
      triangulation.fpsCam2,
    ]
  );

  // Canonical Multi-Rate Timing & Unified Master Event-Time Clock (Fix C2)
  const canonicalSync = normalizeStereoSyncConfig(
    triangulation.syncConfig,
    clip.fps || triangulation.fpsCam1 || 30,
    clipCam2.fps || triangulation.fpsCam2 || 30
  );
  const fpsCam1 = canonicalSync.fpsCam1;
  const fpsCam2 = canonicalSync.fpsCam2;
  const anchorCam1 = canonicalSync.anchorFrameCam1;
  const anchorCam2 = canonicalSync.anchorFrameCam2;
  const syncToleranceSec = canonicalSync.toleranceSec;
  const syncMode: StereoSyncMode = canonicalSync.syncMode || 'exact-fps';

  const startFrameCam2 = clipCam2.startFrame;
  const endFrameCam2 = clipCam2.endFrame;
  const totalFramesCam2 = clipCam2.totalFrames;

  // Unify explicit user anchor pairs with default start-frame anchoring on the single canonical signed tau clock
  const syncAnchors: EventTimeAnchorPair = useMemo(
    () => ({
      anchorFrameCam1: anchorCam1,
      anchorFrameCam2: anchorCam2,
      irigSyncActive: canonicalSync.irigSyncActive,
    }),
    [anchorCam1, anchorCam2, canonicalSync.irigSyncActive]
  );
  const effectiveSubFrameResidualSec =
    syncMode === 'span-lock' ? 0 : canonicalSync.subFrameResidualSec || 0;

  const stereoWindow = computeStereoTimeWindow(clip, clipCam2, canonicalSync);
  const eventSpanInfo = computeEventTimeSpanInfo(clip, clipCam2, syncMode, syncAnchors);
  const spanMismatchInfo = detectStereoSpanMismatch(clip, clipCam2, syncMode, syncAnchors);
  const isSingleFrameMaster = eventSpanInfo.masterDurationSec <= 1e-9;

  const warningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMultiRate = Math.abs(fpsCam1 - fpsCam2) > 0.01;
  const ratioInfo = calculateMultiRateFrameRatio(fpsCam1, fpsCam2);

  // Authoritative Master Event-Time Clock (signed tau in [eventSpanInfo.minTauSec, eventSpanInfo.maxTauSec])
  const [masterTestTimeSec, setMasterTestTimeSec] = useState<number>(() =>
    cameraFrameToEventTime(
      'cam1',
      currentFrame,
      clip,
      clipCam2,
      syncMode,
      effectiveSubFrameResidualSec,
      syncAnchors
    )
  );
  const masterTestTimeRef = useRef<number>(masterTestTimeSec);
  masterTestTimeRef.current = masterTestTimeSec;

  // Independent Cam 2 current frame state (initialized from canonical Event-Time mapping)
  const initialClockMap = mapEventTimeToCameraFrames(
    cameraFrameToEventTime(
      'cam1',
      currentFrame,
      clip,
      clipCam2,
      syncMode,
      effectiveSubFrameResidualSec,
      syncAnchors
    ),
    clip,
    clipCam2,
    syncMode,
    effectiveSubFrameResidualSec,
    syncAnchors
  );
  const [currentFrameCam2, setCurrentFrameCam2] = useState<number>(
    restoredFrameCam2?.frame ?? initialClockMap.frameCam2
  );
  const currentFrameCam2Ref = useRef<number>(currentFrameCam2);
  currentFrameCam2Ref.current = currentFrameCam2;

  useEffect(() => {
    onCurrentFrameCam2Change?.(currentFrameCam2);
  }, [currentFrameCam2, onCurrentFrameCam2Change]);

  const lastRestoredCam2IdRef = useRef<number>(restoredFrameCam2?.id ?? -1);
  useEffect(() => {
    if (!restoredFrameCam2 || restoredFrameCam2.id === lastRestoredCam2IdRef.current) return;
    lastRestoredCam2IdRef.current = restoredFrameCam2.id;
    const clampedF2 = Math.max(
      startFrameCam2,
      Math.min(endFrameCam2, Math.round(restoredFrameCam2.frame))
    );
    currentFrameCam2Ref.current = clampedF2;
    setCurrentFrameCam2(clampedF2);
  }, [restoredFrameCam2, startFrameCam2, endFrameCam2]);

  // Sync Master Event-Time Clock when external Cam 1 frame changes (keyboard arrows, F: input, undo, point click)
  useEffect(() => {
    if (isPlayingBoth) return;
    if (currentFrame !== lastInternalCam1FrameRef.current) {
      lastInternalCam1FrameRef.current = currentFrame;
      lastReportedFrameRef.current = currentFrame;
      const tauFromCam1 = cameraFrameToEventTime(
        'cam1',
        currentFrame,
        clip,
        clipCam2,
        syncMode,
        effectiveSubFrameResidualSec,
        syncAnchors
      );
      masterTestTimeRef.current = tauFromCam1;
      setMasterTestTimeSec(tauFromCam1);
      if (!isPlayingCam2) {
        const mapped = mapEventTimeToCameraFrames(
          tauFromCam1,
          clip,
          clipCam2,
          syncMode,
          effectiveSubFrameResidualSec,
          syncAnchors
        );
        currentFrameCam2Ref.current = mapped.frameCam2;
        setCurrentFrameCam2(mapped.frameCam2);
      }
    }
  }, [
    isPlayingBoth,
    currentFrame,
    clip,
    clipCam2,
    syncMode,
    effectiveSubFrameResidualSec,
    syncAnchors,
    isPlayingCam2,
  ]);

  // Re-evaluate Cam 2 frame whenever anchor/fps/clip bounds change while not playing in lockstep or solo Cam 2
  useEffect(() => {
    if (isPlayingBoth) return;
    if (!isPlayingCam2) {
      const clampedTau = Math.max(
        eventSpanInfo.minTauSec,
        Math.min(eventSpanInfo.maxTauSec, masterTestTimeRef.current)
      );
      if (Math.abs(clampedTau - masterTestTimeRef.current) > 1e-9) {
        masterTestTimeRef.current = clampedTau;
        setMasterTestTimeSec(clampedTau);
      }
      const mapped = mapEventTimeToCameraFrames(
        clampedTau,
        clip,
        clipCam2,
        syncMode,
        effectiveSubFrameResidualSec,
        syncAnchors
      );
      if (mapped.frameCam2 !== currentFrameCam2Ref.current) {
        currentFrameCam2Ref.current = mapped.frameCam2;
        setCurrentFrameCam2(mapped.frameCam2);
      }
    }
  }, [
    isPlayingBoth,
    clip,
    clipCam2,
    syncMode,
    effectiveSubFrameResidualSec,
    syncAnchors,
    eventSpanInfo.minTauSec,
    eventSpanInfo.maxTauSec,
    isPlayingCam2,
  ]);

  // Derive per-camera window membership at current Master Event-Time Clock
  const currentClockMapping = mapEventTimeToCameraFrames(
    masterTestTimeSec,
    clip,
    clipCam2,
    syncMode,
    effectiveSubFrameResidualSec,
    syncAnchors
  );
  const cam1InWindow = isPlayingCam1 ? true : currentClockMapping.inClipWindowCam1;
  const cam2InWindow = isPlayingCam2 ? true : currentClockMapping.inClipWindowCam2;

  // Authoritative unified helper to drive Master Event-Time Clock (scrubbing, stepping, jump-to-start/end)
  const setMasterClockToTime = useCallback(
    (tauSec: number) => {
      const mapped = mapEventTimeToCameraFrames(
        tauSec,
        clip,
        clipCam2,
        syncMode,
        effectiveSubFrameResidualSec,
        syncAnchors
      );
      masterTestTimeRef.current = mapped.tauSec;
      setMasterTestTimeSec(mapped.tauSec);
      lastInternalCam1FrameRef.current = mapped.frameCam1;
      lastReportedFrameRef.current = mapped.frameCam1;
      if (mapped.frameCam1 !== currentFrameRef.current) {
        onFrameChange(mapped.frameCam1);
      }
      if (mapped.frameCam2 !== currentFrameCam2Ref.current) {
        currentFrameCam2Ref.current = mapped.frameCam2;
        setCurrentFrameCam2(mapped.frameCam2);
      }
    },
    [clip, clipCam2, syncMode, effectiveSubFrameResidualSec, syncAnchors, onFrameChange]
  );

  // Register Revision #4 playback abort callback with App.tsx so Project Open cleanly aborts any active decode barrier
  useEffect(() => {
    if (!onRegisterPlaybackAbort) return;
    const abortAllPlayback = () => {
      dualBarrierRef.current.abort();
      seekControllerCam1Ref.current.cancel();
      seekControllerCam2Ref.current.cancel();
      setIsPlayingBoth(false);
      setIsPlayingCam1(false);
      setIsPlayingCam2(false);
      mediaDiagnostics.stopInvariantTracking('cam1');
      mediaDiagnostics.stopInvariantTracking('cam2');
    };
    onRegisterPlaybackAbort(abortAllPlayback);
    return () => {
      onRegisterPlaybackAbort(null);
    };
  }, [onRegisterPlaybackAbort]);

  // Revision #2: Honor external PlotView / TableView Event-Time (tau) click-to-seek synchronously on BOTH cameras
  const lastHandledSeekIdRef = useRef<number>(-1);
  useEffect(() => {
    if (!stereoSeekRequest || stereoSeekRequest.id === lastHandledSeekIdRef.current) return;
    lastHandledSeekIdRef.current = stereoSeekRequest.id;
    dualBarrierRef.current.abort();
    setIsPlayingBoth(false);
    setIsPlayingCam1(false);
    setIsPlayingCam2(false);

    const mapped = mapEventTimeToCameraFrames(
      stereoSeekRequest.tauSec,
      clip,
      clipCam2,
      syncMode,
      effectiveSubFrameResidualSec,
      syncAnchors
    );
    const targetF1 =
      stereoSeekRequest.cam1Frame !== undefined
        ? Math.max(clip.startFrame, Math.min(clip.endFrame, Math.round(stereoSeekRequest.cam1Frame)))
        : mapped.frameCam1;
    const targetF2 =
      stereoSeekRequest.cam2Frame !== undefined
        ? Math.max(startFrameCam2, Math.min(endFrameCam2, Math.round(stereoSeekRequest.cam2Frame)))
        : mapped.frameCam2;

    masterTestTimeRef.current = mapped.tauSec;
    setMasterTestTimeSec(mapped.tauSec);
    lastInternalCam1FrameRef.current = targetF1;
    lastReportedFrameRef.current = targetF1;
    if (targetF1 !== currentFrameRef.current) {
      onFrameChange(targetF1);
    }
    if (targetF2 !== currentFrameCam2Ref.current) {
      currentFrameCam2Ref.current = targetF2;
      setCurrentFrameCam2(targetF2);
    }
  }, [
    stereoSeekRequest,
    clip,
    clipCam2,
    syncMode,
    effectiveSubFrameResidualSec,
    syncAnchors,
    startFrameCam2,
    endFrameCam2,
    onFrameChange,
  ]);

  // Evaluate stereo sync status
  const syncStatus = evaluateStereoSync(currentFrame, currentFrameCam2, canonicalSync);

  const timeCam1 = frameToPhysicalTestTime(currentFrame, anchorCam1, fpsCam1);
  const timeCam2 = frameToPhysicalTestTime(currentFrameCam2, anchorCam2, fpsCam2);

  // Decoupled container playback rate (governs video stepping/seeking independently of Capture FPS)
  const containerFps1 = resolveEffectiveContainerFps(clip);
  const containerFps2 = resolveEffectiveContainerFps(clipCam2);
  const containerFps1Ref = useRef<number>(containerFps1);
  containerFps1Ref.current = containerFps1;
  const containerFps2Ref = useRef<number>(containerFps2);
  containerFps2Ref.current = containerFps2;

  // Interactive 3D Calibration Sticks (Requirement 4: separate endpoints, length, scale)
  const [calStickCam1, setCalStickCam1] = useState<{
    visible: boolean;
    pointA: { x: number; y: number };
    pointB: { x: number; y: number };
    realLength: number;
  }>({
    visible: triangulation.calibrationCam1?.visible ?? false,
    pointA: triangulation.calibrationCam1?.pointA ?? { x: 140, y: 220 },
    pointB: triangulation.calibrationCam1?.pointB ?? {
      x: 140 + Math.max(30, Math.round((triangulation.pixelsPerMeterCam1 || 240) * 0.10)),
      y: 220,
    },
    realLength: triangulation.calibrationCam1?.realLength ?? 0.10,
  });

  const [calStickCam2, setCalStickCam2] = useState<{
    visible: boolean;
    pointA: { x: number; y: number };
    pointB: { x: number; y: number };
    realLength: number;
  }>({
    visible: triangulation.calibrationCam2?.visible ?? false,
    pointA: triangulation.calibrationCam2?.pointA ?? { x: 140, y: 220 },
    pointB: triangulation.calibrationCam2?.pointB ?? {
      x: 140 + Math.max(30, Math.round((triangulation.pixelsPerMeterCam2 || 240) * 0.10)),
      y: 220,
    },
    realLength: triangulation.calibrationCam2?.realLength ?? 0.10,
  });

  const [dragStickTarget, setDragStickTarget] = useState<{
    camId: 'cam1' | 'cam2';
    type: 'ptA' | 'ptB' | 'origin' | 'point';
    frame?: number;
  } | null>(null);

  // Independent Viewport Zoom & Pan state for Camera 1 and Camera 2 (0.25x to 24.0x)
  const [zoomCam1, setZoomCam1] = useState<number>(1);
  const [panCam1, setPanCam1] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanningCam1, setIsPanningCam1] = useState<boolean>(false);
  const panStartCam1Ref = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const [zoomCam2, setZoomCam2] = useState<number>(1);
  const [panCam2, setPanCam2] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanningCam2, setIsPanningCam2] = useState<boolean>(false);
  const panStartCam2Ref = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const [isSpacePressed, setIsSpacePressed] = useState<boolean>(false);
  const pointerGestureRef = useRef<{
    active: boolean;
    camId: 'cam1' | 'cam2';
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
    moved: boolean;
  } | null>(null);

  const resetZoomAndPanCam1 = useCallback((targetZoom?: number) => {
    const container = containerRefCam1.current;
    if (!container) return;
    const contW = container.clientWidth;
    const contH = container.clientHeight;
    const mediaW = canvasSizeCam1.width;
    const mediaH = canvasSizeCam1.height;
    if (contW === 0 || contH === 0 || mediaW === 0 || mediaH === 0) return;
    const availW = Math.max(80, contW - 16);
    const availH = Math.max(80, contH - 16);
    const fitZoom = Math.min(1, availW / mediaW, availH / mediaH);
    const finalZoom = targetZoom !== undefined ? targetZoom : Math.max(0.25, Number(fitZoom.toFixed(3)));
    setZoomCam1(finalZoom);
    setPanCam1({
      x: (contW - mediaW * finalZoom) / 2,
      y: (contH - mediaH * finalZoom) / 2,
    });
  }, [canvasSizeCam1]);

  const resetZoomAndPanCam2 = useCallback((targetZoom?: number) => {
    const container = containerRefCam2.current;
    if (!container) return;
    const contW = container.clientWidth;
    const contH = container.clientHeight;
    const mediaW = canvasSizeCam2.width;
    const mediaH = canvasSizeCam2.height;
    if (contW === 0 || contH === 0 || mediaW === 0 || mediaH === 0) return;
    const availW = Math.max(80, contW - 16);
    const availH = Math.max(80, contH - 16);
    const fitZoom = Math.min(1, availW / mediaW, availH / mediaH);
    const finalZoom = targetZoom !== undefined ? targetZoom : Math.max(0.25, Number(fitZoom.toFixed(3)));
    setZoomCam2(finalZoom);
    setPanCam2({
      x: (contW - mediaW * finalZoom) / 2,
      y: (contH - mediaH * finalZoom) / 2,
    });
  }, [canvasSizeCam2]);

  useEffect(() => {
    resetZoomAndPanCam1();
  }, [canvasSizeCam1.width, canvasSizeCam1.height, videoUrlCam1, dualLayout, resetZoomAndPanCam1]);

  useEffect(() => {
    resetZoomAndPanCam2();
  }, [canvasSizeCam2.width, canvasSizeCam2.height, videoUrlCam2, dualLayout, resetZoomAndPanCam2]);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    let raf1: number | null = null;
    let raf2: number | null = null;
    const ro1 = new ResizeObserver(() => {
      if (raf1 !== null) cancelAnimationFrame(raf1);
      raf1 = requestAnimationFrame(() => resetZoomAndPanCam1());
    });
    const ro2 = new ResizeObserver(() => {
      if (raf2 !== null) cancelAnimationFrame(raf2);
      raf2 = requestAnimationFrame(() => resetZoomAndPanCam2());
    });
    if (containerRefCam1.current) ro1.observe(containerRefCam1.current);
    if (containerRefCam2.current) ro2.observe(containerRefCam2.current);
    return () => {
      if (raf1 !== null) cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
      ro1.disconnect();
      ro2.disconnect();
    };
  }, [resetZoomAndPanCam1, resetZoomAndPanCam2, dualLayout]);

  // Monitor Shift, Space (tap = Play/Pause stereo, Space+Drag = Pan), and 'F' (Fit to Viewport) keys
  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target.isContentEditable
      );
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setIsShiftPressed(true);
      if (isEditableTarget(e.target)) {
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat) {
          spaceUsedForPanRef.current = false;
        }
        setIsSpacePressed(true);
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        resetZoomAndPanCam1();
        resetZoomAndPanCam2();
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setIsShiftPressed(false);
      if (e.code === 'Space') {
        setIsSpacePressed(false);
        if (!isEditableTarget(e.target) && !spaceUsedForPanRef.current) {
          e.preventDefault();
          handleTogglePlayBothRef.current();
        }
        spaceUsedForPanRef.current = false;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [resetZoomAndPanCam1, resetZoomAndPanCam2]);

  const handleWheelCamera = (e: React.WheelEvent, camId: 'cam1' | 'cam2') => {
    e.preventDefault();
    e.stopPropagation();
    const container = camId === 'cam1' ? containerRefCam1.current : containerRefCam2.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;

    if (camId === 'cam1') {
      const newZoom = Math.min(24.0, Math.max(0.25, Number((zoomCam1 * factor).toFixed(4))));
      setPanCam1({
        x: mouseX - (mouseX - panCam1.x) * (newZoom / zoomCam1),
        y: mouseY - (mouseY - panCam1.y) * (newZoom / zoomCam1),
      });
      setZoomCam1(newZoom);
    } else {
      const newZoom = Math.min(24.0, Math.max(0.25, Number((zoomCam2 * factor).toFixed(4))));
      setPanCam2({
        x: mouseX - (mouseX - panCam2.x) * (newZoom / zoomCam2),
        y: mouseY - (mouseY - panCam2.y) * (newZoom / zoomCam2),
      });
      setZoomCam2(newZoom);
    }
  };

  const activeTrack = tracks.find((t) => t.id === activeTrackId) || tracks[0] || {
    id: 'default',
    name: 'Point Mass A',
    color: '#3b82f6',
    mass: 0.1,
    steps: [],
  };
  const steps = activeTrack.steps || [];
  const currentStep = steps.find((s) => s.frame === currentFrame);

  // Keep inline anchor confirmation badge synced with post-refusion point count immediately after commit
  useEffect(() => {
    setAnchorLockNotice((prev) => {
      if (!prev) return prev;
      if (prev.anchorCam1 === anchorCam1 && prev.anchorCam2 === anchorCam2) {
        if (prev.fusedCount === steps.length) return prev;
        return { ...prev, fusedCount: steps.length };
      }
      return prev;
    });
  }, [anchorCam1, anchorCam2, steps.length]);

  // Inline DLT Rejection Summary for active track steps (Workstream 1B diagnostic strip)
  const dltRejectionSummary = useMemo(() => {
    const counts: Record<string, number> = {};
    let total = 0;
    let firstReason: string | null = null;
    for (const s of steps) {
      if (s.rejected) {
        total++;
        const code = s.rejectionCode || 'DLT_REJECTED';
        counts[code] = (counts[code] || 0) + 1;
        if (!firstReason && s.rejectionReason) {
          firstReason = s.rejectionReason;
        }
      }
    }
    if (total === 0) return null;
    const breakdown = Object.entries(counts)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([code, n]) => `${n} ${code}`)
      .join(', ');
    return { total, breakdown, firstReason };
  }, [steps]);

  // Sync calibration sticks with independent camera calibration state without cross-over
  useEffect(() => {
    if (triangulation.calibrationCam1) {
      setCalStickCam1((prev) => ({
        ...prev,
        visible: triangulation.calibrationCam1?.visible ?? prev.visible,
        realLength: triangulation.calibrationCam1?.realLength ?? prev.realLength,
        pointA: triangulation.calibrationCam1?.pointA ?? prev.pointA,
        pointB: triangulation.calibrationCam1?.pointB ?? prev.pointB,
      }));
    } else if (calibration) {
      setCalStickCam1((prev) => ({
        ...prev,
        visible: calibration.visible,
        realLength: calibration.realLength,
      }));
    }
    if (triangulation.calibrationCam2) {
      setCalStickCam2((prev) => ({
        ...prev,
        visible: triangulation.calibrationCam2?.visible ?? prev.visible,
        realLength: triangulation.calibrationCam2?.realLength ?? prev.realLength,
        pointA: triangulation.calibrationCam2?.pointA ?? prev.pointA,
        pointB: triangulation.calibrationCam2?.pointB ?? prev.pointB,
      }));
    }
  }, [triangulation.calibrationCam1, triangulation.calibrationCam2, calibration]);

  // Global mouseup release so calibration drag handle and panning never stick
  useEffect(() => {
    const handleGlobalMouseUp = () => {
      setDragStickTarget(null);
      setIsPanningCam1(false);
      setIsPanningCam2(false);
      pointerGestureRef.current = null;
    };
    window.addEventListener('mouseup', handleGlobalMouseUp);
    return () => {
      window.removeEventListener('mouseup', handleGlobalMouseUp);
    };
  }, []);

  // Side-by-side composite stereo snapshot capture (Cam 1 + Cam 2 + annotations) for Official PDF Reports
  const captureSnapshot = useCallback((): string | null => {
    const c1 = canvasRefCam1.current;
    const c2 = canvasRefCam2.current;
    if (!c1 && !c2) return null;

    const w1 = c1?.width || 640;
    const h1 = c1?.height || 480;
    const hasCam2 = Boolean(c2 && (videoUrlCam2 || isChunkedCam2));
    const gap = hasCam2 ? 12 : 0;
    const w2 = hasCam2 ? c2!.width || w1 : 0;
    const h2 = hasCam2 ? c2!.height || h1 : 0;
    const outH = Math.max(h1, h2);
    const scale2 = hasCam2 && h2 > 0 ? outH / h2 : 1;
    const drawW2 = hasCam2 ? Math.round(w2 * scale2) : 0;

    const offscreen = document.createElement('canvas');
    offscreen.width = w1 + gap + drawW2;
    offscreen.height = outH;
    const ctx = offscreen.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, offscreen.width, offscreen.height);

    // Draw Camera 1 (UnifiedFrameSource bitmap/ImageData OR HTML5 video + overlay)
    if (c1) {
      if (isChunkedCam1 && aviBitmapCam1Ref.current) {
        try {
          ctx.drawImage(aviBitmapCam1Ref.current, 0, 0, w1, outH);
        } catch {
          // ignore
        }
      } else if (isChunkedCam1 && aviImageDataCam1Ref.current) {
        try {
          const tmp = document.createElement('canvas');
          tmp.width = aviImageDataCam1Ref.current.width;
          tmp.height = aviImageDataCam1Ref.current.height;
          tmp.getContext('2d')?.putImageData(aviImageDataCam1Ref.current, 0, 0);
          ctx.drawImage(tmp, 0, 0, w1, outH);
        } catch {
          // ignore
        }
      } else if (videoRefCam1.current && videoRefCam1.current.readyState >= 2) {
        try {
          ctx.drawImage(videoRefCam1.current, 0, 0, w1, outH);
        } catch {
          // ignore
        }
      }
      ctx.drawImage(c1, 0, 0, w1, outH);

      // Stamp Cam 1 label
      const lbl1 = `CAM 1 | F#${currentFrame}`;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      ctx.fillRect(8, 8, lbl1.length * 7.2 + 14, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 11px monospace';
      ctx.fillText(lbl1, 15, 22);
    }

    // Draw Camera 2 side-by-side if present
    if (hasCam2 && c2) {
      const x2 = w1 + gap;
      if (isChunkedCam2 && aviBitmapCam2Ref.current) {
        try {
          ctx.drawImage(aviBitmapCam2Ref.current, x2, 0, drawW2, outH);
        } catch {
          // ignore
        }
      } else if (isChunkedCam2 && aviImageDataCam2Ref.current) {
        try {
          const tmp = document.createElement('canvas');
          tmp.width = aviImageDataCam2Ref.current.width;
          tmp.height = aviImageDataCam2Ref.current.height;
          tmp.getContext('2d')?.putImageData(aviImageDataCam2Ref.current, 0, 0);
          ctx.drawImage(tmp, x2, 0, drawW2, outH);
        } catch {
          // ignore
        }
      } else if (videoRefCam2.current && videoRefCam2.current.readyState >= 2) {
        try {
          ctx.drawImage(videoRefCam2.current, x2, 0, drawW2, outH);
        } catch {
          // ignore
        }
      }
      ctx.drawImage(c2, x2, 0, drawW2, outH);

      const syncCfg = normalizeStereoSyncConfig(triangulation.syncConfig, clip.fps, clipCam2.fps);
      const snapSyncMode: StereoSyncMode = syncCfg.syncMode || 'exact-fps';
      const snapAnchors: EventTimeAnchorPair = {
        anchorFrameCam1: syncCfg.anchorFrameCam1,
        anchorFrameCam2: syncCfg.anchorFrameCam2,
        irigSyncActive: syncCfg.irigSyncActive,
      };
      const snapResidual = snapSyncMode === 'span-lock' ? 0 : syncCfg.subFrameResidualSec || 0;
      const snapTau = cameraFrameToEventTime(
        'cam1',
        currentFrame,
        clip,
        clipCam2,
        snapSyncMode,
        snapResidual,
        snapAnchors
      );
      const mappedF2 = mapEventTimeToCameraFrames(
        snapTau,
        clip,
        clipCam2,
        snapSyncMode,
        snapResidual,
        snapAnchors
      ).frameCam2;
      const lbl2 = `CAM 2 | F#${mappedF2}`;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      ctx.fillRect(x2 + 8, 8, lbl2.length * 7.2 + 14, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 11px monospace';
      ctx.fillText(lbl2, x2 + 15, 22);
    }

    return encodeCanvasToReportJpeg(offscreen, 1600, 0.9)?.dataUrl ?? null;
  }, [currentFrame, isChunkedCam1, isChunkedCam2, videoUrlCam2, triangulation.syncConfig, clip, clipCam2]);

  useEffect(() => {
    onRegisterSnapshotGetter?.(captureSnapshot);
  }, [captureSnapshot, onRegisterSnapshotGetter]);

  // Zero-disturbance offscreen batch stereo pair extractor
  const extractStereoFrameAt = useCallback(
    async (targetFrameCam1: number): Promise<string | null> => {
      if (targetFrameCam1 === currentFrame) {
        return captureSnapshot();
      }
      const syncCfg = normalizeStereoSyncConfig(triangulation.syncConfig, clip.fps, clipCam2.fps);
      const batchSyncMode: StereoSyncMode = syncCfg.syncMode || 'exact-fps';
      const batchAnchors: EventTimeAnchorPair = {
        anchorFrameCam1: syncCfg.anchorFrameCam1,
        anchorFrameCam2: syncCfg.anchorFrameCam2,
        irigSyncActive: syncCfg.irigSyncActive,
      };
      const batchResidual = batchSyncMode === 'span-lock' ? 0 : syncCfg.subFrameResidualSec || 0;
      const targetTau = cameraFrameToEventTime(
        'cam1',
        targetFrameCam1,
        clip,
        clipCam2,
        batchSyncMode,
        batchResidual,
        batchAnchors
      );
      const targetFrameCam2 = Math.max(
        0,
        mapEventTimeToCameraFrames(
          targetTau,
          clip,
          clipCam2,
          batchSyncMode,
          batchResidual,
          batchAnchors
        ).frameCam2
      );

      const drawLoaderFrame = async (
        loader: UnifiedFrameSource | null,
        frameIdx: number,
        ctx: CanvasRenderingContext2D,
        dx: number,
        dy: number,
        dw: number,
        dh: number
      ): Promise<boolean> => {
        if (!loader) return false;
        try {
          const bmp = await loader.getFrame(frameIdx);
          if (bmp) {
            ctx.drawImage(bmp, dx, dy, dw, dh);
            return true;
          }
        } catch {
          // fallback below
        }
        if (loader.getFrameImageData) {
          try {
            const img = await loader.getFrameImageData(frameIdx);
            if (img) {
              const tmp = document.createElement('canvas');
              tmp.width = img.width;
              tmp.height = img.height;
              tmp.getContext('2d')?.putImageData(img, 0, 0);
              ctx.drawImage(tmp, dx, dy, dw, dh);
              return true;
            }
          } catch {
            // ignore
          }
        }
        return false;
      };

      const w1 = canvasRefCam1.current?.width || 640;
      const h1 = canvasRefCam1.current?.height || 480;
      const hasCam2 = Boolean(aviLoaderCam2 || videoUrlCam2);
      const gap = hasCam2 ? 12 : 0;
      const offscreen = document.createElement('canvas');
      offscreen.width = hasCam2 ? w1 * 2 + gap : w1;
      offscreen.height = h1;
      const ctx = offscreen.getContext('2d');
      if (!ctx) return null;

      ctx.fillStyle = '#0F172A';
      ctx.fillRect(0, 0, offscreen.width, offscreen.height);

      let drew1 = await drawLoaderFrame(aviLoaderCam1, targetFrameCam1, ctx, 0, 0, w1, h1);
      if (!drew1 && videoUrlCam1) {
        drew1 = await drawDetachedVideoFrameToContext({
          videoUrl: normalizeVideoUrl(videoUrlCam1),
          targetFrame: targetFrameCam1,
          containerFps: containerFps1Ref.current,
          ctx,
          dx: 0,
          dy: 0,
          dw: w1,
          dh: h1,
        });
      }
      if (!drew1) {
        return captureSnapshot();
      }
      if (hasCam2) {
        const drew2 = await drawLoaderFrame(
          aviLoaderCam2,
          targetFrameCam2,
          ctx,
          w1 + gap,
          0,
          w1,
          h1
        );
        if (!drew2 && videoUrlCam2) {
          await drawDetachedVideoFrameToContext({
            videoUrl: normalizeVideoUrl(videoUrlCam2),
            targetFrame: targetFrameCam2,
            containerFps: containerFps2Ref.current,
            ctx,
            dx: w1 + gap,
            dy: 0,
            dw: w1,
            dh: h1,
          });
        }
      }

      // Draw tracked stereo points at this frame
      for (const tr of tracks) {
        if (!tr.visible) continue;
        const st = tr.steps.find((s) => s.frame === targetFrameCam1);
        if (!st) continue;
        const p1x = st.cam1Px ?? st.px;
        const p1y = st.cam1Py ?? st.py;
        ctx.strokeStyle = tr.color || '#2563EB';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p1x, p1y, 7, 0, Math.PI * 2);
        ctx.stroke();

        if (hasCam2 && st.cam2Px !== undefined && st.cam2Py !== undefined) {
          ctx.beginPath();
          ctx.arc(w1 + gap + st.cam2Px, st.cam2Py, 7, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      const lbl1 = `CAM 1 | F#${targetFrameCam1}`;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      ctx.fillRect(8, 8, lbl1.length * 7.2 + 14, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 11px monospace';
      ctx.fillText(lbl1, 15, 22);

      if (hasCam2) {
        const lbl2 = `CAM 2 | F#${targetFrameCam2}`;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
        ctx.fillRect(w1 + gap + 8, 8, lbl2.length * 7.2 + 14, 20);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(lbl2, w1 + gap + 15, 22);
      }

      return encodeCanvasToReportJpeg(offscreen, 1600, 0.9)?.dataUrl ?? null;
    },
    [
      currentFrame,
      captureSnapshot,
      triangulation,
      clip.fps,
      aviLoaderCam1,
      aviLoaderCam2,
      videoUrlCam1,
      videoUrlCam2,
      tracks,
    ]
  );

  useEffect(() => {
    onRegisterBatchFrameExtractor?.(extractStereoFrameAt);
  }, [extractStereoFrameAt, onRegisterBatchFrameExtractor]);

  // Video Loaded Metadata Handlers (preserve user clip trims & use container FPS, never sensor FPS)
  const handleLoadedMetadataCam1 = useCallback(() => {
    const v = videoRefCam1.current;
    if (!v || isChunkedCam1) return;
    setCam1Error(null);
    v.muted = true;
    v.defaultMuted = true;
    mediaDiagnostics.logEvent('cam1', 'loadedmetadata', v);

    const width = v.videoWidth || 640;
    const height = v.videoHeight || 480;
    setCanvasSizeCam1({ width, height });

    const dur = v.duration;
    if (Number.isFinite(dur) && dur > 0) {
      const cFps = containerFps1Ref.current;
      const containerTotalFrames = Math.max(1, Math.round(dur * cFps));
      if (onHydrateCameraMetadata) {
        onHydrateCameraMetadata('cam1', { totalFrames: containerTotalFrames, playbackFps: cFps });
      } else {
        const maxFrameIdx = containerTotalFrames - 1;
        const isUninitializedDefault =
          !clip.userTrimmed &&
          (!clip.initialized || (clip.totalFrames === 10000 && clip.endFrame === 9999));

        if (isUninitializedDefault) {
          onUpdateClip({
            totalFrames: containerTotalFrames,
            startFrame: 0,
            endFrame: maxFrameIdx,
            playbackFps: cFps,
          });
        } else {
          const clampedStart = Math.max(0, Math.min(maxFrameIdx, clip.startFrame));
          const clampedEnd = Math.max(clampedStart, Math.min(maxFrameIdx, clip.endFrame));
          if (
            containerTotalFrames !== clip.totalFrames ||
            clampedStart !== clip.startFrame ||
            clampedEnd !== clip.endFrame
          ) {
            onUpdateClip({
              totalFrames: containerTotalFrames,
              startFrame: clampedStart,
              endFrame: clampedEnd,
            });
          }
        }
      }
    }
  }, [
    isChunkedCam1,
    clip.totalFrames,
    clip.startFrame,
    clip.endFrame,
    clip.userTrimmed,
    clip.initialized,
    onHydrateCameraMetadata,
    onUpdateClip,
  ]);

  const handleLoadedMetadataCam2 = useCallback(() => {
    const v = videoRefCam2.current;
    if (!v || isChunkedCam2) return;
    setCam2Error(null);
    v.muted = true;
    v.defaultMuted = true;
    mediaDiagnostics.logEvent('cam2', 'loadedmetadata', v);

    const width = v.videoWidth || 640;
    const height = v.videoHeight || 480;
    setCanvasSizeCam2({ width, height });

    const dur = v.duration;
    if (Number.isFinite(dur) && dur > 0) {
      const cFps2 = containerFps2Ref.current;
      const containerTotalFrames2 = Math.max(1, Math.round(dur * cFps2));
      if (onHydrateCameraMetadata) {
        onHydrateCameraMetadata('cam2', { totalFrames: containerTotalFrames2, playbackFps: cFps2 });
      } else {
        const maxFrameIdx2 = containerTotalFrames2 - 1;
        const existing = triangulation.clipCam2;
        const isUninitialized =
          !existing ||
          (!existing.userTrimmed &&
            (!existing.initialized || (existing.totalFrames === 10000 && existing.endFrame === 9999)));

        const nextStart = isUninitialized ? 0 : Math.max(0, Math.min(maxFrameIdx2, existing.startFrame));
        const nextEnd = isUninitialized
          ? maxFrameIdx2
          : Math.max(nextStart, Math.min(maxFrameIdx2, existing.endFrame));

        if (
          !existing ||
          existing.totalFrames !== containerTotalFrames2 ||
          existing.startFrame !== nextStart ||
          existing.endFrame !== nextEnd
        ) {
          onUpdateTriangulation({
            clipCam2: {
              ...clipCam2,
              startFrame: nextStart,
              endFrame: nextEnd,
              totalFrames: containerTotalFrames2,
              playbackFps: cFps2,
              initialized: true,
              ...(existing?.userTrimmed ? { userTrimmed: true } : {}),
            },
          });
        }
      }
    }
  }, [
    isChunkedCam2,
    triangulation.clipCam2,
    clipCam2,
    onHydrateCameraMetadata,
    onUpdateTriangulation,
  ]);

  // Attach SeekControllers whenever native <video> elements mount or media switches
  useEffect(() => {
    seekControllerCam1Ref.current.attach(!isChunkedCam1 && videoUrlCam1 ? videoRefCam1.current : null);
  }, [videoUrlCam1, isChunkedCam1]);

  useEffect(() => {
    seekControllerCam2Ref.current.attach(!isChunkedCam2 && videoUrlCam2 ? videoRefCam2.current : null);
  }, [videoUrlCam2, isChunkedCam2]);

  // Authoritative Play/Pause Toggles (driven strictly by DualFrameDecodeBarrier + Master Event-Time Clock)
  const handleTogglePlayBoth = useCallback(() => {
    if (isPlayingBoth) {
      dualBarrierRef.current.abort();
      setIsPlayingBoth(false);
      mediaDiagnostics.stopInvariantTracking('cam1');
      mediaDiagnostics.stopInvariantTracking('cam2');
      return;
    }
    if (eventSpanInfo.masterDurationSec <= 1e-9) return;
    if (videoRefCam1.current) videoRefCam1.current.pause();
    if (videoRefCam2.current) videoRefCam2.current.pause();
    setIsPlayingCam1(false);
    setIsPlayingCam2(false);

    if (
      currentFrameRef.current >= clip.endFrame &&
      currentFrameCam2Ref.current >= endFrameCam2
    ) {
      lastInternalCam1FrameRef.current = clip.startFrame;
      lastReportedFrameRef.current = clip.startFrame;
      onFrameChange(clip.startFrame);
      currentFrameCam2Ref.current = startFrameCam2;
      setCurrentFrameCam2(startFrameCam2);
      masterTestTimeRef.current = eventSpanInfo.minTauSec;
      setMasterTestTimeSec(eventSpanInfo.minTauSec);
    }
    setIsPlayingBoth(true);
  }, [
    isPlayingBoth,
    eventSpanInfo.masterDurationSec,
    eventSpanInfo.minTauSec,
    clip.startFrame,
    clip.endFrame,
    startFrameCam2,
    endFrameCam2,
    onFrameChange,
  ]);
  handleTogglePlayBothRef.current = handleTogglePlayBoth;

  const handleTogglePlayCam1 = useCallback(() => {
    if (isPlayingCam1) {
      dualBarrierRef.current.abort();
      setIsPlayingCam1(false);
      mediaDiagnostics.stopInvariantTracking('cam1');
      return;
    }
    if (clip.endFrame <= clip.startFrame) return;
    if (videoRefCam1.current) videoRefCam1.current.pause();
    if (videoRefCam2.current) videoRefCam2.current.pause();
    setIsPlayingBoth(false);
    setIsPlayingCam2(false);

    if (currentFrameRef.current >= clip.endFrame) {
      onFrameChange(clip.startFrame);
    }
    setIsPlayingCam1(true);
  }, [isPlayingCam1, clip.startFrame, clip.endFrame, onFrameChange]);

  const handleTogglePlayCam2 = useCallback(() => {
    if (isPlayingCam2) {
      dualBarrierRef.current.abort();
      setIsPlayingCam2(false);
      mediaDiagnostics.stopInvariantTracking('cam2');
      return;
    }
    if (endFrameCam2 <= startFrameCam2) return;
    if (videoRefCam1.current) videoRefCam1.current.pause();
    if (videoRefCam2.current) videoRefCam2.current.pause();
    setIsPlayingBoth(false);
    setIsPlayingCam1(false);

    if (currentFrameCam2Ref.current >= endFrameCam2 || currentFrameCam2Ref.current < startFrameCam2) {
      currentFrameCam2Ref.current = startFrameCam2;
      setCurrentFrameCam2(startFrameCam2);
    }
    setIsPlayingCam2(true);
  }, [isPlayingCam2, startFrameCam2, endFrameCam2]);

  const handlePlaybackSpeedChange = useCallback((newSpeed: number) => {
    setPlaybackSpeed(newSpeed);
  }, []);

  // Mutable playback/clip/sync config ref read inside runLockstep so frame updates or
  // live speed/loop/clip adjustments NEVER tear down or abort DualFrameDecodeBarrier (Fix C1).
  const playbackConfigRef = useRef({
    clip,
    clipCam2,
    fpsCam1,
    fpsCam2,
    syncMode,
    effectiveSubFrameResidualSec,
    syncAnchors,
    minTauSec: eventSpanInfo.minTauSec,
    maxTauSec: eventSpanInfo.maxTauSec,
    masterDurationSec: eventSpanInfo.masterDurationSec,
    playbackSpeed,
    isLooping,
    isChunkedCam1,
    isChunkedCam2,
    onFrameChange,
  });
  playbackConfigRef.current = {
    clip,
    clipCam2,
    fpsCam1,
    fpsCam2,
    syncMode,
    effectiveSubFrameResidualSec,
    syncAnchors,
    minTauSec: eventSpanInfo.minTauSec,
    maxTauSec: eventSpanInfo.maxTauSec,
    masterDurationSec: eventSpanInfo.masterDurationSec,
    playbackSpeed,
    isLooping,
    isChunkedCam1,
    isChunkedCam2,
    onFrameChange,
  };

  const renderOverlayRef = useRef<(canvas: HTMLCanvasElement | null, camId: 'cam1' | 'cam2') => void>(() => {});
  const wasPlayingBothRef = useRef<boolean>(false);
  const activePlaybackTauRef = useRef<number>(0);

  // Lockstep DualFrameDecodeBarrier Async Playback Engine (Play Both)
  // Keyed STRICTLY on [isPlayingBoth, aviLoaderCam1, aviLoaderCam2, videoUrlCam1, videoUrlCam2]
  // so frame commits NEVER abort or restart the decode barrier loop (Fix C1).
  useEffect(() => {
    if (!isPlayingBoth) {
      wasPlayingBothRef.current = false;
      return;
    }

    const startCfg = playbackConfigRef.current;
    // Initialize tauSec ONLY on the false -> true playback start edge (preserving negative pre-trigger tau < 0)
    if (!wasPlayingBothRef.current) {
      wasPlayingBothRef.current = true;
      let initialTau = masterTestTimeRef.current;
      if (!Number.isFinite(initialTau) || initialTau < startCfg.minTauSec - 1e-6) {
        initialTau = cameraFrameToEventTime(
          'cam1',
          currentFrameRef.current,
          startCfg.clip,
          startCfg.clipCam2,
          startCfg.syncMode,
          startCfg.effectiveSubFrameResidualSec,
          startCfg.syncAnchors
        );
      }
      if (initialTau >= startCfg.maxTauSec - 1e-6) {
        initialTau = startCfg.minTauSec;
      }
      activePlaybackTauRef.current = initialTau;
    }

    let cancelled = false;
    const barrier = dualBarrierRef.current;

    const decodeCam1 = async (targetF1: number): Promise<'decoded' | 'skipped' | 'error'> => {
      const cfg = playbackConfigRef.current;
      if (cfg.isChunkedCam1 && aviLoaderCam1?.metadata) {
        try {
          if (typeof aviLoaderCam1.getFrame === 'function') {
            const bmp = await aviLoaderCam1.getFrame(targetF1);
            if (!cancelled) {
              if (bmp) {
                aviBitmapCam1Ref.current = bmp;
                aviImageDataCam1Ref.current = null;
              } else {
                aviBitmapCam1Ref.current = null;
                aviImageDataCam1Ref.current = await aviLoaderCam1.getFrameImageData(targetF1);
              }
            }
            return 'decoded';
          }
          const img = await aviLoaderCam1.getFrameImageData(targetF1);
          if (!cancelled) {
            aviBitmapCam1Ref.current = null;
            aviImageDataCam1Ref.current = img;
          }
          return 'decoded';
        } catch {
          return 'error';
        }
      }
      if (!cfg.isChunkedCam1 && videoUrlCam1 && videoRefCam1.current) {
        const seekTime1 = Math.max(0.0005, targetF1 / containerFps1Ref.current);
        const outcome = await seekControllerCam1Ref.current.seek(seekTime1);
        return outcome === 'error' ? 'error' : outcome === 'skipped' ? 'skipped' : 'decoded';
      }
      return 'skipped';
    };

    const decodeCam2 = async (targetF2: number): Promise<'decoded' | 'skipped' | 'error'> => {
      const cfg = playbackConfigRef.current;
      if (cfg.isChunkedCam2 && aviLoaderCam2?.metadata) {
        try {
          if (typeof aviLoaderCam2.getFrame === 'function') {
            const bmp = await aviLoaderCam2.getFrame(targetF2);
            if (!cancelled) {
              if (bmp) {
                aviBitmapCam2Ref.current = bmp;
                aviImageDataCam2Ref.current = null;
              } else {
                aviBitmapCam2Ref.current = null;
                aviImageDataCam2Ref.current = await aviLoaderCam2.getFrameImageData(targetF2);
              }
            }
            return 'decoded';
          }
          const img = await aviLoaderCam2.getFrameImageData(targetF2);
          if (!cancelled) {
            aviBitmapCam2Ref.current = null;
            aviImageDataCam2Ref.current = img;
          }
          return 'decoded';
        } catch {
          return 'error';
        }
      }
      if (!cfg.isChunkedCam2 && videoUrlCam2 && videoRefCam2.current) {
        const seekTime2 = Math.max(0.0005, targetF2 / containerFps2Ref.current);
        const outcome = await seekControllerCam2Ref.current.seek(seekTime2);
        return outcome === 'error' ? 'error' : outcome === 'skipped' ? 'skipped' : 'decoded';
      }
      return 'skipped';
    };

    const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

    const runLockstep = async () => {
      let lastWallMs = performance.now();
      let tauSec = activePlaybackTauRef.current;

      while (!cancelled) {
        const cfg = playbackConfigRef.current;
        const primaryFps = Math.max(cfg.fpsCam1, cfg.fpsCam2);
        const frameBudgetMs = Math.max(
          12,
          Math.round(1000 / Math.min(60, Math.max(1, primaryFps * cfg.playbackSpeed)))
        );

        const mapped = mapEventTimeToCameraFrames(
          tauSec,
          cfg.clip,
          cfg.clipCam2,
          cfg.syncMode,
          cfg.effectiveSubFrameResidualSec,
          cfg.syncAnchors
        );

        const barrierRes = await barrier.acquireAndDecode(
          mapped.frameCam1,
          mapped.frameCam2,
          decodeCam1,
          decodeCam2
        );
        if (cancelled || barrierRes.aborted) break;

        // Paint BOTH cameras in lockstep immediately and commit synchronized frame state
        lastInternalCam1FrameRef.current = mapped.frameCam1;
        lastReportedFrameRef.current = mapped.frameCam1;
        currentFrameRef.current = mapped.frameCam1;
        currentFrameCam2Ref.current = mapped.frameCam2;
        masterTestTimeRef.current = mapped.tauSec;
        activePlaybackTauRef.current = mapped.tauSec;

        renderOverlayRef.current(canvasRefCam1.current, 'cam1');
        renderOverlayRef.current(canvasRefCam2.current, 'cam2');

        cfg.onFrameChange(mapped.frameCam1);
        setCurrentFrameCam2(mapped.frameCam2);
        setMasterTestTimeSec(mapped.tauSec);

        // Pace smoothly when hardware decode finishes faster than target frame interval
        const remainingWait = frameBudgetMs - barrierRes.elapsedMs;
        if (remainingWait > 2) {
          await sleep(remainingWait);
          if (cancelled) break;
        }

        const nowMs = performance.now();
        const wallDtSec = Math.max(1 / 120, Math.min(0.1, (nowMs - lastWallMs) / 1000));
        lastWallMs = nowMs;

        const latestCfg = playbackConfigRef.current;
        const latestPrimaryFps = Math.max(latestCfg.fpsCam1, latestCfg.fpsCam2);
        const stepSec = Math.max(
          1 / Math.max(1, latestPrimaryFps),
          computeAdaptiveClockStepSec(wallDtSec, latestPrimaryFps, latestCfg.playbackSpeed)
        );
        tauSec += stepSec;

        if (tauSec > latestCfg.maxTauSec + 1e-6) {
          if (latestCfg.isLooping) {
            tauSec = latestCfg.minTauSec;
          } else {
            activePlaybackTauRef.current = latestCfg.maxTauSec;
            setIsPlayingBoth(false);
            break;
          }
        }
        activePlaybackTauRef.current = tauSec;
      }
    };

    void runLockstep();

    return () => {
      cancelled = true;
      barrier.abort();
    };
  }, [isPlayingBoth, aviLoaderCam1, aviLoaderCam2, videoUrlCam1, videoUrlCam2]);

  // Solo Cam 1 / Solo Cam 2 RAF Ticker (independent single-camera transport)
  useEffect(() => {
    if (isPlayingBoth || (!isPlayingCam1 && !isPlayingCam2)) return;

    let rafId = 0;
    let lastTs: number | null = null;
    let soloCam1Float = Math.max(clip.startFrame, Math.min(clip.endFrame, currentFrameRef.current));
    let soloCam2Float = Math.max(startFrameCam2, Math.min(endFrameCam2, currentFrameCam2Ref.current));

    const tick = (now: number) => {
      if (lastTs === null) {
        lastTs = now;
        rafId = requestAnimationFrame(tick);
        return;
      }
      const realDtSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      if (isPlayingCam1) {
        const dtTest1 = computeAdaptiveClockStepSec(realDtSec, fpsCam1, playbackSpeed);
        soloCam1Float += dtTest1 * fpsCam1;
        if (soloCam1Float >= clip.endFrame) {
          if (isLooping) {
            soloCam1Float = clip.startFrame;
          } else {
            soloCam1Float = clip.endFrame;
            const finalF1 = clip.endFrame;
            if (finalF1 !== currentFrameRef.current) {
              lastReportedFrameRef.current = finalF1;
              onFrameChange(finalF1);
            }
            setIsPlayingCam1(false);
            return;
          }
        }
        const nextF1 = Math.max(clip.startFrame, Math.min(clip.endFrame, Math.floor(soloCam1Float)));
        if (nextF1 !== currentFrameRef.current) {
          lastReportedFrameRef.current = nextF1;
          onFrameChange(nextF1);
        }
      } else if (isPlayingCam2) {
        const dtTest2 = computeAdaptiveClockStepSec(realDtSec, fpsCam2, playbackSpeed);
        soloCam2Float += dtTest2 * fpsCam2;
        if (soloCam2Float >= endFrameCam2) {
          if (isLooping) {
            soloCam2Float = startFrameCam2;
          } else {
            soloCam2Float = endFrameCam2;
            currentFrameCam2Ref.current = endFrameCam2;
            setCurrentFrameCam2(endFrameCam2);
            setIsPlayingCam2(false);
            return;
          }
        }
        const nextF2 = Math.max(startFrameCam2, Math.min(endFrameCam2, Math.floor(soloCam2Float)));
        if (nextF2 !== currentFrameCam2Ref.current) {
          currentFrameCam2Ref.current = nextF2;
          setCurrentFrameCam2(nextF2);
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [
    isPlayingBoth,
    isPlayingCam1,
    isPlayingCam2,
    fpsCam1,
    fpsCam2,
    playbackSpeed,
    isLooping,
    clip.startFrame,
    clip.endFrame,
    startFrameCam2,
    endFrameCam2,
    onFrameChange,
  ]);

  // Route HTML5 <video> seeks independently per camera during paused scrubbing or solo playback
  // (Play Both uses DualFrameDecodeBarrier directly; splitting prevents reciprocal cross-camera seeks)
  useEffect(() => {
    if (isPlayingBoth) return;
    if (!isChunkedCam1 && videoUrlCam1 && videoRefCam1.current) {
      const seekTime1 = Math.max(0.0005, currentFrame / containerFps1);
      void seekControllerCam1Ref.current.seek(seekTime1);
    }
    lastReportedFrameRef.current = currentFrame;
  }, [isPlayingBoth, currentFrame, containerFps1, videoUrlCam1, isChunkedCam1]);

  useEffect(() => {
    if (isPlayingBoth) return;
    if (!isChunkedCam2 && videoUrlCam2 && videoRefCam2.current) {
      const seekTime2 = Math.max(0.0005, currentFrameCam2 / containerFps2);
      void seekControllerCam2Ref.current.seek(seekTime2);
    }
  }, [isPlayingBoth, currentFrameCam2, containerFps2, videoUrlCam2, isChunkedCam2]);

  // Safe video reload ONLY when videoUrlCam1 changes (never re-runs on frame or FPS changes)
  useEffect(() => {
    const v1 = videoRefCam1.current;
    seekControllerCam1Ref.current.cancel();
    if (v1 && videoUrlCam1 && !isChunkedCam1) {
      v1.pause();
      setIsPlayingBoth(false);
      setIsPlayingCam1(false);
      mediaDiagnostics.stopInvariantTracking('cam1');
      setCam1Error(null);
      v1.muted = true;
      v1.defaultMuted = true;
      seekControllerCam1Ref.current.attach(v1);

      const handleReady = () => {
        mediaDiagnostics.logEvent('cam1', 'loadeddata', v1);
        const targetTime = Math.max(0.0005, currentFrameRef.current / containerFps1Ref.current);
        void seekControllerCam1Ref.current.seek(targetTime);
      };

      v1.addEventListener('loadeddata', handleReady, { once: true });
      try {
        v1.load();
      } catch {
        // ignore
      }

      return () => {
        seekControllerCam1Ref.current.cancel();
        v1.removeEventListener('loadeddata', handleReady);
      };
    }
    return undefined;
  }, [videoUrlCam1]);

  // Safe video reload ONLY when videoUrlCam2 changes (fixes Audit 2 Cam 2 freeze bug)
  useEffect(() => {
    const v2 = videoRefCam2.current;
    seekControllerCam2Ref.current.cancel();
    if (v2 && videoUrlCam2 && !isChunkedCam2) {
      v2.pause();
      setIsPlayingBoth(false);
      setIsPlayingCam2(false);
      mediaDiagnostics.stopInvariantTracking('cam2');
      setCam2Error(null);
      v2.muted = true;
      v2.defaultMuted = true;
      seekControllerCam2Ref.current.attach(v2);

      const handleReady = () => {
        mediaDiagnostics.logEvent('cam2', 'loadeddata', v2);
        const targetTime = Math.max(0.0005, currentFrameCam2Ref.current / containerFps2Ref.current);
        void seekControllerCam2Ref.current.seek(targetTime);
      };

      v2.addEventListener('loadeddata', handleReady, { once: true });
      try {
        v2.load();
      } catch {
        // ignore
      }

      return () => {
        seekControllerCam2Ref.current.cancel();
        v2.removeEventListener('loadeddata', handleReady);
      };
    }
    return undefined;
  }, [videoUrlCam2]);

  // Cleanup on unmount
  useEffect(() => {
    const ctrl1 = seekControllerCam1Ref.current;
    const ctrl2 = seekControllerCam2Ref.current;
    return () => {
      ctrl1.dispose();
      ctrl2.dispose();
      const v1 = videoRefCam1.current;
      if (v1) {
        v1.pause();
        try {
          v1.removeAttribute('src');
          v1.load();
        } catch {
          // ignore
        }
      }
      const v2 = videoRefCam2.current;
      if (v2) {
        v2.pause();
        try {
          v2.removeAttribute('src');
          v2.load();
        } catch {
          // ignore
        }
      }
      mediaDiagnostics.stopInvariantTracking('cam1');
      mediaDiagnostics.stopInvariantTracking('cam2');
    };
  }, []);

  // Render on Cam 1 & Cam 2 canvases
  const renderOverlay = useCallback(
    (canvas: HTMLCanvasElement | null, camId: 'cam1' | 'cam2') => {
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const { width, height } = canvas;
      const camZoom = camId === 'cam1' ? zoomCam1 : zoomCam2;
      ctx.clearRect(0, 0, width, height);
      ctx.imageSmoothingEnabled = camZoom < 3.0;

      // 0. Paint video frame or Zero-Copy Universal Demuxer frame directly to canvas if present
      if (camId === 'cam1') {
        if (isChunkedCam1 && aviLoaderCam1?.metadata) {
          if (aviBitmapCam1Ref.current) {
            try {
              ctx.drawImage(aviBitmapCam1Ref.current, 0, 0, width, height);
            } catch {
              // ignore
            }
          } else if (aviImageDataCam1Ref.current) {
            try {
              ctx.putImageData(aviImageDataCam1Ref.current, 0, 0);
            } catch {
              // ignore
            }
          }
        } else if (videoRefCam1.current && videoRefCam1.current.readyState >= 2) {
          try {
            ctx.drawImage(videoRefCam1.current, 0, 0, width, height);
          } catch {
            // ignore
          }
        }
      } else if (camId === 'cam2') {
        if (isChunkedCam2 && aviLoaderCam2?.metadata) {
          if (aviBitmapCam2Ref.current) {
            try {
              ctx.drawImage(aviBitmapCam2Ref.current, 0, 0, width, height);
            } catch {
              // ignore
            }
          } else if (aviImageDataCam2Ref.current) {
            try {
              ctx.putImageData(aviImageDataCam2Ref.current, 0, 0);
            } catch {
              // ignore
            }
          }
        } else if (videoRefCam2.current && videoRefCam2.current.readyState >= 2) {
          try {
            ctx.drawImage(videoRefCam2.current, 0, 0, width, height);
          } catch {
            // ignore
          }
        }
      }

      // 1. Draw origin crosshair & coordinate axes for this camera (honoring independent axisAngleRad tilt)
      const origin = camId === 'cam1' ? triangulation.originCam1 : triangulation.originCam2;
      const axisTiltRad =
        camId === 'cam1'
          ? triangulation.cam1Metric?.axisAngleRad || 0
          : triangulation.cam2Metric?.axisAngleRad || 0;
      const cosA = Math.cos(axisTiltRad);
      const sinA = Math.sin(axisTiltRad);
      const axLen = 28;
      ctx.strokeStyle = camId === 'cam1' ? 'rgba(30, 58, 95, 0.85)' : 'rgba(5, 150, 105, 0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      // +X / +Z axis rotated by axisTiltRad (matching pixelToWorld sign convention)
      ctx.moveTo(origin.x - axLen * cosA, origin.y + axLen * sinA);
      ctx.lineTo(origin.x + axLen * cosA, origin.y - axLen * sinA);
      // +Y axis rotated by axisTiltRad
      ctx.moveTo(origin.x + axLen * sinA, origin.y + axLen * cosA);
      ctx.lineTo(origin.x - axLen * sinA, origin.y - axLen * cosA);
      ctx.stroke();

      // Axis labels
      ctx.fillStyle = camId === 'cam1' ? '#1e3a5f' : '#047857';
      ctx.font = 'bold 11px monospace';
      ctx.fillText(
        camId === 'cam1' ? '+X' : '+Z',
        origin.x + (axLen + 4) * cosA,
        origin.y - (axLen + 4) * sinA + 4
      );
      ctx.fillText(
        '+Y',
        origin.x - (axLen + 4) * sinA - 6,
        origin.y - (axLen + 4) * cosA
      );

      // 1b. Interactive Calibration Stick (100mm / shock sticker / known reference)
      const calStick = camId === 'cam1' ? calStickCam1 : calStickCam2;
      if (calStick.visible) {
        const { pointA, pointB, realLength } = calStick;
        const color = camId === 'cam1' ? '#2563eb' : '#059669';
        const colorLight = camId === 'cam1' ? '#93c5fd' : '#6ee7b7';

        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.5;

        // Line connecting stick endpoints
        ctx.beginPath();
        ctx.moveTo(pointA.x, pointA.y);
        ctx.lineTo(pointB.x, pointB.y);
        ctx.stroke();

        // End handles (crosshair & circles)
        [pointA, pointB].forEach((pt) => {
          ctx.strokeStyle = colorLight;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(pt.x - 9, pt.y);
          ctx.lineTo(pt.x + 9, pt.y);
          ctx.moveTo(pt.x, pt.y - 9);
          ctx.lineTo(pt.x, pt.y + 9);
          ctx.stroke();

          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 5.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        });

        // Middle metric readout badge
        const pxDist = Math.hypot(pointB.x - pointA.x, pointB.y - pointA.y);
        const scaleVal = Math.max(1, Math.round(pxDist / realLength));
        const midX = (pointA.x + pointB.x) / 2;
        const midY = (pointA.y + pointB.y) / 2;
        const text = `${pxDist.toFixed(1)}px = ${(realLength * 1000).toFixed(0)}mm (${scaleVal} px/m)`;

        ctx.font = 'bold 11px monospace';
        const textMetrics = ctx.measureText(text);
        const padding = 6;
        const bgW = textMetrics.width + padding * 2;
        const bgH = 18;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(midX - bgW / 2, midY - bgH / 2 - 14, bgW, bgH);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(midX - bgW / 2, midY - bgH / 2 - 14, bgW, bgH);

        ctx.fillStyle = color;
        ctx.fillText(text, midX - textMetrics.width / 2, midY - 14 + 4);
        ctx.restore();
      }

      // 2. Trajectory lines (prefer separated raw per-camera stream when populated, else fused steps)
      const rawCamObs = camId === 'cam1' ? activeTrack.stepsCam1 : activeTrack.stepsCam2;
      const hasRawStream = Boolean(rawCamObs && rawCamObs.length > 0);
      if (showTrails) {
        if (hasRawStream && rawCamObs!.length > 1) {
          const sortedCamObs = [...rawCamObs!].sort((a, b) => a.frame - b.frame);
          ctx.strokeStyle = activeTrack.color || '#3b82f6';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          let startedRaw = false;
          sortedCamObs.forEach((obs) => {
            if (obs.valid === false || obs.tracking?.status === 'occluded') {
              startedRaw = false;
              return;
            }
            if (!startedRaw) {
              ctx.moveTo(obs.px, obs.py);
              startedRaw = true;
            } else {
              ctx.lineTo(obs.px, obs.py);
            }
          });
          ctx.stroke();
        } else if (steps.length > 1) {
          ctx.strokeStyle = activeTrack.color || '#3b82f6';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          let started = false;
          for (const s of steps) {
            const pt = camId === 'cam1' ? s.cam1 : s.cam2;
            if (!pt || s.valid === false) {
              started = false;
              continue;
            }
            if (!started) {
              ctx.moveTo(pt.px, pt.py);
              started = true;
            } else {
              ctx.lineTo(pt.px, pt.py);
            }
          }
          ctx.stroke();
        }
      }

      // 3. Draw Reticles for tracked points on this camera
      const activeCamFrame = camId === 'cam1' ? currentFrame : currentFrameCam2;
      if (hasRawStream) {
        rawCamObs!.forEach((obs) => {
          const isCur = obs.frame === activeCamFrame;
          const trkDiag = obs.tracking;
          const statusColor =
            trkDiag?.source === 'manual'
              ? '#06b6d4'
              : trkDiag?.status === 'occluded' || trkDiag?.status === 'failed' || obs.valid === false
                ? '#ef4444'
                : trkDiag?.status === 'low_conf'
                  ? '#f59e0b'
                  : trkDiag?.status === 'ok'
                    ? '#10b981'
                    : activeTrack.color || '#3b82f6';
          ctx.strokeStyle = isCur && !trkDiag ? '#ef4444' : statusColor;
          ctx.lineWidth = isCur ? 2.2 : 1.3;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.arc(obs.px, obs.py, isCur ? 6.5 : 4, 0, Math.PI * 2);
          ctx.stroke();

          const tick = isCur ? 12 : 7;
          const gap = isCur ? 3.5 : 2;
          ctx.beginPath();
          ctx.moveTo(obs.px - tick, obs.py);
          ctx.lineTo(obs.px - gap, obs.py);
          ctx.moveTo(obs.px + gap, obs.py);
          ctx.lineTo(obs.px + tick, obs.py);
          ctx.moveTo(obs.px, obs.py - tick);
          ctx.lineTo(obs.px, obs.py - gap);
          ctx.moveTo(obs.px, obs.py + gap);
          ctx.lineTo(obs.px, obs.py + tick);
          ctx.stroke();

          if (isCur) {
            ctx.fillStyle = statusColor;
            ctx.font = 'bold 10px monospace';
            const statusSuffix =
              trkDiag?.status === 'occluded'
                ? ' [OCCL]'
                : trkDiag?.status === 'low_conf'
                  ? ' [LOW]'
                  : trkDiag?.source === 'manual'
                    ? ' [MAN]'
                    : '';
            ctx.fillText(`F#${obs.frame}${statusSuffix}`, obs.px + 10, obs.py - 10);
          }
        });
      }

      steps.forEach((s) => {
        const pt = camId === 'cam1' ? s.cam1 : s.cam2;
        if (!pt) return;
        const isInterpolated = camId === 'cam2' ? s.isInterpolatedCam2 : s.isInterpolatedCam1;
        // Skip non-interpolated points if already drawn from separated rawCamObs
        if (hasRawStream && !isInterpolated) return;

        const isCur =
          camId === 'cam1'
            ? (s.sourceCam1Frame ?? s.frame) === currentFrame
            : (s.sourceCam2Frame ?? s.cam2Frame ?? s.frame) === currentFrameCam2;

        // Reticle colors
        const strokeColor = isCur ? '#ef4444' : isInterpolated ? '#d97706' : (activeTrack.color || '#3b82f6');
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = isCur ? 2 : 1.2;

        if (isInterpolated) {
          ctx.setLineDash([3, 2]);
        } else {
          ctx.setLineDash([]);
        }

        // Center reticle ring
        ctx.beginPath();
        ctx.arc(pt.px, pt.py, isCur ? 6.5 : 4, 0, Math.PI * 2);
        ctx.stroke();

        // Crosshair reticle ticks
        const tick = isCur ? 12 : 7;
        const gap = isCur ? 3.5 : 2;
        ctx.beginPath();
        ctx.moveTo(pt.px - tick, pt.py);
        ctx.lineTo(pt.px - gap, pt.py);
        ctx.moveTo(pt.px + gap, pt.py);
        ctx.lineTo(pt.px + tick, pt.py);
        ctx.moveTo(pt.px, pt.py - tick);
        ctx.lineTo(pt.px, pt.py - gap);
        ctx.moveTo(pt.px, pt.py + gap);
        ctx.lineTo(pt.px, pt.py + tick);
        ctx.stroke();
        ctx.setLineDash([]);

        // Point label
        if (isCur) {
          ctx.fillStyle = '#ef4444';
          ctx.font = 'bold 10px monospace';
          const labelText = isInterpolated
            ? `P#${s.frame} [PCHIP]`
            : `P#${s.frame}`;
          ctx.fillText(labelText, pt.px + 10, pt.py - 10);
        }
      });

      // 4. Epipolar horizontal reference alignment line when hovering the other camera
      if (activeCameraHover && activeCameraHover !== camId && mouseCoord) {
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.75)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(0, mouseCoord.y);
        ctx.lineTo(width, mouseCoord.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 5. Crisp 1px Sensor Pixel Grid at High Zoom (>= 800%) for Sub-Pixel Stereo Centroiding
      const camPan = camId === 'cam1' ? panCam1 : panCam2;
      const camCont = camId === 'cam1' ? containerRefCam1.current : containerRefCam2.current;
      if (camZoom >= 8.0) {
        const contW = camCont?.clientWidth || width;
        const contH = camCont?.clientHeight || height;
        const startPx = Math.max(0, Math.floor(-camPan.x / camZoom));
        const endPx = Math.min(width, Math.ceil((contW - camPan.x) / camZoom));
        const startPy = Math.max(0, Math.floor(-camPan.y / camZoom));
        const endPy = Math.min(height, Math.ceil((contH - camPan.y) / camZoom));

        ctx.save();
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.32)';
        ctx.lineWidth = Math.max(0.04, 1 / camZoom);
        ctx.beginPath();
        for (let x = startPx; x <= endPx; x += 1) {
          ctx.moveTo(x, startPy);
          ctx.lineTo(x, endPy);
        }
        for (let y = startPy; y <= endPy; y += 1) {
          ctx.moveTo(startPx, y);
          ctx.lineTo(endPx, y);
        }
        ctx.stroke();
        ctx.restore();
      }
    },
    [
      triangulation,
      steps,
      activeTrack.stepsCam1,
      activeTrack.stepsCam2,
      currentFrame,
      currentFrameCam2,
      showTrails,
      activeTrack.color,
      activeCameraHover,
      mouseCoord,
      calStickCam1,
      calStickCam2,
      zoomCam1,
      zoomCam2,
      panCam1,
      panCam2,
    ]
  );

  renderOverlayRef.current = renderOverlay;

  // Synchronous canvas overlay repaint on frame, pointer, zoom, or track state change (Fix H1)
  useEffect(() => {
    renderOverlay(canvasRefCam1.current, 'cam1');
    renderOverlay(canvasRefCam2.current, 'cam2');
  }, [
    renderOverlay,
    currentFrame,
    currentFrameCam2,
    steps,
    canvasSizeCam1,
    canvasSizeCam2,
    calStickCam1,
    calStickCam2,
  ]);

  // Decode frame on demand for Camera 1 when aviLoaderCam1 (UnifiedFrameSource) is active.
  // Decoupled from mouse/zoom/overlay renders and paused during lockstep Play Both (Fix H1).
  useEffect(() => {
    if (!isChunkedCam1 || !aviLoaderCam1?.metadata) {
      aviBitmapCam1Ref.current = null;
      aviImageDataCam1Ref.current = null;
      return;
    }
    if (isPlayingBoth) return;
    setCam1Error(null);
    setCanvasSizeCam1({
      width: aviLoaderCam1.metadata.width || 640,
      height: aviLoaderCam1.metadata.height || 480,
    });
    let cancelled = false;
    aviLoaderCam1
      .getFrame(currentFrame)
      .then(async (bmp) => {
        if (cancelled) return;
        if (bmp) {
          aviBitmapCam1Ref.current = bmp;
          aviImageDataCam1Ref.current = null;
        } else {
          aviBitmapCam1Ref.current = null;
          aviImageDataCam1Ref.current = await aviLoaderCam1.getFrameImageData(currentFrame);
        }
        if (!cancelled) {
          renderOverlayRef.current(canvasRefCam1.current, 'cam1');
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isChunkedCam1, aviLoaderCam1, currentFrame, toneMapRevCam1, isPlayingBoth]);

  // Decode frame on demand for Camera 2 when aviLoaderCam2 (UnifiedFrameSource) is active.
  // Decoupled from mouse/zoom/overlay renders and paused during lockstep Play Both (Fix H1).
  useEffect(() => {
    if (!isChunkedCam2 || !aviLoaderCam2?.metadata) {
      aviBitmapCam2Ref.current = null;
      aviImageDataCam2Ref.current = null;
      return;
    }
    if (isPlayingBoth) return;
    setCam2Error(null);
    setCanvasSizeCam2({
      width: aviLoaderCam2.metadata.width || 640,
      height: aviLoaderCam2.metadata.height || 480,
    });
    let cancelled = false;
    aviLoaderCam2
      .getFrame(currentFrameCam2)
      .then(async (bmp) => {
        if (cancelled) return;
        if (bmp) {
          aviBitmapCam2Ref.current = bmp;
          aviImageDataCam2Ref.current = null;
        } else {
          aviBitmapCam2Ref.current = null;
          aviImageDataCam2Ref.current = await aviLoaderCam2.getFrameImageData(currentFrameCam2);
        }
        if (!cancelled) {
          renderOverlayRef.current(canvasRefCam2.current, 'cam2');
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isChunkedCam2, aviLoaderCam2, currentFrameCam2, toneMapRevCam2, isPlayingBoth]);

  // Video element repaint listener so paused frames always draw on Cam 1 & Cam 2
  useEffect(() => {
    const v1 = videoRefCam1.current;
    const v2 = videoRefCam2.current;

    const onRepaintCam1 = () => {
      renderOverlay(canvasRefCam1.current, 'cam1');
    };
    const onRepaintCam2 = () => {
      renderOverlay(canvasRefCam2.current, 'cam2');
    };

    v1?.addEventListener('seeked', onRepaintCam1);
    v1?.addEventListener('loadeddata', onRepaintCam1);
    v1?.addEventListener('canplay', onRepaintCam1);
    v1?.addEventListener('timeupdate', onRepaintCam1);

    v2?.addEventListener('seeked', onRepaintCam2);
    v2?.addEventListener('loadeddata', onRepaintCam2);
    v2?.addEventListener('canplay', onRepaintCam2);
    v2?.addEventListener('timeupdate', onRepaintCam2);

    return () => {
      v1?.removeEventListener('seeked', onRepaintCam1);
      v1?.removeEventListener('loadeddata', onRepaintCam1);
      v1?.removeEventListener('canplay', onRepaintCam1);
      v1?.removeEventListener('timeupdate', onRepaintCam1);

      v2?.removeEventListener('seeked', onRepaintCam2);
      v2?.removeEventListener('loadeddata', onRepaintCam2);
      v2?.removeEventListener('canplay', onRepaintCam2);
      v2?.removeEventListener('timeupdate', onRepaintCam2);
    };
  }, [renderOverlay]);

  // Convert client mouse event to sub-pixel camera coordinate (u, v)
  const getStereoCanvasCoords = (
    e: React.MouseEvent<HTMLCanvasElement>,
    camId: 'cam1' | 'cam2'
  ) => {
    const canvas = camId === 'cam1' ? canvasRefCam1.current : canvasRefCam2.current;
    if (!canvas) return { px: 0, py: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const rawPx = (e.clientX - rect.left) * scaleX;
    const rawPy = (e.clientY - rect.top) * scaleY;
    const px = Number(Math.max(0, Math.min(canvas.width, rawPx)).toFixed(2));
    const py = Number(Math.max(0, Math.min(canvas.height, rawPy)).toFixed(2));
    return { px, py };
  };

  // Place or update a 3D Stereo point on Cam 1 or Cam 2
  // Routes strictly to separated per-camera streams (stepsCam1 / stepsCam2) when onRecordStereoObservation is wired,
  // preventing the Frame 19 -> Frame 71 cross-camera collision bug.
  const commitStereoPointAtFrame = (
    camId: 'cam1' | 'cam2',
    px: number,
    py: number,
    targetFrame: number,
    allowAutoAdvance: boolean
  ) => {
    if (onRecordStereoObservation) {
      // Fix C7: Honor explicit targetFrame for BOTH Cam 1 and Cam 2 (critical when dragging an earlier Cam 2 point)
      const obsFrame = targetFrame;
      const ptsArr = camId === 'cam1' ? clip.frameTimestampsSec : clipCam2.frameTimestampsSec;
      const ptsSec =
        ptsArr && obsFrame >= 0 && obsFrame < ptsArr.length && Number.isFinite(ptsArr[obsFrame])
          ? ptsArr[obsFrame]
          : undefined;

      onRecordStereoObservation(camId, {
        frame: obsFrame,
        px,
        py,
        ...(ptsSec !== undefined ? { ptsSec } : {}),
      });

      if (allowAutoAdvance && autoAdvance) {
        if (camId === 'cam1') {
          if (currentFrame + clip.stepSize <= clip.endFrame) {
            onFrameChange(currentFrame + clip.stepSize);
          }
        } else {
          if (currentFrameCam2 + clipCam2.stepSize <= endFrameCam2) {
            const nextF2 = currentFrameCam2 + clipCam2.stepSize;
            currentFrameCam2Ref.current = nextF2;
            setCurrentFrameCam2(nextF2);
          }
        }
      }
      return;
    }

    const t1Frame = camId === 'cam1' ? targetFrame : currentFrame;
    const t2Frame = camId === 'cam2' ? targetFrame : currentFrameCam2;
    const t1 = frameToPhysicalTestTime(t1Frame, anchorCam1, fpsCam1) + (clip.startTime || 0);
    const t2 = frameToPhysicalTestTime(t2Frame, anchorCam2, fpsCam2) + (clipCam2.startTime || 0);
    const existing = steps.find((s) => s.frame === t1Frame);

    let newCam1 = existing?.cam1 || null;
    let newCam2 = existing?.cam2 || null;
    let isInterpolatedCam1 = false;
    let isInterpolatedCam2 = false;
    let temporalDelta = 0;

    if (camId === 'cam1') {
      newCam1 = { px, py };
    } else {
      newCam2 = { px, py };
    }

    if (newCam1 && !newCam2) {
      const cam2Samples = steps
        .filter((s) => s.cam2)
        .map((s) => {
          const f2 =
            s.cam2Frame ??
            mapCam1ToCam2(
              s.frame,
              anchorCam1,
              anchorCam2,
              fpsCam1,
              fpsCam2,
              totalFramesCam2,
              startFrameCam2,
              endFrameCam2
            ).frameCam2;
          const sampleT2 =
            s.cam2Time !== undefined && Number.isFinite(s.cam2Time)
              ? s.cam2Time
              : frameToPhysicalTestTime(f2, anchorCam2, fpsCam2) + (clipCam2.startTime || 0);
          return {
            time: sampleT2,
            px: s.cam2!.px,
            py: s.cam2!.py,
            frame: f2,
          };
        });

      if (cam2Samples.length > 0) {
        const interpResult = interpolateCameraCoordinates(
          cam2Samples,
          t1,
          triangulation.temporalInterpolation || 'cubic-spline'
        );
        if (interpResult) {
          newCam2 = {
            px: Number(interpResult.px.toFixed(2)),
            py: Number(interpResult.py.toFixed(2)),
          };
          isInterpolatedCam2 = !interpResult.isExact;
          temporalDelta = interpResult.timeDelta;
        }
      }
    } else if (newCam2 && !newCam1) {
      const cam1Samples = steps
        .filter((s) => s.cam1)
        .map((s) => {
          const sampleT1 =
            s.cam1Time !== undefined && Number.isFinite(s.cam1Time)
              ? s.cam1Time
              : frameToPhysicalTestTime(s.frame, anchorCam1, fpsCam1) + (clip.startTime || 0);
          return {
            time: sampleT1,
            px: s.cam1!.px,
            py: s.cam1!.py,
            frame: s.frame,
          };
        });

      if (cam1Samples.length > 0) {
        const interpResult = interpolateCameraCoordinates(
          cam1Samples,
          t2,
          triangulation.temporalInterpolation || 'cubic-spline'
        );
        if (interpResult) {
          newCam1 = {
            px: Number(interpResult.px.toFixed(2)),
            py: Number(interpResult.py.toFixed(2)),
          };
          isInterpolatedCam1 = !interpResult.isExact;
          temporalDelta = interpResult.timeDelta;
        }
      }
    }

    let worldX = existing?.x ?? 0;
    let worldY = existing?.y ?? 0;
    let worldZ = existing?.z ?? 0;
    let residual: number | null = null;
    let stepRejected = false;

    if (newCam1 && newCam2) {
      const dltRes = resolveCalibratedDLTMatrices(triangulation);
      if (dltRes.valid && dltRes.dltCam1 && dltRes.dltCam2) {
        const tri = triangulateDLT(
          newCam1.px,
          newCam1.py,
          dltRes.dltCam1,
          newCam2.px,
          newCam2.py,
          dltRes.dltCam2
        );
        if (tri) {
          worldX = tri.x;
          worldY = tri.y;
          worldZ = tri.z;
          residual = tri.residual;
        } else {
          stepRejected = true;
          worldX = NaN;
          worldY = NaN;
          worldZ = NaN;
          residual = null;
        }
      } else {
        stepRejected = true;
        worldX = NaN;
        worldY = NaN;
        worldZ = NaN;
        residual = null;
      }
    } else if (camId === 'cam1') {
      worldX = (px - triangulation.originCam1.x) / triangulation.pixelsPerMeterCam1;
      worldY = (triangulation.originCam1.y - py) / triangulation.pixelsPerMeterCam1;
    } else if (camId === 'cam2') {
      worldZ = (px - triangulation.originCam2.x) / triangulation.pixelsPerMeterCam2;
      worldY = (triangulation.originCam2.y - py) / triangulation.pixelsPerMeterCam2;
    }

    const newPointStep: PointStep = {
      frame: targetFrame,
      time: t1,
      px: newCam1 ? newCam1.px : px,
      py: newCam1 ? newCam1.py : py,
      cam1: newCam1,
      cam2: newCam2,
      cam1Px: newCam1?.px,
      cam1Py: newCam1?.py,
      cam2Px: newCam2?.px,
      cam2Py: newCam2?.py,
      cam1Time: t1,
      cam2Time: t2,
      cam2Frame: currentFrameCam2,
      isInterpolatedCam1,
      isInterpolatedCam2,
      rejected: stepRejected || undefined,
      temporalDeltaSeconds: temporalDelta,
      x: worldX,
      y: worldY,
      z: worldZ,
      residual: residual ?? undefined,
      triangulationResidual: residual,
      reconstructionError3D: existing?.reconstructionError3D ?? null,
      referenceX: existing?.referenceX ?? null,
      referenceY: existing?.referenceY ?? null,
      referenceZ: existing?.referenceZ ?? null,
    };

    onAddPoint3D(newPointStep);

    if (allowAutoAdvance && autoAdvance && newCam1 && newCam2) {
      if (currentFrame + clip.stepSize <= clip.endFrame) {
        onFrameChange(currentFrame + clip.stepSize);
      }
    }
  };

  // Handle Mouse Down for Panning, Dragging Calibration Handles, Origin, or Sub-Pixel Point Marking
  const handleMouseDown = (
    e: React.MouseEvent<HTMLCanvasElement>,
    camId: 'cam1' | 'cam2'
  ) => {
    const curPan = camId === 'cam1' ? panCam1 : panCam2;
    const camZoom = camId === 'cam1' ? zoomCam1 : zoomCam2;

    // 0. Right-click (2), Middle-click (1), or Spacebar held -> Immediate Pan
    if (e.button === 2 || e.button === 1 || isSpacePressed) {
      e.preventDefault();
      e.stopPropagation();
      if (isSpacePressed) {
        spaceUsedForPanRef.current = true;
      }
      if (camId === 'cam1') {
        setIsPanningCam1(true);
        panStartCam1Ref.current = { x: e.clientX - curPan.x, y: e.clientY - curPan.y };
      } else {
        setIsPanningCam2(true);
        panStartCam2Ref.current = { x: e.clientX - curPan.x, y: e.clientY - curPan.y };
      }
      return;
    }

    if (e.button !== 0) return;

    const { px, py } = getStereoCanvasCoords(e, camId);
    const hitRadius = Math.max(2.5, 16 / Math.max(0.5, camZoom));

    if (!e.shiftKey && !isShiftPressed) {
      const stick = camId === 'cam1' ? calStickCam1 : calStickCam2;
      if (stick.visible) {
        if (Math.hypot(px - stick.pointA.x, py - stick.pointA.y) < hitRadius) {
          onBeginHistoryAction?.(`Move ${camId.toUpperCase()} Calibration Handle A`);
          setDragStickTarget({ camId, type: 'ptA' });
          return;
        }
        if (Math.hypot(px - stick.pointB.x, py - stick.pointB.y) < hitRadius) {
          onBeginHistoryAction?.(`Move ${camId.toUpperCase()} Calibration Handle B`);
          setDragStickTarget({ camId, type: 'ptB' });
          return;
        }
      }

      const origin = camId === 'cam1' ? triangulation.originCam1 : triangulation.originCam2;
      if (Math.hypot(px - origin.x, py - origin.y) < hitRadius) {
        onBeginHistoryAction?.(`Move ${camId.toUpperCase()} Origin`);
        setDragStickTarget({ camId, type: 'origin' });
        return;
      }

      // Check existing marked point on this camera's own native stream (Fix C7)
      const ptRadius = Math.max(2.0, 10 / Math.max(0.5, camZoom));
      const hitPoint = resolveStereoHitTestPoint(camId, px, py, ptRadius, activeTrack);
      if (hitPoint) {
        onBeginHistoryAction?.(`Drag ${camId.toUpperCase()} Point F#${hitPoint.frame}`);
        setDragStickTarget({ camId, type: 'point', frame: hitPoint.frame });
        if (camId === 'cam1') {
          onFrameChange(hitPoint.frame);
        } else {
          currentFrameCam2Ref.current = hitPoint.frame;
          setCurrentFrameCam2(hitPoint.frame);
        }
        return;
      }
    }

    // Holding Shift -> Immediate Sub-Pixel Stereo Point Mark on this camera's own current frame
    if (e.shiftKey || isShiftPressed) {
      const nativeFrame = camId === 'cam1' ? currentFrame : currentFrameCam2;
      commitStereoPointAtFrame(camId, px, py, nativeFrame, true);
      return;
    }

    // Left-click on empty canvas without Shift: start potential Pan gesture (<3px click vs >=3px drag pan)
    pointerGestureRef.current = {
      active: true,
      camId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: curPan.x,
      startPanY: curPan.y,
      moved: false,
    };
  };

  const handleMouseUp = (
    e: React.MouseEvent<HTMLCanvasElement>,
    camId?: 'cam1' | 'cam2'
  ) => {
    if (pointerGestureRef.current?.active) {
      const gesture = pointerGestureRef.current;
      pointerGestureRef.current = null;
      setIsPanningCam1(false);
      setIsPanningCam2(false);

      if (!gesture.moved && camId) {
        if (requireShiftToMark) {
          setShowShiftWarning(true);
          if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
          warningTimerRef.current = setTimeout(() => setShowShiftWarning(false), 2600);
        } else {
          const { px, py } = getStereoCanvasCoords(e, camId);
          const nativeFrame = camId === 'cam1' ? currentFrame : currentFrameCam2;
          commitStereoPointAtFrame(camId, px, py, nativeFrame, true);
        }
      }
      return;
    }

    setIsPanningCam1(false);
    setIsPanningCam2(false);
    setDragStickTarget(null);
  };

  // Handle Mouse movement on canvas with sub-pixel coordinate scaling & smooth pan
  const handleMouseMove = (
    e: React.MouseEvent<HTMLCanvasElement>,
    camId: 'cam1' | 'cam2'
  ) => {
    const { px, py } = getStereoCanvasCoords(e, camId);
    setMouseCoord({ x: px, y: py });

    if (pointerGestureRef.current?.active && pointerGestureRef.current.camId === camId) {
      const dx = e.clientX - pointerGestureRef.current.startClientX;
      const dy = e.clientY - pointerGestureRef.current.startClientY;
      if (Math.hypot(dx, dy) >= 3 || pointerGestureRef.current.moved) {
        pointerGestureRef.current.moved = true;
        if (camId === 'cam1') {
          if (!isPanningCam1) setIsPanningCam1(true);
          setPanCam1({
            x: pointerGestureRef.current.startPanX + dx,
            y: pointerGestureRef.current.startPanY + dy,
          });
        } else {
          if (!isPanningCam2) setIsPanningCam2(true);
          setPanCam2({
            x: pointerGestureRef.current.startPanX + dx,
            y: pointerGestureRef.current.startPanY + dy,
          });
        }
      }
      return;
    }

    if (camId === 'cam1' && isPanningCam1) {
      e.preventDefault();
      setPanCam1({
        x: e.clientX - panStartCam1Ref.current.x,
        y: e.clientY - panStartCam1Ref.current.y,
      });
      return;
    }
    if (camId === 'cam2' && isPanningCam2) {
      e.preventDefault();
      setPanCam2({
        x: e.clientX - panStartCam2Ref.current.x,
        y: e.clientY - panStartCam2Ref.current.y,
      });
      return;
    }

    if (dragStickTarget && dragStickTarget.camId === camId) {
      if (dragStickTarget.type === 'point' && dragStickTarget.frame !== undefined) {
        commitStereoPointAtFrame(camId, px, py, dragStickTarget.frame, false);
      } else if (dragStickTarget.type === 'origin') {
        if (camId === 'cam1') {
          onUpdateTriangulation({ originCam1: { x: px, y: py } });
        } else {
          onUpdateTriangulation({ originCam2: { x: px, y: py } });
        }
      } else {
        const isCam1 = camId === 'cam1';
        const stick = isCam1 ? calStickCam1 : calStickCam2;
        const newA = dragStickTarget.type === 'ptA' ? { x: px, y: py } : stick.pointA;
        const newB = dragStickTarget.type === 'ptB' ? { x: px, y: py } : stick.pointB;
        const pxDist = Math.hypot(newB.x - newA.x, newB.y - newA.y);
        const newScale = Math.max(1, Math.round(pxDist / stick.realLength));

        if (isCam1) {
          setCalStickCam1((prev) => ({ ...prev, pointA: newA, pointB: newB }));
          onUpdateTriangulation({
            pixelsPerMeterCam1: newScale,
            calibrationCam1: {
              active: true,
              pointA: newA,
              pointB: newB,
              realLength: stick.realLength,
              scale: newScale,
              unit: 'm',
              locked: false,
              visible: true,
            },
          });
        } else {
          setCalStickCam2((prev) => ({ ...prev, pointA: newA, pointB: newB }));
          onUpdateTriangulation({
            pixelsPerMeterCam2: newScale,
            calibrationCam2: {
              active: true,
              pointA: newA,
              pointB: newB,
              realLength: stick.realLength,
              scale: newScale,
              unit: 'm',
              locked: false,
              visible: true,
            },
          });
        }
      }
    }
  };

  const isLoupeVisible = Boolean((showLoupe || isShiftPressed) && activeCameraHover && mouseCoord);

  // 8x Precision Magnifier Loupe Rendering for Stereo Camera 1 & Camera 2
  useEffect(() => {
    if (!isLoupeVisible || !mouseCoord || !activeCameraHover) return;
    const loupe = loupeCanvasRef.current;
    const sourceCanvas =
      activeCameraHover === 'cam1' ? canvasRefCam1.current : canvasRefCam2.current;

    if (!loupe || !sourceCanvas) return;
    const lCtx = loupe.getContext('2d');
    if (!lCtx) return;

    const loupeZoom = 8.0;
    const lWidth = loupe.width;
    const lHeight = loupe.height;
    const srcSize = activeCameraHover === 'cam1' ? canvasSizeCam1 : canvasSizeCam2;
    const sourceW = lWidth / loupeZoom;
    const sourceH = lHeight / loupeZoom;
    const sourceX = Math.max(0, Math.min(srcSize.width - sourceW, mouseCoord.x - sourceW / 2));
    const sourceY = Math.max(0, Math.min(srcSize.height - sourceH, mouseCoord.y - sourceH / 2));

    lCtx.clearRect(0, 0, lWidth, lHeight);
    lCtx.imageSmoothingEnabled = false;
    lCtx.fillStyle = '#0F172A';
    lCtx.fillRect(0, 0, lWidth, lHeight);

    const activeBitmap =
      activeCameraHover === 'cam1'
        ? isChunkedCam1
          ? aviBitmapCam1Ref.current
          : null
        : isChunkedCam2
        ? aviBitmapCam2Ref.current
        : null;
    const sourceVideo =
      activeCameraHover === 'cam1' ? videoRefCam1.current : videoRefCam2.current;

    if (activeBitmap) {
      try {
        lCtx.drawImage(
          activeBitmap,
          sourceX,
          sourceY,
          sourceW,
          sourceH,
          0,
          0,
          lWidth,
          lHeight
        );
      } catch {
        // ignore
      }
    } else if (sourceVideo && sourceVideo.readyState >= 2) {
      try {
        lCtx.drawImage(
          sourceVideo,
          sourceX,
          sourceY,
          sourceW,
          sourceH,
          0,
          0,
          lWidth,
          lHeight
        );
      } catch {
        // ignore
      }
    }

    lCtx.drawImage(
      sourceCanvas,
      sourceX,
      sourceY,
      sourceW,
      sourceH,
      0,
      0,
      lWidth,
      lHeight
    );

    // 1px sensor grid inside 8x loupe
    lCtx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    lCtx.lineWidth = 1;
    const firstGridX = Math.ceil(sourceX);
    const firstGridY = Math.ceil(sourceY);
    lCtx.beginPath();
    for (let gx = firstGridX; gx <= sourceX + sourceW; gx += 1) {
      const lx = Math.round((gx - sourceX) * loupeZoom) + 0.5;
      lCtx.moveTo(lx, 0);
      lCtx.lineTo(lx, lHeight);
    }
    for (let gy = firstGridY; gy <= sourceY + sourceH; gy += 1) {
      const ly = Math.round((gy - sourceY) * loupeZoom) + 0.5;
      lCtx.moveTo(0, ly);
      lCtx.lineTo(lWidth, ly);
    }
    lCtx.stroke();

    // Sub-pixel crosshair at exact fractional coordinate
    const centerX = (mouseCoord.x - sourceX) * loupeZoom;
    const centerY = (mouseCoord.y - sourceY) * loupeZoom;

    lCtx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    lCtx.lineWidth = 1;
    lCtx.beginPath();
    lCtx.moveTo(centerX, 0);
    lCtx.lineTo(centerX, centerY - 6);
    lCtx.moveTo(centerX, centerY + 6);
    lCtx.lineTo(centerX, lHeight);
    lCtx.moveTo(0, centerY);
    lCtx.lineTo(centerX - 6, centerY);
    lCtx.moveTo(centerX + 6, centerY);
    lCtx.lineTo(lWidth, centerY);
    lCtx.stroke();

    lCtx.strokeStyle = '#2563EB';
    lCtx.lineWidth = 1.5;
    lCtx.beginPath();
    lCtx.arc(centerX, centerY, 12, 0, Math.PI * 2);
    lCtx.stroke();

    lCtx.fillStyle = '#DC2626';
    lCtx.beginPath();
    lCtx.arc(centerX, centerY, 2.2, 0, Math.PI * 2);
    lCtx.fill();
  }, [isLoupeVisible, mouseCoord, activeCameraHover, canvasSizeCam1, canvasSizeCam2, currentFrame, steps]);

  return (
    <div id="dual-video-player-stage" className="flex flex-col h-full bg-[#F1F3F5] select-none">
      {/* Compact 28px Stereo Sub-Header */}
      <div className="min-h-[28px] bg-[#E2E8F0] border-b border-[#CBD5E1] px-2.5 py-0.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px] shrink-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="font-bold text-[#1E293B] flex items-center gap-1.5 shrink-0">
            <Camera className="w-3.5 h-3.5 text-[#2563EB]" />
            <span>3D Stereo Rig</span>
          </span>

          <div className="flex items-center gap-1 bg-white border border-[#CBD5E1] rounded-[3px] px-1.5 py-0.5 text-[10px] font-mono text-[#1E293B]">
            <span className="text-[#64748B]">Mode:</span>
            <strong className="text-[#1E293B] font-bold capitalize">
              {triangulation.method.replace(/-/g, ' ')}
            </strong>
          </div>

          {/* Exact FPS Lock vs Event Span Lock quick switcher */}
          <div className="flex bg-white border border-[#CBD5E1] p-0.5 rounded-[3px] text-[9.5px] font-mono">
            <button
              type="button"
              onClick={() =>
                onUpdateTriangulation({
                  syncConfig: { ...canonicalSync, syncMode: 'exact-fps' },
                })
              }
              className={`px-1.5 py-0.2 rounded-[2px] font-bold cursor-pointer ${
                syncMode === 'exact-fps'
                  ? 'bg-[#1e3a5f] text-white'
                  : 'text-[#475569] hover:bg-[#F1F3F5]'
              }`}
              title="Exact FPS Lock anchored at Start Frames (tau=0)"
            >
              FPS Lock
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdateTriangulation({
                  syncConfig: { ...canonicalSync, syncMode: 'span-lock' },
                })
              }
              className={`px-1.5 py-0.2 rounded-[2px] font-bold cursor-pointer ${
                syncMode === 'span-lock'
                  ? 'bg-[#1e3a5f] text-white'
                  : 'text-[#475569] hover:bg-[#F1F3F5]'
              }`}
              title="Start-to-End Event Span Lock (normalized u in [0,1])"
            >
              Span Lock
            </button>
          </div>

          {/* Revision #5: Subtle 1-click hint when Cam 1 & Cam 2 clip durations differ under Exact FPS Lock */}
          {spanMismatchInfo.hasMismatch && (
            <button
              id="btn-span-mismatch-hint"
              type="button"
              onClick={() =>
                onUpdateTriangulation({
                  syncConfig: { ...canonicalSync, syncMode: 'span-lock' },
                })
              }
              className="flex items-center gap-1 bg-amber-50 hover:bg-amber-100 border border-amber-400 rounded-[3px] px-1.5 py-0.5 text-[9.5px] font-mono text-amber-900 font-semibold cursor-pointer"
              title={`Clip durations differ (${spanMismatchInfo.durationCam1Sec.toFixed(3)}s vs ${spanMismatchInfo.durationCam2Sec.toFixed(3)}s). Click to switch to Event Span Lock.`}
            >
              <span>
                Span {spanMismatchInfo.durationCam1Sec.toFixed(2)}s vs {spanMismatchInfo.durationCam2Sec.toFixed(2)}s &rarr; Span Lock
              </span>
            </button>
          )}

          {/* Revision #3: Live Metric Scale Parity Diagnostic Pill + 1-click Auto-Align Cam 2 Origin */}
          {triangulation.metricParity && triangulation.metricParity.overlapSampleCount > 0 && (
            <div className="flex items-center gap-1 bg-white border border-[#CBD5E1] rounded-[3px] px-1.5 py-0.5 text-[9.5px] font-mono text-[#1E293B]">
              <span
                title={`Shared Axis (${triangulation.metricParity.sharedAxisLabel}) — Absolute RMS: ${(triangulation.metricParity.sharedAxisRmsMm ?? 0).toFixed(2)} mm | Displacement RMS: ${(triangulation.metricParity.displacementRmsMm ?? 0).toFixed(2)} mm (n=${triangulation.metricParity.overlapSampleCount})`}
              >
                Parity: Abs {(triangulation.metricParity.sharedAxisRmsMm ?? 0).toFixed(1)}mm | Disp{' '}
                <strong
                  className={
                    (triangulation.metricParity.displacementRmsMm ?? 0) <= 5.0
                      ? 'text-emerald-700'
                      : 'text-amber-700'
                  }
                >
                  {(triangulation.metricParity.displacementRmsMm ?? 0).toFixed(1)}mm
                </strong>
              </span>
              {triangulation.metricParity.originOffsetOnly && onAutoAlignCam2Origin && (
                <button
                  id="btn-auto-align-cam2-origin"
                  type="button"
                  onClick={onAutoAlignCam2Origin}
                  className="ml-1 px-1.5 py-0.2 bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-[2px] text-[9px] font-bold cursor-pointer"
                  title="Scale matches cleanly (Disp RMS <= 5 mm) but origins are offset. Click to auto-align Cam 2 origin to Cam 1 at tau = 0."
                >
                  Auto-Align Cam 2 Origin
                </button>
              )}
            </div>
          )}

          {/* Inline DLT Triangulation Rejection Diagnostic Strip */}
          {dltRejectionSummary && (
            <div
              className="flex items-center gap-1 bg-red-50 border border-red-300 rounded-[3px] px-1.5 py-0.5 text-[9.5px] font-mono text-red-800 font-semibold"
              title={
                dltRejectionSummary.firstReason
                  ? `DLT Rejection Gate: ${dltRejectionSummary.firstReason}`
                  : `DLT Rejection Gate: ${dltRejectionSummary.total} frame(s) rejected (${dltRejectionSummary.breakdown})`
              }
            >
              <span>
                DLT Gate: {dltRejectionSummary.total} rejected ({dltRejectionSummary.breakdown})
              </span>
            </div>
          )}

          {/* Cadence Diagnostic Badge (4+1 irregular cadence detection + optional local step-ratio recovery toggle) */}
          {(triangulation.cadenceCam1?.irregularCadenceDetected ||
            triangulation.cadenceCam2?.irregularCadenceDetected) && (
            <button
              id="btn-cadence-recovery-toggle"
              type="button"
              onClick={() =>
                onUpdateTriangulation({
                  syncConfig: {
                    ...canonicalSync,
                    useLocalCadenceRecovery: !canonicalSync.useLocalCadenceRecovery,
                  },
                })
              }
              className={`flex items-center gap-1 rounded-[3px] px-1.5 py-0.5 text-[9.5px] font-mono font-bold border cursor-pointer ${
                canonicalSync.useLocalCadenceRecovery
                  ? 'bg-emerald-50 border-emerald-500 text-emerald-900'
                  : 'bg-amber-50 border-amber-400 text-amber-900'
              }`}
              title="Irregular 4+1 frame cadence detected. Click to toggle Local Step-Ratio Dropped-Frame Recovery."
            >
              <Activity className="w-3 h-3" />
              <span>
                {canonicalSync.useLocalCadenceRecovery
                  ? 'Cadence Recovery: ON'
                  : 'Irregular Cadence (4+1) — Fix'}
              </span>
            </button>
          )}

          {isMultiRate ? (
            <div className="flex items-center gap-1 bg-amber-50 border border-amber-300 rounded-[3px] px-1.5 py-0.5 text-[10px] font-mono text-amber-900 font-bold">
              <Clock className="w-3 h-3 text-[#D97706]" />
              <span>Async [{ratioInfo.ratioStr}]</span>
            </div>
          ) : (
            <div className="flex items-center gap-1 bg-white border border-[#CBD5E1] rounded-[3px] px-1.5 py-0.5 text-[10px] font-mono text-[#334155] font-semibold">
              <CheckCircle2 className="w-3 h-3 text-[#2563EB]" />
              <span>Sync (1:1)</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onOpenTriangulationModal && (
            <button
              type="button"
              onClick={onOpenTriangulationModal}
              className="h-[22px] flex items-center gap-1 px-2 rounded-[3px] bg-white hover:bg-[#F8FAFC] border border-[#CBD5E1] text-[#1E293B] text-[10.5px] font-semibold transition-colors cursor-pointer"
              title="Configure Stereo Geometry, Frame Rates & Sub-Frame PCHIP Sync"
            >
              <Sliders className="w-3 h-3 text-[#2563EB]" />
              <span>DLT / Sync Setup</span>
            </button>
          )}

          {/* Layout Switcher */}
          <div className="flex bg-white border border-[#CBD5E1] p-0.5 rounded-[3px] text-[10.5px]">
            <button
              type="button"
              onClick={() => setDualLayout('side-by-side')}
              className={`px-2 py-0.5 rounded-[2px] font-semibold transition-colors cursor-pointer ${
                dualLayout === 'side-by-side'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:bg-[#F1F3F5]'
              }`}
            >
              Dual Feed
            </button>
            <button
              type="button"
              onClick={() => setDualLayout('cam1-focus')}
              className={`px-2 py-0.5 rounded-[2px] font-semibold transition-colors cursor-pointer ${
                dualLayout === 'cam1-focus'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:bg-[#F1F3F5]'
              }`}
            >
              Cam 1
            </button>
            <button
              type="button"
              onClick={() => setDualLayout('cam2-focus')}
              className={`px-2 py-0.5 rounded-[2px] font-semibold transition-colors cursor-pointer ${
                dualLayout === 'cam2-focus'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:bg-[#F1F3F5]'
              }`}
            >
              Cam 2
            </button>
          </div>

          {onSnapToReport && (
            <button
              type="button"
              onClick={() => {
                const url = captureSnapshot();
                if (!url) return;
                onSnapToReport({
                  dataUrl: url,
                  mimeType: url.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
                  kind: 'stereo-pair',
                  title: `Stereo Pair Frame ${currentFrame}`,
                  caption: `Synchronized side-by-side Cam 1 & Cam 2 stereo frame at F#${currentFrame} (t = ${masterTestTimeSec.toFixed(4)} s).`,
                  frameIndex: currentFrame,
                  timestampSec: masterTestTimeSec,
                });
              }}
              className="px-2 py-0.5 bg-white hover:bg-blue-50 border border-[#CBD5E1] hover:border-[#2563EB] text-[#1E293B] hover:text-[#1D4ED8] rounded-[2px] text-[10px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
              title="Queue synchronized Cam 1 + Cam 2 stereo snapshot for Official PDF Report (Ctrl+Shift+S)"
            >
              <Camera className="w-3 h-3 text-[#2563EB]" />
              <span>+ Snap Stereo</span>
            </button>
          )}
        </div>
      </div>

      {/* Hidden File Inputs for Local Uploads (supports single videos, images, and multi-file image sequences) */}
      <input
        ref={fileInputCam1Ref}
        type="file"
        multiple
        accept={ACCEPTED_VIDEO_ACCEPT_STRING}
        className="hidden"
        onChange={(e) => {
          setCam1Error(null);
          onClearCodecDiagnosticCam1?.();
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length > 0) {
            onUploadCam1?.(files.length === 1 ? files[0] : files);
            e.target.value = '';
          }
        }}
      />
      <input
        ref={fileInputCam2Ref}
        type="file"
        multiple
        accept={ACCEPTED_VIDEO_ACCEPT_STRING}
        className="hidden"
        onChange={(e) => {
          setCam2Error(null);
          onClearCodecDiagnosticCam2?.();
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length > 0) {
            onUploadCam2?.(files.length === 1 ? files[0] : files);
            e.target.value = '';
          }
        }}
      />

      {/* Dual Video Canvases Area */}
      <div className="flex-1 flex min-h-0 relative overflow-hidden bg-[#F1F3F5] p-1.5 gap-1.5">
        {/* Accidental Click Interception Toast Notice */}
        {showShiftWarning && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 bg-[#181B20] text-[#E2E8F0] px-3.5 py-1.5 rounded-[3px] border border-[#2A2E37] shadow-lg flex items-center gap-2 text-xs font-mono pointer-events-none z-30">
            <span className="w-2 h-2 rounded-full bg-[#D97706]" />
            <span>
              <strong>Stereo Safety Lock:</strong> Hold <span className="underline font-bold text-amber-300">Shift + Click</span> on Camera 1 or Camera 2 to mark coordinates.
            </span>
          </div>
        )}

        {/* Camera 1 Viewport */}
        {(dualLayout === 'side-by-side' || dualLayout === 'cam1-focus') && (
          <div
            onMouseEnter={() => onActiveCameraChange?.('cam1')}
            onMouseDown={() => onActiveCameraChange?.('cam1')}
            className={`flex-1 flex flex-col h-full bg-white border rounded-[3px] overflow-hidden relative transition-colors ${
              activePasteTargetCam === 'cam1' ? 'border-[#2563EB]' : 'border-[#CBD5E1]'
            }`}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingCam1(true);
            }}
            onDragLeave={() => setIsDraggingCam1(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingCam1(false);
              setCam1Error(null);
              onClearCodecDiagnosticCam1?.();
              onActiveCameraChange?.('cam1');
              const dropped = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
              if (dropped.length > 0) {
                onUploadCam1?.(dropped.length === 1 ? dropped[0] : dropped);
              }
            }}
          >
            {isDraggingCam1 && (
              <div className="absolute inset-0 z-30 bg-[#181B20]/90 border-2 border-dashed border-[#2563EB] text-white flex flex-col items-center justify-center pointer-events-none">
                <Upload className="w-8 h-8 mb-2 text-[#2563EB]" />
                <span className="font-bold text-xs">Drop Video or Image Sequence into Camera 1</span>
                <span className="text-[10px] text-slate-300">.MP4, .AVI, .MOV, .WMV, .FLV, .OGG, .WEBM, .GIF, .PNG/.JPG, .ZIP</span>
              </div>
            )}
            <div className="h-[24px] bg-[#F1F3F5] border-b border-[#CBD5E1] px-2 flex items-center justify-between text-[10.5px] shrink-0 gap-1 overflow-x-auto">
              <div className="flex items-center gap-1.5 font-semibold text-[#1E293B] truncate shrink-0">
                <span className="w-2 h-2 rounded-full bg-[#2563EB]" />
                <span>CAM 1 (X-Y)</span>
                <span className="font-mono text-[10px] text-[#64748B] font-normal">
                  [{fpsCam1.toLocaleString()}fps • F#{currentFrame}]
                </span>
              </div>

              {/* Camera 1 Independent Zoom Mini-Controls */}
              <div className="flex items-center gap-0.5 bg-white border border-[#CBD5E1] rounded-[2px] px-1 py-0.2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const cont = containerRefCam1.current;
                    const cx = (cont?.clientWidth || 300) / 2;
                    const cy = (cont?.clientHeight || 200) / 2;
                    const nz = Math.max(0.25, Number((zoomCam1 / 1.25).toFixed(3)));
                    setPanCam1({
                      x: cx - (cx - panCam1.x) * (nz / zoomCam1),
                      y: cy - (cy - panCam1.y) * (nz / zoomCam1),
                    });
                    setZoomCam1(nz);
                  }}
                  className="px-1 hover:bg-[#E2E8F0] text-[#1E293B] font-bold text-[10px] rounded-[1px] cursor-pointer"
                  title="Cam 1 Zoom Out (or Wheel Down)"
                >
                  -
                </button>
                <span className="font-mono font-bold text-[10px] text-[#1E293B] min-w-[34px] text-center tabular-nums">
                  {Math.round(zoomCam1 * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const cont = containerRefCam1.current;
                    const cx = (cont?.clientWidth || 300) / 2;
                    const cy = (cont?.clientHeight || 200) / 2;
                    const nz = Math.min(24.0, Number((zoomCam1 * 1.25).toFixed(3)));
                    setPanCam1({
                      x: cx - (cx - panCam1.x) * (nz / zoomCam1),
                      y: cy - (cy - panCam1.y) * (nz / zoomCam1),
                    });
                    setZoomCam1(nz);
                  }}
                  className="px-1 hover:bg-[#E2E8F0] text-[#1E293B] font-bold text-[10px] rounded-[1px] cursor-pointer"
                  title="Cam 1 Zoom In up to 2400% (or Wheel Up)"
                >
                  +
                </button>
                <button
                  type="button"
                  onClick={() => resetZoomAndPanCam1(1)}
                  className={`px-1 rounded-[1px] text-[9.5px] font-bold cursor-pointer ${
                    Math.abs(zoomCam1 - 1) < 0.01 ? 'bg-[#2563EB] text-white' : 'hover:bg-[#E2E8F0] text-[#334155]'
                  }`}
                  title="Cam 1 1:1 Native Sensor Resolution (100%)"
                >
                  1:1
                </button>
                <button
                  type="button"
                  onClick={() => resetZoomAndPanCam1()}
                  className="px-1 hover:bg-[#E2E8F0] text-[#334155] text-[9.5px] font-bold rounded-[1px] cursor-pointer"
                  title="Fit Cam 1 to Viewport (Key: F or Double-Click)"
                >
                  Fit
                </button>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    setCalStickCam1((prev) => ({ ...prev, visible: !prev.visible }))
                  }
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded-[2px] border text-[10px] font-semibold transition-colors cursor-pointer ${
                    calStickCam1.visible
                      ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                      : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F8FAFC]'
                  }`}
                  title="Toggle Calibration Stick on Camera 1 to calibrate px/m scale"
                >
                  <Ruler className="w-2.5 h-2.5" />
                  <span>{(triangulation.pixelsPerMeterCam1 || 240).toFixed(0)} px/m</span>
                </button>

                {calStickCam1.visible && (
                  <div className="flex items-center bg-white border border-[#CBD5E1] rounded-[2px] px-1 py-0.2 text-[10px]">
                    <span className="text-[#64748B] font-semibold mr-0.5">L:</span>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      value={Math.round(calStickCam1.realLength * 1000)}
                      onChange={(e) => {
                        const mm = Math.max(1, parseFloat(e.target.value) || 100);
                        const m = mm / 1000;
                        const dist = Math.hypot(
                          calStickCam1.pointB.x - calStickCam1.pointA.x,
                          calStickCam1.pointB.y - calStickCam1.pointA.y
                        );
                        const newScale = Math.max(1, Math.round(dist / m));
                        setCalStickCam1((prev) => ({ ...prev, realLength: m }));
                        onUpdateTriangulation({
                          pixelsPerMeterCam1: newScale,
                          calibrationCam1: {
                            active: true,
                            pointA: calStickCam1.pointA,
                            pointB: calStickCam1.pointB,
                            realLength: m,
                            scale: newScale,
                            unit: 'm',
                            locked: false,
                            visible: true,
                          },
                        });
                      }}
                      className="w-9 bg-transparent text-[#1E293B] font-bold font-mono focus:outline-none"
                      title="Stick reference length in mm"
                    />
                    <span className="text-[#64748B]">mm</span>
                  </div>
                )}

                {currentStep?.cam1 ? (
                  <span className="text-[#1E293B] bg-white px-1.5 py-0.2 rounded-[2px] border border-[#CBD5E1] font-mono text-[10px] flex items-center gap-0.5 tabular-nums">
                    <CheckCircle2 className="w-2.5 h-2.5 text-[#2563EB]" />
                    ({currentStep.cam1.px.toFixed(1)},{currentStep.cam1.py.toFixed(1)})
                  </span>
                ) : (
                  <span className="text-[#64748B] bg-white px-1.5 py-0.2 rounded-[2px] border border-[#CBD5E1] text-[9.5px]">
                    Shift+Click
                  </span>
                )}
                {aviLoaderCam1?.supportsToneMapping && toneMapCam1 && (
                  <RawToneMapPopover
                    compact
                    label="Levels"
                    toneMap={toneMapCam1}
                    onChange={(updates) => {
                      if (!aviLoaderCam1.setToneMap) return;
                      const next = aviLoaderCam1.setToneMap(updates);
                      setToneMapCam1(next);
                      setToneMapRevCam1((v) => v + 1);
                    }}
                    onAutoContrast={async () => {
                      if (!aviLoaderCam1.autoContrast) return;
                      const next = await aviLoaderCam1.autoContrast(currentFrame);
                      setToneMapCam1(next);
                      setToneMapRevCam1((v) => v + 1);
                    }}
                    onResetLinear={() => {
                      if (!aviLoaderCam1.setToneMap) return;
                      const next = aviLoaderCam1.setToneMap(createLinearToneMap(toneMapCam1.bitDepth));
                      setToneMapCam1(next);
                      setToneMapRevCam1((v) => v + 1);
                    }}
                  />
                )}
                <button
                  type="button"
                  onClick={() => fileInputCam1Ref.current?.click()}
                  className="p-0.5 text-[#334155] hover:bg-[#E2E8F0] rounded-[2px] transition-colors cursor-pointer"
                  title="Upload Video for Camera 1"
                >
                  <Upload className="w-3 h-3" />
                </button>
              </div>
            </div>

            <div
              ref={containerRefCam1}
              onContextMenu={(e) => e.preventDefault()}
              onWheel={(e) => handleWheelCamera(e, 'cam1')}
              onDoubleClick={(e) => {
                if (!e.shiftKey && !dragStickTarget) resetZoomAndPanCam1();
              }}
              className="flex-1 relative bg-[#0F172A] min-h-0 overflow-hidden select-none"
            >
              {codecDiagnosticCam1 && (
                <CodecDiagnosticCard
                  diagnostic={codecDiagnosticCam1}
                  slotLabel="CAM 1"
                  compact
                  onSelectAnotherFile={() => fileInputCam1Ref.current?.click()}
                  onOpenFormatsModal={onOpenFormatsModal}
                  onDismiss={onClearCodecDiagnosticCam1}
                />
              )}
              {pendingMrawCam1 && !codecDiagnosticCam1 && (
                <div className="absolute inset-0 z-30 flex items-center justify-center bg-[#0F1216]/85 p-3 overflow-y-auto">
                  <PhotronMrawSidecarCard
                    pending={pendingMrawCam1}
                    cameraLabel="CAM 1"
                    onAttachSidecar={(cihFile) => onAttachMrawSidecarCam1?.(cihFile)}
                    onApplyManualSpecs={(specs) => onApplyMrawManualSpecsCam1?.(specs)}
                    onDismiss={() => onDismissPendingMrawCam1?.()}
                  />
                </div>
              )}
              {videoUrlCam1 || isChunkedCam1 ? (
                <>
                  <div
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      width: canvasSizeCam1.width,
                      height: canvasSizeCam1.height,
                      transform: `translate3d(${panCam1.x}px, ${panCam1.y}px, 0) scale(${zoomCam1})`,
                      transformOrigin: '0 0',
                      transition: isPanningCam1 ? 'none' : 'transform 0.04s ease-out',
                      imageRendering: zoomCam1 >= 3.0 ? 'pixelated' : 'auto',
                      opacity: cam1InWindow ? 1 : 0.35,
                    }}
                    className="rounded-[2px] overflow-hidden border border-[#334155] shadow-xl bg-black"
                  >
                    {!isChunkedCam1 && Boolean(videoUrlCam1) && (
                      <video
                        ref={videoRefCam1}
                        src={normalizeVideoUrl(videoUrlCam1)}
                        playsInline
                        muted
                        preload="auto"
                        onLoadedMetadata={() => {
                          handleLoadedMetadataCam1();
                          renderOverlay(canvasRefCam1.current, 'cam1');
                        }}
                        onDurationChange={() => {
                          handleLoadedMetadataCam1();
                          renderOverlay(canvasRefCam1.current, 'cam1');
                        }}
                        onSeeked={() => {
                          mediaDiagnostics.logEvent('cam1', 'seeked', videoRefCam1.current);
                          renderOverlay(canvasRefCam1.current, 'cam1');
                        }}
                        onCanPlay={() => {
                          mediaDiagnostics.logEvent('cam1', 'canplay', videoRefCam1.current);
                          renderOverlay(canvasRefCam1.current, 'cam1');
                        }}
                        onTimeUpdate={() => renderOverlay(canvasRefCam1.current, 'cam1')}
                        onPlay={() => mediaDiagnostics.logEvent('cam1', 'play', videoRefCam1.current)}
                        onPause={() => mediaDiagnostics.logEvent('cam1', 'pause', videoRefCam1.current)}
                        onRateChange={() => mediaDiagnostics.logEvent('cam1', 'ratechange', videoRefCam1.current)}
                        onWaiting={() => mediaDiagnostics.logEvent('cam1', 'waiting', videoRefCam1.current)}
                        onStalled={() => mediaDiagnostics.logEvent('cam1', 'stalled', videoRefCam1.current)}
                        onError={() => {
                          if (isChunkedCam1) {
                            setCam1Error(null);
                            return;
                          }
                          mediaDiagnostics.logEvent('cam1', 'error', videoRefCam1.current);
                          setCam1Error('Video codec in Camera 1 is not supported natively by this browser. A standard H.264 MP4 conversion is recommended.');
                        }}
                        className="block"
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'fill',
                          display: 'block',
                          imageRendering: zoomCam1 >= 3.0 ? 'pixelated' : 'auto',
                        }}
                      />
                    )}
                    <canvas
                      ref={canvasRefCam1}
                      width={canvasSizeCam1.width}
                      height={canvasSizeCam1.height}
                      onMouseDown={(e) => handleMouseDown(e, 'cam1')}
                      onMouseUp={(e) => handleMouseUp(e, 'cam1')}
                      onMouseEnter={() => setActiveCameraHover('cam1')}
                      onMouseLeave={() => {
                        setActiveCameraHover(null);
                        setIsPanningCam1(false);
                        if (pointerGestureRef.current?.camId === 'cam1') pointerGestureRef.current = null;
                      }}
                      onMouseMove={(e) => handleMouseMove(e, 'cam1')}
                      className="absolute inset-0 w-full h-full"
                      style={{
                        width: '100%',
                        height: '100%',
                        display: 'block',
                        cursor:
                          isPanningCam1 || dragStickTarget?.camId === 'cam1'
                            ? 'grabbing'
                            : isShiftPressed || !requireShiftToMark
                            ? 'crosshair'
                            : 'grab',
                        imageRendering: zoomCam1 >= 3.0 ? 'pixelated' : 'auto',
                      }}
                    />
                    {cam1Error && !codecDiagnosticCam1 && !isChunkedCam1 && (
                      <div className="absolute inset-0 z-20 bg-slate-900/95 text-white flex flex-col items-center justify-center p-4 text-center select-text">
                        <AlertCircle className="w-7 h-7 text-amber-400 mb-1.5" />
                        <span className="font-bold text-xs mb-1">Camera 1 Codec Notice</span>
                        <span className="text-[11px] text-slate-300 max-w-sm mb-3">{cam1Error}</span>
                        <div className="flex flex-wrap items-center justify-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => fileInputCam1Ref.current?.click()}
                            className="px-2.5 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[11px] font-semibold rounded-[3px] cursor-pointer"
                          >
                            Select Other File
                          </button>
                          {onOpenFormatsModal && (
                            <button
                              type="button"
                              onClick={() => onOpenFormatsModal('video-prep')}
                              className="px-2.5 py-1 bg-slate-700 hover:bg-slate-600 text-white text-[11px] font-semibold rounded-[3px] cursor-pointer"
                            >
                              Video Prep Tips
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  {!cam1InWindow && (
                    <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
                      <div className="bg-[#181B20]/95 border border-[#F59E0B] rounded-[2px] px-3 py-1.5 shadow-lg flex flex-col items-center gap-0.5 font-mono">
                        <span className="text-[10.5px] font-bold tracking-wider text-[#F59E0B] uppercase tabular-nums">
                          OUT OF CLIP WINDOW (t = {masterTestTimeSec.toFixed(4)} s)
                        </span>
                        <span className="text-[9.5px] text-[#CBD5E1] tabular-nums">
                          CAM 1 Active: F#{clip.startFrame}..F#{clip.endFrame} ({stereoWindow.tStartCam1.toFixed(4)}s to {stereoWindow.tEndCam1.toFixed(4)}s)
                        </span>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center text-center p-4 select-none">
                  <div className="relative w-14 h-14 mb-2 border border-[#2563EB]/40 rounded-full flex items-center justify-center">
                    <div className="w-8 h-8 border border-[#2563EB]/30 rounded-full flex items-center justify-center">
                      <div className="w-2 h-2 rounded-full bg-[#2563EB]" />
                    </div>
                    <div className="absolute inset-x-0 top-1/2 h-[1px] bg-[#2563EB]/40" />
                    <div className="absolute inset-y-0 left-1/2 w-[1px] bg-[#2563EB]/40" />
                  </div>
                  <span className="font-mono text-xs font-bold tracking-wider text-slate-300">
                    OPTICAL SENSOR 1 (CAM 1)
                  </span>
                  <span className="text-[10px] text-slate-400 mt-1 max-w-[200px]">
                    Capture Rate: {fpsCam1.toLocaleString()} fps. Drag &amp; drop video file here.
                  </span>
                  <button
                    type="button"
                    onClick={() => fileInputCam1Ref.current?.click()}
                    className="mt-2 px-3 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold rounded-[3px] flex items-center gap-1.5 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Load Video</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Camera 2 Viewport */}
        {(dualLayout === 'side-by-side' || dualLayout === 'cam2-focus') && (
          <div
            onMouseEnter={() => onActiveCameraChange?.('cam2')}
            onMouseDown={() => onActiveCameraChange?.('cam2')}
            className={`flex-1 flex flex-col h-full bg-white border rounded-[3px] overflow-hidden relative transition-colors ${
              activePasteTargetCam === 'cam2' ? 'border-[#2563EB]' : 'border-[#CBD5E1]'
            }`}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingCam2(true);
            }}
            onDragLeave={() => setIsDraggingCam2(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingCam2(false);
              setCam2Error(null);
              onClearCodecDiagnosticCam2?.();
              onActiveCameraChange?.('cam2');
              const dropped = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
              if (dropped.length > 0) {
                onUploadCam2?.(dropped.length === 1 ? dropped[0] : dropped);
              }
            }}
          >
            {isDraggingCam2 && (
              <div className="absolute inset-0 z-30 bg-[#181B20]/90 border-2 border-dashed border-[#2563EB] text-white flex flex-col items-center justify-center pointer-events-none">
                <Upload className="w-8 h-8 mb-2 text-[#2563EB]" />
                <span className="font-bold text-xs">Drop Video or Image Sequence into Camera 2</span>
                <span className="text-[10px] text-slate-300">.MP4, .AVI, .MOV, .WMV, .FLV, .OGG, .WEBM, .GIF, .PNG/.JPG, .ZIP</span>
              </div>
            )}
            <div className="h-[24px] bg-[#F1F3F5] border-b border-[#CBD5E1] px-2 flex items-center justify-between text-[10.5px] shrink-0 gap-1 overflow-x-auto">
              <div className="flex items-center gap-1.5 font-semibold text-[#1E293B] truncate shrink-0">
                <span className="w-2 h-2 rounded-full bg-[#0284C7]" />
                <span>CAM 2 (Z-Y)</span>
                <span className="font-mono text-[10px] text-[#64748B] font-normal">
                  [{fpsCam2.toLocaleString()}fps • F#{currentFrameCam2}]
                </span>
              </div>

              {/* Camera 2 Independent Zoom Mini-Controls */}
              <div className="flex items-center gap-0.5 bg-white border border-[#CBD5E1] rounded-[2px] px-1 py-0.2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const cont = containerRefCam2.current;
                    const cx = (cont?.clientWidth || 300) / 2;
                    const cy = (cont?.clientHeight || 200) / 2;
                    const nz = Math.max(0.25, Number((zoomCam2 / 1.25).toFixed(3)));
                    setPanCam2({
                      x: cx - (cx - panCam2.x) * (nz / zoomCam2),
                      y: cy - (cy - panCam2.y) * (nz / zoomCam2),
                    });
                    setZoomCam2(nz);
                  }}
                  className="px-1 hover:bg-[#E2E8F0] text-[#1E293B] font-bold text-[10px] rounded-[1px] cursor-pointer"
                  title="Cam 2 Zoom Out (or Wheel Down)"
                >
                  -
                </button>
                <span className="font-mono font-bold text-[10px] text-[#1E293B] min-w-[34px] text-center tabular-nums">
                  {Math.round(zoomCam2 * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const cont = containerRefCam2.current;
                    const cx = (cont?.clientWidth || 300) / 2;
                    const cy = (cont?.clientHeight || 200) / 2;
                    const nz = Math.min(24.0, Number((zoomCam2 * 1.25).toFixed(3)));
                    setPanCam2({
                      x: cx - (cx - panCam2.x) * (nz / zoomCam2),
                      y: cy - (cy - panCam2.y) * (nz / zoomCam2),
                    });
                    setZoomCam2(nz);
                  }}
                  className="px-1 hover:bg-[#E2E8F0] text-[#1E293B] font-bold text-[10px] rounded-[1px] cursor-pointer"
                  title="Cam 2 Zoom In up to 2400% (or Wheel Up)"
                >
                  +
                </button>
                <button
                  type="button"
                  onClick={() => resetZoomAndPanCam2(1)}
                  className={`px-1 rounded-[1px] text-[9.5px] font-bold cursor-pointer ${
                    Math.abs(zoomCam2 - 1) < 0.01 ? 'bg-[#2563EB] text-white' : 'hover:bg-[#E2E8F0] text-[#334155]'
                  }`}
                  title="Cam 2 1:1 Native Sensor Resolution (100%)"
                >
                  1:1
                </button>
                <button
                  type="button"
                  onClick={() => resetZoomAndPanCam2()}
                  className="px-1 hover:bg-[#E2E8F0] text-[#334155] text-[9.5px] font-bold rounded-[1px] cursor-pointer"
                  title="Fit Cam 2 to Viewport (Key: F or Double-Click)"
                >
                  Fit
                </button>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    setCalStickCam2((prev) => ({ ...prev, visible: !prev.visible }))
                  }
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded-[2px] border text-[10px] font-semibold transition-colors cursor-pointer ${
                    calStickCam2.visible
                      ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                      : 'bg-white text-[#334155] border-[#CBD5E1] hover:bg-[#F8FAFC]'
                  }`}
                  title="Toggle Calibration Stick on Camera 2 to calibrate px/m scale"
                >
                  <Ruler className="w-2.5 h-2.5" />
                  <span>{(triangulation.pixelsPerMeterCam2 || 240).toFixed(0)} px/m</span>
                </button>

                {calStickCam2.visible && (
                  <div className="flex items-center bg-white border border-[#CBD5E1] rounded-[2px] px-1 py-0.2 text-[10px]">
                    <span className="text-[#64748B] font-semibold mr-0.5">L:</span>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      value={Math.round(calStickCam2.realLength * 1000)}
                      onChange={(e) => {
                        const mm = Math.max(1, parseFloat(e.target.value) || 100);
                        const m = mm / 1000;
                        const dist = Math.hypot(
                          calStickCam2.pointB.x - calStickCam2.pointA.x,
                          calStickCam2.pointB.y - calStickCam2.pointA.y
                        );
                        const newScale = Math.max(1, Math.round(dist / m));
                        setCalStickCam2((prev) => ({ ...prev, realLength: m }));
                        onUpdateTriangulation({
                          pixelsPerMeterCam2: newScale,
                          calibrationCam2: {
                            active: true,
                            pointA: calStickCam2.pointA,
                            pointB: calStickCam2.pointB,
                            realLength: m,
                            scale: newScale,
                            unit: 'm',
                            locked: false,
                            visible: true,
                          },
                        });
                      }}
                      className="w-9 bg-transparent text-[#1E293B] font-bold font-mono focus:outline-none"
                      title="Stick reference length in mm"
                    />
                    <span className="text-[#64748B]">mm</span>
                  </div>
                )}

                {currentStep?.cam2 ? (
                  <span className="text-[#1E293B] bg-white px-1.5 py-0.2 rounded-[2px] border border-[#CBD5E1] font-mono text-[10px] flex items-center gap-0.5 tabular-nums">
                    <CheckCircle2 className="w-2.5 h-2.5 text-[#2563EB]" />
                    ({currentStep.cam2.px.toFixed(1)},{currentStep.cam2.py.toFixed(1)})
                    {currentStep.isInterpolatedCam2 && (
                      <span className="text-[#D97706] font-bold ml-0.5" title="Sub-frame continuous spline interpolated point">
                        [~]
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-[#64748B] bg-white px-1.5 py-0.2 rounded-[2px] border border-[#CBD5E1] text-[9.5px]">
                    Shift+Click
                  </span>
                )}
                {aviLoaderCam2?.supportsToneMapping && toneMapCam2 && (
                  <RawToneMapPopover
                    compact
                    label="Levels"
                    toneMap={toneMapCam2}
                    onChange={(updates) => {
                      if (!aviLoaderCam2.setToneMap) return;
                      const next = aviLoaderCam2.setToneMap(updates);
                      setToneMapCam2(next);
                      setToneMapRevCam2((v) => v + 1);
                    }}
                    onAutoContrast={async () => {
                      if (!aviLoaderCam2.autoContrast) return;
                      const next = await aviLoaderCam2.autoContrast(currentFrameCam2);
                      setToneMapCam2(next);
                      setToneMapRevCam2((v) => v + 1);
                    }}
                    onResetLinear={() => {
                      if (!aviLoaderCam2.setToneMap) return;
                      const next = aviLoaderCam2.setToneMap(createLinearToneMap(toneMapCam2.bitDepth));
                      setToneMapCam2(next);
                      setToneMapRevCam2((v) => v + 1);
                    }}
                  />
                )}
                <button
                  type="button"
                  onClick={() => fileInputCam2Ref.current?.click()}
                  className="p-0.5 text-[#334155] hover:bg-[#E2E8F0] rounded-[2px] transition-colors cursor-pointer"
                  title="Upload Video for Camera 2"
                >
                  <Upload className="w-3 h-3" />
                </button>
              </div>
            </div>

            <div
              ref={containerRefCam2}
              onContextMenu={(e) => e.preventDefault()}
              onWheel={(e) => handleWheelCamera(e, 'cam2')}
              onDoubleClick={(e) => {
                if (!e.shiftKey && !dragStickTarget) resetZoomAndPanCam2();
              }}
              className="flex-1 relative bg-[#0F172A] min-h-0 overflow-hidden select-none"
            >
              {codecDiagnosticCam2 && (
                <CodecDiagnosticCard
                  diagnostic={codecDiagnosticCam2}
                  slotLabel="CAM 2"
                  compact
                  onSelectAnotherFile={() => fileInputCam2Ref.current?.click()}
                  onOpenFormatsModal={onOpenFormatsModal}
                  onDismiss={onClearCodecDiagnosticCam2}
                />
              )}
              {pendingMrawCam2 && !codecDiagnosticCam2 && (
                <div className="absolute inset-0 z-30 flex items-center justify-center bg-[#0F1216]/85 p-3 overflow-y-auto">
                  <PhotronMrawSidecarCard
                    pending={pendingMrawCam2}
                    cameraLabel="CAM 2"
                    onAttachSidecar={(cihFile) => onAttachMrawSidecarCam2?.(cihFile)}
                    onApplyManualSpecs={(specs) => onApplyMrawManualSpecsCam2?.(specs)}
                    onDismiss={() => onDismissPendingMrawCam2?.()}
                  />
                </div>
              )}
              {videoUrlCam2 || isChunkedCam2 ? (
                <>
                  <div
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      width: canvasSizeCam2.width,
                      height: canvasSizeCam2.height,
                      transform: `translate3d(${panCam2.x}px, ${panCam2.y}px, 0) scale(${zoomCam2})`,
                      transformOrigin: '0 0',
                      transition: isPanningCam2 ? 'none' : 'transform 0.04s ease-out',
                      imageRendering: zoomCam2 >= 3.0 ? 'pixelated' : 'auto',
                      opacity: cam2InWindow ? 1 : 0.35,
                    }}
                    className="rounded-[2px] overflow-hidden border border-[#334155] shadow-xl bg-black"
                  >
                    {!isChunkedCam2 && Boolean(videoUrlCam2) && (
                      <video
                        ref={videoRefCam2}
                        src={normalizeVideoUrl(videoUrlCam2)}
                        playsInline
                        muted
                        preload="auto"
                        onLoadedMetadata={() => {
                          handleLoadedMetadataCam2();
                          renderOverlay(canvasRefCam2.current, 'cam2');
                        }}
                        onDurationChange={() => {
                          handleLoadedMetadataCam2();
                          renderOverlay(canvasRefCam2.current, 'cam2');
                        }}
                        onSeeked={() => {
                          mediaDiagnostics.logEvent('cam2', 'seeked', videoRefCam2.current);
                          renderOverlay(canvasRefCam2.current, 'cam2');
                        }}
                        onCanPlay={() => {
                          mediaDiagnostics.logEvent('cam2', 'canplay', videoRefCam2.current);
                          renderOverlay(canvasRefCam2.current, 'cam2');
                        }}
                        onTimeUpdate={() => renderOverlay(canvasRefCam2.current, 'cam2')}
                        onPlay={() => mediaDiagnostics.logEvent('cam2', 'play', videoRefCam2.current)}
                        onPause={() => mediaDiagnostics.logEvent('cam2', 'pause', videoRefCam2.current)}
                        onRateChange={() => mediaDiagnostics.logEvent('cam2', 'ratechange', videoRefCam2.current)}
                        onWaiting={() => mediaDiagnostics.logEvent('cam2', 'waiting', videoRefCam2.current)}
                        onStalled={() => mediaDiagnostics.logEvent('cam2', 'stalled', videoRefCam2.current)}
                        onError={() => {
                          if (isChunkedCam2) {
                            setCam2Error(null);
                            return;
                          }
                          mediaDiagnostics.logEvent('cam2', 'error', videoRefCam2.current);
                          setCam2Error('Video codec in Camera 2 is not supported natively by this browser. A standard H.264 MP4 conversion is recommended.');
                        }}
                        className="block"
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'fill',
                          display: 'block',
                          imageRendering: zoomCam2 >= 3.0 ? 'pixelated' : 'auto',
                        }}
                      />
                    )}
                    <canvas
                      ref={canvasRefCam2}
                      width={canvasSizeCam2.width}
                      height={canvasSizeCam2.height}
                      onMouseDown={(e) => handleMouseDown(e, 'cam2')}
                      onMouseUp={(e) => handleMouseUp(e, 'cam2')}
                      onMouseEnter={() => setActiveCameraHover('cam2')}
                      onMouseLeave={() => {
                        setActiveCameraHover(null);
                        setIsPanningCam2(false);
                        if (pointerGestureRef.current?.camId === 'cam2') pointerGestureRef.current = null;
                      }}
                      onMouseMove={(e) => handleMouseMove(e, 'cam2')}
                      className="absolute inset-0 w-full h-full"
                      style={{
                        width: '100%',
                        height: '100%',
                        display: 'block',
                        cursor:
                          isPanningCam2 || dragStickTarget?.camId === 'cam2'
                            ? 'grabbing'
                            : isShiftPressed || !requireShiftToMark
                            ? 'crosshair'
                            : 'grab',
                        imageRendering: zoomCam2 >= 3.0 ? 'pixelated' : 'auto',
                      }}
                    />
                    {cam2Error && !codecDiagnosticCam2 && !isChunkedCam2 && (
                      <div className="absolute inset-0 z-20 bg-slate-900/95 text-white flex flex-col items-center justify-center p-4 text-center select-text">
                        <AlertCircle className="w-7 h-7 text-amber-400 mb-1.5" />
                        <span className="font-bold text-xs mb-1">Camera 2 Codec Notice</span>
                        <span className="text-[11px] text-slate-300 max-w-sm mb-3">{cam2Error}</span>
                        <div className="flex flex-wrap items-center justify-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => fileInputCam2Ref.current?.click()}
                            className="px-2.5 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[11px] font-semibold rounded-[3px] cursor-pointer"
                          >
                            Select Other File
                          </button>
                          {onOpenFormatsModal && (
                            <button
                              type="button"
                              onClick={() => onOpenFormatsModal('video-prep')}
                              className="px-2.5 py-1 bg-slate-700 hover:bg-slate-600 text-white text-[11px] font-semibold rounded-[3px] cursor-pointer"
                            >
                              Video Prep Tips
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  {!cam2InWindow && (
                    <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
                      <div className="bg-[#181B20]/95 border border-[#F59E0B] rounded-[2px] px-3 py-1.5 shadow-lg flex flex-col items-center gap-0.5 font-mono">
                        <span className="text-[10.5px] font-bold tracking-wider text-[#F59E0B] uppercase tabular-nums">
                          OUT OF CLIP WINDOW (t = {masterTestTimeSec.toFixed(4)} s)
                        </span>
                        <span className="text-[9.5px] text-[#CBD5E1] tabular-nums">
                          CAM 2 Active: F#{startFrameCam2}..F#{endFrameCam2} ({stereoWindow.tStartCam2.toFixed(4)}s to {stereoWindow.tEndCam2.toFixed(4)}s)
                        </span>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center text-center p-4 select-none">
                  <div className="relative w-14 h-14 mb-2 border border-[#0284C7]/40 rounded-full flex items-center justify-center">
                    <div className="w-8 h-8 border border-[#0284C7]/30 rounded-full flex items-center justify-center">
                      <div className="w-2 h-2 rounded-full bg-[#0284C7]" />
                    </div>
                    <div className="absolute inset-x-0 top-1/2 h-[1px] bg-[#0284C7]/40" />
                    <div className="absolute inset-y-0 left-1/2 w-[1px] bg-[#0284C7]/40" />
                  </div>
                  <span className="font-mono text-xs font-bold tracking-wider text-slate-300">
                    OPTICAL SENSOR 2 (CAM 2)
                  </span>
                  <span className="text-[10px] text-slate-400 mt-1 max-w-[200px]">
                    Capture Rate: {fpsCam2.toLocaleString()} fps. Drag &amp; drop video file here.
                  </span>
                  <button
                    type="button"
                    onClick={() => fileInputCam2Ref.current?.click()}
                    className="mt-2 px-3 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold rounded-[3px] flex items-center gap-1.5 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Load Video</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 8x Sub-Pixel Reticle Loupe Overlay for Stereo Cameras */}
        {isLoupeVisible && activeCameraHover && mouseCoord && (
          <div className="absolute top-8 right-3 bg-[#F1F3F5]/95 border border-[#CBD5E1] rounded-[3px] p-1.5 flex flex-col gap-1 pointer-events-none z-30 shadow-lg select-none">
            <div className="flex items-center justify-between text-[10px] font-bold text-[#1E293B] px-1 border-b border-[#CBD5E1] pb-0.5">
              <span className="flex items-center gap-1">
                <span className={`w-1.5 h-1.5 rounded-full ${isShiftPressed ? 'bg-[#D97706]' : 'bg-[#2563EB]'}`} />
                <span>Loupe 8× ({activeCameraHover === 'cam1' ? 'CAM 1' : 'CAM 2'})</span>
              </span>
              <div className="flex items-center gap-1">
                {onSnapToReport && (
                  <button
                    type="button"
                    onClick={() => {
                      const lc = loupeCanvasRef.current;
                      if (!lc) return;
                      const encoded = encodeCanvasToReportJpeg(lc, 1600, 0.9);
                      if (!encoded) return;
                      onSnapToReport({
                        dataUrl: encoded.dataUrl,
                        mimeType: encoded.mimeType,
                        width: encoded.width,
                        height: encoded.height,
                        kind: 'fiducial-zoom',
                        title: `8x Stereo Loupe (${activeCameraHover === 'cam1' ? 'CAM 1' : 'CAM 2'} F#${currentFrame})`,
                        caption: `Sub-pixel 8x reticle capture on ${activeCameraHover === 'cam1' ? 'Camera 1' : 'Camera 2'} at (${mouseCoord.x.toFixed(2)}, ${mouseCoord.y.toFixed(2)}) px.`,
                        frameIndex: currentFrame,
                        timestampSec: masterTestTimeSec,
                      });
                    }}
                    className="pointer-events-auto bg-white hover:bg-blue-50 border border-[#CBD5E1] hover:border-[#2563EB] text-[#1E293B] px-1 rounded-[2px] text-[9px] font-semibold cursor-pointer"
                    title="Capture 8x Stereo Loupe to Report Queue"
                  >
                    +Snap
                  </button>
                )}
                <span className="font-mono text-[9px] text-[#334155] bg-white px-1 rounded-[2px] border border-[#CBD5E1]">
                  {isShiftPressed ? 'SHIFT' : 'Sub-px'}
                </span>
              </div>
            </div>
            <div className="relative w-32 h-32 bg-[#0F172A] rounded-[2px] border border-[#CBD5E1] overflow-hidden">
              <canvas
                ref={loupeCanvasRef}
                width={128}
                height={128}
                className="block w-full h-full"
                style={{ imageRendering: 'pixelated' }}
              />
            </div>
            <div className="text-[9.5px] font-mono text-[#1E293B] px-0.5 flex items-center justify-between tabular-nums">
              <span className="text-[#64748B]">u, v:</span>
              <strong className="text-[#2563EB] font-bold">
                {mouseCoord.x.toFixed(2)}, {mouseCoord.y.toFixed(2)} px
              </strong>
            </div>
          </div>
        )}
      </div>

      {/* Unified Master Transport & Scrubber Bar (with upward Sync / Offset Config Popover) */}
      <div className="bg-[#F1F3F5] border-t border-[#CBD5E1] px-2.5 py-1.5 space-y-1.5 text-xs select-none shrink-0 relative">
        {/* Upward Floating Sync / Offset & Solo Camera Popover (Kept mounted in DOM via hidden when closed) */}
        <div
          id="stereo-sync-offset-popover"
          className={`${
            showSyncPopover ? 'block' : 'hidden'
          } absolute bottom-full mb-1.5 right-2 z-50 w-[520px] max-w-[96vw] bg-white border border-[#CBD5E1] rounded-[3px] shadow-2xl p-2.5 text-[11px] text-[#1E293B] space-y-2.5`}
        >
          <div className="flex items-center justify-between border-b border-[#E2E8F0] pb-1.5">
            <div className="flex items-center gap-2 font-bold text-[#1E293B]">
              <Sliders className="w-3.5 h-3.5 text-[#2563EB]" />
              <span>Stereo Frame Offset, Anchor Calibration &amp; Solo Transport</span>
            </div>
            <button
              type="button"
              onClick={() => setShowSyncPopover(false)}
              className="px-1.5 py-0.5 rounded-[2px] bg-[#F1F3F5] hover:bg-[#E2E8F0] text-[#475569] text-[10px] font-bold cursor-pointer"
            >
              Close
            </button>
          </div>

          {/* Anchor Pair & Sync Tolerance Row */}
          <div className="bg-[#F8FAFC] border border-[#E2E8F0] rounded-[3px] p-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-mono text-[10.5px]">
              <span className="text-[#475569] font-semibold">Anchors:</span>
              <span className="text-[#2563EB] font-bold">n(Cam1):</span>
              <input
                type="number"
                min="0"
                value={anchorCam1}
                onChange={(e) => {
                  const n = Math.max(0, parseInt(e.target.value, 10) || 0);
                  onUpdateTriangulation({
                    syncConfig: {
                      ...canonicalSync,
                      anchorFrameCam1: n,
                      anchorFrameCam2: anchorCam2,
                      fpsCam1,
                      fpsCam2,
                      toleranceSec: syncToleranceSec,
                    },
                  });
                  masterTestTimeRef.current = 0;
                  setMasterTestTimeSec(0);
                  setAnchorLockNotice({
                    anchorCam1: n,
                    anchorCam2,
                    fusedCount: steps.length,
                  });
                }}
                className="w-12 px-1 py-0.5 bg-white border border-[#CBD5E1] rounded-[2px] text-center font-bold"
                title="Camera 1 anchor frame n"
              />
              <span className="text-[#0284C7] font-bold ml-1">m(Cam2):</span>
              <input
                type="number"
                min="0"
                value={anchorCam2}
                onChange={(e) => {
                  const m = Math.max(0, parseInt(e.target.value, 10) || 0);
                  onUpdateTriangulation({
                    syncConfig: {
                      ...canonicalSync,
                      anchorFrameCam1: anchorCam1,
                      anchorFrameCam2: m,
                      fpsCam1,
                      fpsCam2,
                      toleranceSec: syncToleranceSec,
                    },
                  });
                  masterTestTimeRef.current = 0;
                  setMasterTestTimeSec(0);
                  setAnchorLockNotice({
                    anchorCam1,
                    anchorCam2: m,
                    fusedCount: steps.length,
                  });
                }}
                className="w-12 px-1 py-0.5 bg-white border border-[#CBD5E1] rounded-[2px] text-center font-bold"
                title="Camera 2 anchor frame m"
              />
              <span className="text-[#64748B] ml-1">
                (&tau;=0: F#{eventSpanInfo.anchorFrameCam1}&harr;F#{eventSpanInfo.anchorFrameCam2} | [{eventSpanInfo.minTauSec.toFixed(3)}s..{eventSpanInfo.maxTauSec.toFixed(3)}s] | &Delta;t = {syncStatus.deltaTimeSyncMs.toFixed(2)} ms)
              </span>
            </div>

            <button
              id="btn-set-anchor-current"
              type="button"
              onClick={() => {
                onUpdateTriangulation({
                  syncConfig: {
                    ...canonicalSync,
                    anchorFrameCam1: currentFrame,
                    anchorFrameCam2: currentFrameCam2,
                    fpsCam1,
                    fpsCam2,
                    toleranceSec: syncToleranceSec,
                  },
                });
                // Immediately snap Master Event-Time Clock to tau = 0 at the newly anchored frame pair
                masterTestTimeRef.current = 0;
                setMasterTestTimeSec(0);
                setIrigSyncNotice(null);
                setAnchorLockNotice({
                  anchorCam1: currentFrame,
                  anchorCam2: currentFrameCam2,
                  fusedCount: steps.length,
                });
              }}
              className="px-2 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-[3px] text-[10px] font-semibold transition-colors cursor-pointer"
              title="Lock current Cam 1 and Cam 2 frames as synchronized tau = 0 anchor pair and immediately re-fuse 3D tracks"
            >
              Set Anchor to Current ({currentFrame} &harr; {currentFrameCam2})
            </button>
          </div>

          {anchorLockNotice && (
            <div
              id="stereo-anchor-lock-status-popover"
              className="flex items-center justify-between gap-2 bg-emerald-50 border border-emerald-400 rounded-[2px] px-2 py-1 font-mono text-[10px] text-emerald-900 font-semibold tabular-nums"
            >
              <span>
                Anchor locked: F#{anchorLockNotice.anchorCam1} &harr; F#{anchorLockNotice.anchorCam2} (&tau; = 0.000 s) &middot; Re-fused {anchorLockNotice.fusedCount} pts
              </span>
              <button
                type="button"
                onClick={() => setAnchorLockNotice(null)}
                className="text-emerald-700 hover:text-emerald-950 font-bold cursor-pointer px-1"
                title="Dismiss anchor confirmation"
              >
                &times;
              </button>
            </div>
          )}

          {/* Phase 4: 1-Click IRIG-B Automatic 3D Stereo Sync Row */}
          <div className="bg-[#181B20] border border-[#334155] rounded-[2px] p-2 text-[#E2E8F0] space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="font-mono text-[10px] tabular-nums">
                <div className="font-bold text-white uppercase tracking-wider">
                  IRIG-B Timecode Auto-Sync
                </div>
                <div className="text-[#94A3B8]">
                  C1: {aviLoaderCam1?.metadata?.irigTiming?.triggerTimecode || 'N/A'} | C2:{' '}
                  {aviLoaderCam2?.metadata?.irigTiming?.triggerTimecode || 'N/A'}
                </div>
              </div>
              <button
                id="btn-popover-auto-sync-irig"
                type="button"
                disabled={
                  !aviLoaderCam1?.metadata?.irigTiming || !aviLoaderCam2?.metadata?.irigTiming
                }
                onClick={() => {
                  const res = computeIrigStereoAutoSync(
                    aviLoaderCam1?.metadata?.irigTiming,
                    aviLoaderCam2?.metadata?.irigTiming,
                    fpsCam1,
                    fpsCam2
                  );
                  if (!res.valid) {
                    setIrigSyncNotice({
                      kind: 'warn',
                      text: res.reason || 'IRIG-B capture windows do not overlap.',
                    });
                    return;
                  }
                  onUpdateTriangulation({
                    fpsCam1: res.fpsCam1,
                    fpsCam2: res.fpsCam2,
                    timeOffsetCam2Sec: res.residualSec,
                    syncConfig: {
                      anchorFrameCam1: res.anchorFrameCam1,
                      anchorFrameCam2: res.anchorFrameCam2,
                      fpsCam1: res.fpsCam1,
                      fpsCam2: res.fpsCam2,
                      toleranceSec: syncToleranceSec,
                      playbackMaster: triangulation.syncConfig?.playbackMaster || 'both',
                      subFrameResidualSec: res.residualSec,
                      irigOriginIso: res.irigOriginIso,
                      irigOriginEpochSec: res.irigOriginEpochSec,
                      irigSyncActive: true,
                    },
                  });
                  masterTestTimeRef.current = 0;
                  setMasterTestTimeSec(0);
                  onFrameChange(res.anchorFrameCam1);
                  setAnchorLockNotice({
                    anchorCam1: res.anchorFrameCam1,
                    anchorCam2: res.anchorFrameCam2,
                    fusedCount: steps.length,
                  });
                  setIrigSyncNotice({
                    kind: 'ok',
                    text: `Synced F#${res.anchorFrameCam1} <-> F#${res.anchorFrameCam2} | t=0: ${res.irigOriginIso} | dt=${(res.residualSec * 1000).toFixed(4)} ms`,
                  });
                }}
                className={`px-2 py-1 rounded-[2px] font-mono text-[10px] font-bold border transition-colors shrink-0 ${
                  aviLoaderCam1?.metadata?.irigTiming && aviLoaderCam2?.metadata?.irigTiming
                    ? 'bg-[#2563EB] hover:bg-[#1D4ED8] text-white border-[#1D4ED8] cursor-pointer'
                    : 'bg-[#232730] text-[#64748B] border-[#334155] cursor-not-allowed'
                }`}
              >
                Auto-Sync via IRIG-B
              </button>
            </div>
            {triangulation.syncConfig?.irigOriginIso && (
              <div className="font-mono text-[10px] text-[#93C5FD] tabular-nums border-t border-[#334155] pt-1">
                IRIG-B t=0: <strong className="text-white">{triangulation.syncConfig.irigOriginIso}</strong>
                {triangulation.syncConfig.subFrameResidualSec !== undefined && (
                  <span>
                    {' '}
                    &bull; &Delta;t = {(triangulation.syncConfig.subFrameResidualSec * 1000).toFixed(4)} ms
                  </span>
                )}
              </div>
            )}
            {irigSyncNotice && (
              <div
                className={`font-mono text-[10px] px-1.5 py-1 rounded-[2px] border ${
                  irigSyncNotice.kind === 'ok'
                    ? 'bg-[#0F291E] border-[#10B981]/50 text-[#A7F3D0]'
                    : 'bg-[#292012] border-[#F59E0B]/50 text-[#FDE68A]'
                }`}
              >
                {irigSyncNotice.text}
              </div>
            )}
          </div>

          {/* Per-Camera Solo Transport & Frame Offset Steppers */}
          <div className="grid grid-cols-2 gap-2">
            {/* Cam 1 Solo Controls */}
            <div className="bg-[#F8FAFC] border border-[#E2E8F0] rounded-[3px] p-2 space-y-1.5">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <span className="font-bold text-[#1E293B]">CAM 1 SOLO</span>
                <span className="text-[#2563EB] font-bold">
                  F#{currentFrame} ({formatStereoTime(timeCam1, fpsCam1)})
                </span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onFrameChange(Math.max(clip.startFrame, currentFrame - 1))}
                  className="px-1.5 py-0.5 rounded-[2px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] font-mono text-[10px] cursor-pointer"
                >
                  -1
                </button>
                <button
                  id="btn-play-cam1"
                  type="button"
                  onClick={handleTogglePlayCam1}
                  className={`flex-1 flex items-center justify-center gap-1 px-2 py-0.5 rounded-[2px] font-semibold text-[10px] border transition-colors cursor-pointer ${
                    isPlayingCam1
                      ? 'bg-[#D97706] text-white border-[#B45309]'
                      : 'bg-[#2563EB] text-white border-[#1D4ED8]'
                  }`}
                >
                  {isPlayingCam1 ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  <span>{isPlayingCam1 ? 'Pause Cam 1' : 'Play Cam 1'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onFrameChange(Math.min(clip.endFrame, currentFrame + 1))}
                  className="px-1.5 py-0.5 rounded-[2px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] font-mono text-[10px] cursor-pointer"
                >
                  +1
                </button>
              </div>
            </div>

            {/* Cam 2 Solo Controls */}
            <div className="bg-[#F8FAFC] border border-[#E2E8F0] rounded-[3px] p-2 space-y-1.5">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <span className="font-bold text-[#1E293B]">CAM 2 SOLO</span>
                <span className="text-[#0284C7] font-bold">
                  F#{currentFrameCam2} ({formatStereoTime(timeCam2, fpsCam2)})
                </span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setCurrentFrameCam2((prev) => Math.max(startFrameCam2, prev - 1))}
                  className="px-1.5 py-0.5 rounded-[2px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] font-mono text-[10px] cursor-pointer"
                >
                  -1
                </button>
                <button
                  id="btn-play-cam2"
                  type="button"
                  onClick={handleTogglePlayCam2}
                  className={`flex-1 flex items-center justify-center gap-1 px-2 py-0.5 rounded-[2px] font-semibold text-[10px] border transition-colors cursor-pointer ${
                    isPlayingCam2
                      ? 'bg-[#D97706] text-white border-[#B45309]'
                      : 'bg-[#2563EB] text-white border-[#1D4ED8]'
                  }`}
                >
                  {isPlayingCam2 ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  <span>{isPlayingCam2 ? 'Pause Cam 2' : 'Play Cam 2'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setCurrentFrameCam2((prev) => Math.min(endFrameCam2, prev + 1))}
                  className="px-1.5 py-0.5 rounded-[2px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] font-mono text-[10px] cursor-pointer"
                >
                  +1
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Scrubber Slider (Full Union Physical Time Span) & Synchronized Telemetry Readout Row */}
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 text-[11px] font-mono font-semibold text-[#1E293B] shrink-0">
            <span className="text-[#64748B]">F:</span>
            <input
              type="number"
              min={clip.startFrame}
              max={clip.endFrame}
              value={currentFrame}
              onChange={(e) => {
                const val = parseInt(e.target.value, 10);
                if (!isNaN(val) && val >= clip.startFrame && val <= clip.endFrame) {
                  onFrameChange(val);
                }
              }}
              className="w-13 px-1 py-0.5 rounded-[2px] border border-[#CBD5E1] bg-white text-[#1E293B] font-bold text-center outline-none tabular-nums"
              title="Master Camera 1 Frame index"
            />
          </div>

          <input
            id="dual-master-scrubber"
            type="range"
            min={isSingleFrameMaster ? 0 : eventSpanInfo.minTauSec}
            max={isSingleFrameMaster ? 1 : eventSpanInfo.maxTauSec}
            step={Math.max(1e-5, 1 / Math.max(fpsCam1, fpsCam2))}
            value={Math.min(
              isSingleFrameMaster ? 0 : eventSpanInfo.maxTauSec,
              Math.max(isSingleFrameMaster ? 0 : eventSpanInfo.minTauSec, masterTestTimeSec)
            )}
            disabled={isSingleFrameMaster}
            onChange={(e) => {
              const tVal = parseFloat(e.target.value);
              if (Number.isFinite(tVal)) {
                setMasterClockToTime(tVal);
              }
            }}
            className="flex-1 h-1.5 bg-[#CBD5E1] rounded-[2px] appearance-none cursor-pointer disabled:opacity-45 disabled:cursor-default"
            title={`Master Event-Time Clock Scrubber (${eventSpanInfo.minTauSec.toFixed(4)}s to ${eventSpanInfo.maxTauSec.toFixed(4)}s; τ=0 at F#${eventSpanInfo.anchorFrameCam1} ↔ F#${eventSpanInfo.anchorFrameCam2})`}
          />

          <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px] tabular-nums">
            <span className="bg-white px-1.5 py-0.5 rounded-[2px] border border-[#CBD5E1] text-[#1E293B] font-semibold">
              Cam 1: Fr {currentFrame} / {fpsCam1} fps
              {!cam1InWindow && <span className="text-[#D97706] ml-1">[OUT]</span>}
            </span>
            <span className="bg-white px-1.5 py-0.5 rounded-[2px] border border-[#CBD5E1] text-[#1E293B] font-semibold">
              Cam 2: Fr {currentFrameCam2} / {fpsCam2} fps
              {!cam2InWindow && <span className="text-[#D97706] ml-1">[OUT]</span>}
            </span>
            <span
              className="bg-[#181B20] text-[#E2E8F0] px-1.5 py-0.5 rounded-[2px] border border-[#334155] font-bold"
              title={`Active τ=0 Anchor: Cam 1 F#${eventSpanInfo.anchorFrameCam1} ↔ Cam 2 F#${eventSpanInfo.anchorFrameCam2} | Signed Span [${eventSpanInfo.minTauSec.toFixed(3)}s .. ${eventSpanInfo.maxTauSec.toFixed(3)}s]`}
            >
              Master &tau; = {masterTestTimeSec.toFixed(4)} s
            </span>
            {!stereoWindow.hasOverlap && (
              <span
                className="bg-[#181B20] text-[#F59E0B] px-1.5 py-0.5 rounded-[2px] border border-[#F59E0B] font-bold"
                title="Cam 1 and Cam 2 active clip windows do not overlap in physical test time"
              >
                NO OVERLAP
              </span>
            )}
          </div>
        </div>

        {/* Master Playback Controls & Sync Popover Trigger Row */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setMasterClockToTime(eventSpanInfo.minTauSec)}
              className="p-1 rounded-[3px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] cursor-pointer"
              title="Jump to Start of Event Window"
            >
              <SkipBack className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() =>
                setMasterClockToTime(masterTestTimeRef.current - clip.stepSize / Math.max(1, fpsCam1))
              }
              className="px-2 py-0.5 rounded-[3px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] font-mono text-[11px] cursor-pointer"
              title="Step Back"
            >
              -Step
            </button>

            <button
              id="btn-play-both"
              type="button"
              onClick={handleTogglePlayBoth}
              disabled={isSingleFrameMaster}
              className="flex items-center gap-1 px-3 py-0.5 rounded-[3px] bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-45 text-white font-semibold border border-[#1D4ED8] shadow-xs cursor-pointer text-[11px]"
              title="Play both cameras in Master Physical Clock lockstep"
            >
              {isPlayingBoth ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              <span>{isPlayingBoth ? 'Pause Both' : 'Play Both (Sync)'}</span>
            </button>

            <button
              type="button"
              onClick={() =>
                setMasterClockToTime(masterTestTimeRef.current + clip.stepSize / Math.max(1, fpsCam1))
              }
              className="px-2 py-0.5 rounded-[3px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] font-mono text-[11px] cursor-pointer"
              title="Step Forward"
            >
              +Step
            </button>

            <button
              type="button"
              onClick={() => setMasterClockToTime(eventSpanInfo.maxTauSec)}
              className="p-1 rounded-[3px] bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] text-[#1E293B] cursor-pointer"
              title="Jump to End of Event Window"
            >
              <SkipForward className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setIsLooping(!isLooping)}
              className={`p-1 rounded-[3px] border cursor-pointer ${
                isLooping
                  ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                  : 'bg-white text-[#64748B] border-[#CBD5E1]'
              }`}
              title={isLooping ? 'Looping Enabled' : 'Looping Disabled'}
            >
              <Repeat className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1.5 min-w-0">
            {anchorLockNotice && (
              <span
                id="stereo-anchor-lock-status-bar"
                className="hidden md:inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[2px] bg-emerald-50 border border-emerald-400 text-emerald-900 font-mono text-[10px] font-semibold tabular-nums truncate max-w-[340px]"
                title={`Anchor locked: F#${anchorLockNotice.anchorCam1} ↔ F#${anchorLockNotice.anchorCam2} (τ = 0.000 s) · Re-fused ${anchorLockNotice.fusedCount} pts`}
              >
                Anchor locked: F#{anchorLockNotice.anchorCam1}&harr;F#{anchorLockNotice.anchorCam2} (&tau; = 0.000 s) &middot; Re-fused {anchorLockNotice.fusedCount} pts
              </span>
            )}
            {/* Sync / Offset Config Popover Button */}
            <button
              id="btn-stereo-sync-popover"
              type="button"
              onClick={() => setShowSyncPopover((prev) => !prev)}
              className={`px-2 py-0.5 rounded-[3px] border text-[10.5px] font-mono font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                showSyncPopover
                  ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                  : 'bg-white hover:bg-[#E2E8F0] text-[#1E293B] border-[#CBD5E1]'
              }`}
              title="Open Camera 1 / Camera 2 Frame Offset, Anchor Pair & Solo Transport Popover"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  syncStatus.status === 'synchronized'
                    ? 'bg-emerald-500'
                    : syncStatus.status === 'within_tolerance'
                    ? 'bg-amber-500'
                    : 'bg-red-500'
                }`}
              />
              <span>
                Sync [{anchorCam1}&harr;{anchorCam2}]
              </span>
            </button>

            <div className="flex items-center gap-1 text-[11px] text-[#334155] font-medium">
              <select
                value={playbackSpeed}
                onChange={(e) => handlePlaybackSpeedChange(parseFloat(e.target.value))}
                className="bg-white border border-[#CBD5E1] rounded-[3px] px-1.5 py-0.5 font-mono text-[10.5px] text-[#1E293B] font-semibold cursor-pointer"
                title="Playback Speed"
              >
                <option value="0.25">0.25x</option>
                <option value="0.5">0.5x</option>
                <option value="1">1.0x</option>
                <option value="2">2.0x</option>
              </select>
            </div>

            {onUndoLastPoint && (
              <button
                id="btn-stereo-transport-undo"
                type="button"
                onClick={onUndoLastPoint}
                disabled={canUndo !== undefined ? !canUndo : steps.length === 0}
                className="flex items-center gap-1 px-2 py-0.5 rounded-[3px] bg-white hover:bg-[#E2E8F0] disabled:opacity-40 disabled:pointer-events-none border border-[#CBD5E1] text-[#1E293B] text-[10.5px] font-semibold cursor-pointer"
                title={`Undo (Ctrl+Z)${undoCount > 0 ? ` • ${undoCount} action(s)` : ''}`}
              >
                <Undo2 className="w-3 h-3 text-[#2563EB]" />
                <span>Undo</span>
              </button>
            )}

            {onRedoLastPoint && (
              <button
                id="btn-stereo-transport-redo"
                type="button"
                onClick={onRedoLastPoint}
                disabled={!canRedo}
                className="flex items-center gap-1 px-2 py-0.5 rounded-[3px] bg-white hover:bg-[#E2E8F0] disabled:opacity-40 disabled:pointer-events-none border border-[#CBD5E1] text-[#1E293B] text-[10.5px] font-semibold cursor-pointer"
                title={`Redo (Ctrl+Y / Ctrl+Shift+Z)${redoCount > 0 ? ` • ${redoCount} action(s)` : ''}`}
              >
                <Redo2 className="w-3 h-3 text-[#2563EB]" />
                <span>Redo</span>
              </button>
            )}

            {currentStep && (
              <button
                type="button"
                onClick={() => onDeletePoint(currentFrame)}
                className="flex items-center gap-1 px-2 py-0.5 rounded-[3px] text-[#DC2626] bg-white hover:bg-red-50 border border-[#CBD5E1] text-[10.5px] font-semibold cursor-pointer"
                title="Delete tracking point at current frame (Del)"
              >
                <Trash className="w-3 h-3" />
                <span>Del</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
