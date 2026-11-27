import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Award,
  Check,
  CheckCircle2,
  Copy,
  Fingerprint,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Thermometer,
} from 'lucide-react';
import {
  AmbientRangeEnvironment,
  AuditTrailEntry,
  MetrologicalTraceabilityRecord,
  ProvenanceHashRecord,
} from '../types';
import {
  METROLOGY_PROFILE_REGISTRY,
  MetrologyProfilePresetId,
  MetrologyStandardsProfile,
  ScaleBarMaterial,
  cloneMetrologyProfile,
  resolveMetrologyStandardsProfile,
} from '../config/metrologyStandardsProfile';
import {
  computeAmbientPhysics,
  evaluateCertificateExpiry,
} from '../utils/metrologicalTraceability';
import { formatShortDigest } from '../utils/provenanceHash';
import { verifyAuditTrailIntegrity } from '../utils/auditTrail';

export interface TraceabilityEnvironmentPanelProps {
  metrologyProfile: MetrologyStandardsProfile;
  onProfileChange?: (profile: MetrologyStandardsProfile) => void;
  traceability: MetrologicalTraceabilityRecord;
  onTraceabilityChange?: (next: MetrologicalTraceabilityRecord) => void;
  ambientEnvironment: AmbientRangeEnvironment;
  onAmbientEnvironmentChange?: (next: AmbientRangeEnvironment) => void;
  provenanceHashes?: ProvenanceHashRecord;
  hashProgress?: { cam1?: number | null; cam2?: number | null };
  auditTrail?: AuditTrailEntry[];
  /** Live stored nominal calibration length L_0 (m), shown read-only to confirm non-mutating correction */
  nominalCalibrationLengthM?: number;
  /** Compact mode for embedding inside the Calibration Stick modal */
  compact?: boolean;
}

const MATERIAL_OPTIONS: Array<{ value: ScaleBarMaterial; label: string }> = [
  { value: 'invar', label: 'Invar-36 (1.2 ppm/deg C)' },
  { value: 'carbon-fiber', label: 'Carbon Fiber CFRP (0.5 ppm/deg C)' },
  { value: 'steel', label: 'Stainless Steel (11.5 ppm/deg C)' },
  { value: 'aluminum', label: 'Aluminum 6061 (23.1 ppm/deg C)' },
];

