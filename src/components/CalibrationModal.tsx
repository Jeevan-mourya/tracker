import React, { useMemo, useState } from 'react';
import {
  AmbientRangeEnvironment,
  Calibration,
  MetrologicalTraceabilityRecord,
} from '../types';
import {
  NABL141_DEFAULT_PROFILE,
  MetrologyStandardsProfile,
} from '../config/metrologyStandardsProfile';
import {
  DEFAULT_AMBIENT_ENVIRONMENT,
  computeAmbientPhysics,
  createDefaultTraceabilityRecord,
} from '../utils/metrologicalTraceability';
import { ChevronDown, ChevronRight, Ruler, X } from 'lucide-react';
import { TraceabilityEnvironmentPanel } from './TraceabilityEnvironmentPanel';

interface CalibrationModalProps {
  isOpen: boolean;
  onClose: () => void;
  calibration: Calibration;
  onSave: (cal: Partial<Calibration>) => void;
  metrologyProfile?: MetrologyStandardsProfile;
  traceability?: MetrologicalTraceabilityRecord;
  onTraceabilityChange?: (next: MetrologicalTraceabilityRecord) => void;
  ambientEnvironment?: AmbientRangeEnvironment;
  onAmbientEnvironmentChange?: (next: AmbientRangeEnvironment) => void;
}

