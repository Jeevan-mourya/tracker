import React, { useEffect, useMemo, useRef, useState } from 'react';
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
} from 'lucide-react';
import { ClipSettings, Track } from '../types';
import { UnifiedFrameSource } from '../video/unifiedFrameSource';
import {
  AutoTrackedPoint,
  AutoTrackerConfig,
  AutoTrackerProgress,
  AutoTrackerSequenceReport,
  DEFAULT_AUTO_TRACKER_CONFIG,
  autoTrackSequenceOnVideoUrl,
  autoTrackSequenceWithReportOnFrameSource,
} from '../math/autoTracker';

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
}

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

    // Legacy paired steps fallback
    const legacy = track.steps.filter((s) =>
      camera === 'cam1'
        ? (s.cam1?.px ?? s.cam1Px ?? s.px) !== undefined
        : (s.cam2?.px ?? s.cam2Px) !== undefined
    );
    if (legacy.length > 0) {
      const getFrame = (s: Track['steps'][number]) =>
        camera === 'cam1' ? s.sourceCam1Frame ?? s.frame : s.sourceCam2Frame ?? s.cam2Frame ?? s.frame;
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
}) => {
  const [selectedTrackId, setSelectedTrackId] = useState<string>(activeTrackId);
  const [selectedCamera, setSelectedCamera] = useState<'cam1' | 'cam2'>('cam1');
  const [seedFrame, setSeedFrame] = useState<number>(currentFrame);
  const [endFrame, setEndFrame] = useState<number>(clipCam1.endFrame);
  const [stepSize, setStepSize] = useState<number>(Math.max(1, clipCam1.stepSize || 1));
  const [seedU, setSeedU] = useState<string>('0');
  const [seedV, setSeedV] = useState<string>('0');
  const [seedFoundInTrack, setSeedFoundInTrack] = useState<boolean>(false);
  const [replaceExistingInRange, setReplaceExistingInRange] = useState<boolean>(true);

  const [config, setConfig] = useState<AutoTrackerConfig>({ ...DEFAULT_AUTO_TRACKER_CONFIG });
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [progress, setProgress] = useState<AutoTrackerProgress | null>(null);
  const [report, setReport] = useState<AutoTrackerSequenceReport | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);

  const activeClip = selectedCamera === 'cam2' && analysisMode === '3D' ? clipCam2 : clipCam1;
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

  const syncSeedFromTrack = (trackId: string, cam: 'cam1' | 'cam2') => {
    const trk = tracks.find((t) => t.id === trackId) || tracks[0];
    const camClip = cam === 'cam2' && analysisMode === '3D' ? clipCam2 : clipCam1;
    const camCurrFrame = cam === 'cam2' && analysisMode === '3D' ? currentFrameCam2 : currentFrame;
    const seed = findBestSeedForTrack(trk, cam, analysisMode, camCurrFrame);
    setSeedFrame(Math.max(camClip.startFrame, Math.min(camClip.endFrame, seed.frame)));
    setEndFrame(camClip.endFrame);
    setStepSize(Math.max(1, camClip.stepSize || 1));
    setSeedU(seed.found ? seed.u.toFixed(2) : '');
    setSeedV(seed.found ? seed.v.toFixed(2) : '');
    setSeedFoundInTrack(seed.found);
    setReport(null);
    setProgress(null);
    setRunError(null);
  };

  useEffect(() => {
    if (!isOpen) {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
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
    };
  }, []);

  if (!isOpen) return null;

  const hasRealMedia = Boolean(activeFrameSource || (!isSynthetic && activeVideoUrl));
  const nativeResolutionLabel = activeFrameSource
    ? `${
        activeFrameSource.metadata
          ? `${activeFrameSource.metadata.width} × ${activeFrameSource.metadata.height} px`
          : 'Native Resolution'
      } (${
        typeof activeFrameSource.getRawLumaFrame === 'function'
          ? 'Raw Full-Bit-Depth Luma'
          : 'Zero-Copy Native FrameSource'
      })`
    : !isSynthetic && activeVideoUrl
    ? 'Native Full-Resolution HTML5 <video> Offscreen Decoder'
    : 'No real video loaded (synthetic canvas cannot be ZNCC template-tracked)';

  const handleStartTracking = async () => {
    const parsedU = Number(seedU);
    const parsedV = Number(seedV);
    if (!Number.isFinite(parsedU) || !Number.isFinite(parsedV)) {
      setRunError('Provide valid numeric seed coordinates (u₀, v₀) in native video pixels.');
      return;
    }
    if (!hasRealMedia) {
      setRunError(
        'Load a real video file (.MP4, .AVI, .MOV, .CINE, .MRAW, or image sequence) before running ZNCC auto-tracking.'
      );
      return;
    }

    const clampedStart = Math.max(0, Math.min(activeClip.totalFrames - 1, Math.floor(seedFrame)));
    const clampedEnd = Math.max(
      clampedStart,
      Math.min(activeClip.totalFrames - 1, Math.floor(endFrame))
    );
    const safeStep = Math.max(1, Math.floor(stepSize));

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsRunning(true);
    setRunError(null);
    setReport(null);
    setProgress({
      currentFrame: clampedStart,
      startFrame: clampedStart,
      endFrame: clampedEnd,
      processedFrames: 0,
      totalExpectedFrames: Math.floor((clampedEnd - clampedStart) / safeStep) + 1,
      matchedCount: 0,
      lastZnccScore: 0,
      lastU: parsedU,
      lastV: parsedV,
    });

    try {
      const result = activeFrameSource
        ? await autoTrackSequenceWithReportOnFrameSource(
            activeFrameSource,
            clampedStart,
            clampedEnd,
            safeStep,
            parsedU,
            parsedV,
            config,
            {
              signal: controller.signal,
              yieldEveryFrames: 1,
              onProgress: (p) => setProgress(p),
            }
          )
        : await autoTrackSequenceOnVideoUrl(
            activeVideoUrl,
            activeClip.playbackFps || activeClip.fps || 30,
            clampedStart,
            clampedEnd,
            safeStep,
            parsedU,
            parsedV,
            config,
            {
              signal: controller.signal,
              yieldEveryFrames: 1,
              frameTimestampsSec: activeClip.frameTimestampsSec,
              onProgress: (p) => setProgress(p),
            }
          );

      setReport(result);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Auto-tracking failed unexpectedly.');
    } finally {
      abortControllerRef.current = null;
      setIsRunning(false);
    }
  };

  const handleStopTracking = () => {
    abortControllerRef.current?.abort();
  };

  const handleCommit = () => {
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

  const meanZncc =
    report && report.points.length > 0
      ? report.points.reduce((acc, p) => acc + p.znccScore, 0) / report.points.length
      : 0;
  const minZncc =
    report && report.points.length > 0
      ? Math.min(...report.points.map((p) => p.znccScore))
      : 0;

  const stopReasonSummary: Record<AutoTrackerSequenceReport['stoppedReason'], string> = {
    completed: 'Completed full frame range',
    aborted: 'Stopped by user (partial points preserved)',
    low_correlation: `Stopped early: ZNCC fell below ${config.minCorrelationScore.toFixed(2)}`,
    flat_template: 'Rejected: zero-variance / flat seed template (no trackable contrast)',
    frame_decode_failed: 'Stopped: frame decode failed or end of stream reached',
    no_media: 'No decodable video stream available',
  };

  return (
    <div
      id="auto-tracker-modal"
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
    >
      <div className="bg-white border border-slate-300 rounded-[4px] shadow-2xl w-full max-w-2xl overflow-hidden text-slate-900 flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="bg-[#181B20] text-[#F8FAFC] px-4 py-2.5 flex items-center justify-between border-b border-[#2A2E37]">
          <div className="flex items-center gap-2">
            <Crosshair className="w-4 h-4 text-[#60A5FA]" />
            <div>
              <h2 className="text-xs font-bold tracking-wide uppercase">
                ZNCC Sub-Pixel Template Auto-Tracker
              </h2>
              <p className="text-[10px] text-slate-400 font-mono">
                Full-Resolution Native Pixel Correlation · Strictly Concave ±0.5 px Parabolic Peak Fit
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              handleStopTracking();
              onClose();
            }}
            className="p-1 rounded hover:bg-[#2A2E37] text-slate-300 hover:text-white transition-colors"
            aria-label="Close Auto-Tracker"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto space-y-4 text-xs">
          {/* Media Source Banner */}
          <div
            className={`px-3 py-2 rounded border flex items-start gap-2 ${
              hasRealMedia
                ? 'bg-slate-50 border-slate-300 text-slate-800'
                : 'bg-amber-50 border-amber-300 text-amber-900'
            }`}
          >
            <Video
              className={`w-4 h-4 mt-0.5 shrink-0 ${
                hasRealMedia ? 'text-blue-600' : 'text-amber-600'
              }`}
            />
            <div className="min-w-0">
              <div className="font-semibold text-[11px]">
                {analysisMode === '3D'
                  ? `Active Source (${selectedCamera === 'cam1' ? 'Camera 1' : 'Camera 2'})`
                  : 'Active Media Source'}
              </div>
              <div className="font-mono text-[10.5px] text-slate-600 break-words">
                {nativeResolutionLabel}
              </div>
            </div>
          </div>

          {/* Target Track + Camera Selection */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Target Point Mass Track
              </label>
              <select
                value={selectedTrackId}
                disabled={isRunning}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedTrackId(id);
                  syncSeedFromTrack(id, selectedCamera);
                }}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white text-xs font-medium"
              >
                {tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.steps.length} pts)
                  </option>
                ))}
              </select>
            </div>

            {analysisMode === '3D' ? (
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Stereo Camera Stream
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  {(['cam1', 'cam2'] as const).map((cam) => (
                    <button
                      key={cam}
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setSelectedCamera(cam);
                        syncSeedFromTrack(selectedTrackId, cam);
                      }}
                      className={`px-2.5 py-1.5 rounded border text-xs font-semibold transition-colors ${
                        selectedCamera === cam
                          ? 'bg-blue-600 text-white border-blue-700'
                          : 'bg-slate-50 text-slate-700 border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      {cam === 'cam1' ? 'Camera 1 (Primary)' : 'Camera 2 (Stereo)'}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex items-end">
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => syncSeedFromTrack(selectedTrackId, selectedCamera)}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700 font-semibold text-[11px] transition-colors"
                >
                  Re-Read Seed from Track (F:{preferredCamFrame})
                </button>
              </div>
            )}
          </div>

          {/* Seed Position & Frame Range */}
          <div className="border border-slate-200 rounded p-3 bg-slate-50/70 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700">
                Seed Template Anchor &amp; Frame Range
              </span>
              {seedFoundInTrack ? (
                <span className="text-[10px] font-mono text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">
                  Seeded from marked point
                </span>
              ) : (
                <span className="text-[10px] font-mono text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
                  Mark 1 seed point on canvas or enter pixel coords
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Seed Frame
                </label>
                <input
                  type="number"
                  disabled={isRunning}
                  min={0}
                  max={Math.max(0, activeClip.totalFrames - 1)}
                  value={seedFrame}
                  onChange={(e) => setSeedFrame(Math.max(0, parseInt(e.target.value, 10) || 0))}
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  End Frame
                </label>
                <input
                  type="number"
                  disabled={isRunning}
                  min={seedFrame}
                  max={Math.max(seedFrame, activeClip.totalFrames - 1)}
                  value={endFrame}
                  onChange={(e) => setEndFrame(Math.max(seedFrame, parseInt(e.target.value, 10) || seedFrame))}
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Frame Step
                </label>
                <input
                  type="number"
                  disabled={isRunning}
                  min={1}
                  max={50}
                  value={stepSize}
                  onChange={(e) => setStepSize(Math.max(1, parseInt(e.target.value, 10) || 1))}
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Seed u₀ (px)
                </label>
                <input
                  type="number"
                  step="0.1"
                  disabled={isRunning}
                  value={seedU}
                  onChange={(e) => setSeedU(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Seed v₀ (px)
                </label>
                <input
                  type="number"
                  step="0.1"
                  disabled={isRunning}
                  value={seedV}
                  onChange={(e) => setSeedV(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>
            </div>
          </div>

          {/* ZNCC Correlation Parameters */}
          <div className="border border-slate-200 rounded p-3 space-y-2.5">
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-700">
              <Sliders className="w-3.5 h-3.5 text-blue-600" />
              <span>ZNCC Photometric Matcher Parameters</span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Template Radius (px)
                </label>
                <input
                  type="number"
                  disabled={isRunning}
                  min={3}
                  max={32}
                  value={config.templateRadius}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      templateRadius: Math.max(3, Math.min(32, parseInt(e.target.value, 10) || 7)),
                    }))
                  }
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
                <span className="text-[9.5px] text-slate-500 font-mono">
                  {2 * config.templateRadius + 1}×{2 * config.templateRadius + 1} px patch
                </span>
              </div>

              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Search Radius (px)
                </label>
                <input
                  type="number"
                  disabled={isRunning}
                  min={4}
                  max={120}
                  value={config.searchRadius}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      searchRadius: Math.max(4, Math.min(120, parseInt(e.target.value, 10) || 24)),
                    }))
                  }
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>

              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Min ZNCC Gate
                </label>
                <input
                  type="number"
                  step="0.05"
                  disabled={isRunning}
                  min={0.1}
                  max={0.99}
                  value={config.minCorrelationScore}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      minCorrelationScore: Math.max(
                        0.1,
                        Math.min(0.99, parseFloat(e.target.value) || 0.65)
                      ),
                    }))
                  }
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>

              <div>
                <label className="block text-[10px] font-mono text-slate-600 mb-0.5">
                  Evolution α
                </label>
                <input
                  type="number"
                  step="0.02"
                  disabled={isRunning}
                  min={0}
                  max={0.3}
                  value={config.templateEvolutionRate}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      templateEvolutionRate: Math.max(
                        0,
                        Math.min(0.3, parseFloat(e.target.value) || 0)
                      ),
                    }))
                  }
                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-xs"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={isRunning}
                  checked={config.useVelocityPrediction}
                  onChange={(e) =>
                    setConfig((c) => ({ ...c, useVelocityPrediction: e.target.checked }))
                  }
                />
                <span>Use Prior-Frame Velocity Search Prediction</span>
              </label>

              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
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

          {/* Live Progress & Run Diagnostics */}
          {(isRunning || progress || report || runError) && (
            <div className="border border-slate-300 rounded p-3 bg-slate-900 text-slate-100 space-y-2 font-mono text-[11px]">
              {runError && (
                <div className="flex items-start gap-2 text-amber-300">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{runError}</span>
                </div>
              )}

              {progress && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-semibold text-white">
                      <Activity className="w-3.5 h-3.5 text-sky-400" />
                      {isRunning
                        ? `Tracking Frame ${progress.currentFrame} / ${progress.endFrame}...`
                        : `Processed ${progress.processedFrames} frame(s)`}
                    </span>
                    <span className="text-sky-300 font-bold">{pct}%</span>
                  </div>
                  <div className="w-full h-1.5 bg-slate-700 rounded overflow-hidden">
                    <div
                      className="h-full bg-blue-500 transition-all duration-100"
                      style={{ width: `${Math.max(2, pct)}%` }}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-[10.5px] text-slate-300 pt-0.5">
                    <div>
                      Matched: <span className="text-white font-bold">{progress.matchedCount}</span>
                    </div>
                    <div>
                      Last ZNCC:{' '}
                      <span
                        className={
                          progress.lastZnccScore >= config.minCorrelationScore
                            ? 'text-emerald-400 font-bold'
                            : 'text-amber-300 font-bold'
                        }
                      >
                        {progress.lastZnccScore.toFixed(4)}
                      </span>
                    </div>
                    <div>
                      Pos:{' '}
                      <span className="text-white">
                        ({progress.lastU.toFixed(2)}, {progress.lastV.toFixed(2)})
                      </span>
                    </div>
                  </div>
                </>
              )}

              {report && (
                <div className="pt-2 border-t border-slate-700 space-y-1">
                  <div className="flex items-center gap-1.5">
                    {report.stoppedReason === 'completed' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    )}
                    <span className="text-white font-semibold">
                      {stopReasonSummary[report.stoppedReason]}
                    </span>
                  </div>
                  {report.points.length > 0 && (
                    <div className="text-[10.5px] text-slate-300">
                      Points ready: <span className="text-emerald-300 font-bold">{report.points.length}</span>{' '}
                      · Mean ZNCC: <span className="text-white">{meanZncc.toFixed(4)}</span> · Min ZNCC:{' '}
                      <span className="text-white">{minZncc.toFixed(4)}</span> · Native:{' '}
                      <span className="text-white">
                        {report.nativeWidth}×{report.nativeHeight}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-4 py-2.5 bg-slate-100 border-t border-slate-300 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {!isRunning ? (
              <button
                id="btn-auto-tracker-start"
                type="button"
                disabled={!hasRealMedia}
                onClick={handleStartTracking}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white font-semibold text-xs transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Start Auto-Tracking</span>
              </button>
            ) : (
              <button
                id="btn-auto-tracker-stop"
                type="button"
                onClick={handleStopTracking}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-red-600 hover:bg-red-700 text-white font-semibold text-xs transition-colors"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Stop</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                handleStopTracking();
                onClose();
              }}
              className="px-3 py-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-semibold text-xs"
            >
              Cancel
            </button>
            <button
              id="btn-auto-tracker-apply"
              type="button"
              disabled={isRunning || !report || report.points.length === 0}
              onClick={handleCommit}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-semibold text-xs transition-colors"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>
                Apply {report && report.points.length > 0 ? `${report.points.length} ` : ''}Tracked
                Points
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
