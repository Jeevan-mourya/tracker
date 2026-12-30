import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Crosshair,
  Play,
  Square,
  CheckCircle2,
  AlertTriangle,
  Sliders,
  Video,
  Activity,
  ZoomIn,
  ZoomOut,
  Maximize2,
  BoxSelect,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  StepForward,
  StepBack,
  FastForward,
  PauseCircle,
  Cpu,
} from 'lucide-react';
import { ClipSettings, SubPixelRefinementMethod, Track, TrackingQualityStatus } from '../types';
import { UnifiedFrameSource } from '../video/unifiedFrameSource';
import {
  AutoTargetMode,
  AutoTrackDirection,
  AutoTrackedPoint,
  AutoTrackerConfig,
  AutoTrackerProgress,
  AutoTrackerSequenceReport,
  BackgroundSuppressionStatus,
  DEFAULT_AUTO_TRACKER_CONFIG,
  DecodedStudioFrame,
  DetectedTargetKind,
  FiducialCenterResult,
  PreprocessingMode,
  RoiBox,
  StaticBgSuppressionMode,
  TemplateMaskShape,
  auditTrackedTrajectoryKinematics,
  autoTrackSequenceOnVideoUrl,
  autoTrackSequenceWithReportOnFrameSource,
  decodeSingleStudioFrame,
  detectAndSnapTargetInRoi,
  extractLuminanceBuffer,
} from '../math/autoTracker';
import {
  AutoTrackWorkerClient,
  runAutoTrackSequenceInWorker,
} from '../workers/autoTrackWorkerClient';
import {
  ActiveBoxKind,
  BoxHitTarget,
  InteractiveBoxState,
  applyBoxDragDelta,
  applyKeyboardBoxAction,
  clampInteractiveBoxes,
  createInteractiveBoxStateFromCenter,
  getBoxHandles,
  getSearchRect,
  getTemplateRect,
  hitTestInteractiveBoxes,
  interactiveBoxesToTrackerConfigPatch,
  templateBoxToRoiBox,
} from '../utils/autoTrackBoxControls';
import {
  formatContainerFpsSourceBadge,
  formatFpsDisplay,
  resolveEffectiveCaptureFps,
  resolveEffectiveContainerFps,
} from '../utils/videoFramerateProbe';
import { TimingProofPopover } from './TimingProofPopover';

export interface AutoTrackerCommitPayload {
  trackId: string;
  camera: 'cam1' | 'cam2';
  points: AutoTrackedPoint[];
  replaceExistingInRange: boolean;
}

interface AutoTrackerModalProps {
  isOpen: boolean;
  onClose: () => void;
  analysisMode: '2D' | '3D' | '6DOF';
  tracks: Track[];
  activeTrackId: string;
  currentFrame: number;
  currentFrameCam2: number;
  clipCam1: ClipSettings;
  clipCam2: ClipSettings;
  frameSourceCam1: UnifiedFrameSource | null;
  frameSourceCam2: UnifiedFrameSource | null;
  videoUrlCam1: string;
  videoUrlCam2: string;
  isSynthetic: boolean;
  onCommitTrackedPoints: (payload: AutoTrackerCommitPayload) => void;
  onUpdateClip?: (camera: 'cam1' | 'cam2', updates: Partial<ClipSettings>) => void;
}

type RunExecutionMode = 'automatic' | 'semi_auto';
type LoupeZoomLevel = 8 | 12 | 16;

const RAD_TO_DEG = 180 / Math.PI;

/** Miniature inline SVG glyph representing a 4-quadrant yellow/black photogrammetry bowtie sticker */
const BowtieStickerGlyph: React.FC<{ className?: string }> = ({ className = 'w-3.5 h-3.5' }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
    <circle cx="12" cy="12" r="10.5" fill="#FACC15" stroke="#0F172A" strokeWidth="1.4" />
    <path d="M12,1.5 A10.5,10.5 0 0,0 1.5,12 L12,12 Z" fill="#18181B" />
    <path d="M12,12 L22.5,12 A10.5,10.5 0 0,1 12,22.5 Z" fill="#18181B" />
    <circle cx="12" cy="12" r="1.4" fill="#EF4444" />
  </svg>
);

function findBestSeedForTrack(
  track: Track | undefined,
  camera: 'cam1' | 'cam2',
  analysisMode: '2D' | '3D' | '6DOF',
  preferredFrame: number
): { frame: number; u: number; v: number; found: boolean } {
  if (!track) {
    return { frame: preferredFrame, u: 0, v: 0, found: false };
  }

  if (analysisMode === '3D') {
    const stream = camera === 'cam1' ? track.stepsCam1 : track.stepsCam2;
    if (stream && stream.length > 0) {
      const exact = stream.find((s) => s.frame === preferredFrame);
      const chosen =
        exact ||
        [...stream].sort(
          (a, b) => Math.abs(a.frame - preferredFrame) - Math.abs(b.frame - preferredFrame)
        )[0];
      return { frame: chosen.frame, u: chosen.px, v: chosen.py, found: true };
    }

    const legacy = track.steps.filter((s) =>
      camera === 'cam1'
        ? (s.cam1?.px ?? s.cam1Px ?? s.px) !== undefined
        : (s.cam2?.px ?? s.cam2Px) !== undefined
    );
    if (legacy.length > 0) {
      const getFrame = (s: Track['steps'][number]): number =>
        camera === 'cam1'
          ? s.sourceCam1Frame ?? s.frame
          : s.sourceCam2Frame ?? s.cam2Frame ?? s.frame;
      const chosen =
        legacy.find((s) => getFrame(s) === preferredFrame) ||
        [...legacy].sort(
          (a, b) => Math.abs(getFrame(a) - preferredFrame) - Math.abs(getFrame(b) - preferredFrame)
        )[0];
      const u =
        camera === 'cam1'
          ? chosen.cam1?.px ?? chosen.cam1Px ?? chosen.px
          : chosen.cam2?.px ?? chosen.cam2Px ?? 0;
      const v =
        camera === 'cam1'
          ? chosen.cam1?.py ?? chosen.cam1Py ?? chosen.py
          : chosen.cam2?.py ?? chosen.cam2Py ?? 0;
      return { frame: getFrame(chosen), u, v, found: true };
    }
    return { frame: preferredFrame, u: 0, v: 0, found: false };
  }

  if (track.steps.length > 0) {
    const chosen =
      track.steps.find((s) => s.frame === preferredFrame) ||
      [...track.steps].sort(
        (a, b) => Math.abs(a.frame - preferredFrame) - Math.abs(b.frame - preferredFrame)
      )[0];
    return { frame: chosen.frame, u: chosen.px, v: chosen.py, found: true };
  }

  return { frame: preferredFrame, u: 0, v: 0, found: false };
}

function formatTargetKindLabel(kind: DetectedTargetKind | undefined): string {
  if (kind === 'quadrant-bowtie') return '2×2 Quadrant Fiducial';
  if (kind === 'circular-blob') return 'Circular Symmetry Target';
  return 'ZNCC Correlation Texture';
}

function formatMethodLabel(method: SubPixelRefinementMethod | undefined): string {
  switch (method) {
    case 'saddle_quadratic':
      return 'Hyperbolic Saddle';
    case 'dual_axis_tls':
      return 'Dual-Axis TLS';
    case 'saddle_tls_blend':
      return 'Saddle + TLS Blend';
    case 'zncc_bicubic':
      return 'ZNCC Bicubic';
    case 'zncc_parabolic':
      return 'ZNCC Parabolic';
    case 'ic_lk_gauss_newton':
      return 'IC-LK Gauss-Newton';
    case 'circular_centroid':
      return 'Circular Centroid';
    case 'manual_override':
      return 'Manual Override';
    case 'predicted_hold':
      return 'Predicted Hold';
    default:
      return '—';
  }
}

function formatBgSubBadge(status: BackgroundSuppressionStatus | undefined): {
  label: string;
  className: string;
} {
  if (status === 'active') {
    return {
      label: 'Bg-Sub: Active',
      className: 'text-emerald-300 bg-emerald-950/60 border-emerald-700/70',
    };
  }
  if (status === 'auto_off_pan') {
    return {
      label: 'Bg-Sub: Auto-Off (Camera Pan)',
      className: 'text-amber-300 bg-amber-950/60 border-amber-700/70',
    };
  }
  return {
    label: 'Bg-Sub: Off',
    className: 'text-slate-400 bg-slate-800/70 border-slate-700',
  };
}

function getPointStatusColor(pt: AutoTrackedPoint): string {
  const src = pt.tracking?.source;
  const st: TrackingQualityStatus | undefined = pt.tracking?.status;
  if (src === 'manual') return '#06B6D4'; // Cyan: manual override
  if (st === 'occluded' || st === 'failed' || pt.valid === false) return '#EF4444'; // Red: occluded/failed
  if (st === 'low_conf') return '#F59E0B'; // Amber: low confidence
  return '#10B981'; // Green: locked OK
}

