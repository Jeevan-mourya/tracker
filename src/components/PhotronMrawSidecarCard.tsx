import React, { useRef, useState } from 'react';
import { AlertTriangle, FileUp, Play, X } from 'lucide-react';
import type { PendingMrawDescriptor } from '../video/unifiedFrameSource';
import type { PhotronHeaderSpec } from '../video/photronMrawLoader';
import type { BayerPattern } from '../video/rawToneMapper';

export interface PhotronMrawSidecarCardProps {
  pending: PendingMrawDescriptor;
  cameraLabel?: string;
  onAttachSidecar: (cihFile: File) => void | Promise<void>;
  onApplyManualSpecs: (specs: PhotronHeaderSpec) => void | Promise<void>;
  onDismiss: () => void;
}

/**
 * Inline MIL-STD card rendered inside a camera viewport when a standalone Photron `.mraw`
 * file is loaded without its paired `.cih` / `.cihx` sidecar header.
 */
export const PhotronMrawSidecarCard: React.FC<PhotronMrawSidecarCardProps> = ({
  pending,
  cameraLabel,
  onAttachSidecar,
  onApplyManualSpecs,
  onDismiss,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [width, setWidth] = useState('1024');
  const [height, setHeight] = useState('1024');
  const [fps, setFps] = useState('1000');
  const [colorBit, setColorBit] = useState<'8' | '12' | '16'>('12');
  const [effectiveBitSide, setEffectiveBitSide] = useState<'Lower' | 'Higher'>('Lower');
  const [colorType, setColorType] = useState<'Mono' | 'Color'>('Mono');
  const [bayerPattern, setBayerPattern] = useState<BayerPattern>('RGGB');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSidecarFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    void onAttachSidecar(file);
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const w = parseInt(width, 10);
    const h = parseInt(height, 10);
    const r = parseFloat(fps);
    const cb = parseInt(colorBit, 10);

    if (!Number.isFinite(w) || w < 8 || !Number.isFinite(h) || h < 8) {
      setErrorMsg('Enter valid sensor width and height (>= 8 px).');
      return;
    }
    if (!Number.isFinite(r) || r <= 0) {
      setErrorMsg('Enter a valid positive frame rate (fps).');
      return;
    }

    const bytesPerFrame =
      cb === 8 ? w * h : cb === 12 ? Math.ceil((w * h * 12) / 8) : w * h * 2;
    const inferredFrames = Math.max(1, Math.floor(pending.fileSizeBytes / Math.max(1, bytesPerFrame)));

    setErrorMsg(null);
    void onApplyManualSpecs({
      width: w,
      height: h,
      fps: r,
      totalFrames: inferredFrames,
      colorBit: cb,
      effectiveBitDepth: cb,
      effectiveBitSide,
      colorType,
      bayerPattern: colorType === 'Color' ? bayerPattern : 'NONE',
      byteOrder: 'Little',
    });
  };

  const sizeMb = (pending.fileSizeBytes / (1024 * 1024)).toFixed(2);

  return (
    <div
      className="w-full max-w-lg bg-[#181B20] border border-[#F59E0B] rounded-[2px] shadow-2xl text-[#E2E8F0] p-4 space-y-3"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-2 border-b border-[#334155] pb-2">
        <div className="flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-[#F59E0B] shrink-0 mt-0.5" />
          <div>
            <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#F59E0B]">
              PHOTRON .MRAW HEADER REQUIRED {cameraLabel ? `• ${cameraLabel}` : ''}
            </div>
            <div className="font-mono text-[11px] text-white font-semibold mt-0.5 break-all">
              {pending.fileName} <span className="text-[#94A3B8] tabular-nums">({sizeMb} MB)</span>
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="p-0.5 text-[#94A3B8] hover:text-white cursor-pointer"
          aria-label="Dismiss Photron header card"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <p className="text-[11px] text-[#CBD5E1] leading-snug">
        Raw Photron <span className="font-mono text-white">.mraw</span> streams store pixels without an embedded header. Attach the matching <span className="font-mono text-white">.cih</span> / <span className="font-mono text-white">.cihx</span> sidecar or enter the sensor geometry below.
      </p>

      {/* Primary Option: Attach .CIH / .CIHX Sidecar */}
      <div className="flex items-center justify-between gap-2 bg-[#232730] border border-[#334155] rounded-[2px] p-2.5">
        <div className="text-[11px] text-[#CBD5E1]">
          <div className="font-semibold text-white">Attach .CIH / .CIHX Sidecar (Recommended)</div>
          <div className="text-[10px] text-[#94A3B8]">Auto-populates resolution, bit depth, Bayer CFA, FPS &amp; IRIG</div>
        </div>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white border border-[#1D4ED8] rounded-[2px] font-mono text-[11px] font-semibold cursor-pointer shrink-0"
        >
          <FileUp className="w-3.5 h-3.5" />
          <span>Select .CIH / .CIHX</span>
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".cih,.cihx,.xml,.txt"
          className="hidden"
          onChange={handleSidecarFileChange}
        />
      </div>

      {/* Secondary Option: Manual Sensor Geometry */}
      <form onSubmit={handleManualSubmit} className="space-y-2.5 pt-1 border-t border-[#334155]">
        <div className="font-mono text-[10px] uppercase tracking-wider text-[#94A3B8] font-bold">
          Or Enter Manual Photron Sensor Geometry
        </div>

        <div className="grid grid-cols-3 gap-2 text-[11px]">
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[#94A3B8] font-mono">Width (px)</span>
            <input
              type="number"
              min="8"
              value={width}
              onChange={(e) => setWidth(e.target.value)}
              className="w-full bg-[#0F1216] border border-[#475569] rounded-[2px] px-2 py-1 font-mono text-white tabular-nums outline-none focus:border-[#2563EB]"
            />
          </label>
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[#94A3B8] font-mono">Height (px)</span>
            <input
              type="number"
              min="8"
              value={height}
              onChange={(e) => setHeight(e.target.value)}
              className="w-full bg-[#0F1216] border border-[#475569] rounded-[2px] px-2 py-1 font-mono text-white tabular-nums outline-none focus:border-[#2563EB]"
            />
          </label>
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[#94A3B8] font-mono">Rate (fps)</span>
            <input
              type="number"
              min="1"
              step="any"
              value={fps}
              onChange={(e) => setFps(e.target.value)}
              className="w-full bg-[#0F1216] border border-[#475569] rounded-[2px] px-2 py-1 font-mono text-white tabular-nums outline-none focus:border-[#2563EB]"
            />
          </label>
        </div>

        <div className="grid grid-cols-3 gap-2 text-[11px]">
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[#94A3B8] font-mono">Color Bit</span>
            <select
              value={colorBit}
              onChange={(e) => setColorBit(e.target.value as '8' | '12' | '16')}
              className="w-full bg-[#0F1216] border border-[#475569] rounded-[2px] px-2 py-1 font-mono text-white outline-none focus:border-[#2563EB]"
            >
              <option value="8">8-bit</option>
              <option value="12">12-bit Packed</option>
              <option value="16">16-bit</option>
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[#94A3B8] font-mono">EffectiveBit Side</span>
            <select
              value={effectiveBitSide}
              onChange={(e) => setEffectiveBitSide(e.target.value as 'Lower' | 'Higher')}
              className="w-full bg-[#0F1216] border border-[#475569] rounded-[2px] px-2 py-1 font-mono text-white outline-none focus:border-[#2563EB]"
            >
              <option value="Lower">Lower</option>
              <option value="Higher">Higher</option>
            </select>
          </label>
          <label className="space-y-0.5">
            <span className="block text-[10px] text-[#94A3B8] font-mono">Color Type</span>
            <select
              value={colorType}
              onChange={(e) => setColorType(e.target.value as 'Mono' | 'Color')}
              className="w-full bg-[#0F1216] border border-[#475569] rounded-[2px] px-2 py-1 font-mono text-white outline-none focus:border-[#2563EB]"
            >
              <option value="Mono">Mono</option>
              <option value="Color">Color (Bayer)</option>
            </select>
          </label>
        </div>

        {colorType === 'Color' && (
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-[10px] text-[#94A3B8] font-mono">Bayer CFA Pattern:</span>
            <select
              value={bayerPattern}
              onChange={(e) => setBayerPattern(e.target.value as BayerPattern)}
              className="bg-[#0F1216] border border-[#475569] rounded-[2px] px-2 py-0.5 font-mono text-white outline-none focus:border-[#2563EB]"
            >
              <option value="RGGB">RGGB</option>
              <option value="BGGR">BGGR</option>
              <option value="GRBG">GRBG</option>
              <option value="GBRG">GBRG</option>
            </select>
          </div>
        )}

        {errorMsg && (
          <div className="text-[10px] font-mono text-[#F59E0B] bg-[#292012] border border-[#F59E0B]/40 rounded-[2px] px-2 py-1">
            {errorMsg}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onDismiss}
            className="px-3 py-1 bg-[#232730] hover:bg-[#2F3542] text-[#CBD5E1] border border-[#475569] rounded-[2px] font-mono text-[11px] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white border border-[#1D4ED8] rounded-[2px] font-mono text-[11px] font-semibold cursor-pointer"
          >
            <Play className="w-3 h-3" />
            <span>Apply &amp; Decode</span>
          </button>
        </div>
      </form>
    </div>
  );
};