export const TraceabilityEnvironmentPanel: React.FC<TraceabilityEnvironmentPanelProps> = ({
  metrologyProfile,
  onProfileChange,
  traceability,
  onTraceabilityChange,
  ambientEnvironment,
  onAmbientEnvironmentChange,
  provenanceHashes,
  hashProgress,
  auditTrail = [],
  nominalCalibrationLengthM,
  compact = false,
}) => {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showCustomGates, setShowCustomGates] = useState<boolean>(
    metrologyProfile.profileId === 'CUSTOM'
  );

  const effectiveTraceabilityForPhysics = useMemo<MetrologicalTraceabilityRecord>(
    () => ({
      ...traceability,
      nominalLengthM:
        nominalCalibrationLengthM !== undefined &&
        Number.isFinite(nominalCalibrationLengthM) &&
        nominalCalibrationLengthM > 0
          ? nominalCalibrationLengthM
          : traceability.nominalLengthM,
    }),
    [traceability, nominalCalibrationLengthM]
  );

  const ambientPhysics = useMemo(
    () =>
      computeAmbientPhysics({
        ambient: ambientEnvironment,
        traceability: effectiveTraceabilityForPhysics,
        profile: metrologyProfile,
      }),
    [ambientEnvironment, effectiveTraceabilityForPhysics, metrologyProfile]
  );

  const expiry = useMemo(() => evaluateCertificateExpiry(traceability), [traceability]);
  const auditVerification = useMemo(
    () => verifyAuditTrailIntegrity(auditTrail),
    [auditTrail]
  );

  const updateTraceability = (patch: Partial<MetrologicalTraceabilityRecord>) => {
    if (!onTraceabilityChange) return;
    onTraceabilityChange({ ...traceability, ...patch });
  };

  const updateAmbient = (patch: Partial<AmbientRangeEnvironment>) => {
    if (!onAmbientEnvironmentChange) return;
    onAmbientEnvironmentChange({ ...ambientEnvironment, ...patch });
  };

  const handleProfileIdChange = (nextId: MetrologyProfilePresetId) => {
    if (!onProfileChange) return;
    if (nextId === 'CUSTOM') {
      setShowCustomGates(true);
      onProfileChange({
        ...cloneMetrologyProfile(metrologyProfile),
        profileId: 'CUSTOM',
        displayName: 'Custom Tuned Range Profile',
      });
    } else {
      setShowCustomGates(false);
      onProfileChange(resolveMetrologyStandardsProfile(nextId));
    }
  };

  const handleCopyDigest = (key: string, value: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey(null), 1600);
      })
      .catch(() => {});
  };

  const parseFinite = (raw: string, fallback: number): number => {
    const parsed = parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  return (
    <div className="space-y-4 text-xs text-slate-900">
      {/* 1. METROLOGY STANDARDS PROFILE */}
      {!compact && (
        <section className="border border-slate-300 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2">
            <div className="flex items-center gap-2">
              <Sliders className="h-3.5 w-3.5 text-slate-700" />
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
                Metrology Standards Profile
              </h3>
            </div>
            <span className="font-mono text-[11px] tabular-nums text-slate-600">
              {metrologyProfile.profileId} · v{metrologyProfile.version}
            </span>
          </div>
          <div className="space-y-3 p-3.5">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
              <div className="md:col-span-5">
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                  Active Profile
                </label>
                <select
                  value={metrologyProfile.profileId}
                  disabled={!onProfileChange}
                  onChange={(e) =>
                    handleProfileIdChange(e.target.value as MetrologyProfilePresetId)
                  }
                  className="h-8 w-full border border-slate-300 bg-white px-2 text-xs font-medium text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
                >
                  {Object.values(METROLOGY_PROFILE_REGISTRY).map((prof) => (
                    <option key={prof.profileId} value={prof.profileId}>
                      {prof.profileId} — {prof.displayName}
                    </option>
                  ))}
                  <option value="CUSTOM">CUSTOM — Tuned Range Profile</option>
                </select>
              </div>
              <div className="md:col-span-7">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                  Active Threshold Summary
                </div>
                <div className="grid grid-cols-3 gap-2 border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] tabular-nums text-slate-700">
                  <div>
                    <span className="text-slate-500">3D Gr-A: </span>
                    &lt;{metrologyProfile.gates3D.gradeANrmsePct}% /{' '}
                    {metrologyProfile.gates3D.gradeAReprojPx}px
                  </div>
                  <div>
                    <span className="text-slate-500">DLT Cond: </span>
                    &le;{metrologyProfile.gates3D.maxConditionNumber.toExponential(0)}
                  </div>
                  <div>
                    <span className="text-slate-500">Expiry Cap: </span>
                    Grade {metrologyProfile.expiryCapGrade}
                  </div>
                </div>
              </div>
            </div>

            {metrologyProfile.profileId === 'CUSTOM' && showCustomGates && onProfileChange && (
              <div className="grid grid-cols-2 gap-3 border-t border-slate-200 pt-3 md:grid-cols-4">
                <div>
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                    3D Grade A NRMSE Max (%)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0.05"
                    value={metrologyProfile.gates3D.gradeANrmsePct}
                    onChange={(e) =>
                      onProfileChange({
                        ...metrologyProfile,
                        gates3D: {
                          ...metrologyProfile.gates3D,
                          gradeANrmsePct: Math.max(
                            0.05,
                            parseFinite(
                              e.target.value,
                              metrologyProfile.gates3D.gradeANrmsePct
                            )
                          ),
                        },
                      })
                    }
                    className="h-7 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                    3D Grade A Reproj Max (px)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0.1"
                    value={metrologyProfile.gates3D.gradeAReprojPx}
                    onChange={(e) =>
                      onProfileChange({
                        ...metrologyProfile,
                        gates3D: {
                          ...metrologyProfile.gates3D,
                          gradeAReprojPx: Math.max(
                            0.1,
                            parseFinite(
                              e.target.value,
                              metrologyProfile.gates3D.gradeAReprojPx
                            )
                          ),
                        },
                      })
                    }
                    className="h-7 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                    DLT Reproj Reject (px)
                  </label>
                  <input
                    type="number"
                    step="1"
                    min="1"
                    value={metrologyProfile.gates3D.maxReprojRejectionPx}
                    onChange={(e) =>
                      onProfileChange({
                        ...metrologyProfile,
                        gates3D: {
                          ...metrologyProfile.gates3D,
                          maxReprojRejectionPx: Math.max(
                            1,
                            parseFinite(
                              e.target.value,
                              metrologyProfile.gates3D.maxReprojRejectionPx
                            )
                          ),
                        },
                      })
                    }
                    className="h-7 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                    Cert Expiry Grade Cap
                  </label>
                  <select
                    value={metrologyProfile.expiryCapGrade}
                    onChange={(e) =>
                      onProfileChange({
                        ...metrologyProfile,
                        expiryCapGrade: e.target.value as 'B' | 'C',
                      })
                    }
                    className="h-7 w-full border border-slate-300 bg-white px-2 font-mono text-xs"
                  >
                    <option value="B">Grade B</option>
                    <option value="C">Grade C</option>
                  </select>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 2. CSIR-NPL / NABL ARTIFACT TRACEABILITY */}
      <section className="border border-slate-300 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2">
          <div className="flex items-center gap-2">
            <Award className="h-3.5 w-3.5 text-slate-700" />
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
              CSIR-NPL / NABL Artifact Traceability
            </h3>
          </div>
          {expiry.certificateExpired ? (
            <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-red-700">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>
                EXPIRED ({expiry.daysPastExpiry}d overdue · Grade capped at{' '}
                {metrologyProfile.expiryCapGrade})
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-emerald-700">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>VALID (due {traceability.calibrationDueDateIso})</span>
            </div>
          )}
        </div>

        <div className="space-y-3 p-3.5">
          {expiry.certificateExpired && (
            <div
              role="alert"
              className="flex items-start gap-2 border border-red-300 bg-red-50 px-3 py-2 text-[11px] text-red-900"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-700" />
              <span>
                <strong>EXPIRED CALIBRATION CERTIFICATE:</strong> Test date (
                <span className="font-mono">{traceability.testDateIso}</span>) exceeds due date (
                <span className="font-mono">{traceability.calibrationDueDateIso}</span>) by{' '}
                <strong className="font-mono tabular-nums">{expiry.daysPastExpiry}</strong> day(s).
                Certification verdict is capped at Grade {metrologyProfile.expiryCapGrade} per
                NABL-141 / IS/ISO/IEC 17025:2017 traceability rules.
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Artifact Name
              </label>
              <input
                type="text"
                value={traceability.artifactName}
                disabled={!onTraceabilityChange}
                onChange={(e) => updateTraceability({ artifactName: e.target.value })}
                className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Serial Number
              </label>
              <input
                type="text"
                value={traceability.artifactSerialNumber}
                disabled={!onTraceabilityChange}
                onChange={(e) => updateTraceability({ artifactSerialNumber: e.target.value })}
                className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                CSIR-NPL / NABL Cert No.
              </label>
              <input
                type="text"
                value={traceability.certificateNumber}
                disabled={!onTraceabilityChange}
                onChange={(e) => updateTraceability({ certificateNumber: e.target.value })}
                className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Issuing Calibration Lab
              </label>
              <input
                type="text"
                value={traceability.issuingLaboratory}
                disabled={!onTraceabilityChange}
                onChange={(e) => updateTraceability({ issuingLaboratory: e.target.value })}
                className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Scale-Bar Material
              </label>
              <select
                value={traceability.scaleBarMaterial}
                disabled={!onTraceabilityChange}
                onChange={(e) =>
                  updateTraceability({ scaleBarMaterial: e.target.value as ScaleBarMaterial })
                }
                className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              >
                {MATERIAL_OPTIONS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Nominal L0 @ 20 deg C (m)
              </label>
              <input
                type="number"
                step="0.001"
                min="0.001"
                value={traceability.nominalLengthM}
                disabled={!onTraceabilityChange}
                onChange={(e) =>
                  updateTraceability({
                    nominalLengthM: Math.max(
                      0.001,
                      parseFinite(e.target.value, traceability.nominalLengthM)
                    ),
                  })
                }
                className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Cal Date (ISO)
              </label>
              <input
                type="date"
                value={traceability.calibrationDateIso}
                disabled={!onTraceabilityChange}
                onChange={(e) => updateTraceability({ calibrationDateIso: e.target.value })}
                className="h-8 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Cal Due Date (ISO)
              </label>
              <input
                type="date"
                value={traceability.calibrationDueDateIso}
                disabled={!onTraceabilityChange}
                onChange={(e) => updateTraceability({ calibrationDueDateIso: e.target.value })}
                className="h-8 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Test Date (ISO)
              </label>
              <input
                type="date"
                value={traceability.testDateIso}
                disabled={!onTraceabilityChange}
                onChange={(e) => updateTraceability({ testDateIso: e.target.value })}
                className="h-8 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                  U_cert (mm)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={traceability.expandedUncertaintyMm}
                  disabled={!onTraceabilityChange}
                  onChange={(e) =>
                    updateTraceability({
                      expandedUncertaintyMm: Math.max(
                        0,
                        parseFinite(
                          e.target.value,
                          traceability.expandedUncertaintyMm
                        )
                      ),
                    })
                  }
                  className="h-8 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                  k_cert
                </label>
                <input
                  type="number"
                  step="0.05"
                  min="1"
                  value={traceability.coverageFactorK}
                  disabled={!onTraceabilityChange}
                  onChange={(e) =>
                    updateTraceability({
                      coverageFactorK: Math.max(
                        1,
                        parseFinite(e.target.value, traceability.coverageFactorK)
                      ),
                    })
                  }
                  className="h-8 w-full border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. AMBIENT RANGE PHYSICS & NON-MUTATING THERMAL SCALE CORRECTION */}
      <section className="border border-slate-300 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2">
          <div className="flex items-center gap-2">
            <Thermometer className="h-3.5 w-3.5 text-slate-700" />
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
              Ambient Range Environment &amp; Cramer (1993) Physics
            </h3>
          </div>
          <span className="font-mono text-[11px] text-slate-500">
            Non-mutating L0 thermal compensation
          </span>
        </div>

        <div className="space-y-3 p-3.5">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Ambient Temp T (deg C)
              </label>
              <input
                type="number"
                step="0.5"
                min="-50"
                max="70"
                value={ambientEnvironment.ambientTempC}
                disabled={!onAmbientEnvironmentChange}
                onChange={(e) =>
                  updateAmbient({
                    ambientTempC: parseFinite(e.target.value, ambientEnvironment.ambientTempC),
                  })
                }
                className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Pressure P (hPa)
              </label>
              <input
                type="number"
                step="0.5"
                min="300"
                max="1200"
                value={ambientEnvironment.ambientPressureHpa}
                disabled={!onAmbientEnvironmentChange}
                onChange={(e) =>
                  updateAmbient({
                    ambientPressureHpa: parseFinite(e.target.value, ambientEnvironment.ambientPressureHpa),
                  })
                }
                className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Rel. Humidity RH (%)
              </label>
              <input
                type="number"
                step="1"
                min="0"
                max="100"
                value={ambientEnvironment.relativeHumidityPct}
                disabled={!onAmbientEnvironmentChange}
                onChange={(e) =>
                  updateAmbient({
                    relativeHumidityPct: Math.min(
                      100,
                      Math.max(0, parseFinite(e.target.value, ambientEnvironment.relativeHumidityPct))
                    ),
                  })
                }
                className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                Temp Unc. dT (+/- deg C)
              </label>
              <input
                type="number"
                step="0.25"
                min="0"
                max="20"
                value={ambientEnvironment.tempUncertaintyHalfWidthC}
                disabled={!onAmbientEnvironmentChange}
                onChange={(e) =>
                  updateAmbient({
                    tempUncertaintyHalfWidthC: Math.max(
                      0,
                      parseFinite(e.target.value, ambientEnvironment.tempUncertaintyHalfWidthC)
                    ),
                  })
                }
                className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 divide-y divide-slate-200 border border-slate-200 bg-slate-50 md:grid-cols-4 md:divide-x md:divide-y-0">
            <div className="px-3 py-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Local Speed of Sound a
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-slate-900">
                {ambientPhysics.soundSpeedMps.toFixed(2)}{' '}
                <span className="text-[11px] font-normal text-slate-600">m/s</span>
              </div>
            </div>
            <div className="px-3 py-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Effective Length L_eff
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-slate-900">
                {ambientPhysics.effectiveLengthM.toFixed(6)}{' '}
                <span className="text-[11px] font-normal text-slate-600">m</span>
              </div>
            </div>
            <div className="px-3 py-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Thermal Correction
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-slate-900">
                {ambientPhysics.thermalCorrectionPpm >= 0 ? '+' : ''}
                {ambientPhysics.thermalCorrectionPpm.toFixed(1)}{' '}
                <span className="text-[11px] font-normal text-slate-600">
                  ppm ({ambientPhysics.thermalCorrectionMm >= 0 ? '+' : ''}
                  {ambientPhysics.thermalCorrectionMm.toFixed(3)} mm)
                </span>
              </div>
            </div>
            <div className="px-3 py-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Residual Unc. u_dT (Rect.)
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-slate-900">
                {ambientPhysics.residualThermalStdUncertaintyMmPerM.toFixed(4)}{' '}
                <span className="text-[11px] font-normal text-slate-600">mm/m</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 4. CRYPTOGRAPHIC SHA-256 PROVENANCE & HASH-CHAINED IST AUDIT TRAIL */}
      {!compact && (
        <section className="border border-slate-300 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2">
            <div className="flex items-center gap-2">
              <Fingerprint className="h-3.5 w-3.5 text-slate-700" />
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
                SHA-256 Provenance Digests &amp; IST Audit Trail
              </h3>
            </div>
            {auditVerification.intact ? (
              <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-emerald-700">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Hash Chain: INTACT ({auditVerification.verifiedCount}{' '}
                  {auditVerification.verifiedCount === 1 ? 'entry' : 'entries'})
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-red-700">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Hash Chain: BROKEN at #{auditVerification.brokenAtSeq ?? '?'}
                </span>
              </div>
            )}
          </div>

          <div className="space-y-3 p-3.5">
            {/* SHA-256 Digest Rows */}
            <div className="divide-y divide-slate-200 border border-slate-200">
              {[
                {
                  key: 'cam1',
                  label: `Camera 1 Video${
                    provenanceHashes?.cam1VideoFilename
                      ? ` (${provenanceHashes.cam1VideoFilename})`
                      : ''
                  }`,
                  digest: provenanceHashes?.cam1VideoSha256,
                  progress: hashProgress?.cam1,
                },
                {
                  key: 'cam2',
                  label: `Camera 2 Video${
                    provenanceHashes?.cam2VideoFilename
                      ? ` (${provenanceHashes.cam2VideoFilename})`
                      : ''
                  }`,
                  digest: provenanceHashes?.cam2VideoSha256,
                  progress: hashProgress?.cam2,
                },
                {
                  key: 'project',
                  label: 'Canonical Project State SHA-256',
                  digest: provenanceHashes?.projectCanonicalSha256,
                  progress: null,
                },
                {
                  key: 'csv',
                  label: 'Last Certified CSV Export SHA-256',
                  digest: provenanceHashes?.lastExportCsvSha256,
                  progress: null,
                },
                {
                  key: 'pdf',
                  label: 'Last Certified PDF Export SHA-256',
                  digest: provenanceHashes?.lastExportPdfSha256,
                  progress: null,
                },
              ].map((item) => (
                <div
                  key={item.key}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[11px]"
                >
                  <span className="font-medium text-slate-700">{item.label}</span>
                  <div className="flex items-center gap-2 font-mono tabular-nums">
                    {typeof item.progress === 'number' && item.progress < 100 ? (
                      <span className="text-blue-700">
                        Hashing chunks... {Math.round(item.progress)}%
                      </span>
                    ) : item.digest ? (
                      <>
                        <span className="text-slate-900" title={item.digest}>
                          {formatShortDigest(item.digest)}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopyDigest(item.key, item.digest!)}
                          title="Copy full 64-char SHA-256 hex digest"
                          className="inline-flex items-center gap-1 border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100"
                        >
                          {copiedKey === item.key ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-700" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              Copy
                            </>
                          )}
                        </button>
                      </>
                    ) : (
                      <span className="text-slate-400">Not computed yet</span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Read-Only Hash-Chained Audit Trail Table */}
            <div className="max-h-52 overflow-auto border border-slate-200">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead className="sticky top-0 bg-slate-100 text-[10px] uppercase tracking-wider text-slate-600">
                  <tr className="border-b border-slate-200">
                    <th className="px-2 py-1.5 font-mono">#</th>
                    <th className="px-2 py-1.5">IST Timestamp (UTC+05:30)</th>
                    <th className="px-2 py-1.5">Analyst</th>
                    <th className="px-2 py-1.5">Category</th>
                    <th className="px-2 py-1.5">Action Summary</th>
                    <th className="px-2 py-1.5">Entry SHA</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 bg-white">
                  {auditTrail.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-4 text-center text-slate-500">
                        No audit entries recorded yet. Calibrations, sync anchors, filter changes,
                        solvers, and exports append automatically.
                      </td>
                    </tr>
                  ) : (
                    auditTrail.map((entry) => (
                      <tr key={`${entry.seq}-${entry.entryHashSha256}`} className="hover:bg-slate-50">
                        <td className="px-2 py-1.5 font-mono tabular-nums text-slate-500">
                          {entry.seq}
                        </td>
                        <td className="whitespace-nowrap px-2 py-1.5 font-mono tabular-nums text-slate-800">
                          {entry.istTimestamp}
                        </td>
                        <td className="whitespace-nowrap px-2 py-1.5 text-slate-700">
                          {entry.analystId}
                        </td>
                        <td className="whitespace-nowrap px-2 py-1.5 font-mono text-[10px] font-semibold text-slate-800">
                          {entry.category}
                        </td>
                        <td className="px-2 py-1.5 text-slate-800">{entry.summary}</td>
                        <td
                          className="whitespace-nowrap px-2 py-1.5 font-mono tabular-nums text-slate-600"
                          title={entry.entryHashSha256}
                        >
                          {formatShortDigest(entry.entryHashSha256)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}
    </div>
  );
};