export const AutoTrackerModal: React.FC<AutoTrackerModalProps> = ({
  isOpen,
  onClose,
  analysisMode,
  tracks,
  activeTrackId,
  currentFrame,
  currentFrameCam2,
  clipCam1,
  clipCam2,
  frameSourceCam1,
  frameSourceCam2,
  videoUrlCam1,
  videoUrlCam2,
  isSynthetic,
  onCommitTrackedPoints,
  onUpdateClip,
}) => {
  const [selectedTrackId, setSelectedTrackId] = useState<string>(activeTrackId);
  const [isTimingProofOpen, setIsTimingProofOpen] = useState<boolean>(false);
  const [selectedCamera, setSelectedCamera] = useState<'cam1' | 'cam2'>('cam1');
  const [rangeStartFrame, setRangeStartFrame] = useState<number>(clipCam1.startFrame);
  const [seedFrame, setSeedFrame] = useState<number>(currentFrame);
  const [endFrame, setEndFrame] = useState<number>(clipCam1.endFrame);
  const [stepSize, setStepSize] = useState<number>(Math.max(1, clipCam1.stepSize || 1));
  const [seedU, setSeedU] = useState<string>('');
  const [seedV, setSeedV] = useState<string>('');
  const [seedFoundInTrack, setSeedFoundInTrack] = useState<boolean>(false);
  const [replaceExistingInRange, setReplaceExistingInRange] = useState<boolean>(true);
  const [executionMode, setExecutionMode] = useState<RunExecutionMode>('automatic');
  const [loupeZoom, setLoupeZoom] = useState<LoupeZoomLevel>(12);
  const [manualNudgeMode, setManualNudgeMode] = useState<boolean>(false);
  const [worstFrameCursor, setWorstFrameCursor] = useState<number>(0);
  const [retrackSegmentLength] = useState<number>(15);

  const [config, setConfig] = useState<AutoTrackerConfig>({
    ...DEFAULT_AUTO_TRACKER_CONFIG,
    templateRadius: 12,
    searchRadius: 36,
    minCorrelationScore: 0.45,
    minPsr: 3.5,
    templateEvolutionRate: 0.12,
    targetMode: 'quadrant-bowtie',
    maskShape: 'circular_gaussian',
    rotationInvariant: true,
    enableScaleSweep: true,
    useAccelerationPrediction: true,
    enableCoarseToFine: true,
    trackDirection: 'forward',
    maxConsecutiveMisses: 6,
    preprocessingMode: 'auto',
    enableClahe: false,
    pauseOnLost: true,
    pauseOnLowConfidence: false,
    emitOccludedHoldPoints: true,
  });

  // Interactive Template Box & Search Gate state + decoded video frame preview state
  const [previewFrameIdx, setPreviewFrameIdx] = useState<number>(currentFrame);
  const [studioFrame, setStudioFrame] = useState<DecodedStudioFrame | null>(null);
  const [isLoadingFrame, setIsLoadingFrame] = useState<boolean>(false);
  const [roiBox, setRoiBox] = useState<RoiBox | null>(null);
  const [draftBox, setDraftBox] = useState<RoiBox | null>(null);
  const [boxState, setBoxState] = useState<InteractiveBoxState | null>(null);
  const [canvasCursor, setCanvasCursor] = useState<string>('crosshair');
  const [snapResult, setSnapResult] = useState<FiducialCenterResult | null>(null);
  const [snapSaddleScore, setSnapSaddleScore] = useState<number>(0);
  const [snapMethod, setSnapMethod] = useState<SubPixelRefinementMethod | undefined>(undefined);
  const [resolvedChannel, setResolvedChannel] = useState<'luminance' | 'yellow_black_opponent'>('luminance');

  // Canvas viewport zoom & pan + interactive box drag/resize refs
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragModeRef = useRef<'none' | 'roi' | 'pan' | 'box'>('none');
  const dragBoxTargetRef = useRef<BoxHitTarget | null>(null);
  const dragBoxInitialRef = useRef<InteractiveBoxState | null>(null);
  const dragStartImgRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragStartClientRef = useRef<{ x: number; y: number; panX: number; panY: number }>({
    x: 0,
    y: 0,
    panX: 0,
    panY: 0,
  });
  const suppressNextAutoSnapRef = useRef<boolean>(false);

  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenFrameCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Off-thread Web Worker client & semi-automatic session flag
  const workerClientRef = useRef<AutoTrackWorkerClient | null>(null);
  const semiAutoSessionReadyRef = useRef<boolean>(false);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [progress, setProgress] = useState<AutoTrackerProgress | null>(null);
  const [report, setReport] = useState<AutoTrackerSequenceReport | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const frameDecodeAbortRef = useRef<AbortController | null>(null);

  const activeClip = selectedCamera === 'cam2' && analysisMode === '3D' ? clipCam2 : clipCam1;
  const activeContainerFps = resolveEffectiveContainerFps(activeClip);
  const activeCaptureFps = resolveEffectiveCaptureFps(activeClip);
  const activeFrameSource =
    selectedCamera === 'cam2' && analysisMode === '3D' ? frameSourceCam2 : frameSourceCam1;
  const activeVideoUrl =
    selectedCamera === 'cam2' && analysisMode === '3D' ? videoUrlCam2 : videoUrlCam1;
  const preferredCamFrame =
    selectedCamera === 'cam2' && analysisMode === '3D' ? currentFrameCam2 : currentFrame;

  const selectedTrack = useMemo(
    () => tracks.find((t) => t.id === selectedTrackId) || tracks[0],
    [tracks, selectedTrackId]
  );

  const hasRealMedia = Boolean(activeFrameSource || (!isSynthetic && activeVideoUrl));

  const commitInteractiveBoxState = useCallback(
    (next: InteractiveBoxState, syncRoi: boolean = true) => {
      setBoxState(next);
      setSeedU(next.template.cx.toFixed(3));
      setSeedV(next.template.cy.toFixed(3));
      if (syncRoi) {
        suppressNextAutoSnapRef.current = true;
        setRoiBox(templateBoxToRoiBox(next.template));
      }
      const patch = interactiveBoxesToTrackerConfigPatch(next);
      setConfig((prev) => ({ ...prev, ...patch }));
      semiAutoSessionReadyRef.current = false;
    },
    []
  );

  // Lazy-initialize dedicated Web Worker client when modal opens
  useEffect(() => {
    if (!isOpen) return;
    const client = new AutoTrackWorkerClient();
    workerClientRef.current = client;
    return () => {
      client.dispose();
      if (workerClientRef.current === client) {
        workerClientRef.current = null;
      }
      semiAutoSessionReadyRef.current = false;
    };
  }, [isOpen]);

  const runCenterSnapOnBox = useCallback(
    async (
      box: RoiBox,
      frame: DecodedStudioFrame | null,
      mode: AutoTargetMode,
      prepMode: PreprocessingMode,
      clahe: boolean
    ) => {
      if (!frame) return;
      const client = workerClientRef.current;
      if (client) {
        try {
          const snapped = await client.snapRoi(frame, box, mode, prepMode, clahe);
          setSnapResult(snapped.result);
          setSnapSaddleScore(snapped.saddleScore);
          setSnapMethod(snapped.subpixelMethod);
          setResolvedChannel(snapped.resolvedChannel);
          setSeedU(snapped.result.u.toFixed(3));
          setSeedV(snapped.result.v.toFixed(3));
          const snappedRadius = Math.max(6, Math.min(34, snapped.result.estimatedRadiusPx));
          setBoxState((prev) => {
            const tplW = Math.max(12, Math.round(box.width >= 12 ? box.width : snappedRadius * 2));
            const tplH = Math.max(12, Math.round(box.height >= 12 ? box.height : snappedRadius * 2));
            const srW = prev ? Math.max(tplW + 8, prev.search.width) : Math.max(tplW + 24, snappedRadius * 6);
            const srH = prev ? Math.max(tplH + 8, prev.search.height) : Math.max(tplH + 24, snappedRadius * 6);
            return clampInteractiveBoxes(
              {
                activeBox: prev?.activeBox ?? 'template',
                template: { cx: snapped.result.u, cy: snapped.result.v, width: tplW, height: tplH },
                search: {
                  offsetX: prev?.search.offsetX ?? 0,
                  offsetY: prev?.search.offsetY ?? 0,
                  width: srW,
                  height: srH,
                },
              },
              frame.width,
              frame.height
            );
          });
          setConfig((prev) => ({
            ...prev,
            templateRadius: snappedRadius,
            templateWidth: Math.max(12, Math.round(box.width >= 12 ? box.width : snappedRadius * 2)),
            templateHeight: Math.max(12, Math.round(box.height >= 12 ? box.height : snappedRadius * 2)),
          }));
          return;
        } catch {
          // Fall through cleanly to synchronous snap if worker was disposed during unmount
        }
      }
      const result = detectAndSnapTargetInRoi(frame.luminance, frame.width, frame.height, box, mode);
      setSnapResult(result);
      setSnapSaddleScore(0);
      setSnapMethod(result.kind === 'circular-blob' ? 'circular_centroid' : 'zncc_parabolic');
      setSeedU(result.u.toFixed(3));
      setSeedV(result.v.toFixed(3));
      const fallbackRadius = Math.max(6, Math.min(34, result.estimatedRadiusPx));
      setBoxState((prev) => {
        const tplW = Math.max(12, Math.round(box.width >= 12 ? box.width : fallbackRadius * 2));
        const tplH = Math.max(12, Math.round(box.height >= 12 ? box.height : fallbackRadius * 2));
        const srW = prev ? Math.max(tplW + 8, prev.search.width) : Math.max(tplW + 24, fallbackRadius * 6);
        const srH = prev ? Math.max(tplH + 8, prev.search.height) : Math.max(tplH + 24, fallbackRadius * 6);
        return clampInteractiveBoxes(
          {
            activeBox: prev?.activeBox ?? 'template',
            template: { cx: result.u, cy: result.v, width: tplW, height: tplH },
            search: {
              offsetX: prev?.search.offsetX ?? 0,
              offsetY: prev?.search.offsetY ?? 0,
              width: srW,
              height: srH,
            },
          },
          frame.width,
          frame.height
        );
      });
      setConfig((prev) => ({
        ...prev,
        templateRadius: fallbackRadius,
      }));
    },
    []
  );

  const syncSeedFromTrack = useCallback(
    (trackId: string, cam: 'cam1' | 'cam2') => {
      const trk = tracks.find((t) => t.id === trackId) || tracks[0];
      const camClip = cam === 'cam2' && analysisMode === '3D' ? clipCam2 : clipCam1;
      const camCurrFrame = cam === 'cam2' && analysisMode === '3D' ? currentFrameCam2 : currentFrame;
      const seed = findBestSeedForTrack(trk, cam, analysisMode, camCurrFrame);
      const safeSeedF = Math.max(camClip.startFrame, Math.min(camClip.endFrame, seed.frame));

      setRangeStartFrame(camClip.startFrame);
      setSeedFrame(safeSeedF);
      setPreviewFrameIdx(safeSeedF);
      setEndFrame(camClip.endFrame);
      setStepSize(Math.max(1, camClip.stepSize || 1));
      setSeedU(seed.found ? seed.u.toFixed(3) : '');
      setSeedV(seed.found ? seed.v.toFixed(3) : '');
      setSeedFoundInTrack(seed.found);
      if (seed.found) {
        const half = Math.max(12, config.templateRadius * 1.4);
        const tplSize = Math.max(12, Math.round(half * 2));
        const srSize = Math.max(tplSize + 16, config.searchRadius * 2);
        setRoiBox({
          x: seed.u - half,
          y: seed.v - half,
          width: half * 2,
          height: half * 2,
        });
        setBoxState(
          createInteractiveBoxStateFromCenter(
            seed.u,
            seed.v,
            tplSize,
            tplSize,
            srSize,
            srSize,
            Math.max(640, studioFrame?.width || 1920),
            Math.max(480, studioFrame?.height || 1080),
            'template'
          )
        );
      } else {
        setRoiBox(null);
        setBoxState(null);
      }
      setSnapResult(null);
      setSnapSaddleScore(0);
      setSnapMethod(undefined);
      setReport(null);
      setProgress(null);
      setRunError(null);
      setManualNudgeMode(false);
      semiAutoSessionReadyRef.current = false;
      setZoom(1);
      setPan({ x: 0, y: 0 });
    },
    [analysisMode, clipCam1, clipCam2, config.searchRadius, config.templateRadius, currentFrame, currentFrameCam2, tracks]
  );

  useEffect(() => {
    if (!isOpen) {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      if (frameDecodeAbortRef.current) {
        frameDecodeAbortRef.current.abort();
        frameDecodeAbortRef.current = null;
      }
      setIsRunning(false);
      return;
    }
    const cam: 'cam1' | 'cam2' = 'cam1';
    setSelectedTrackId(activeTrackId || tracks[0]?.id || '');
    setSelectedCamera(cam);
    syncSeedFromTrack(activeTrackId || tracks[0]?.id || '', cam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      frameDecodeAbortRef.current?.abort();
    };
  }, []);

  // Decode the active preview frame whenever modal opens, camera changes, or previewFrameIdx changes
  useEffect(() => {
    if (!isOpen || !hasRealMedia) {
      setStudioFrame(null);
      return;
    }
    frameDecodeAbortRef.current?.abort();
    const controller = new AbortController();
    frameDecodeAbortRef.current = controller;
    setIsLoadingFrame(true);

    decodeSingleStudioFrame({
      frameSource: activeFrameSource,
      videoUrl: activeVideoUrl,
      playbackFps: activeContainerFps,
      frameIndex: previewFrameIdx,
      frameTimestampsSec: activeClip.frameTimestampsSec,
      signal: controller.signal,
    })
      .then((decoded) => {
        if (controller.signal.aborted) return;
        setStudioFrame(decoded);
        if (decoded) {
          const off = offscreenFrameCanvasRef.current || document.createElement('canvas');
          off.width = decoded.width;
          off.height = decoded.height;
          const octx = off.getContext('2d');
          if (octx) {
            octx.putImageData(decoded.imageData, 0, 0);
          }
          offscreenFrameCanvasRef.current = off;
          setBoxState((prev) => (prev ? clampInteractiveBoxes(prev, decoded.width, decoded.height) : prev));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingFrame(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    isOpen,
    hasRealMedia,
    activeFrameSource,
    activeVideoUrl,
    activeContainerFps,
    activeClip.frameTimestampsSec,
    previewFrameIdx,
  ]);

  // Re-run center snap when user switches targetMode or preprocessing while ROI box is active on seed frame
  useEffect(() => {
    if (!studioFrame || !roiBox || previewFrameIdx !== seedFrame || report) return;
    if (suppressNextAutoSnapRef.current) {
      suppressNextAutoSnapRef.current = false;
      return;
    }
    void runCenterSnapOnBox(
      roiBox,
      studioFrame,
      config.targetMode ?? 'quadrant-bowtie',
      config.preprocessingMode ?? 'auto',
      Boolean(config.enableClahe)
    );
  }, [
    config.targetMode,
    config.preprocessingMode,
    config.enableClahe,
    previewFrameIdx,
    roiBox,
    report,
    runCenterSnapOnBox,
    seedFrame,
    studioFrame,
  ]);

  // Active tracked point on the currently viewed preview frame
  const inspectedTrackedPoint = useMemo(() => {
    if (!report || report.points.length === 0) return null;
    return report.points.find((p) => p.frame === previewFrameIdx) || null;
  }, [report, previewFrameIdx]);

  const isPausedOnLowConf =
    report?.stoppedReason === 'paused_low_confidence' ||
    inspectedTrackedPoint?.tracking?.status === 'low_conf' ||
    inspectedTrackedPoint?.tracking?.status === 'occluded';

  // Helper: convert canvas client coords -> native image pixel coords
  const getCanvasTransform = useCallback(() => {
    const canvas = mainCanvasRef.current;
    if (!canvas || !studioFrame) return null;
    const cw = canvas.width;
    const ch = canvas.height;
    const baseScale = Math.min(cw / studioFrame.width, ch / studioFrame.height);
    const scale = baseScale * zoom;
    const drawW = studioFrame.width * scale;
    const drawH = studioFrame.height * scale;
    const offsetX = (cw - drawW) * 0.5 + pan.x;
    const offsetY = (ch - drawH) * 0.5 + pan.y;
    return { scale, offsetX, offsetY, cw, ch };
  }, [pan.x, pan.y, studioFrame, zoom]);

  const clientToImageCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = mainCanvasRef.current;
      const tr = getCanvasTransform();
      if (!canvas || !tr || !studioFrame) return null;
      const rect = canvas.getBoundingClientRect();
      const cx = (clientX - rect.left) * (canvas.width / Math.max(1, rect.width));
      const cy = (clientY - rect.top) * (canvas.height / Math.max(1, rect.height));
      const ix = (cx - tr.offsetX) / tr.scale;
      const iy = (cy - tr.offsetY) / tr.scale;
      return {
        x: Math.max(0, Math.min(studioFrame.width - 1, ix)),
        y: Math.max(0, Math.min(studioFrame.height - 1, iy)),
      };
    },
    [getCanvasTransform, studioFrame]
  );

  // Render main interactive video frame canvas + resizable Template Box + Search Window + status-coded trajectory
  useEffect(() => {
    const canvas = mainCanvasRef.current;
    const container = stageContainerRef.current;
    if (!canvas || !container) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = container.getBoundingClientRect();
    const targetW = Math.max(320, Math.floor(rect.width * dpr));
    const targetH = Math.max(240, Math.floor(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const frameCanvas = offscreenFrameCanvasRef.current;
    if (!studioFrame || !frameCanvas) return;

    const baseScale = Math.min(canvas.width / studioFrame.width, canvas.height / studioFrame.height);
    const scale = baseScale * zoom;
    const drawW = studioFrame.width * scale;
    const drawH = studioFrame.height * scale;
    const offsetX = (canvas.width - drawW) * 0.5 + pan.x;
    const offsetY = (canvas.height - drawH) * 0.5 + pan.y;

    ctx.imageSmoothingEnabled = zoom < 3;
    ctx.drawImage(frameCanvas, offsetX, offsetY, drawW, drawH);

    const toCanvasX = (ix: number): number => offsetX + ix * scale;
    const toCanvasY = (iy: number): number => offsetY + iy * scale;

    // 1. Draw tracked trajectory polyline & status-coded dots (Green=ok, Amber=low_conf, Red=occluded, Cyan=manual)
    if (report && report.points.length > 0) {
      ctx.save();
      if (report.points.length > 1) {
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
        ctx.lineWidth = Math.max(1.4, 1.4 * dpr);
        ctx.beginPath();
        let started = false;
        report.points.forEach((pt) => {
          if (pt.valid === false) {
            started = false;
            return;
          }
          const px = toCanvasX(pt.u);
          const py = toCanvasY(pt.v);
          if (!started) {
            ctx.moveTo(px, py);
            started = true;
          } else {
            ctx.lineTo(px, py);
          }
        });
        ctx.stroke();
      }

      for (const pt of report.points) {
        const px = toCanvasX(pt.u);
        const py = toCanvasY(pt.v);
        const isCurrent = pt.frame === previewFrameIdx;
        ctx.fillStyle = getPointStatusColor(pt);
        ctx.strokeStyle = isCurrent ? '#FFFFFF' : 'rgba(15, 23, 42, 0.85)';
        ctx.lineWidth = isCurrent ? 1.8 * dpr : 1 * dpr;
        ctx.beginPath();
        ctx.arc(px, py, isCurrent ? 4.2 * dpr : 2.4 * dpr, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    const parsedU = Number(seedU);
    const parsedV = Number(seedV);
    const hasSeedCoords =
      seedU !== '' && seedV !== '' && Number.isFinite(parsedU) && Number.isFinite(parsedV);
    const activeU = inspectedTrackedPoint
      ? inspectedTrackedPoint.u
      : boxState
        ? boxState.template.cx
        : hasSeedCoords
          ? parsedU
          : null;
    const activeV = inspectedTrackedPoint
      ? inspectedTrackedPoint.v
      : boxState
        ? boxState.template.cy
        : hasSeedCoords
          ? parsedV
          : null;

    const effectiveBoxes: InteractiveBoxState | null =
      !draftBox && activeU !== null && activeV !== null
        ? boxState
          ? {
              ...boxState,
              template: {
                ...boxState.template,
                cx: activeU,
                cy: activeV,
              },
            }
          : {
              activeBox: 'template',
              template: {
                cx: activeU,
                cy: activeV,
                width: config.templateWidth ?? config.templateRadius * 2,
                height: config.templateHeight ?? config.templateRadius * 2,
              },
              search: {
                offsetX: config.searchOffsetX ?? 0,
                offsetY: config.searchOffsetY ?? 0,
                width: config.searchWidth ?? config.searchRadius * 2,
                height: config.searchHeight ?? config.searchRadius * 2,
              },
            }
        : null;

    const statusAccentColor = inspectedTrackedPoint
      ? getPointStatusColor(inspectedTrackedPoint)
      : '#06B6D4';

    // 2. Outer Search Window (asymmetric-capable dashed box, top SEARCH drag-tab, 8 resize handles)
    if (effectiveBoxes && !draftBox) {
      const srRect = getSearchRect(effectiveBoxes);
      const sx = toCanvasX(srRect.x);
      const sy = toCanvasY(srRect.y);
      const sw = srRect.width * scale;
      const sh = srRect.height * scale;
      const isSearchActive = effectiveBoxes.activeBox === 'search';

      ctx.save();
      if (isSearchActive) {
        ctx.shadowColor = 'rgba(245, 158, 11, 0.55)';
        ctx.shadowBlur = 8 * dpr;
      }
      ctx.strokeStyle = isSearchActive ? '#FBBF24' : 'rgba(245, 158, 11, 0.9)';
      ctx.lineWidth = (isSearchActive ? 2.2 : 1.45) * dpr;
      ctx.setLineDash([6 * dpr, 4 * dpr]);
      ctx.strokeRect(sx, sy, sw, sh);
      ctx.setLineDash([]);
      ctx.shadowBlur = 0;

      // Top "SEARCH" drag-tab
      const tabLabel =
        Math.abs(effectiveBoxes.search.offsetX) >= 0.5 || Math.abs(effectiveBoxes.search.offsetY) >= 0.5
          ? `SEARCH ${Math.round(srRect.width)}×${Math.round(srRect.height)} (${Math.round(effectiveBoxes.search.offsetX)},${Math.round(effectiveBoxes.search.offsetY)})`
          : `SEARCH ${Math.round(srRect.width)}×${Math.round(srRect.height)}`;
      ctx.font = `bold ${Math.round(9 * dpr)}px monospace`;
      const textW = ctx.measureText(tabLabel).width;
      const tabW = Math.max(58 * dpr, textW + 10 * dpr);
      const tabH = 14 * dpr;
      const tabY = Math.max(2 * dpr, sy - tabH);
      ctx.fillStyle = isSearchActive ? '#F59E0B' : 'rgba(180, 83, 9, 0.92)';
      ctx.fillRect(sx, tabY, tabW, tabH);
      ctx.fillStyle = '#0F172A';
      ctx.fillText(tabLabel, sx + 5 * dpr, tabY + 10.5 * dpr);

      // 8 resize handles on Search Box
      const hs = (isSearchActive ? 5.2 : 4.2) * dpr;
      ctx.fillStyle = isSearchActive ? '#FEF3C7' : '#FDE68A';
      ctx.strokeStyle = '#B45309';
      ctx.lineWidth = 1.2 * dpr;
      for (const h of getBoxHandles(srRect)) {
        const hx = toCanvasX(h.x);
        const hy = toCanvasY(h.y);
        ctx.fillRect(hx - hs * 0.5, hy - hs * 0.5, hs, hs);
        ctx.strokeRect(hx - hs * 0.5, hy - hs * 0.5, hs, hs);
      }
      ctx.restore();
    }

    // 3. Inner Template Box (8 resize handles + active focus ring + optional circular mask preview)
    const activeTplRect = draftBox
      ? {
          x: draftBox.x,
          y: draftBox.y,
          width: draftBox.width,
          height: draftBox.height,
          cx: draftBox.x + draftBox.width * 0.5,
          cy: draftBox.y + draftBox.height * 0.5,
        }
      : effectiveBoxes
        ? getTemplateRect(effectiveBoxes)
        : roiBox
          ? {
              x: roiBox.x,
              y: roiBox.y,
              width: roiBox.width,
              height: roiBox.height,
              cx: roiBox.x + roiBox.width * 0.5,
              cy: roiBox.y + roiBox.height * 0.5,
            }
          : null;

    if (activeTplRect) {
      const bx = toCanvasX(activeTplRect.x);
      const by = toCanvasY(activeTplRect.y);
      const bw = activeTplRect.width * scale;
      const bh = activeTplRect.height * scale;
      const isTemplateActive = !draftBox && (effectiveBoxes?.activeBox ?? 'template') === 'template';
      const tplStroke = draftBox ? '#3B82F6' : inspectedTrackedPoint ? statusAccentColor : '#06B6D4';

      ctx.save();
      if (isTemplateActive) {
        ctx.shadowColor = 'rgba(6, 182, 212, 0.55)';
        ctx.shadowBlur = 7 * dpr;
      }
      ctx.fillStyle = draftBox ? 'rgba(37, 99, 235, 0.16)' : 'rgba(6, 182, 212, 0.11)';
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = tplStroke;
      ctx.lineWidth = (isTemplateActive ? 2.2 : 1.6) * dpr;
      ctx.strokeRect(bx, by, bw, bh);
      ctx.shadowBlur = 0;

      // Subtle circular spatial mask boundary inside Template Box when circular masking is active
      if (!draftBox && (config.maskShape ?? 'circular_gaussian') !== 'full_rect') {
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.55)';
        ctx.lineWidth = 1.0 * dpr;
        ctx.setLineDash([3 * dpr, 3 * dpr]);
        ctx.beginPath();
        ctx.ellipse(
          bx + bw * 0.5,
          by + bh * 0.5,
          Math.max(2, bw * 0.5),
          Math.max(2, bh * 0.5),
          0,
          0,
          Math.PI * 2
        );
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 8 resize handles on inner Template Box
      if (!draftBox) {
        const hs = (isTemplateActive ? 5.2 : 4.2) * dpr;
        ctx.fillStyle = '#FFFFFF';
        ctx.strokeStyle = '#0284C7';
        ctx.lineWidth = 1.3 * dpr;
        for (const h of getBoxHandles(activeTplRect)) {
          const hx = toCanvasX(h.x);
          const hy = toCanvasY(h.y);
          ctx.fillRect(hx - hs * 0.5, hy - hs * 0.5, hs, hs);
          ctx.strokeRect(hx - hs * 0.5, hy - hs * 0.5, hs, hs);
        }
      }
      ctx.restore();
    }

    // 4. Precision Sub-Pixel Center Crosshair
    if (activeU !== null && activeV !== null && !draftBox) {
      const cx = toCanvasX(activeU);
      const cy = toCanvasY(activeV);
      const arm = Math.max(10 * dpr, Math.min(24 * dpr, config.templateRadius * scale * 0.95));
      const crosshairColor = inspectedTrackedPoint
        ? getPointStatusColor(inspectedTrackedPoint)
        : '#10B981';

      ctx.save();
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.88)';
      ctx.lineWidth = 3 * dpr;
      ctx.beginPath();
      ctx.moveTo(cx - arm, cy);
      ctx.lineTo(cx + arm, cy);
      ctx.moveTo(cx, cy - arm);
      ctx.lineTo(cx, cy + arm);
      ctx.stroke();

      ctx.strokeStyle = crosshairColor;
      ctx.lineWidth = 1.45 * dpr;
      ctx.beginPath();
      ctx.moveTo(cx - arm, cy);
      ctx.lineTo(cx + arm, cy);
      ctx.moveTo(cx, cy - arm);
      ctx.lineTo(cx, cy + arm);
      ctx.stroke();

      ctx.fillStyle = '#EF4444';
      ctx.beginPath();
      ctx.arc(cx, cy, 2.2 * dpr, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }, [
    studioFrame,
    zoom,
    pan,
    roiBox,
    draftBox,
    boxState,
    seedU,
    seedV,
    config.searchRadius,
    config.searchWidth,
    config.searchHeight,
    config.searchOffsetX,
    config.searchOffsetY,
    config.templateRadius,
    config.templateWidth,
    config.templateHeight,
    config.maskShape,
    report,
    inspectedTrackedPoint,
    previewFrameIdx,
  ]);

  // Render 8x–16x Zoomed Target Loupe Magnifier Canvas
  useEffect(() => {
    const loupe = loupeCanvasRef.current;
    const frameCanvas = offscreenFrameCanvasRef.current;
    if (!loupe) return;

    const ctx = loupe.getContext('2d');
    if (!ctx) return;

    const lw = loupe.width;
    const lh = loupe.height;
    ctx.clearRect(0, 0, lw, lh);
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(0, 0, lw, lh);

    const parsedU = Number(seedU);
    const parsedV = Number(seedV);
    const hasSeed =
      seedU !== '' && seedV !== '' && Number.isFinite(parsedU) && Number.isFinite(parsedV);
    const cu = inspectedTrackedPoint ? inspectedTrackedPoint.u : hasSeed ? parsedU : null;
    const cv = inspectedTrackedPoint ? inspectedTrackedPoint.v : hasSeed ? parsedV : null;

    if (!studioFrame || !frameCanvas || cu === null || cv === null) {
      ctx.fillStyle = '#94A3B8';
      ctx.font = '10.5px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('Drag box around marker', lw / 2, lh / 2 - 4);
      ctx.fillText('to snap sub-pixel center', lw / 2, lh / 2 + 12);
      return;
    }

    // Exact 8x / 12x / 16x pixel magnification
    const srcSpan = lw / loupeZoom;
    const halfCrop = srcSpan * 0.5;
    const sx = cu - halfCrop;
    const sy = cv - halfCrop;

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(frameCanvas, sx, sy, srcSpan, srcSpan, 0, 0, lw, lh);

    const cx = lw * 0.5;
    const cy = lh * 0.5;
    const pxScale = loupeZoom;

    // Subtle 1-pixel grid overlay inside loupe at 12x–16x magnification
    if (loupeZoom >= 12) {
      ctx.save();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
      ctx.lineWidth = 0.75;
      const startIx = Math.floor(sx);
      const endIx = Math.ceil(sx + srcSpan);
      const startIy = Math.floor(sy);
      const endIy = Math.ceil(sy + srcSpan);
      ctx.beginPath();
      for (let gx = startIx; gx <= endIx; gx++) {
        const lx = (gx - sx) * pxScale;
        ctx.moveTo(lx, 0);
        ctx.lineTo(lx, lh);
      }
      for (let gy = startIy; gy <= endIy; gy++) {
        const ly = (gy - sy) * pxScale;
        ctx.moveTo(0, ly);
        ctx.lineTo(lw, ly);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Draw detected quadrant divider X-axes
    const activeKind = inspectedTrackedPoint?.targetKind ?? snapResult?.kind;
    const activeAngleRad =
      inspectedTrackedPoint?.orientationDeg !== undefined
        ? (inspectedTrackedPoint.orientationDeg * Math.PI) / 180
        : snapResult?.orientationRad;
    const secondAngleRad =
      snapResult && !inspectedTrackedPoint
        ? snapResult.secondaryAxisRad
        : activeAngleRad !== undefined
          ? activeAngleRad + Math.PI * 0.5
          : undefined;

    if (
      activeKind === 'quadrant-bowtie' &&
      activeAngleRad !== undefined &&
      secondAngleRad !== undefined
    ) {
      const axisLen = Math.min(lw, lh) * 0.46;
      ctx.save();
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.9)';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 3]);
      for (const ang of [activeAngleRad, secondAngleRad]) {
        const dx = Math.cos(ang) * axisLen;
        const dy = Math.sin(ang) * axisLen;
        ctx.beginPath();
        ctx.moveTo(cx - dx, cy - dy);
        ctx.lineTo(cx + dx, cy + dy);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Template boundary ring
    ctx.save();
    ctx.strokeStyle = 'rgba(6, 182, 212, 0.75)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, cy, config.templateRadius * pxScale, 0, Math.PI * 2);
    ctx.stroke();

    // Precision sub-pixel crosshair
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(0, cy);
    ctx.lineTo(cx - 5, cy);
    ctx.moveTo(cx + 5, cy);
    ctx.lineTo(lw, cy);
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, cy - 5);
    ctx.moveTo(cx, cy + 5);
    ctx.lineTo(cx, lh);
    ctx.stroke();

    ctx.strokeStyle = inspectedTrackedPoint ? getPointStatusColor(inspectedTrackedPoint) : '#10B981';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, cy);
    ctx.lineTo(cx - 5, cy);
    ctx.moveTo(cx + 5, cy);
    ctx.lineTo(lw, cy);
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, cy - 5);
    ctx.moveTo(cx, cy + 5);
    ctx.lineTo(cx, lh);
    ctx.stroke();

    ctx.fillStyle = '#EF4444';
    ctx.beginPath();
    ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }, [studioFrame, seedU, seedV, config.templateRadius, snapResult, inspectedTrackedPoint, loupeZoom]);

  const executeTrackRunRef = useRef<(() => Promise<void>) | null>(null);

  // Full Keyboard Arrow-Key Box Controls (modal-scoped, prevents page scroll, ignores active text inputs)
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isRunning) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!studioFrame) return;

      const parsedU = Number(seedU);
      const parsedV = Number(seedV);
      const currentBoxes: InteractiveBoxState | null =
        boxState ??
        (seedU !== '' && seedV !== '' && Number.isFinite(parsedU) && Number.isFinite(parsedV)
          ? createInteractiveBoxStateFromCenter(
              parsedU,
              parsedV,
              config.templateWidth ?? config.templateRadius * 2,
              config.templateHeight ?? config.templateRadius * 2,
              config.searchWidth ?? config.searchRadius * 2,
              config.searchHeight ?? config.searchRadius * 2,
              studioFrame.width,
              studioFrame.height,
              'template'
            )
          : null);

      if (!currentBoxes) {
        // Still allow frame stepping with , / . even before a box is drawn
        if (e.key === ',') {
          e.preventDefault();
          setPreviewFrameIdx((f) => Math.max(activeClip.startFrame, f - 1));
        } else if (e.key === '.') {
          e.preventDefault();
          setPreviewFrameIdx((f) => Math.min(activeClip.endFrame, f + 1));
        }
        return;
      }

      const action = applyKeyboardBoxAction(
        currentBoxes,
        {
          key: e.key,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
        },
        studioFrame.width,
        studioFrame.height
      );

      if (!action.handled) return;
      e.preventDefault();

      if (action.command === 'step_prev') {
        setPreviewFrameIdx((f) => Math.max(activeClip.startFrame, f - 1));
        return;
      }
      if (action.command === 'step_next') {
        setPreviewFrameIdx((f) => Math.min(activeClip.endFrame, f + 1));
        return;
      }
      if (action.command === 'snap') {
        const box = templateBoxToRoiBox(currentBoxes.template);
        void runCenterSnapOnBox(
          box,
          studioFrame,
          config.targetMode ?? 'quadrant-bowtie',
          config.preprocessingMode ?? 'auto',
          Boolean(config.enableClahe)
        );
        return;
      }
      if (action.command === 'track_forward') {
        void executeTrackRunRef.current?.();
        return;
      }

      commitInteractiveBoxState(action.nextState, true);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isOpen,
    isRunning,
    studioFrame,
    boxState,
    seedU,
    seedV,
    config.templateWidth,
    config.templateHeight,
    config.templateRadius,
    config.searchWidth,
    config.searchHeight,
    config.searchRadius,
    config.targetMode,
    config.preprocessingMode,
    config.enableClahe,
    activeClip.startFrame,
    activeClip.endFrame,
    commitInteractiveBoxState,
    runCenterSnapOnBox,
  ]);

  const outlierFrameSet = useMemo(
    () => new Set<number>(report?.kinematicAudit?.outlierFrames ?? []),
    [report?.kinematicAudit?.outlierFrames]
  );

  if (!isOpen) return null;

  const applyManualNudgeAtFrame = async (frameIdx: number, newU: number, newV: number): Promise<void> => {
    const client = workerClientRef.current;
    let overridePt: AutoTrackedPoint | null = null;
    if (client) {
      overridePt = await client.manualOverride(frameIdx, newU, newV);
    }
    const finalPt: AutoTrackedPoint = overridePt ?? {
      frame: frameIdx,
      u: Number(newU.toFixed(5)),
      v: Number(newV.toFixed(5)),
      znccScore: 1.0,
      orientationDeg: inspectedTrackedPoint?.orientationDeg ?? 0,
      targetKind: report?.detectedTargetKind ?? snapResult?.kind ?? 'quadrant-bowtie',
      valid: true,
      tracking: {
        source: 'manual',
        confidence: 1.0,
        zncc: 1.0,
        psr: 25.0,
        saddleScore: snapSaddleScore,
        angleDeg: inspectedTrackedPoint?.orientationDeg ?? 0,
        radiusPx: config.templateRadius,
        status: 'ok',
        subpixelMethod: 'manual_override',
      },
    };

    setReport((prev) => {
      if (!prev) {
        return {
          points: [finalPt],
          stoppedReason: 'completed',
          lastZnccScore: 1.0,
          framesProcessed: 1,
          nativeWidth: studioFrame?.width ?? 0,
          nativeHeight: studioFrame?.height ?? 0,
          detectedTargetKind: finalPt.targetKind,
          resolvedChannel,
        };
      }
      const nextPts = prev.points.filter((p) => p.frame !== frameIdx);
      nextPts.push(finalPt);
      nextPts.sort((a, b) => a.frame - b.frame);
      return {
        ...prev,
        points: nextPts,
        lastZnccScore: 1.0,
      };
    });
    setSeedU(finalPt.u.toFixed(3));
    setSeedV(finalPt.v.toFixed(3));
    setManualNudgeMode(false);
  };

  const getCurrentInteractiveBoxes = (): InteractiveBoxState | null => {
    if (boxState) return boxState;
    const parsedU = Number(seedU);
    const parsedV = Number(seedV);
    if (!studioFrame || seedU === '' || seedV === '' || !Number.isFinite(parsedU) || !Number.isFinite(parsedV)) {
      return null;
    }
    return createInteractiveBoxStateFromCenter(
      parsedU,
      parsedV,
      config.templateWidth ?? config.templateRadius * 2,
      config.templateHeight ?? config.templateRadius * 2,
      config.searchWidth ?? config.searchRadius * 2,
      config.searchHeight ?? config.searchRadius * 2,
      studioFrame.width,
      studioFrame.height,
      'template'
    );
  };

  const handleMouseDownCanvas = (e: React.MouseEvent<HTMLCanvasElement>): void => {
    if (isRunning || !studioFrame) return;
    if (e.button === 1 || e.altKey || e.button === 2) {
      e.preventDefault();
      dragModeRef.current = 'pan';
      dragStartClientRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
      setCanvasCursor('grabbing');
      return;
    }
    const imgPt = clientToImageCoords(e.clientX, e.clientY);
    if (!imgPt) return;

    // 1-click manual nudge mode when paused on low confidence or inspecting a tracked frame
    if (manualNudgeMode || (isPausedOnLowConf && report && previewFrameIdx === report.pausedAtFrame)) {
      void applyManualNudgeAtFrame(previewFrameIdx, imgPt.x, imgPt.y);
      return;
    }

    // Hit-test both inner Template Box (8 handles + interior move) and outer Search Box (8 handles + top SEARCH tab + border move)
    const tr = getCanvasTransform();
    const curBoxes = getCurrentInteractiveBoxes();
    if (tr && curBoxes) {
      const hitTolImg = Math.max(3, 9 / tr.scale);
      const tabWImg = Math.max(58 / tr.scale, hitTolImg * 6.5);
      const tabHImg = Math.max(16 / tr.scale, hitTolImg * 1.9);
      const hit = hitTestInteractiveBoxes(imgPt.x, imgPt.y, curBoxes, hitTolImg, tabWImg, tabHImg);
      if (hit) {
        dragModeRef.current = 'box';
        dragBoxTargetRef.current = hit;
        dragBoxInitialRef.current = curBoxes;
        dragStartImgRef.current = imgPt;
        setCanvasCursor(hit.cursor);
        if (curBoxes.activeBox !== hit.box) {
          setBoxState({ ...curBoxes, activeBox: hit.box });
        }
        return;
      }
    }

    dragModeRef.current = 'roi';
    dragStartImgRef.current = imgPt;
    setDraftBox({ x: imgPt.x, y: imgPt.y, width: 0, height: 0 });
  };

  const handleMouseMoveCanvas = (e: React.MouseEvent<HTMLCanvasElement>): void => {
    if (dragModeRef.current === 'none') {
      if (isRunning || !studioFrame || manualNudgeMode) {
        if (canvasCursor !== 'crosshair') setCanvasCursor('crosshair');
        return;
      }
      const tr = getCanvasTransform();
      const imgPt = clientToImageCoords(e.clientX, e.clientY);
      const curBoxes = getCurrentInteractiveBoxes();
      if (tr && imgPt && curBoxes) {
        const hitTolImg = Math.max(3, 9 / tr.scale);
        const tabWImg = Math.max(58 / tr.scale, hitTolImg * 6.5);
        const tabHImg = Math.max(16 / tr.scale, hitTolImg * 1.9);
        const hit = hitTestInteractiveBoxes(imgPt.x, imgPt.y, curBoxes, hitTolImg, tabWImg, tabHImg);
        const nextCursor = hit ? hit.cursor : 'crosshair';
        if (nextCursor !== canvasCursor) setCanvasCursor(nextCursor);
      } else if (canvasCursor !== 'crosshair') {
        setCanvasCursor('crosshair');
      }
      return;
    }

    if (dragModeRef.current === 'pan') {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const dx = (e.clientX - dragStartClientRef.current.x) * dpr;
      const dy = (e.clientY - dragStartClientRef.current.y) * dpr;
      setPan({ x: dragStartClientRef.current.panX + dx, y: dragStartClientRef.current.panY + dy });
      return;
    }

    const imgPt = clientToImageCoords(e.clientX, e.clientY);
    if (!imgPt || !studioFrame) return;

    if (dragModeRef.current === 'box' && dragBoxTargetRef.current && dragBoxInitialRef.current) {
      const du = imgPt.x - dragStartImgRef.current.x;
      const dv = imgPt.y - dragStartImgRef.current.y;
      const next = applyBoxDragDelta(
        dragBoxInitialRef.current,
        dragBoxTargetRef.current,
        du,
        dv,
        studioFrame.width,
        studioFrame.height
      );
      commitInteractiveBoxState(next, true);
      return;
    }

    const x0 = Math.min(dragStartImgRef.current.x, imgPt.x);
    const y0 = Math.min(dragStartImgRef.current.y, imgPt.y);
    const w = Math.abs(imgPt.x - dragStartImgRef.current.x);
    const h = Math.abs(imgPt.y - dragStartImgRef.current.y);
    setDraftBox({ x: x0, y: y0, width: w, height: h });
  };

  const handleMouseUpCanvas = (): void => {
    if (dragModeRef.current === 'none') return;
    const mode = dragModeRef.current;
    const boxTarget = dragBoxTargetRef.current;
    dragModeRef.current = 'none';
    dragBoxTargetRef.current = null;
    dragBoxInitialRef.current = null;

    if (mode === 'pan') {
      setCanvasCursor('crosshair');
      return;
    }

    if (mode === 'box') {
      // If user resized the Template Box (not just moved or adjusted Search Box), keep exact manual center/dimensions
      if (boxTarget?.box === 'template' && boxState) {
        setRoiBox(templateBoxToRoiBox(boxState.template));
      }
      return;
    }

    if (mode !== 'roi' || !studioFrame) return;

    const box = draftBox;
    setDraftBox(null);
    if (!box) return;

    let finalBox: RoiBox;
    if (box.width < 5 || box.height < 5) {
      // Single click: place centered ROI box around clicked point and snap sub-pixel center
      const half = Math.max(12, config.templateRadius * 1.45);
      finalBox = {
        x: Math.max(0, box.x - half),
        y: Math.max(0, box.y - half),
        width: Math.min(studioFrame.width, half * 2),
        height: Math.min(studioFrame.height, half * 2),
      };
    } else {
      finalBox = box;
    }

    setSeedFrame(previewFrameIdx);
    setRoiBox(finalBox);
    const initBoxes = createInteractiveBoxStateFromCenter(
      finalBox.x + finalBox.width * 0.5,
      finalBox.y + finalBox.height * 0.5,
      Math.max(12, finalBox.width),
      Math.max(12, finalBox.height),
      Math.max(finalBox.width + 24, config.searchWidth ?? config.searchRadius * 2),
      Math.max(finalBox.height + 24, config.searchHeight ?? config.searchRadius * 2),
      studioFrame.width,
      studioFrame.height,
      'template'
    );
    setBoxState(initBoxes);
    setReport(null);
    setProgress(null);
    setRunError(null);
    semiAutoSessionReadyRef.current = false;
    void runCenterSnapOnBox(
      finalBox,
      studioFrame,
      config.targetMode ?? 'quadrant-bowtie',
      config.preprocessingMode ?? 'auto',
      Boolean(config.enableClahe)
    );
  };

  const handleWheelCanvas = (e: React.WheelEvent<HTMLCanvasElement>): void => {
    if (!studioFrame) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.25 : 0.8;
    setZoom((prev) => Math.max(1, Math.min(12, Number((prev * factor).toFixed(2)))));
  };

  /** Runs a full tracking pass (Forward / Backward / Bidirectional) or non-destructive segment re-track inside the Web Worker */
  const executeTrackRun = async (overrideParams?: {
    startFromFrame?: number;
    endAtFrame?: number;
    startU?: number;
    startV?: number;
    direction?: AutoTrackDirection;
    preservePrefixBeforeFrame?: number;
    preserveSuffixAfterFrame?: number;
  }): Promise<void> => {
    const parsedU = overrideParams?.startU ?? Number(seedU);
    const parsedV = overrideParams?.startV ?? Number(seedV);
    if (!Number.isFinite(parsedU) || !Number.isFinite(parsedV)) {
      setRunError('Drag a box around the marker on the frame (or enter seed coordinates u₀, v₀).');
      return;
    }
    if (!hasRealMedia) {
      setRunError(
        'Load a real video file (.MP4, .AVI, .MOV, .CINE, .MRAW, or image sequence) before running auto-tracking.'
      );
      return;
    }

    const maxIdx = Math.max(0, activeClip.totalFrames - 1);
    const clampedSeed = Math.max(0, Math.min(maxIdx, Math.floor(overrideParams?.startFromFrame ?? seedFrame)));
    const clampedRangeStart = Math.max(0, Math.min(clampedSeed, Math.floor(rangeStartFrame)));
    const requestedEnd = overrideParams?.endAtFrame ?? endFrame;
    const clampedEnd = Math.max(clampedSeed, Math.min(maxIdx, Math.floor(requestedEnd)));
    const safeStep = Math.max(1, Math.floor(stepSize));
    const dir: AutoTrackDirection = overrideParams?.direction ?? config.trackDirection ?? 'forward';

    const runConfig: AutoTrackerConfig = {
      ...config,
      trackDirection: dir,
      roiBox:
        overrideParams?.startFromFrame !== undefined
          ? {
              x: parsedU - config.templateRadius * 1.4,
              y: parsedV - config.templateRadius * 1.4,
              width: config.templateRadius * 2.8,
              height: config.templateRadius * 2.8,
            }
          : roiBox,
      rangeStartFrame: clampedRangeStart,
    };

    const existingPrefix: AutoTrackedPoint[] =
      overrideParams?.preservePrefixBeforeFrame !== undefined && report
        ? report.points.filter((p) => p.frame < overrideParams.preservePrefixBeforeFrame!)
        : [];
    const existingSuffix: AutoTrackedPoint[] =
      overrideParams?.preserveSuffixAfterFrame !== undefined && report
        ? report.points.filter((p) => p.frame > overrideParams.preserveSuffixAfterFrame!)
        : [];
    const hasPreservedPoints = existingPrefix.length > 0 || existingSuffix.length > 0;

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsRunning(true);
    setRunError(null);
    if (!hasPreservedPoints) {
      setReport(null);
      setWorstFrameCursor(0);
    }

    const fwdCount = dir === 'backward' ? 0 : Math.floor((clampedEnd - clampedSeed) / safeStep);
    const bwdCount = dir === 'forward' ? 0 : Math.floor((clampedSeed - clampedRangeStart) / safeStep);

    setProgress({
      currentFrame: clampedSeed,
      startFrame: dir === 'forward' ? clampedSeed : clampedRangeStart,
      endFrame: dir === 'backward' ? clampedSeed : clampedEnd,
      processedFrames: 0,
      totalExpectedFrames: 1 + fwdCount + bwdCount,
      matchedCount: existingPrefix.length + existingSuffix.length,
      lastZnccScore: 0,
      lastU: parsedU,
      lastV: parsedV,
    });

    try {
      const client = workerClientRef.current;
      let result: AutoTrackerSequenceReport;

      if (client) {
        result = await runAutoTrackSequenceInWorker({
          workerClient: client,
          frameSource: activeFrameSource,
          videoUrl: activeVideoUrl,
          playbackFps: activeContainerFps,
          frameTimestampsSec: activeClip.frameTimestampsSec,
          startFrame: clampedSeed,
          endFrame: clampedEnd,
          stepSize: safeStep,
          initialU: parsedU,
          initialV: parsedV,
          config: runConfig,
          options: {
            signal: controller.signal,
            yieldEveryFrames: 1,
            onProgress: (p) => setProgress(p),
          },
        });
      } else {
        // Explicit fallback path preserving direct sequence API compatibility
        result = activeFrameSource
          ? await autoTrackSequenceWithReportOnFrameSource(
              activeFrameSource,
              clampedSeed,
              clampedEnd,
              safeStep,
              parsedU,
              parsedV,
              runConfig,
              {
                signal: controller.signal,
                yieldEveryFrames: 1,
                onProgress: (p) => setProgress(p),
              }
            )
          : await autoTrackSequenceOnVideoUrl(
              activeVideoUrl,
              activeContainerFps,
              clampedSeed,
              clampedEnd,
              safeStep,
              parsedU,
              parsedV,
              runConfig,
              {
                signal: controller.signal,
                yieldEveryFrames: 1,
                frameTimestampsSec: activeClip.frameTimestampsSec,
                onProgress: (p) => setProgress(p),
              }
            );
      }

      // Merge preserved prefix/suffix points cleanly when re-tracking forward or a bounded segment
      if (hasPreservedPoints) {
        const mergedMap = new Map<number, AutoTrackedPoint>();
        for (const p of existingPrefix) mergedMap.set(p.frame, p);
        for (const p of existingSuffix) mergedMap.set(p.frame, p);
        for (const p of result.points) mergedMap.set(p.frame, p);
        const sortedMerged = Array.from(mergedMap.values()).sort((a, b) => a.frame - b.frame);
        const reAudited = auditTrackedTrajectoryKinematics(sortedMerged);
        result = {
          ...result,
          points: reAudited.points,
          kinematicAudit: reAudited.summary,
        };
      }

      setReport(result);
      setWorstFrameCursor(0);
      if (result.resolvedChannel) {
        setResolvedChannel(result.resolvedChannel);
      }
      if (result.snappedSeed && !hasPreservedPoints) {
        setSeedU(result.snappedSeed.u.toFixed(3));
        setSeedV(result.snappedSeed.v.toFixed(3));
      }
      if (result.pausedAtFrame !== undefined) {
        setPreviewFrameIdx(result.pausedAtFrame);
      } else if (result.points.length > 0) {
        setPreviewFrameIdx(result.points[result.points.length - 1].frame);
      }
    } catch (err: unknown) {
      setRunError(err instanceof Error ? err.message : 'Auto-tracking failed unexpectedly.');
    } finally {
      abortControllerRef.current = null;
      setIsRunning(false);
    }
  };

  /** Semi-Automatic Step-and-Confirm: advances exactly one step (+stepSize or -stepSize) in the Web Worker */
  const handleSemiAutoStep = async (deltaDir: 1 | -1): Promise<void> => {
    if (isRunning || !hasRealMedia) return;
    const client = workerClientRef.current;
    if (!client) return;

    const parsedU = Number(seedU);
    const parsedV = Number(seedV);
    if (!Number.isFinite(parsedU) || !Number.isFinite(parsedV)) {
      setRunError('Draw a box around the marker first to initialize Semi-Automatic stepping.');
      return;
    }

    const safeStep = Math.max(1, Math.floor(stepSize));
    const maxIdx = Math.max(0, activeClip.totalFrames - 1);
    const targetFrame = Math.max(0, Math.min(maxIdx, previewFrameIdx + deltaDir * safeStep));
    if (targetFrame === previewFrameIdx) return;

    setIsRunning(true);
    setRunError(null);
    try {
      // Ensure worker session is initialized on seed frame
      if (!semiAutoSessionReadyRef.current) {
        const seedDecoded =
          studioFrame && previewFrameIdx === seedFrame
            ? studioFrame
            : await decodeSingleStudioFrame({
                frameSource: activeFrameSource,
                videoUrl: activeVideoUrl,
                playbackFps: activeContainerFps,
                frameIndex: seedFrame,
                frameTimestampsSec: activeClip.frameTimestampsSec,
              });
        if (!seedDecoded) {
          setRunError('Failed to decode seed frame for Semi-Automatic stepping.');
          return;
        }
        const init = await client.initSession(
          {
            width: seedDecoded.width,
            height: seedDecoded.height,
            luminance: seedDecoded.luminance,
            rgba: seedDecoded.imageData.data,
            isRawLuma: Boolean(seedDecoded.isRawLuma),
          },
          seedFrame,
          parsedU,
          parsedV,
          { ...config, roiBox }
        );
        if (!init.ok || !init.seedPoint) {
          setRunError('Seed box has insufficient contrast to track.');
          return;
        }
        semiAutoSessionReadyRef.current = true;
        if (init.resolvedChannel) setResolvedChannel(init.resolvedChannel);
        setReport((prev) => {
          const pts = prev ? [...prev.points] : [];
          if (!pts.some((p) => p.frame === init.seedPoint!.frame)) {
            pts.push(init.seedPoint!);
          }
          pts.sort((a, b) => a.frame - b.frame);
          return {
            points: pts,
            stoppedReason: 'completed',
            lastZnccScore: 1.0,
            framesProcessed: pts.length,
            nativeWidth: seedDecoded.width,
            nativeHeight: seedDecoded.height,
            detectedTargetKind: init.detectedKind,
            resolvedChannel: init.resolvedChannel,
          };
        });
      }

      const nextDecoded = await decodeSingleStudioFrame({
        frameSource: activeFrameSource,
        videoUrl: activeVideoUrl,
        playbackFps: activeContainerFps,
        frameIndex: targetFrame,
        frameTimestampsSec: activeClip.frameTimestampsSec,
      });
      if (!nextDecoded) {
        setRunError(`Failed to decode frame #${targetFrame}.`);
        return;
      }

      const stepRes = await client.stepFrame(
        {
          width: nextDecoded.width,
          height: nextDecoded.height,
          luminance: nextDecoded.luminance || extractLuminanceBuffer(nextDecoded.imageData),
          rgba: nextDecoded.imageData.data,
          isRawLuma: Boolean(nextDecoded.isRawLuma),
        },
        targetFrame
      );

      const newPt: AutoTrackedPoint = stepRes.point ?? {
        frame: targetFrame,
        u: Number(stepRes.predictedU.toFixed(5)),
        v: Number(stepRes.predictedV.toFixed(5)),
        znccScore: stepRes.lastZncc,
        orientationDeg: stepRes.diagnostics.angleDeg,
        targetKind: report?.detectedTargetKind ?? 'quadrant-bowtie',
        valid: false,
        tracking: stepRes.diagnostics,
      };

      setReport((prev) => {
        const list = (prev?.points ?? []).filter((p) => p.frame !== targetFrame);
        list.push(newPt);
        list.sort((a, b) => a.frame - b.frame);
        return {
          points: list,
          stoppedReason: stepRes.stopReason ?? 'completed',
          lastZnccScore: stepRes.lastZncc,
          framesProcessed: list.length,
          nativeWidth: nextDecoded.width,
          nativeHeight: nextDecoded.height,
          detectedTargetKind: prev?.detectedTargetKind ?? newPt.targetKind,
          resolvedChannel,
          ...(stepRes.status !== 'ok'
            ? { pausedAtFrame: targetFrame, pausedReason: stepRes.diagnostics.warning }
            : {}),
        };
      });
      setPreviewFrameIdx(targetFrame);
    } catch (err: unknown) {
      setRunError(err instanceof Error ? err.message : 'Semi-automatic step failed.');
    } finally {
      setIsRunning(false);
    }
  };

  const handleNudgeOffset = (du: number, dv: number): void => {
    const baseU = inspectedTrackedPoint ? inspectedTrackedPoint.u : Number(seedU);
    const baseV = inspectedTrackedPoint ? inspectedTrackedPoint.v : Number(seedV);
    if (!Number.isFinite(baseU) || !Number.isFinite(baseV)) return;
    void applyManualNudgeAtFrame(previewFrameIdx, baseU + du, baseV + dv);
  };

  const handleRetrackForwardFromHere = (): void => {
    const curPt = inspectedTrackedPoint;
    const startU = curPt ? curPt.u : Number(seedU);
    const startV = curPt ? curPt.v : Number(seedV);
    if (!Number.isFinite(startU) || !Number.isFinite(startV)) return;
    void executeTrackRun({
      startFromFrame: previewFrameIdx,
      startU,
      startV,
      direction: 'forward',
      preservePrefixBeforeFrame: previewFrameIdx,
    });
  };

  /** Non-destructive local segment re-track: updates [previewFrameIdx .. segmentEnd] while keeping all other frames intact */
  const handleRetrackSegmentFromHere = (): void => {
    const curPt = inspectedTrackedPoint;
    const startU = curPt ? curPt.u : Number(seedU);
    const startV = curPt ? curPt.v : Number(seedV);
    if (!Number.isFinite(startU) || !Number.isFinite(startV)) return;
    const safeStep = Math.max(1, Math.floor(stepSize));
    const segmentEnd = Math.min(endFrame, previewFrameIdx + retrackSegmentLength * safeStep);
    void executeTrackRun({
      startFromFrame: previewFrameIdx,
      endAtFrame: segmentEnd,
      startU,
      startV,
      direction: 'forward',
      preservePrefixBeforeFrame: previewFrameIdx,
      preserveSuffixAfterFrame: segmentEnd,
    });
  };

  /** Jumps to the next worst frame prioritized by FB-error, low PSR, and kinematic spike residual */
  const handleInspectNextWorstFrame = (): void => {
    const worstList = report?.kinematicAudit?.worstFrames;
    if (!worstList || worstList.length === 0) return;
    const idx = worstFrameCursor % worstList.length;
    setPreviewFrameIdx(worstList[idx].frame);
    setWorstFrameCursor((idx + 1) % worstList.length);
  };

  const handleStopTracking = (): void => {
    abortControllerRef.current?.abort();
  };

  const handleCommit = (): void => {
    if (!report || report.points.length === 0 || !selectedTrack) return;
    onCommitTrackedPoints({
      trackId: selectedTrack.id,
      camera: analysisMode === '3D' ? selectedCamera : 'cam1',
      points: report.points,
      replaceExistingInRange,
    });
    onClose();
  };

  const pct =
    progress && progress.totalExpectedFrames > 0
      ? Math.min(100, Math.round((progress.processedFrames / progress.totalExpectedFrames) * 100))
      : 0;

  const validPoints = report ? report.points.filter((p) => p.valid !== false) : [];
  const occludedCount = report ? report.points.filter((p) => p.valid === false).length : 0;
  const meanZncc =
    validPoints.length > 0
      ? validPoints.reduce((acc, p) => acc + p.znccScore, 0) / validPoints.length
      : 0;
  const minZncc =
    validPoints.length > 0 ? Math.min(...validPoints.map((p) => p.znccScore)) : 0;

  const stopReasonSummary: Record<AutoTrackerSequenceReport['stoppedReason'], string> = {
    completed: 'Completed full frame range',
    aborted: 'Stopped by operator (partial points preserved)',
    low_correlation: `Stopped early: correlation fell below ${config.minCorrelationScore.toFixed(2)}`,
    paused_low_confidence: `Paused on F#${report?.pausedAtFrame ?? previewFrameIdx} for operator verification`,
    flat_template: 'Rejected: zero-variance / flat seed box (no trackable contrast)',
    frame_decode_failed: 'Stopped: frame decode failed or end of stream reached',
    no_media: 'No decodable video stream available',
  };

  executeTrackRunRef.current = () => executeTrackRun();

  const displayedKind = report?.detectedTargetKind ?? snapResult?.kind;
  const displayedOrientationDeg =
    inspectedTrackedPoint?.orientationDeg ??
    (snapResult ? Number((snapResult.orientationRad * RAD_TO_DEG).toFixed(1)) : undefined);
  const displayedConfidence =
    inspectedTrackedPoint?.tracking?.confidence ?? inspectedTrackedPoint?.znccScore ?? snapResult?.confidence;
  const displayedPsr = inspectedTrackedPoint?.tracking?.psr;
  const displayedSaddle = inspectedTrackedPoint?.tracking?.saddleScore ?? (snapSaddleScore > 0 ? snapSaddleScore : undefined);
  const displayedMethod = inspectedTrackedPoint?.tracking?.subpixelMethod ?? snapMethod;
  const displayedStatus = inspectedTrackedPoint?.tracking?.status;
  const displayedFbErrorPx = inspectedTrackedPoint?.tracking?.fbErrorPx;
  const displayedKinematicResidualPx = inspectedTrackedPoint?.tracking?.kinematicResidualPx;
  const displayedIsKinematicOutlier = Boolean(inspectedTrackedPoint?.tracking?.isKinematicOutlier);
  const activeBgSubStatus: BackgroundSuppressionStatus | undefined =
    progress?.bgSubStatus ??
    report?.bgSubStatus ??
    (config.staticBackgroundSuppression === 'off' ? 'off' : undefined);
  const bgSubBadge = formatBgSubBadge(activeBgSubStatus);
  const activePerfTelemetry = progress?.perfTelemetry ?? report?.perfTelemetry;
  const worstFramesList = report?.kinematicAudit?.worstFrames ?? [];
  const activeBoxSelection: ActiveBoxKind = boxState?.activeBox ?? 'template';

  return (
    <div
      id="auto-tracker-modal"
      className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-3"
    >
      <div className="bg-white border border-slate-300 rounded-[4px] shadow-2xl w-full max-w-[1220px] h-[92vh] max-h-[860px] overflow-hidden text-slate-900 flex flex-col">
        {/* Top Header */}
        <div className="bg-[#181B20] text-[#F8FAFC] px-4 py-2 flex items-center justify-between border-b border-[#2A2E37] shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Crosshair className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <div className="min-w-0">
              <h2 className="text-xs font-bold tracking-wide text-white truncate">
                Sub-Pixel Quadrant Fiducial &amp; High-Speed Auto-Track Engine
              </h2>
              <p className="text-[10px] text-slate-400 font-mono truncate">
                IC-LK + Saddle/TLS · TLD Forward-Backward Gate · Temporal Bg-Sub · 6-State Kalman · Off-Thread Worker
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <span
              id="badge-bg-sub-status"
              className={`hidden lg:inline-flex items-center font-mono text-[10px] border px-1.5 py-0.5 rounded-[2px] ${bgSubBadge.className}`}
              title="Static-camera temporal median background suppression status"
            >
              {bgSubBadge.label}
            </span>
            <div className="relative hidden md:inline-flex items-center">
              <button
                id="btn-autotracker-timing-proof"
                type="button"
                onClick={() => setIsTimingProofOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 font-mono text-[10px] text-amber-200 bg-slate-800/80 hover:bg-slate-700/90 border border-slate-700 px-1.5 py-0.5 rounded-[2px] transition-colors cursor-pointer"
                title="Click to inspect container FPS provenance & edit Container / Capture FPS"
              >
                <span>
                  Step {formatFpsDisplay(activeContainerFps)} fps ({formatContainerFpsSourceBadge(activeClip.containerFpsSource, activeClip.containerFpsAuto)})
                </span>
                <span className="text-slate-500">|</span>
                <span className="text-sky-300">Δt {formatFpsDisplay(activeCaptureFps)} fps</span>
              </button>
              {isTimingProofOpen && (
                <TimingProofPopover
                  clip={activeClip}
                  cameraLabel={analysisMode === '3D' ? (selectedCamera === 'cam1' ? 'Cam 1' : 'Cam 2') : undefined}
                  onUpdateClip={(updates) => {
                    onUpdateClip?.(selectedCamera, updates);
                  }}
                  onClose={() => setIsTimingProofOpen(false)}
                  anchorPlacement="bottom-right"
                />
              )}
            </div>
            <span className="hidden md:inline-flex items-center gap-1 font-mono text-[10px] text-emerald-300">
              <Cpu className="w-3 h-3" />
              {resolvedChannel === 'yellow_black_opponent' ? 'Y/B Opponent' : 'Mono Luma'}
            </span>
            <span className="hidden md:inline font-mono text-[10.5px] text-slate-300">
              {studioFrame ? `${studioFrame.width} × ${studioFrame.height} px` : 'Native Full-Res'}
            </span>
            <button
              type="button"
              onClick={() => {
                handleStopTracking();
                onClose();
              }}
              className="p-1 rounded hover:bg-[#2A2E37] text-slate-300 hover:text-white transition-colors cursor-pointer"
              aria-label="Close Auto-Tracker"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Main Split Console */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
          {/* LEFT STAGE (60%): Interactive Frame Viewport, Resizable Template Box & Search Gate */}
          <div className="flex-1 lg:w-[60%] min-w-0 flex flex-col bg-[#0F172A] border-b lg:border-b-0 lg:border-r border-slate-300">
            {/* Canvas Top Micro-Toolbar */}
            <div className="px-3 py-1.5 bg-[#1E293B] border-b border-[#334155] flex items-center justify-between gap-2 text-[11px] text-slate-200 shrink-0 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <BoxSelect className="w-3.5 h-3.5 text-[#38BDF8] shrink-0" />
                <div className="flex items-center border border-slate-600 rounded-[2px] overflow-hidden text-[10px] font-mono shrink-0">
                  <span className="px-1.5 py-0.5 bg-slate-800 text-slate-400 border-r border-slate-600">
                    Active Box
                  </span>
                  <button
                    id="btn-active-box-template"
                    type="button"
                    disabled={isRunning}
                    onClick={() =>
                      setBoxState((prev) => (prev ? { ...prev, activeBox: 'template' } : prev))
                    }
                    className={`px-2 py-0.5 font-semibold cursor-pointer ${
                      activeBoxSelection === 'template'
                        ? 'bg-[#0891B2] text-white'
                        : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    Template
                  </button>
                  <button
                    id="btn-active-box-search"
                    type="button"
                    disabled={isRunning}
                    onClick={() =>
                      setBoxState((prev) => (prev ? { ...prev, activeBox: 'search' } : prev))
                    }
                    className={`px-2 py-0.5 font-semibold cursor-pointer ${
                      activeBoxSelection === 'search'
                        ? 'bg-[#D97706] text-white'
                        : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    Search Gate
                  </button>
                </div>
                {boxState && (Math.abs(boxState.search.offsetX) >= 0.5 || Math.abs(boxState.search.offsetY) >= 0.5) && (
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() =>
                      commitInteractiveBoxState(
                        {
                          ...boxState,
                          search: { ...boxState.search, offsetX: 0, offsetY: 0 },
                        },
                        false
                      )
                    }
                    className="px-1.5 py-0.5 rounded-[2px] bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[9.5px] font-mono text-amber-300 cursor-pointer shrink-0"
                    title="Re-center Search Gate symmetrically around Template (Shortcut: R)"
                  >
                    Re-Center (R)
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1 font-mono text-[10px] shrink-0">
                <button
                  type="button"
                  onClick={() => setZoom((z) => Math.max(1, Number((z / 1.5).toFixed(2))))}
                  className="p-1 rounded hover:bg-[#334155] text-slate-200 cursor-pointer"
                  title="Zoom Out"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <span className="w-10 text-center tabular-nums text-sky-300 font-bold">
                  {zoom.toFixed(1)}×
                </span>
                <button
                  type="button"
                  onClick={() => setZoom((z) => Math.min(12, Number((z * 1.5).toFixed(2))))}
                  className="p-1 rounded hover:bg-[#334155] text-slate-200 cursor-pointer"
                  title="Zoom In"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }}
                  className="px-1.5 py-0.5 rounded hover:bg-[#334155] text-slate-300 flex items-center gap-1 cursor-pointer"
                  title="Reset Zoom & Pan (Alt-drag or Right-drag to pan)"
                >
                  <Maximize2 className="w-3 h-3" />
                  <span>Fit</span>
                </button>
              </div>
            </div>

            {/* Interactive Canvas Viewport */}
            <div
              ref={stageContainerRef}
              className="relative flex-1 min-h-[260px] overflow-hidden select-none"
            >
              {hasRealMedia ? (
                <canvas
                  ref={mainCanvasRef}
                  onMouseDown={handleMouseDownCanvas}
                  onMouseMove={handleMouseMoveCanvas}
                  onMouseUp={handleMouseUpCanvas}
                  onMouseLeave={handleMouseUpCanvas}
                  onWheel={handleWheelCanvas}
                  onContextMenu={(e) => e.preventDefault()}
                  style={{ cursor: canvasCursor }}
                  className="w-full h-full block"
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center text-slate-300 space-y-2">
                  <Video className="w-8 h-8 text-amber-400" />
                  <div className="text-sm font-semibold text-white">No Real Video Stream Loaded</div>
                  <p className="text-xs text-slate-400 max-w-sm">
                    Load an .MP4, .MOV, .AVI, .CINE, .MRAW, or image sequence to draw an ROI box around your
                    quadrant fiducial marker and run sub-pixel auto-tracking.
                  </p>
                </div>
              )}

              {isLoadingFrame && (
                <div className="absolute top-2 left-2 px-2 py-0.5 bg-slate-900/85 border border-slate-700 text-[10px] font-mono text-sky-300">
                  Decoding frame #{previewFrameIdx}...
                </div>
              )}

              {/* Status-Coded Overlay Legend */}
              {hasRealMedia && (
                <div className="absolute bottom-2 left-2 px-2 py-1 bg-slate-950/85 border border-slate-700/80 font-mono text-[9.5px] text-slate-300 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pointer-events-none">
                  <span className="text-[#06B6D4]">■ Template</span>
                  <span className="text-[#F59E0B]">▢ Search Gate</span>
                  <span className="text-[#10B981]">● OK</span>
                  <span className="text-[#F59E0B]">● Low Conf</span>
                  <span className="text-[#EF4444]">● Occluded</span>
                  <span className="text-[#06B6D4]">● Manual</span>
                </div>
              )}
            </div>

            {/* Bottom Frame Scrubber with Kinematic Spike & Confidence Markers */}
            <div className="px-3 py-2 bg-[#1E293B] border-t border-[#334155] flex items-center gap-2 text-[11px] font-mono text-slate-200 shrink-0">
              <button
                type="button"
                disabled={isRunning || previewFrameIdx <= activeClip.startFrame}
                onClick={() => setPreviewFrameIdx((f) => Math.max(activeClip.startFrame, f - 1))}
                className="p-1 rounded hover:bg-[#334155] disabled:opacity-35 cursor-pointer"
                title="Previous Frame"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <div className="relative flex-1 flex flex-col justify-center">
                {report && report.points.length > 0 && activeClip.endFrame > activeClip.startFrame && (
                  <div
                    className="relative h-1.5 mb-0.5 bg-slate-800/90 rounded-[1px] overflow-hidden pointer-events-none"
                    aria-hidden="true"
                  >
                    {report.points.map((pt) => {
                      const isSpike = outlierFrameSet.has(pt.frame);
                      const isBad =
                        pt.valid === false ||
                        pt.tracking?.status === 'occluded' ||
                        pt.tracking?.status === 'failed';
                      const isLow = pt.tracking?.status === 'low_conf';
                      if (!isSpike && !isBad && !isLow) return null;
                      const span = Math.max(1, activeClip.endFrame - activeClip.startFrame);
                      const leftPct = Math.max(
                        0,
                        Math.min(100, ((pt.frame - activeClip.startFrame) / span) * 100)
                      );
                      const markerColor = isBad
                        ? 'bg-red-500'
                        : isSpike
                          ? 'bg-rose-400'
                          : 'bg-amber-400';
                      return (
                        <span
                          key={pt.frame}
                          style={{ left: `${leftPct}%` }}
                          className={`absolute top-0 bottom-0 w-[3px] -ml-[1.5px] ${markerColor}`}
                        />
                      );
                    })}
                  </div>
                )}
                <input
                  type="range"
                  disabled={isRunning || !hasRealMedia}
                  min={activeClip.startFrame}
                  max={Math.max(activeClip.startFrame, activeClip.endFrame)}
                  value={previewFrameIdx}
                  onChange={(e) => setPreviewFrameIdx(parseInt(e.target.value, 10) || 0)}
                  className="w-full accent-[#38BDF8] cursor-pointer"
                />
              </div>
              <button
                type="button"
                disabled={isRunning || previewFrameIdx >= activeClip.endFrame}
                onClick={() => setPreviewFrameIdx((f) => Math.min(activeClip.endFrame, f + 1))}
                className="p-1 rounded hover:bg-[#334155] disabled:opacity-35 cursor-pointer"
                title="Next Frame"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
              <span className="tabular-nums text-sky-300 font-bold min-w-[82px] text-right">
                F#{previewFrameIdx} / {activeClip.endFrame}
              </span>
              {worstFramesList.length > 0 && !isRunning && (
                <button
                  id="btn-inspect-worst-frames"
                  type="button"
                  onClick={handleInspectNextWorstFrame}
                  className="px-2 py-0.5 bg-amber-600 hover:bg-amber-500 text-white rounded-[2px] text-[10px] font-sans font-semibold cursor-pointer whitespace-nowrap"
                  title="Cycle through worst frames sorted by FB-error, low PSR, and kinematic residual spikes"
                >
                  Inspect Worst ({worstFramesList.length})
                </button>
              )}
              {previewFrameIdx !== seedFrame && !report && (
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => setSeedFrame(previewFrameIdx)}
                  className="px-2 py-0.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-[2px] text-[10px] font-sans font-semibold cursor-pointer whitespace-nowrap"
                >
                  Use as Seed
                </button>
              )}
              {inspectedTrackedPoint && (
                <span
                  className={`text-[10px] whitespace-nowrap font-bold ${
                    inspectedTrackedPoint.tracking?.status === 'occluded'
                      ? 'text-red-400'
                      : inspectedTrackedPoint.tracking?.status === 'low_conf' ||
                          displayedIsKinematicOutlier
                        ? 'text-amber-300'
                        : 'text-emerald-300'
                  }`}
                >
                  {inspectedTrackedPoint.tracking?.source === 'manual'
                    ? 'MANUAL'
                    : `ZNCC ${inspectedTrackedPoint.znccScore.toFixed(3)}`}
                </span>
              )}
            </div>

            {/* 1-Line Keyboard Shortcut Hint Bar */}
            <div className="px-3 py-1 bg-[#0F172A] border-t border-[#1E293B] text-[9.5px] font-mono text-slate-400 truncate shrink-0">
              <span className="text-sky-300 font-semibold">Arrows:</span> Move 1px ·{' '}
              <span className="text-sky-300 font-semibold">Shift+Arrows:</span> 10px ·{' '}
              <span className="text-sky-300 font-semibold">Alt+Arrows:</span> 0.25px ·{' '}
              <span className="text-sky-300 font-semibold">Ctrl+Arrows / ±:</span> Resize ·{' '}
              <span className="text-amber-300 font-semibold">Tab:</span> Switch Box ·{' '}
              <span className="text-amber-300 font-semibold">R:</span> Re-Center ·{' '}
              <span className="text-emerald-300 font-semibold">S:</span> Snap ·{' '}
              <span className="text-slate-200 font-semibold">,/.:</span> Step ·{' '}
              <span className="text-emerald-300 font-semibold">Enter:</span> Track
            </div>
          </div>

          {/* RIGHT COLUMN (40%): 8x–16x Magnifier Loupe, Preprocessing, Tracker Mode & Controls */}
          <div className="lg:w-[40%] min-w-[340px] flex flex-col bg-[#F8FAFC] overflow-y-auto p-3 space-y-2.5 text-xs">
            {/* Target Track & Stereo Camera Selector */}
            <div className="flex items-center gap-2">
              <div className="flex-1 min-w-0">
                <label className="block text-[10px] font-semibold text-slate-600 mb-0.5">
                  Target Point Track
                </label>
                <select
                  value={selectedTrackId}
                  disabled={isRunning}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedTrackId(id);
                    syncSeedFromTrack(id, selectedCamera);
                  }}
                  className="w-full px-2 py-1 border border-slate-300 rounded-[3px] bg-white text-xs font-medium"
                >
                  {tracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.steps.length} pts)
                    </option>
                  ))}
                </select>
              </div>

              {analysisMode === '3D' && (
                <div className="shrink-0">
                  <label className="block text-[10px] font-semibold text-slate-600 mb-0.5">
                    Stereo Cam
                  </label>
                  <div className="flex border border-slate-300 rounded-[3px] overflow-hidden bg-white">
                    {(['cam1', 'cam2'] as const).map((cam) => (
                      <button
                        key={cam}
                        type="button"
                        disabled={isRunning}
                        onClick={() => {
                          setSelectedCamera(cam);
                          syncSeedFromTrack(selectedTrackId, cam);
                        }}
                        className={`px-2 py-1 text-[11px] font-semibold cursor-pointer transition-colors ${
                          selectedCamera === cam
                            ? 'bg-[#2563EB] text-white'
                            : 'text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {cam === 'cam1' ? 'Cam 1' : 'Cam 2'}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* 8x–16x Magnified Target Loupe & Sub-Pixel Diagnostics */}
            <div className="bg-white border border-slate-200 rounded-[3px] p-2.5 flex gap-3 items-start">
              <div className="shrink-0 space-y-1">
                <canvas
                  ref={loupeCanvasRef}
                  width={124}
                  height={124}
                  className="w-[124px] h-[124px] border border-slate-300 bg-[#0F172A] rounded-[2px]"
                />
                <div className="flex border border-slate-300 rounded-[2px] overflow-hidden text-[9.5px] font-mono">
                  {([8, 12, 16] as LoupeZoomLevel[]).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setLoupeZoom(lvl)}
                      className={`flex-1 py-0.5 font-semibold cursor-pointer ${
                        loupeZoom === lvl
                          ? 'bg-[#1E293B] text-sky-300'
                          : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {lvl}×
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex-1 min-w-0 space-y-1">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-bold text-slate-900">Sub-Pixel Loupe</span>
                  {roiBox && studioFrame && (
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() =>
                        void runCenterSnapOnBox(
                          roiBox,
                          studioFrame,
                          config.targetMode ?? 'quadrant-bowtie',
                          config.preprocessingMode ?? 'auto',
                          Boolean(config.enableClahe)
                        )
                      }
                      className="text-[10px] font-semibold text-[#2563EB] hover:underline flex items-center gap-0.5 cursor-pointer"
                      title="Re-snap sub-pixel center inside drawn Template Box"
                    >
                      <RotateCcw className="w-2.5 h-2.5" />
                      <span>Re-Snap</span>
                    </button>
                  )}
                </div>

                <div className="text-[10.5px] text-slate-700 font-semibold leading-tight truncate">
                  {displayedKind ? formatTargetKindLabel(displayedKind) : 'Awaiting ROI box'}
                </div>

                <div className="font-mono tabular-nums text-[10px] text-slate-600 space-y-0.5">
                  <div>
                    Center:{' '}
                    <strong className="text-slate-900">
                      {inspectedTrackedPoint
                        ? `(${inspectedTrackedPoint.u.toFixed(3)}, ${inspectedTrackedPoint.v.toFixed(3)})`
                        : seedU && seedV
                          ? `(${seedU}, ${seedV})`
                          : '—'}
                    </strong>
                  </div>
                  <div className="flex flex-wrap gap-x-2">
                    {displayedConfidence !== undefined && (
                      <span>
                        Conf:{' '}
                        <strong
                          className={
                            displayedStatus === 'occluded'
                              ? 'text-red-600'
                              : displayedConfidence >= config.minCorrelationScore
                                ? 'text-emerald-700'
                                : 'text-amber-700'
                          }
                        >
                          {(displayedConfidence * 100).toFixed(1)}%
                        </strong>
                      </span>
                    )}
                    {displayedPsr !== undefined && (
                      <span>
                        PSR: <strong className="text-slate-800">{displayedPsr.toFixed(1)}</strong>
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-x-2">
                    {displayedSaddle !== undefined && (
                      <span>
                        Saddle: <strong className="text-slate-800">{displayedSaddle.toFixed(2)}</strong>
                      </span>
                    )}
                    {displayedFbErrorPx !== undefined && (
                      <span>
                        FB-err:{' '}
                        <strong
                          className={
                            displayedFbErrorPx <= 0.5
                              ? 'text-emerald-700'
                              : displayedFbErrorPx <= 1.5
                                ? 'text-amber-700'
                                : 'text-red-600'
                          }
                        >
                          {displayedFbErrorPx.toFixed(2)} px
                        </strong>
                      </span>
                    )}
                    {displayedOrientationDeg !== undefined && displayedKind === 'quadrant-bowtie' && (
                      <span>
                        θ: <strong className="text-slate-800">{displayedOrientationDeg.toFixed(1)}°</strong>
                      </span>
                    )}
                  </div>
                  {displayedKinematicResidualPx !== undefined && displayedIsKinematicOutlier && (
                    <div className="text-[9.5px] text-rose-700 font-semibold">
                      Kinematic Spike: {displayedKinematicResidualPx.toFixed(2)} px off smooth trajectory
                    </div>
                  )}
                  <div className="text-[9.5px] text-slate-500 truncate">
                    Method: <strong className="text-slate-700">{formatMethodLabel(displayedMethod)}</strong>
                  </div>
                  <div className="text-[9.5px] text-slate-500 truncate">
                    {boxState
                      ? `Tpl ${Math.round(boxState.template.width)}×${Math.round(boxState.template.height)} · Gate ${Math.round(boxState.search.width)}×${Math.round(boxState.search.height)}`
                      : seedFoundInTrack && !roiBox
                        ? `Seed loaded from F#${preferredCamFrame}`
                        : roiBox
                          ? `Template R=${config.templateRadius}px · Gate ±${config.searchRadius}px`
                          : 'Drag box on video frame'}
                  </div>
                </div>
              </div>
            </div>

            {/* Pause / Low-Confidence / Manual Nudge + Re-track Forward Control Card */}
            {(isPausedOnLowConf || report) && (
              <div
                className={`border rounded-[3px] p-2 space-y-1.5 ${
                  isPausedOnLowConf
                    ? 'bg-amber-50 border-amber-300 text-amber-950'
                    : 'bg-slate-50 border-slate-200 text-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10.5px] font-bold flex items-center gap-1">
                    <PauseCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>
                      {isPausedOnLowConf
                        ? `Inspect F#${previewFrameIdx} (${inspectedTrackedPoint?.tracking?.status ?? 'paused'})`
                        : `Frame #${previewFrameIdx} Manual Override / Re-Track`}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => setManualNudgeMode((m) => !m)}
                    className={`px-1.5 py-0.5 rounded-[2px] text-[10px] font-semibold border cursor-pointer ${
                      manualNudgeMode
                        ? 'bg-cyan-600 text-white border-cyan-700'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    {manualNudgeMode ? 'Click Frame Now' : '1-Click Set Center'}
                  </button>
                </div>

                {inspectedTrackedPoint?.tracking?.warning && (
                  <div className="text-[10px] font-mono text-amber-800 leading-snug">
                    {inspectedTrackedPoint.tracking.warning}
                  </div>
                )}

                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                  <div className="flex items-center gap-1 font-mono text-[10px]">
                    <span className="text-slate-500">Nudge 0.5px:</span>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleNudgeOffset(-0.5, 0)}
                      className="px-1.5 py-0.5 bg-white border border-slate-300 rounded-[2px] hover:bg-slate-100 cursor-pointer"
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleNudgeOffset(0.5, 0)}
                      className="px-1.5 py-0.5 bg-white border border-slate-300 rounded-[2px] hover:bg-slate-100 cursor-pointer"
                    >
                      →
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleNudgeOffset(0, -0.5)}
                      className="px-1.5 py-0.5 bg-white border border-slate-300 rounded-[2px] hover:bg-slate-100 cursor-pointer"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleNudgeOffset(0, 0.5)}
                      className="px-1.5 py-0.5 bg-white border border-slate-300 rounded-[2px] hover:bg-slate-100 cursor-pointer"
                    >
                      ↓
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      id="btn-retrack-segment-here"
                      type="button"
                      disabled={isRunning || !hasRealMedia}
                      onClick={handleRetrackSegmentFromHere}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[2px] bg-slate-700 hover:bg-slate-800 text-white text-[10px] font-semibold cursor-pointer disabled:opacity-40"
                      title={`Non-destructively re-track ${retrackSegmentLength} frames starting from F#${previewFrameIdx}, preserving all earlier and later frames`}
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Re-track Segment ({retrackSegmentLength}f)</span>
                    </button>
                    <button
                      id="btn-retrack-forward-here"
                      type="button"
                      disabled={isRunning || !hasRealMedia}
                      onClick={handleRetrackForwardFromHere}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[2px] bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[10px] font-semibold cursor-pointer disabled:opacity-40"
                    >
                      <FastForward className="w-3 h-3" />
                      <span>Re-track Forward</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Tracker Mode Selector */}
            <div className="bg-white border border-slate-200 rounded-[3px] p-2.5 space-y-1.5">
              <div className="text-[11px] font-bold text-slate-800">Tracker Mode</div>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { id: 'quadrant-bowtie', label: 'Quadrant Fiducial', desc: '2×2 Saddle + TLS (Default)' },
                    { id: 'general-zncc', label: 'ZNCC Correlation', desc: 'General Texture Patch' },
                    { id: 'circular-blob', label: 'Circular Symmetry', desc: 'Dot / LED Centroid' },
                    { id: 'auto', label: 'Auto-Classify', desc: 'Detect Marker Type' },
                  ] as Array<{ id: AutoTargetMode; label: string; desc: string }>
                ).map((m) => {
                  const active = (config.targetMode ?? 'quadrant-bowtie') === m.id;
                  return (
                    <button
                      key={m.id}
                      id={`btn-target-mode-${m.id}`}
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        semiAutoSessionReadyRef.current = false;
                        setConfig((c) => ({ ...c, targetMode: m.id }));
                      }}
                      className={`px-2 py-1.5 rounded-[3px] border text-left transition-colors cursor-pointer ${
                        active
                          ? 'bg-[#EFF6FF] border-[#2563EB] text-[#1E3A8A]'
                          : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 text-[10.5px] font-semibold leading-tight">
                        {m.id === 'quadrant-bowtie' && <BowtieStickerGlyph className="w-3.5 h-3.5 shrink-0" />}
                        <span className="truncate">{m.label}</span>
                      </div>
                      <div className="text-[9.5px] text-slate-500 truncate mt-0.5">{m.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Dual-Channel Preprocessing (Color Yellow/Black + Monochrome Photron + CLAHE) */}
            <div className="bg-white border border-slate-200 rounded-[3px] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-slate-800">Channel Preprocessing</span>
                <span className="font-mono text-[9.5px] text-slate-500">
                  Active: {resolvedChannel === 'yellow_black_opponent' ? 'Yellow/Black' : 'Luminance'}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'luminance', label: 'Luminance (Mono)' },
                    { id: 'yellow_black_opponent', label: 'Yellow/Black' },
                  ] as Array<{ id: PreprocessingMode; label: string }>
                ).map((ch) => (
                  <button
                    key={ch.id}
                    type="button"
                    disabled={isRunning}
                    onClick={() => {
                      semiAutoSessionReadyRef.current = false;
                      setConfig((c) => ({ ...c, preprocessingMode: ch.id }));
                    }}
                    className={`px-1.5 py-1 rounded-[2px] border text-[10px] font-semibold cursor-pointer truncate ${
                      (config.preprocessingMode ?? 'auto') === ch.id
                        ? 'bg-[#1E293B] border-[#0F172A] text-white'
                        : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {ch.label}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-1.5 text-[10.5px] text-slate-700 cursor-pointer pt-0.5">
                <input
                  type="checkbox"
                  disabled={isRunning}
                  checked={Boolean(config.enableClahe)}
                  onChange={(e) => {
                    semiAutoSessionReadyRef.current = false;
                    setConfig((c) => ({ ...c, enableClahe: e.target.checked }));
                  }}
                />
                <span>CLAHE / Local-Contrast Boost (low-light / glare haze)</span>
              </label>

              <div className="pt-1.5 border-t border-slate-100 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-bold text-slate-700">
                    Static Background Suppression
                  </span>
                  <span className="font-mono text-[9.5px] text-slate-500">
                    {bgSubBadge.label}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1">
                  {(
                    [
                      { id: 'auto', label: 'Auto (Recommended)' },
                      { id: 'on', label: 'Force ON' },
                      { id: 'off', label: 'OFF' },
                    ] as Array<{ id: StaticBgSuppressionMode; label: string }>
                  ).map((mode) => (
                    <button
                      key={mode.id}
                      id={`btn-bg-sub-${mode.id}`}
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        semiAutoSessionReadyRef.current = false;
                        setConfig((c) => ({ ...c, staticBackgroundSuppression: mode.id }));
                      }}
                      className={`px-1.5 py-1 rounded-[2px] border text-[9.5px] font-semibold cursor-pointer truncate ${
                        (config.staticBackgroundSuppression ?? 'auto') === mode.id
                          ? 'bg-[#0F766E] border-[#115E59] text-white'
                          : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Execution Mode, Direction & Frame Window */}
            <div className="bg-white border border-slate-200 rounded-[3px] p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-slate-800">Workflow &amp; Frame Window</span>
                <div className="flex border border-slate-300 rounded-[3px] overflow-hidden bg-slate-50">
                  {(
                    [
                      { id: 'automatic', label: 'Automatic' },
                      { id: 'semi_auto', label: 'Semi-Auto' },
                    ] as Array<{ id: RunExecutionMode; label: string }>
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      disabled={isRunning}
                      onClick={() => setExecutionMode(m.id)}
                      className={`px-2 py-0.5 text-[10px] font-semibold cursor-pointer ${
                        executionMode === m.id
                          ? 'bg-[#2563EB] text-white'
                          : 'text-slate-600 hover:bg-white'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold text-slate-600">Direction</span>
                <div className="flex border border-slate-300 rounded-[3px] overflow-hidden bg-slate-50">
                  {(
                    [
                      { id: 'forward', label: 'Track Forward →' },
                      { id: 'backward', label: '← Track Backward' },
                      { id: 'bidirectional', label: '↔ Both' },
                    ] as Array<{ id: AutoTrackDirection; label: string }>
                  ).map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      disabled={isRunning}
                      onClick={() => setConfig((c) => ({ ...c, trackDirection: d.id }))}
                      className={`px-1.5 py-0.5 text-[10px] font-semibold cursor-pointer ${
                        (config.trackDirection ?? 'forward') === d.id
                          ? 'bg-[#2563EB] text-white'
                          : 'text-slate-600 hover:bg-white'
                      }`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-4 gap-1.5 font-mono">
                {(config.trackDirection ?? 'forward') !== 'forward' && (
                  <div>
                    <label className="block text-[9.5px] text-slate-500 mb-0.5">Start F#</label>
                    <input
                      type="number"
                      disabled={isRunning}
                      min={0}
                      max={seedFrame}
                      value={rangeStartFrame}
                      onChange={(e) =>
                        setRangeStartFrame(
                          Math.max(0, Math.min(seedFrame, parseInt(e.target.value, 10) || 0))
                        )
                      }
                      className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-[9.5px] text-slate-500 mb-0.5">Seed F#</label>
                  <input
                    type="number"
                    disabled={isRunning}
                    min={0}
                    max={Math.max(0, activeClip.totalFrames - 1)}
                    value={seedFrame}
                    onChange={(e) => {
                      const v = Math.max(0, parseInt(e.target.value, 10) || 0);
                      setSeedFrame(v);
                      setPreviewFrameIdx(v);
                      semiAutoSessionReadyRef.current = false;
                    }}
                    className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                  />
                </div>
                {(config.trackDirection ?? 'forward') !== 'backward' && (
                  <div>
                    <label className="block text-[9.5px] text-slate-500 mb-0.5">End F#</label>
                    <input
                      type="number"
                      disabled={isRunning}
                      min={seedFrame}
                      max={Math.max(seedFrame, activeClip.totalFrames - 1)}
                      value={endFrame}
                      onChange={(e) =>
                        setEndFrame(Math.max(seedFrame, parseInt(e.target.value, 10) || seedFrame))
                      }
                      className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-[9.5px] text-slate-500 mb-0.5">Step</label>
                  <input
                    type="number"
                    disabled={isRunning}
                    min={1}
                    max={50}
                    value={stepSize}
                    onChange={(e) => setStepSize(Math.max(1, parseInt(e.target.value, 10) || 1))}
                    className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                  />
                </div>
              </div>
            </div>

            {/* Search Gate, Template Size & Quality Gate Controls */}
            <div className="bg-white border border-slate-200 rounded-[3px] p-2.5 space-y-2">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-800">
                <Sliders className="w-3.5 h-3.5 text-[#2563EB]" />
                <span>Search Gate &amp; Quality Thresholds</span>
              </div>

              <div className="grid grid-cols-2 gap-2 font-mono">
                <div>
                  <label className="block text-[9.5px] text-slate-500 mb-0.5">Max Jump / Gate (px)</label>
                  <input
                    type="number"
                    disabled={isRunning}
                    min={8}
                    max={180}
                    value={config.searchRadius}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        searchRadius: Math.max(8, Math.min(180, parseInt(e.target.value, 10) || 36)),
                      }))
                    }
                    className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                  />
                </div>
                <div>
                  <label className="block text-[9.5px] text-slate-500 mb-0.5">Template Radius (px)</label>
                  <input
                    type="number"
                    disabled={isRunning}
                    min={5}
                    max={36}
                    value={config.templateRadius}
                    onChange={(e) => {
                      const r = Math.max(5, Math.min(36, parseInt(e.target.value, 10) || 12));
                      setConfig((c) => ({ ...c, templateRadius: r }));
                    }}
                    className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                  />
                </div>
                <div>
                  <label className="block text-[9.5px] text-slate-500 mb-0.5">Min ZNCC Gate</label>
                  <input
                    type="number"
                    step="0.05"
                    disabled={isRunning}
                    min={0.2}
                    max={0.98}
                    value={config.minCorrelationScore}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        minCorrelationScore: Math.max(
                          0.2,
                          Math.min(0.98, parseFloat(e.target.value) || 0.62)
                        ),
                      }))
                    }
                    className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                  />
                </div>
                <div>
                  <label className="block text-[9.5px] text-slate-500 mb-0.5">Min PSR Gate</label>
                  <input
                    type="number"
                    step="0.5"
                    disabled={isRunning}
                    min={1.5}
                    max={15}
                    value={config.minPsr ?? 4.0}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        minPsr: Math.max(1.5, Math.min(15, parseFloat(e.target.value) || 4.0)),
                      }))
                    }
                    className="w-full px-1.5 py-1 border border-slate-300 rounded-[2px] bg-white text-[11px]"
                  />
                </div>
              </div>

              <div className="space-y-1.5 pt-0.5 text-[10.5px] text-slate-700">
                <div>
                  <span className="block text-[9.5px] font-semibold text-slate-500 mb-1">
                    Template Spatial Mask (Anti-Background Contamination)
                  </span>
                  <div className="grid grid-cols-3 gap-1 font-mono">
                    {(
                      [
                        { id: 'circular_gaussian', label: 'Circ. Gauss' },
                        { id: 'circular_hard', label: 'Circ. Hard' },
                        { id: 'full_rect', label: 'Full Rect' },
                      ] as Array<{ id: TemplateMaskShape; label: string }>
                    ).map((ms) => (
                      <button
                        key={ms.id}
                        type="button"
                        disabled={isRunning}
                        onClick={() => {
                          semiAutoSessionReadyRef.current = false;
                          setConfig((c) => ({ ...c, maskShape: ms.id }));
                        }}
                        className={`px-1.5 py-0.5 rounded-[2px] border text-[9.5px] font-semibold cursor-pointer truncate ${
                          (config.maskShape ?? 'circular_gaussian') === ms.id
                            ? 'bg-[#0891B2] border-[#0E7490] text-white'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {ms.label}
                      </button>
                    ))}
                  </div>
                </div>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={config.pauseOnLost ?? true}
                    onChange={(e) => setConfig((c) => ({ ...c, pauseOnLost: e.target.checked }))}
                  />
                  <span>Pause on Lost / Occluded (Red &lt; 0.45)</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={Boolean(config.pauseOnLowConfidence)}
                    onChange={(e) => setConfig((c) => ({ ...c, pauseOnLowConfidence: e.target.checked }))}
                  />
                  <span>Pause on Low-Conf Warning (Amber &lt; 0.72)</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={config.rotationInvariant ?? true}
                    onChange={(e) => setConfig((c) => ({ ...c, rotationInvariant: e.target.checked }))}
                  />
                  <span>360° Rotation &amp; Multi-Scale (0.85×–1.15×) Invariance</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={config.useVelocityPrediction}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        useVelocityPrediction: e.target.checked,
                        useAccelerationPrediction: e.target.checked,
                      }))
                    }
                  />
                  <span>6-State Constant-Acceleration Kalman Gate Prediction</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={replaceExistingInRange}
                    onChange={(e) => setReplaceExistingInRange(e.target.checked)}
                  />
                  <span>Replace Existing Marks in Tracked Frame Range</span>
                </label>
              </div>
            </div>

            {/* Live Progress & Diagnostics Console */}
            {(isRunning || progress || report || runError) && (
              <div className="border border-slate-700 rounded-[3px] p-2.5 bg-[#0F172A] text-slate-100 space-y-1.5 font-mono text-[10px]">
                {runError && (
                  <div className="flex items-start gap-2 text-amber-300">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{runError}</span>
                  </div>
                )}

                {progress && (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-semibold text-white">
                        <Activity className="w-3.5 h-3.5 text-sky-400" />
                        {isRunning
                          ? `Tracking F#${progress.currentFrame}...`
                          : `Processed ${progress.processedFrames} frame(s)`}
                      </span>
                      <span className="text-sky-300 font-bold tabular-nums">{pct}%</span>
                    </div>
                    <div className="w-full h-1.5 bg-slate-700 rounded-[2px] overflow-hidden">
                      <div
                        className="h-full bg-[#2563EB] transition-all duration-100"
                        style={{ width: `${Math.max(2, pct)}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[9.5px] text-slate-300 tabular-nums">
                      <span>
                        Valid: <strong className="text-white">{progress.matchedCount}</strong>
                      </span>
                      <span>·</span>
                      <span>
                        ZNCC:{' '}
                        <strong
                          className={
                            progress.lastZnccScore >= config.minCorrelationScore
                              ? 'text-emerald-400'
                              : 'text-amber-300'
                          }
                        >
                          {progress.lastZnccScore.toFixed(3)}
                        </strong>
                      </span>
                      {progress.lastPsr !== undefined && (
                        <>
                          <span>·</span>
                          <span>
                            PSR: <strong className="text-sky-300">{progress.lastPsr.toFixed(1)}</strong>
                          </span>
                        </>
                      )}
                      {progress.lastFbErrorPx !== undefined && (
                        <>
                          <span>·</span>
                          <span>
                            FB:{' '}
                            <strong
                              className={
                                progress.lastFbErrorPx <= 0.5
                                  ? 'text-emerald-300'
                                  : progress.lastFbErrorPx <= 1.5
                                    ? 'text-amber-300'
                                    : 'text-red-400'
                              }
                            >
                              {progress.lastFbErrorPx.toFixed(2)}px
                            </strong>
                          </span>
                        </>
                      )}
                      {progress.lastSaddleScore !== undefined && progress.lastSaddleScore > 0 && (
                        <>
                          <span>·</span>
                          <span>
                            Saddle:{' '}
                            <strong className="text-emerald-300">
                              {progress.lastSaddleScore.toFixed(2)}
                            </strong>
                          </span>
                        </>
                      )}
                    </div>
                  </>
                )}

                {report && (
                  <div className="pt-1.5 border-t border-slate-700 space-y-1">
                    <div className="flex items-center gap-1.5">
                      {report.stoppedReason === 'completed' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      )}
                      <span className="text-white font-semibold font-sans text-[11px]">
                        {stopReasonSummary[report.stoppedReason]}
                      </span>
                    </div>
                    {report.points.length > 0 && (
                      <div className="text-[9.5px] text-slate-300 tabular-nums">
                        {validPoints.length} valid
                        {occludedCount > 0 ? ` · ${occludedCount} occluded (invalidated)` : ''} · Mean ZNCC{' '}
                        {meanZncc.toFixed(3)} · Min {minZncc.toFixed(3)}
                        {report.kinematicAudit && (
                          <>
                            {' '}
                            · FB {report.kinematicAudit.meanFbErrorPx.toFixed(2)}px · PSR{' '}
                            {report.kinematicAudit.meanPsr.toFixed(1)}
                            {report.kinematicAudit.outlierFrames.length > 0
                              ? ` · ${report.kinematicAudit.outlierFrames.length} kinematic spike(s)`
                              : ''}
                          </>
                        )}
                      </div>
                    )}
                    {(report.duplicateFrameCount ?? 0) > 0 && (
                      <div className="flex items-start gap-1.5 text-[9.5px] text-amber-300 bg-amber-950/50 border border-amber-700/60 rounded-[2px] px-1.5 py-1">
                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-amber-400" />
                        <span>
                          {report.duplicateFrameWarning ??
                            `${report.duplicateFrameCount} duplicate video decoder frame(s) detected; verify container playback FPS or use exact frame-sequence import to avoid sawtooth velocity noise.`}
                        </span>
                      </div>
                    )}
                  </div>
                )}
                {!report && (progress?.duplicateFrameCount ?? 0) > 0 && (
                  <div className="flex items-start gap-1.5 text-[9.5px] text-amber-300 pt-1 border-t border-slate-700">
                    <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-amber-400" />
                    <span>
                      {progress?.duplicateFrameWarning ??
                        `${progress?.duplicateFrameCount} duplicate decoded frame(s) flagged`}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="px-4 py-2 bg-slate-100 border-t border-slate-300 flex items-center justify-between gap-2 shrink-0 flex-wrap">
          <div className="flex items-center gap-2">
            {!isRunning ? (
              executionMode === 'semi_auto' ? (
                <>
                  <button
                    type="button"
                    disabled={!hasRealMedia}
                    onClick={() => void handleSemiAutoStep(-1)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[3px] bg-slate-700 hover:bg-slate-800 disabled:opacity-40 text-white font-semibold text-xs cursor-pointer"
                  >
                    <StepBack className="w-3.5 h-3.5" />
                    <span>Step Back</span>
                  </button>
                  <button
                    id="btn-auto-tracker-start"
                    type="button"
                    disabled={!hasRealMedia}
                    onClick={() => void handleSemiAutoStep(1)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[3px] bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-40 text-white font-semibold text-xs cursor-pointer"
                  >
                    <StepForward className="w-3.5 h-3.5" />
                    <span>Step Next &amp; Confirm</span>
                  </button>
                </>
              ) : (
                <button
                  id="btn-auto-tracker-start"
                  type="button"
                  disabled={!hasRealMedia}
                  onClick={() => void executeTrackRun()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[3px] bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-40 text-white font-semibold text-xs transition-colors cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>
                    {config.trackDirection === 'backward'
                      ? 'Track Backward'
                      : config.trackDirection === 'bidirectional'
                        ? 'Track Bidirectional'
                        : 'Track Forward'}
                  </span>
                </button>
              )
            ) : (
              <button
                id="btn-auto-tracker-stop"
                type="button"
                onClick={handleStopTracking}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[3px] bg-red-600 hover:bg-red-700 text-white font-semibold text-xs transition-colors cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Stop / Cancel</span>
              </button>
            )}
          </div>

          {activePerfTelemetry && activePerfTelemetry.avgTotalMsPerFrame > 0 && (
            <div
              id="auto-tracker-perf-telemetry"
              className="hidden md:flex items-center gap-1.5 font-mono text-[10px] text-slate-600 tabular-nums bg-white border border-slate-300 rounded-[2px] px-2 py-1"
              title="Measured per-frame timing (decode vs CV kernel), throughput, forward-backward error, and Peak-to-Sidelobe Ratio"
            >
              <span className="font-bold text-slate-800">
                {activePerfTelemetry.avgTotalMsPerFrame.toFixed(1)} ms/f
              </span>
              <span className="text-slate-400">·</span>
              <span>
                Dec {activePerfTelemetry.avgDecodeMsPerFrame.toFixed(1)} / CV{' '}
                {activePerfTelemetry.avgCvMsPerFrame.toFixed(1)} ms
              </span>
              <span className="text-slate-400">·</span>
              <span className="text-sky-700 font-semibold">
                {activePerfTelemetry.throughputFps.toFixed(0)} fps
              </span>
              <span className="text-slate-400">·</span>
              <span>FB {activePerfTelemetry.meanFbErrorPx.toFixed(2)} px</span>
              <span className="text-slate-400">·</span>
              <span>PSR {activePerfTelemetry.meanPsr.toFixed(1)}</span>
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                handleStopTracking();
                onClose();
              }}
              className="px-3 py-1.5 rounded-[3px] border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-semibold text-xs cursor-pointer"
            >
              Cancel
            </button>
            <button
              id="btn-auto-tracker-apply"
              type="button"
              disabled={isRunning || !report || report.points.length === 0}
              onClick={handleCommit}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[3px] bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-semibold text-xs transition-colors cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>
                Apply {report && report.points.length > 0 ? `${report.points.length} ` : ''}Tracked Points
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
