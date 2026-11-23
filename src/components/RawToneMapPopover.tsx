import React, { useState } from 'react';
import { Sliders, RotateCcw, Sparkles, X } from 'lucide-react';
import type { DisplayToneMapConfig } from '../video/rawToneMapper';

export interface RawToneMapPopoverProps {
  label?: string;
  toneMap: DisplayToneMapConfig;
  onChange: (updates: Partial<DisplayToneMapConfig>) => void;
  onAutoContrast: () => void | Promise<void>;
  onResetLinear: () => void;
  compact?: boolean;
}

/**
 * MIL-STD 16-to-8-Bit Display Tone-Mapping Toolbar Control & Popover.
 * Adjusts Black Level, White Level, Auto-Contrast (1-99% locked), and Gamma for display
 * without altering raw linear sensor intensities used by the ZNCC sub-pixel auto-tracker.
 */
export const RawToneMapPopover: React.FC<RawToneMapPopoverProps> = ({
  label = 'Levels',
  toneMap,
  onChange,
  onAutoContrast,
  onResetLinear,
  compact = false,
}) => {
  const [open, setOpen] = useState(false);

  const maxVal = Math.max(255, toneMap.maxValue || 65535);
  const stepVal = maxVal > 4095 ? 16 : maxVal > 255 ? 4 : 1;

  return (
    <div className="relative inline-flex items-center">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 border rounded-[2px] font-mono text-[10px] font-semibold transition-colors cursor-pointer ${
          open
            ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
            : 'bg-[#181B20] hover:bg-[#232730] text-[#E2E8F0] border-[#334155]'
        } ${compact ? 'px-1.5 py-0.5' : 'px-2 py-0.5'}`}
        title={`16-to-8-bit Display Tone-Mapping (${toneMap.bitDepth}-bit raw sensor; ZNCC tracks raw unstretched luma)`}
      >
        <Sliders className="w-3 h-3" />
        <span>{label}</span>
        <span className="text-[9px] opacity-80 tabular-nums">{toneMap.bitDepth}b</span>
      </button>

      {open && (
        <div
          className="absolute top-full right-0 mt-1 z-50 w-72 bg-[#181B20] border border-[#334155] rounded-[2px] shadow-2xl p-2.5 text-[#E2E8F0] space-y-2.5 select-none"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-[#334155] pb-1.5">
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-white font-mono">
                {toneMap.bitDepth}-BIT DISPLAY TONE-MAP
              </div>
              <div className="text-[9px] text-[#94A3B8] font-mono">
                ZNCC reads raw linear luma (display-only LUT)
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="p-0.5 text-[#94A3B8] hover:text-white cursor-pointer"
              aria-label="Close tone-mapping controls"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Black Level */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px] font-mono">
              <span className="text-[#CBD5E1]">Black Level (DN)</span>
              <span className="tabular-nums text-white font-semibold">{toneMap.blackLevel}</span>
            </div>
            <input
              type="range"
              min={0}
              max={Math.max(1, toneMap.whiteLevel - 1)}
              step={stepVal}
              value={toneMap.blackLevel}
              onChange={(e) =>
                onChange({
                  blackLevel: Math.min(toneMap.whiteLevel - 1, Number(e.target.value)),
                  autoStretched: false,
                })
              }
              className="w-full accent-[#2563EB] h-1.5 bg-[#334155] cursor-pointer"
            />
          </div>

          {/* White Level */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px] font-mono">
              <span className="text-[#CBD5E1]">White Level (DN)</span>
              <span className="tabular-nums text-white font-semibold">{toneMap.whiteLevel}</span>
            </div>
            <input
              type="range"
              min={Math.min(maxVal, toneMap.blackLevel + 1)}
              max={maxVal}
              step={stepVal}
              value={toneMap.whiteLevel}
              onChange={(e) =>
                onChange({
                  whiteLevel: Math.max(toneMap.blackLevel + 1, Number(e.target.value)),
                  autoStretched: false,
                })
              }
              className="w-full accent-[#2563EB] h-1.5 bg-[#334155] cursor-pointer"
            />
          </div>

          {/* Gamma */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px] font-mono">
              <span className="text-[#CBD5E1]">Display Gamma</span>
              <span className="tabular-nums text-white font-semibold">
                {toneMap.gamma.toFixed(2)}
              </span>
            </div>
            <input
              type="range"
              min={0.2}
              max={4.0}
              step={0.05}
              value={toneMap.gamma}
              onChange={(e) =>
                onChange({
                  gamma: Number(e.target.value),
                })
              }
              className="w-full accent-[#2563EB] h-1.5 bg-[#334155] cursor-pointer"
            />
          </div>

          <div className="flex items-center gap-1.5 pt-1 border-t border-[#334155]">
            <button
              type="button"
              onClick={() => void onAutoContrast()}
              className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white border border-[#1D4ED8] rounded-[2px] font-mono text-[10px] font-semibold cursor-pointer"
              title="Compute and lock 1st-99th percentile levels from active frame"
            >
              <Sparkles className="w-3 h-3" />
              <span>Auto-Contrast</span>
            </button>
            <button
              type="button"
              onClick={onResetLinear}
              className="inline-flex items-center justify-center gap-1 px-2 py-1 bg-[#232730] hover:bg-[#2F3542] text-[#E2E8F0] border border-[#475569] rounded-[2px] font-mono text-[10px] font-semibold cursor-pointer"
              title="Reset to full linear [0 .. maxValue] range, gamma 1.00"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