export const CalibrationModal: React.FC<CalibrationModalProps> = ({
  isOpen,
  onClose,
  calibration,
  onSave,
  metrologyProfile = NABL141_DEFAULT_PROFILE,
  traceability,
  onTraceabilityChange,
  ambientEnvironment,
  onAmbientEnvironmentChange,
}) => {
  const [length, setLength] = useState(calibration.realLength.toString());
  const [unit, setUnit] = useState(calibration.unit);
  const [showTraceability, setShowTraceability] = useState(false);

  const effectiveTraceability = useMemo(
    () =>
      traceability ?? {
        ...createDefaultTraceabilityRecord(),
        nominalLengthM: calibration.realLength || 1.0,
      },
    [traceability, calibration.realLength]
  );
  const effectiveAmbient = ambientEnvironment ?? DEFAULT_AMBIENT_ENVIRONMENT;

  const nominalVal = parseFloat(length) || 1;
  const nominalMeters =
    unit === 'cm'
      ? nominalVal / 100
      : unit === 'mm'
      ? nominalVal / 1000
      : unit === 'ft'
      ? nominalVal * 0.3048
      : nominalVal;

  const ambientPhysics = useMemo(
    () =>
      computeAmbientPhysics({
        ambient: effectiveAmbient,
        traceability: effectiveTraceability,
        profile: metrologyProfile,
        nominalLengthMOverride: nominalMeters,
      }),
    [effectiveAmbient, effectiveTraceability, nominalMeters, metrologyProfile]
  );

  if (!isOpen) return null;

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const val = parseFloat(length);
    if (!isNaN(val) && val > 0) {
      // Strictly store nominal L_0 calibrated at 20.0 deg C — NEVER mutate L_0 by thermal factor
      onSave({ realLength: val, unit });
      onClose();
    }
  };

  const dx = calibration.pointB.x - calibration.pointA.x;
  const dy = calibration.pointB.y - calibration.pointA.y;
  const pixelDist = Math.hypot(dx, dy);
  const effectivePxPerM =
    ambientPhysics.effectiveLengthM > 0 ? pixelDist / ambientPhysics.effectiveLengthM : 0;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div
        className={`bg-[#d4d0c8] border-2 border-[#808080] rounded-[3px] w-full p-4 text-black max-h-[90vh] overflow-y-auto ${
          showTraceability ? 'max-w-2xl' : 'max-w-sm'
        }`}
      >
        <div className="flex items-center justify-between pb-2 border-b border-[#808080]">
          <div className="flex items-center gap-2">
            <Ruler className="w-5 h-5 text-black" />
            <h3 className="font-bold text-sm text-black">Calibration Stick</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-[2px] text-black hover:bg-[#c0bcb4] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="mt-4 space-y-4 text-xs">
          <div>
            <label className="block text-black mb-1 font-semibold">
              Known Nominal Distance L0 (@ 20.0 deg C):
            </label>
            <div className="flex gap-2">
              <input
                id="cal-length-input"
                type="number"
                step="any"
                min="0.0001"
                value={length}
                onChange={(e) => setLength(e.target.value)}
                className="flex-1 bg-white border border-[#808080] rounded-[2px] px-3 py-1.5 text-xs text-black font-mono outline-none"
                required
              />
              <select
                id="cal-unit-select"
                value={unit}
                onChange={(e) => setUnit(e.target.value as Calibration['unit'])}
                className="bg-white border border-[#808080] rounded-[2px] px-3 py-1.5 text-xs text-black font-mono cursor-pointer"
              >
                <option value="m">m (meters)</option>
                <option value="cm">cm (centimeters)</option>
                <option value="mm">mm (millimeters)</option>
                <option value="ft">ft (feet)</option>
              </select>
            </div>
          </div>

          <div className="bg-[#efefef] border border-[#808080] rounded-[2px] p-2.5 space-y-1 font-mono text-[11px] tabular-nums text-black">
            <div className="flex justify-between">
              <span>Pixel Span:</span>
              <span className="text-black font-bold">{pixelDist.toFixed(1)} px</span>
            </div>
            <div className="flex justify-between">
              <span>Nominal Calibration Factor:</span>
              <span className="text-black font-bold">
                {(pixelDist / nominalVal).toFixed(2)} px/{unit}
              </span>
            </div>
            <div className="flex justify-between border-t border-[#c0c0c0] pt-1">
              <span>Thermal L_eff (@ {effectiveAmbient.ambientTempC.toFixed(1)} deg C):</span>
              <span className="text-black font-bold">
                {ambientPhysics.effectiveLengthM.toFixed(6)} m (
                {ambientPhysics.thermalCorrectionPpm >= 0 ? '+' : ''}
                {ambientPhysics.thermalCorrectionPpm.toFixed(1)} ppm)
              </span>
            </div>
            <div className="flex justify-between">
              <span>Active Scale Factor (Thermal):</span>
              <span className="text-black font-bold">{effectivePxPerM.toFixed(2)} px/m</span>
            </div>
          </div>

          {(onTraceabilityChange || onAmbientEnvironmentChange) && (
            <div className="border border-[#808080] bg-white">
              <button
                type="button"
                onClick={() => setShowTraceability((prev) => !prev)}
                className="flex w-full items-center justify-between bg-[#efefef] px-2.5 py-1.5 text-[11px] font-semibold text-black hover:bg-[#e2e2e2]"
              >
                <span className="flex items-center gap-1.5">
                  {showTraceability ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  CSIR-NPL Traceability &amp; Ambient Thermal Settings
                </span>
                <span className="font-mono text-[10px] text-slate-600">
                  a = {ambientPhysics.soundSpeedMps.toFixed(2)} m/s
                </span>
              </button>
              {showTraceability && (
                <div className="p-2.5">
                  <TraceabilityEnvironmentPanel
                    metrologyProfile={metrologyProfile}
                    traceability={effectiveTraceability}
                    onTraceabilityChange={onTraceabilityChange}
                    ambientEnvironment={effectiveAmbient}
                    onAmbientEnvironmentChange={onAmbientEnvironmentChange}
                    nominalCalibrationLengthM={nominalMeters}
                    compact
                  />
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-[2px] bg-[#efefef] hover:bg-[#dcdcdc] text-black border border-[#808080] transition-colors font-medium"
            >
              Cancel
            </button>
            <button
              id="cal-save-btn"
              type="submit"
              className="px-4 py-1.5 rounded-[2px] bg-[#1e3a5f] hover:bg-[#152843] text-white font-semibold transition-colors border border-[#0f1d30]"
            >
              Apply Scale
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

