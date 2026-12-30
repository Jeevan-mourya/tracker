import React, { useEffect, useRef, useState } from 'react';
import { Clock, Info, RefreshCw, X } from 'lucide-react';
import type { ClipSettings } from '../types';
import {
  formatContainerFpsSourceBadge,
  formatFpsDisplay,
  resolveEffectiveCaptureFps,
  resolveEffectiveContainerFps,
} from '../utils/videoFramerateProbe';

export interface TimingProofPopoverProps {
  clip: ClipSettings;
  onUpdateClip: (updates: Partial<ClipSettings>) => void;
  onClose: () => void;
  onReprobe?: () => void;
  anchorPlacement?: 'top-right' | 'bottom-right';
  cameraLabel?: string;
}

export const TimingProofPopover: React.FC<TimingProofPopoverProps> = ({
  clip,
  onUpdateClip,
  onClose,
  onReprobe,
  anchorPlacement = 'top-right',
  cameraLabel,
}) => {
  const popoverRef = useRef<HTMLDivElement>(null);
  const containerFps = resolveEffectiveContainerFps(clip);
  const captureFps = resolveEffectiveCaptureFps(clip);
  const autoContainer = clip.containerFpsAuto !== false;
  const isManualCapture = clip.captureFpsManual === true || Math.abs(captureFps - containerFps) > 0.05;
  const meta = clip.containerFpsMeta;

  const [manualContainerDraft, setManualContainerDraft] = useState<string>(
    formatFpsDisplay(containerFps)
  );
  const [captureDraft, setCaptureDraft] = useState<string>(formatFpsDisplay(captureFps));

  useEffect(() => {
    setManualContainerDraft(formatFpsDisplay(containerFps));
  }, [containerFps]);

  useEffect(() => {
    setCaptureDraft(formatFpsDisplay(captureFps));
  }, [captureFps]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const applyManualContainerFps = (rawVal: string) => {
    const parsed = parseFloat(rawVal);
    if (!Number.isFinite(parsed) || parsed <= 0.1 || parsed > 100000) return;
    const step = Math.max(1, clip.stepSize || 1);
    const keepCaptureManual = clip.captureFpsManual === true;
    const nextCapture = keepCaptureManual ? captureFps : parsed;
    onUpdateClip({
      containerFps: parsed,
      playbackFps: parsed,
      containerFpsAuto: false,
      containerFpsSource: 'manual',
      containerFpsConfidence: 'exact',
      captureFps: nextCapture,
      fps: nextCapture,
      frameDt: step / nextCapture,
      dt: step / nextCapture,
    });
  };

  const toggleAutoContainer = (nextAuto: boolean) => {
    if (nextAuto) {
      const detectedFps =
        meta?.exactFps && Number.isFinite(meta.exactFps) && meta.exactFps > 0.1
          ? meta.exactFps
          : containerFps;
      const step = Math.max(1, clip.stepSize || 1);
      const keepCaptureManual = clip.captureFpsManual === true;
      const nextCapture = keepCaptureManual ? captureFps : detectedFps;
      onUpdateClip({
        containerFpsAuto: true,
        containerFps: detectedFps,
        playbackFps: detectedFps,
        captureFps: nextCapture,
        fps: nextCapture,
        frameDt: step / nextCapture,
        dt: step / nextCapture,
      });
      onReprobe?.();
    } else {
      onUpdateClip({
        containerFpsAuto: false,
        containerFpsSource: 'manual',
      });
    }
  };

  const applyCaptureFps = (rawVal: string) => {
    const parsed = parseFloat(rawVal);
    if (!Number.isFinite(parsed) || parsed <= 0.1 || parsed > 2_000_000) return;
    const step = Math.max(1, clip.stepSize || 1);
    onUpdateClip({
      captureFps: parsed,
      captureFpsManual: Math.abs(parsed - containerFps) > 0.05,
      fps: parsed,
      frameDt: step / parsed,
      dt: step / parsed,
    });
  };

  const resetCaptureToContainer = () => {
    const step = Math.max(1, clip.stepSize || 1);
    onUpdateClip({
      captureFps: containerFps,
      captureFpsManual: false,
      fps: containerFps,
      frameDt: step / containerFps,
      dt: step / containerFps,
    });
  };

  const positionClass =
    anchorPlacement === 'top-right'
      ? 'bottom-full mb-2 right-0'
      : 'top-full mt-1.5 right-0';

  const sourceBadge = formatContainerFpsSourceBadge(clip.containerFpsSource, clip.containerFpsAuto);
  const frameCountVal = meta?.frameCount ?? (clip.totalFrames > 0 ? clip.totalFrames : null);
  const durationVal =
    meta?.durationSec ??
    (frameCountVal !== null && containerFps > 0 ? frameCountVal / containerFps : null);

  return (
    <div
      ref={popoverRef}
      id="timing-proof-inspector-popover"
      onClick={(e) => e.stopPropagation()}
      className={`absolute ${positionClass} z-50 w-[332px] rounded-[4px] border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl p-3 text-[11px] font-sans`}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-slate-700/80">
        <div className="flex items-center gap-1.5 min-w-0">
          <Clock className="w-3.5 h-3.5 text-sky-400 shrink-0" />
          <span className="font-bold text-slate-100 truncate">
            Timing Proof Inspector{cameraLabel ? ` (${cameraLabel})` : ''}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {onReprobe && (
            <button
              type="button"
              onClick={onReprobe}
              className="p-1 rounded hover:bg-slate-800 text-slate-300 hover:text-sky-300 transition-colors cursor-pointer"
              title="Re-probe container headers"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
            aria-label="Close Timing Proof Inspector"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Container Provenance Readout */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-[3px] p-2 mb-2.5 space-y-1 font-mono text-[10px]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-400">Method:</span>
          <span className="text-emerald-300 font-semibold truncate">
            {meta?.detectionMethod ?? sourceBadge}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-400">Exact Container FPS:</span>
          <span className="text-white font-bold">
            {formatFpsDisplay(meta?.exactFps ?? containerFps)} fps
            {Math.abs((meta?.exactFps ?? containerFps) - Math.round(meta?.exactFps ?? containerFps)) > 0.001
              ? ` (${(meta?.exactFps ?? containerFps).toFixed(5)})`
              : ''}
          </span>
        </div>
        {meta?.timescale !== undefined && meta?.sampleDelta !== undefined && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400">mdhd / stts:</span>
            <span className="text-sky-300">
              {meta.timescale.toLocaleString()} / {meta.sampleDelta.toLocaleString()} ticks
            </span>
          </div>
        )}
        {meta?.moovOffset !== undefined && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400">moov offset:</span>
            <span className="text-slate-200">{meta.moovOffset.toLocaleString()} B</span>
          </div>
        )}
        {meta?.dwRate !== undefined && meta?.dwScale !== undefined && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400">AVI strh:</span>
            <span className="text-sky-300">
              {meta.dwRate} / {meta.dwScale}
            </span>
          </div>
        )}
        {meta?.defaultDurationNs !== undefined && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400">EBML DefaultDuration:</span>
            <span className="text-sky-300">{(meta.defaultDurationNs / 1e6).toFixed(3)} ms</span>
          </div>
        )}
        {meta?.rvfcSampleCount !== undefined && meta?.rvfcMedianDeltaMs !== undefined && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400">RVFC Median Δt:</span>
            <span className="text-amber-300">
              {meta.rvfcMedianDeltaMs.toFixed(2)} ms ({meta.rvfcSampleCount} deltas)
            </span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-400">Frames / Duration:</span>
          <span className="text-slate-200">
            {frameCountVal !== null ? `${frameCountVal.toLocaleString()} f` : '—'} ·{' '}
            {durationVal !== null ? `${durationVal.toFixed(3)} s` : '—'}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-400">Cadence:</span>
          <span className={clip.isVfr ? 'text-amber-300 font-bold' : 'text-emerald-300'}>
            {clip.isVfr ? 'VFR (Variable Frame Rate)' : 'CFR (Constant Frame Rate)'}
          </span>
        </div>
        {meta?.failureReason && clip.containerFpsSource === 'default' && (
          <div className="mt-1 pt-1 border-t border-amber-800/60 text-amber-300 text-[9.5px] leading-snug">
            Fallback reason: {meta.failureReason}
          </div>
        )}
      </div>

      {/* Container FPS Auto Toggle + Manual Override */}
      <div className="space-y-2 pb-2.5 mb-2.5 border-b border-slate-700/80">
        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={autoContainer}
              onChange={(e) => toggleAutoContainer(e.target.checked)}
              className="accent-sky-500 cursor-pointer"
            />
            <span>Auto Container FPS</span>
          </label>
          <span className="font-mono text-[9.5px] text-slate-400">{sourceBadge}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-slate-400 shrink-0 w-[108px]">Container Override:</span>
          <input
            type="number"
            step="0.001"
            min="1"
            max="10000"
            value={manualContainerDraft}
            onChange={(e) => setManualContainerDraft(e.target.value)}
            onBlur={() => {
              if (!autoContainer || Math.abs(parseFloat(manualContainerDraft) - containerFps) > 0.001) {
                applyManualContainerFps(manualContainerDraft);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') applyManualContainerFps(manualContainerDraft);
            }}
            disabled={autoContainer}
            className="flex-1 min-w-0 bg-slate-900 border border-slate-700 rounded-[3px] px-2 py-1 text-[11px] font-mono text-white disabled:opacity-50 focus:outline-none focus:border-sky-500"
          />
          <span className="text-[10px] font-mono text-slate-400">fps</span>
        </div>
      </div>

      {/* Capture FPS (Physics Δt) — Strictly Manual */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-sky-300">
            Capture FPS (Physics Δt)
          </span>
          {isManualCapture && (
            <button
              type="button"
              onClick={resetCaptureToContainer}
              className="text-[9.5px] font-mono text-sky-400 hover:text-sky-300 underline cursor-pointer"
            >
              Match Container
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-slate-400 shrink-0 w-[108px]">
            Δt = {captureFps > 0 ? `${(1000 / captureFps).toFixed(3)} ms` : '—'}
          </span>
          <input
            type="number"
            step="any"
            min="1"
            max="2000000"
            value={captureDraft}
            onChange={(e) => setCaptureDraft(e.target.value)}
            onBlur={() => applyCaptureFps(captureDraft)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') applyCaptureFps(captureDraft);
            }}
            className="flex-1 min-w-0 bg-slate-900 border border-sky-700/70 rounded-[3px] px-2 py-1 text-[11px] font-mono text-sky-200 focus:outline-none focus:border-sky-400"
          />
          <span className="text-[10px] font-mono text-slate-400">fps</span>
        </div>
        <p className="flex items-start gap-1 text-[9.5px] text-slate-400 leading-snug pt-0.5">
          <Info className="w-3 h-3 text-slate-500 shrink-0 mt-0.5" />
          <span>
            Container FPS steps video frames accurately; Capture FPS is strictly manual for high-speed camera physics Δt.
          </span>
        </p>
      </div>
    </div>
  );
};
