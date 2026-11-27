import React, { useState, useMemo } from 'react';
import {
  ShieldCheck,
  AlertTriangle,
  X,
  Copy,
  Check,
  Download,
  Crosshair,
  Activity,
  Sliders,
  Award,
  Layers,
  Info,
} from 'lucide-react';
import {
  AnalysisErrorReport,
  AmbientRangeEnvironment,
  AuditTrailEntry,
  MetrologicalTraceabilityRecord,
  MetrologyBudgetSource,
  ProvenanceHashRecord,
} from '../types';
import {
  NABL141_DEFAULT_PROFILE,
  MetrologyStandardsProfile,
} from '../config/metrologyStandardsProfile';
import {
  computeAmbientPhysics,
  evaluateCertificateExpiry,
  resolveSoundSpeedMps,
} from '../utils/metrologicalTraceability';
import { verifyAuditTrailIntegrity } from '../utils/auditTrail';
import {
  DECISION_RULE_17025_STATEMENT,
  SOFTWARE_CLASSIFICATION_STATEMENT,
  buildMetrologyAuditBudget,
  formatCompactAbsoluteError,
  formatMetrologyGradeDisplay,
  formatNuEff,
} from '../utils/metrologyErrorEngine';

export interface MetrologyAuditModalProps {
  isOpen: boolean;
  onClose: () => void;
  panel1Report: AnalysisErrorReport;
  panel2Report?: AnalysisErrorReport;
  initialPanel?: 'panel1' | 'panel2';
  onSelectFrame?: (frame: number) => void;
  trackName?: string;
  fps?: number;
  metrologyProfile?: MetrologyStandardsProfile;
  traceability?: MetrologicalTraceabilityRecord;
  ambientEnvironment?: AmbientRangeEnvironment;
  provenanceHashes?: ProvenanceHashRecord;
  auditTrail?: AuditTrailEntry[];
}

function formatGuardBandBadgeStyle(status?: string): string {
  if (status === 'CONFORMING') {
    return 'bg-[#DCFCE7] text-[#15803D] border-[#86EFAC]';
  }
  if (status === 'INDETERMINATE / GUARD-BAND RISK') {
    return 'bg-[#FEF3C7] text-[#B45309] border-[#FCD34D]';
  }
  return 'bg-[#FEE2E2] text-[#B91C1C] border-[#FCA5A5]';
}

function formatDivisorLabel(divisor?: number): string {
  if (divisor === undefined || !Number.isFinite(divisor) || divisor <= 0) return '1';
  if (Math.abs(divisor - Math.sqrt(3)) < 0.01) return 'sqrt(3)';
  if (Math.abs(divisor - Math.sqrt(6)) < 0.01) return 'sqrt(6)';
  if (Math.abs(divisor - 1) < 0.005) return '1';
  return Number(divisor.toFixed(2)).toString();
}

function formatBudgetStdUncertainty(row: MetrologyBudgetSource): string {
  if (row.standardUncertainty !== undefined && Number.isFinite(row.standardUncertainty)) {
    const unit = row.unit || 'm';
    if (unit === 'm') {
      return `${(row.standardUncertainty * 1000).toFixed(3)} mm`;
    }
    return `${row.standardUncertainty.toFixed(3)} ${unit}`;
  }
  return row.physicalResidualLabel;
}

export const MetrologyAuditModal: React.FC<MetrologyAuditModalProps> = ({
  isOpen,
  onClose,
  panel1Report,
  panel2Report,
  initialPanel = 'panel1',
  onSelectFrame,
  trackName = 'Active Track',
  fps = 60,
  metrologyProfile = NABL141_DEFAULT_PROFILE,
  traceability,
  ambientEnvironment,
  provenanceHashes,
  auditTrail,
}) => {
  const [selectedPanel, setSelectedPanel] = useState<'panel1' | 'panel2'>(initialPanel);
  const [copiedBudget, setCopiedBudget] = useState(false);

  React.useEffect(() => {
    if (isOpen) {
      setSelectedPanel(initialPanel);
    }
  }, [isOpen, initialPanel]);

  const activeReport = useMemo(() => {
    if (selectedPanel === 'panel2' && panel2Report) {
      return panel2Report;
    }
    return panel1Report;
  }, [selectedPanel, panel1Report, panel2Report]);

  const budgetRows: MetrologyBudgetSource[] = useMemo(() => {
    return buildMetrologyAuditBudget(activeReport);
  }, [activeReport]);

  const rotationalRows: MetrologyBudgetSource[] = useMemo(() => {
    return activeReport.rotationalReport?.budgetBreakdown ?? [];
  }, [activeReport]);

  if (!isOpen) return null;

  const isMicroDisp = Boolean(activeReport.isMicroDisplacementRegime);
  const k95 = activeReport.coverageFactorK ?? 2.0;
  const nuEffStr = formatNuEff(activeReport.effectiveDegreesOfFreedom ?? Infinity);
  const expandedDisplay =
    activeReport.expandedUncertaintyAbs !== undefined && Number.isFinite(activeReport.expandedUncertaintyAbs)
      ? formatCompactAbsoluteError(activeReport.expandedUncertaintyAbs, activeReport.unit)
      : formatCompactAbsoluteError(activeReport.absoluteRMSE * k95, activeReport.unit);

  const combinedDisplay = formatCompactAbsoluteError(activeReport.absoluteRMSE, activeReport.unit);

  const reprojText =
    activeReport.meanReprojectionErrorPx !== null &&
    activeReport.meanReprojectionErrorPx !== undefined &&
    Number.isFinite(activeReport.meanReprojectionErrorPx)
      ? `${activeReport.meanReprojectionErrorPx.toFixed(3)} px`
      : 'N/A (No DLT)';

  const gradeBadgeStyles =
    activeReport.metrologyGrade === 'A'
      ? 'bg-[#DCFCE7] text-[#15803D] border-[#86EFAC]'
      : activeReport.metrologyGrade === 'B'
      ? 'bg-[#FEF3C7] text-[#B45309] border-[#FCD34D]'
      : 'bg-[#FEE2E2] text-[#B91C1C] border-[#FCA5A5]';

  const modeLabel =
    activeReport.mode === '3d_stereo' || activeReport.mode === '3D'
      ? activeReport.isDltCalibrated === false
        ? '3D Stereo Photogrammetry (Orthogonal Dual-Stick — Uncalibrated DLT)'
        : '3D Stereo Photogrammetry (11-Param Normalized DLT)'
      : activeReport.mode === '6dof' || activeReport.mode === '6DOF'
      ? 'Monocular 6-DOF Rigid-Body & Store Separation (LM PnP / SE(3))'
      : '2D Single-Camera Planar Optical Kinematics';

  const cleanGradeDisplay = formatMetrologyGradeDisplay(
    activeReport.metrologyGrade,
    activeReport.metrologyGradeLabel
  );

  const guardBand = activeReport.guardBandEvaluations?.[0];
  const clearanceGuardBand = activeReport.guardBandEvaluations?.find(
    (g) => g.boundDirection === 'lower' || /clearance/i.test(g.label || g.id)
  );

  const buildAuditTSV = (separator: '\t' | ',' = '\t') => {
    const q = (val: string) => (separator === ',' ? `"${val.replace(/"/g, '""')}"` : val);
    const nrmseHeader = isMicroDisp
      ? 'N/A (Micro-Displacement Regime)'
      : `${(activeReport.spanNormalizedNrmsePct ?? activeReport.nrmsePct).toFixed(2)}%`;
    const accuracyHeader = isMicroDisp
      ? 'N/A (Micro-Displacement Regime)'
      : `${activeReport.overallAccuracyPct.toFixed(2)}%`;

    const localSoundSpeedMps = resolveSoundSpeedMps(ambientEnvironment);
    const provenanceLines: string[] = [
      `# Metrology Standards Profile: ${metrologyProfile.profileId} (${metrologyProfile.displayName}, v${metrologyProfile.version})`,
      `# Local Speed of Sound a(T, P, RH): ${localSoundSpeedMps.toFixed(2)} m/s`,
    ];
    if (ambientEnvironment) {
      const phys = computeAmbientPhysics({
        ambient: ambientEnvironment,
        traceability,
        profile: metrologyProfile,
      });
      provenanceLines.push(
        `# Ambient Range Conditions: T=${ambientEnvironment.ambientTempC.toFixed(2)} deg C, P=${ambientEnvironment.ambientPressureHpa.toFixed(2)} hPa, RH=${ambientEnvironment.relativeHumidityPct.toFixed(1)}% | Thermal Corr=${phys.thermalCorrectionPpm >= 0 ? '+' : ''}${phys.thermalCorrectionPpm.toFixed(1)} ppm`
      );
    }
    if (traceability) {
      const exp = evaluateCertificateExpiry(traceability);
      provenanceLines.push(
        `# CSIR-NPL / NABL Certificate: ${traceability.certificateNumber} (${traceability.issuingLaboratory}) | Due: ${traceability.calibrationDueDateIso} | Status: ${exp.certificateExpired ? `EXPIRED (${exp.daysPastExpiry}d overdue)` : 'VALID'}`
      );
    }
    if (provenanceHashes?.cam1VideoSha256) {
      provenanceLines.push(`# Video Cam 1 SHA-256: ${provenanceHashes.cam1VideoSha256}`);
    }
    if (provenanceHashes?.cam2VideoSha256) {
      provenanceLines.push(`# Video Cam 2 SHA-256: ${provenanceHashes.cam2VideoSha256}`);
    }
    if (provenanceHashes?.projectCanonicalSha256) {
      provenanceLines.push(`# Project State SHA-256: ${provenanceHashes.projectCanonicalSha256}`);
    }
    if (auditTrail) {
      const verify = verifyAuditTrailIntegrity(auditTrail);
      provenanceLines.push(
        `# Audit Trail Integrity (IST UTC+05:30): ${
          verify.intact
            ? `Hash Chain: INTACT (${verify.verifiedCount} entries)`
            : `Hash Chain: BROKEN at Seq #${verify.brokenAtSeq ?? '?'}`
        }`
      );
    }

    const lines: string[] = [
      `# NABL-141 ISSUE 04 / JCGM 100 (GUM) & IS/ISO/IEC 17025:2017 METROLOGICAL UNCERTAINTY AUDIT`,
      `# Software Classification: ${SOFTWARE_CLASSIFICATION_STATEMENT}`,
      `# Track: ${trackName} | Mode: ${modeLabel} | Rate: ${fps} Hz`,
      `# Channel: ${activeReport.channelLabel} (${activeReport.unit})`,
      ...provenanceLines,
      `# Metrology Verdict: ${cleanGradeDisplay}`,
      `# Expanded Uncertainty (U_95.45): ${expandedDisplay} (u_c = ${combinedDisplay}, k_95.45 = ${k95.toFixed(2)}, nu_eff = ${nuEffStr})`,
      `# Overall Spatial Accuracy: ${accuracyHeader}`,
      `# Span-Normalized RMS Error (NRMSE): ${nrmseHeader} (${formatCompactAbsoluteError(
        activeReport.absoluteRMSE,
        activeReport.unit
      )})`,
      `# Peak Instantaneous Error: ${activeReport.maxErrorPct.toFixed(2)}% @ Frame ${activeReport.worstFrameIndex}`,
      `# Mean Reprojection Residual: ${reprojText}`,
      `# Characteristic Reference Scale (S_ref): ${activeReport.characteristicScale.toFixed(4)} ${activeReport.unit}`,
      `# Filter Noise Bandwidth Factor (eta_filt): ${activeReport.filterAttenuationFactor.toFixed(3)}`,
      ...(activeReport.certificateExpired && activeReport.certificateExpiryNotice
        ? [`# CERTIFICATE EXPIRY WARNING: ${activeReport.certificateExpiryNotice}`]
        : []),
      ...(guardBand
        ? [
            `# Guard-Band Conformity (Cl. 7.8.6): ${guardBand.status} (${guardBand.summary})`,
          ]
        : []),
      `# ${DECISION_RULE_17025_STATEMENT}`,
      ``,
      [
        q('Uncertainty Component'),
        q('Type'),
        q('Distribution'),
        q('Divisor'),
        q('c_i'),
        q('u_i (1-Sigma)'),
        q('nu_i'),
        q('Variance Share (%)'),
        q('Physical Basis & Standard Reference'),
      ].join(separator),
    ];

    const pushBudget = (rows: MetrologyBudgetSource[]) => {
      for (const row of rows) {
        lines.push(
          [
            q(row.name),
            q(row.uncertaintyType || 'Type B'),
            q(row.distribution || 'Rectangular'),
            q(formatDivisorLabel(row.divisor)),
            (row.sensitivityCoeff ?? 1).toFixed(2),
            q(formatBudgetStdUncertainty(row)),
            q(formatNuEff(row.degreesOfFreedom ?? Infinity)),
            row.sharePct.toFixed(1),
            q(`${row.description} [${row.standardRef}]`),
          ].join(separator)
        );
      }
    };

    pushBudget(budgetRows);
    if (rotationalRows.length > 0) {
      lines.push('');
      lines.push(`# MONOCULAR 6-DOF ROTATIONAL UNCERTAINTY BUDGET (deg)`);
      pushBudget(rotationalRows);
    }

    return lines.join('\n');
  };

  const handleCopyBudget = () => {
    const tsv = buildAuditTSV('\t');
    navigator.clipboard.writeText(tsv).then(() => {
      setCopiedBudget(true);
      setTimeout(() => setCopiedBudget(false), 1800);
    });
  };

  const handleExportAuditCSV = () => {
    const csv = buildAuditTSV(',');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = trackName.replace(/[^a-zA-Z0-9_-]/g, '_');
    a.download = `${safeName}_NABL141_Metrology_Audit_Grade_${activeReport.metrologyGrade}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderBudgetTable = (title: string, rows: MetrologyBudgetSource[], showActions: boolean) => (
    <div className="bg-white border border-[#CBD5E1]">
      <div className="bg-[#F1F3F5] px-3 py-2 border-b border-[#CBD5E1] flex items-center justify-between gap-2">
        <div className="text-[11px] font-bold uppercase tracking-wider text-[#1F2937] font-mono">
          {title}
        </div>
        {showActions && (
          <div className="flex items-center space-x-1.5">
            <button
              id="audit-copy-tsv-btn"
              type="button"
              onClick={handleCopyBudget}
              className="px-2 py-1 bg-white hover:bg-[#F8FAFC] text-[#1F2937] border border-[#CBD5E1] text-[10px] font-mono font-semibold flex items-center space-x-1 transition-colors"
            >
              {copiedBudget ? (
                <>
                  <Check className="w-3 h-3 text-[#16A34A]" />
                  <span className="text-[#16A34A]">COPIED TSV</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3 text-[#475569]" />
                  <span>COPY BUDGET (TSV)</span>
                </>
              )}
            </button>
            <button
              id="audit-export-csv-btn"
              type="button"
              onClick={handleExportAuditCSV}
              className="px-2 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white border border-[#1E40AF] text-[10px] font-mono font-semibold flex items-center space-x-1 transition-colors"
            >
              <Download className="w-3 h-3" />
              <span>EXPORT AUDIT CSV</span>
            </button>
          </div>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-[11px] font-mono">
          <thead>
            <tr className="bg-[#F8FAFC] border-b border-[#CBD5E1] text-[#475569] uppercase text-[9.5px]">
              <th className="py-2 px-2.5 border-r border-[#E2E8F0]">Uncertainty Component</th>
              <th className="py-2 px-2 border-r border-[#E2E8F0]">Type / Dist (Div)</th>
              <th className="py-2 px-2 border-r border-[#E2E8F0] text-right">c_i</th>
              <th className="py-2 px-2 border-r border-[#E2E8F0] text-right">u_i (1&sigma;)</th>
              <th className="py-2 px-2 border-r border-[#E2E8F0] text-right">&nu;_i</th>
              <th className="py-2 px-2.5 border-r border-[#E2E8F0] w-32">Var Share (%)</th>
              <th className="py-2 px-2.5">Physical Basis &amp; Model</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0]">
            {rows.map((row) => (
              <tr key={row.id} className="hover:bg-[#F8FAFC]">
                <td className="py-2 px-2.5 border-r border-[#E2E8F0] font-semibold text-[#0F172A]">
                  <div>{row.name}</div>
                  <div className="text-[9px] font-normal text-[#64748B]">{row.category}</div>
                </td>
                <td className="py-2 px-2 border-r border-[#E2E8F0] text-[10px] text-[#334155]">
                  <span className="font-semibold text-[#0F172A]">{row.uncertaintyType || 'Type B'}</span>
                  <div className="text-[9.5px] text-[#475569]">
                    {row.distribution || 'Rectangular'} ({formatDivisorLabel(row.divisor)})
                  </div>
                </td>
                <td className="py-2 px-2 border-r border-[#E2E8F0] text-right text-[#334155]">
                  {(row.sensitivityCoeff ?? 1).toFixed(1)}
                </td>
                <td className="py-2 px-2 border-r border-[#E2E8F0] text-right font-bold text-[#111827] whitespace-nowrap">
                  {formatBudgetStdUncertainty(row)}
                </td>
                <td className="py-2 px-2 border-r border-[#E2E8F0] text-right text-[#334155]">
                  {formatNuEff(row.degreesOfFreedom ?? Infinity)}
                </td>
                <td className="py-2 px-2.5 border-r border-[#E2E8F0]">
                  <div className="flex items-center space-x-1.5">
                    <div className="flex-1 h-2 bg-[#E2E8F0] overflow-hidden">
                      <div
                        className="h-full bg-[#2563EB]"
                        style={{
                          width: `${Math.min(100, Math.max(row.sharePct > 0 ? 2 : 0, row.sharePct))}%`,
                        }}
                      />
                    </div>
                    <span className="text-[10px] w-10 text-right text-[#334155]">
                      {row.sharePct.toFixed(1)}%
                    </span>
                  </div>
                </td>
                <td className="py-2 px-2.5 text-[#475569] font-sans text-[10.5px]">
                  <div>{row.description}</div>
                  {row.standardRef && (
                    <div className="text-[9.5px] font-mono text-[#64748B] mt-0.5">{row.standardRef}</div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <div
      id="metrology-audit-modal-backdrop"
      className="fixed inset-0 z-[120] bg-black/50 flex items-center justify-center p-4 select-none"
      onClick={onClose}
    >
      <div
        id="metrology-audit-modal"
        className="bg-[#F8FAFC] border border-[#181B20] shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden text-[#111827]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Dark Carbon Header (#181B20) */}
        <div className="bg-[#181B20] text-[#F9FAFB] px-4 py-2.5 flex items-center justify-between border-b border-[#2D333B]">
          <div className="flex items-center space-x-2.5">
            <ShieldCheck className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <div>
              <div className="flex items-center space-x-2">
                <span className="text-[12px] font-bold tracking-wider uppercase font-mono">
                  METROLOGICAL UNCERTAINTY &amp; CONFORMITY AUDIT
                </span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[#2563EB] text-white font-semibold uppercase">
                  NABL-141 / JCGM 100
                </span>
              </div>
              <div className="text-[10px] text-[#9CA3AF] font-mono">
                Track: {trackName} &bull; Mode: {modeLabel} &bull; Sample Rate: {fps} Hz
              </div>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            {panel2Report && (
              <div className="flex items-center bg-[#262B33] border border-[#374151] p-0.5">
                <button
                  type="button"
                  onClick={() => setSelectedPanel('panel1')}
                  className={`px-2 py-0.5 text-[10px] font-mono font-semibold uppercase transition-colors ${
                    selectedPanel === 'panel1'
                      ? 'bg-[#2563EB] text-white'
                      : 'text-[#D1D5DB] hover:text-white'
                  }`}
                >
                  Panel 1: {panel1Report.channelLabel}
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedPanel('panel2')}
                  className={`px-2 py-0.5 text-[10px] font-mono font-semibold uppercase transition-colors ${
                    selectedPanel === 'panel2'
                      ? 'bg-[#2563EB] text-white'
                      : 'text-[#D1D5DB] hover:text-white'
                  }`}
                >
                  Panel 2: {panel2Report.channelLabel}
                </button>
              </div>
            )}
            <button
              id="metrology-audit-close-btn"
              type="button"
              onClick={onClose}
              className="p-1 text-[#9CA3AF] hover:text-white hover:bg-[#2D333B] transition-colors"
              title="Close Metrology Audit (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Audit Body */}
        <div className="p-4 overflow-y-auto space-y-3.5">
          {/* Executive KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <div className="bg-white border border-[#CBD5E1] p-2.5">
              <div className="text-[9px] font-bold uppercase tracking-wider text-[#64748B] flex items-center justify-between">
                <span>EXPANDED U_95.45</span>
                <Layers className="w-3 h-3 text-[#2563EB]" />
              </div>
              <div
                id="audit-expanded-u95"
                className="text-[16px] font-bold font-mono text-[#111827] mt-0.5"
              >
                {expandedDisplay}
              </div>
              <div className="text-[10px] font-mono text-[#475569]">
                k = {k95.toFixed(2)} (&nu;_eff = {nuEffStr})
              </div>
            </div>

            <div className="bg-white border border-[#CBD5E1] p-2.5">
              <div className="text-[9px] font-bold uppercase tracking-wider text-[#64748B] flex items-center justify-between">
                <span>SPATIAL ACCURACY</span>
                <Award className="w-3 h-3 text-[#2563EB]" />
              </div>
              <div
                id="audit-overall-accuracy"
                className="text-[16px] font-bold font-mono text-[#111827] mt-0.5"
              >
                {isMicroDisp ? 'N/A' : `${activeReport.overallAccuracyPct.toFixed(2)}%`}
              </div>
              <div className="text-[10px] font-mono text-[#475569] truncate">
                {isMicroDisp
                  ? 'Micro-Displacement Regime'
                  : `100% - NRMSE (${activeReport.sampleCount} pts)`}
              </div>
            </div>

            <div className="bg-white border border-[#CBD5E1] p-2.5">
              <div className="text-[9px] font-bold uppercase tracking-wider text-[#64748B] flex items-center justify-between">
                <span>SPAN NRMSE (1&sigma;)</span>
                <Activity className="w-3 h-3 text-[#2563EB]" />
              </div>
              <div
                id="audit-nrmse-pct"
                className="text-[16px] font-bold font-mono text-[#111827] mt-0.5"
              >
                {isMicroDisp
                  ? 'N/A'
                  : `${(activeReport.spanNormalizedNrmsePct ?? activeReport.nrmsePct).toFixed(2)}%`}
              </div>
              <div className="text-[10px] font-mono text-[#475569] truncate">
                {isMicroDisp
                  ? `u_c = ${combinedDisplay} (S < 0.10 m)`
                  : `u_c = ${combinedDisplay}`}
              </div>
            </div>

            <div className="bg-white border border-[#CBD5E1] p-2.5">
              <div className="text-[9px] font-bold uppercase tracking-wider text-[#64748B] flex items-center justify-between">
                <span>PEAK ERROR @ FRAME</span>
                <AlertTriangle className="w-3 h-3 text-[#D97706]" />
              </div>
              <div className="flex items-baseline justify-between mt-0.5">
                <span
                  id="audit-max-error-pct"
                  className="text-[16px] font-bold font-mono text-[#DC2626]"
                >
                  {activeReport.maxErrorPct.toFixed(2)}%
                </span>
                {onSelectFrame && (
                  <button
                    id="audit-jump-worst-frame-btn"
                    type="button"
                    onClick={() => {
                      onSelectFrame(activeReport.worstFrameIndex);
                      onClose();
                    }}
                    className="px-1.5 py-0.5 bg-[#EFF6FF] hover:bg-[#DBEAFE] text-[#1D4ED8] border border-[#93C5FD] text-[9px] font-mono font-bold uppercase flex items-center space-x-1"
                    title="Scrub video playhead to peak error frame"
                  >
                    <Crosshair className="w-2.5 h-2.5" />
                    <span>Fr #{activeReport.worstFrameIndex}</span>
                  </button>
                )}
              </div>
              <div className="text-[10px] font-mono text-[#475569]">
                Worst-case instantaneous residual
              </div>
            </div>

            <div className={`border p-2.5 ${gradeBadgeStyles}`}>
              <div className="text-[9px] font-bold uppercase tracking-wider flex items-center justify-between">
                <span>METROLOGY GRADE</span>
                <ShieldCheck className="w-3.5 h-3.5" />
              </div>
              <div id="audit-grade-badge" className="text-[16px] font-extrabold font-mono mt-0.5">
                GRADE {activeReport.metrologyGrade}
              </div>
              <div className="text-[9.5px] font-mono leading-tight truncate" title={cleanGradeDisplay}>
                {activeReport.metrologyGradeLabel}
              </div>
            </div>
          </div>

          {/* 6-DOF Split Translational & Rotational Sub-Domain Cards */}
          {activeReport.translationalReport && activeReport.rotationalReport && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="bg-white border border-[#CBD5E1] p-2.5 font-mono text-[10.5px]">
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold uppercase text-[#0F172A]">
                    6-DOF Translational Domain (mm)
                  </span>
                  <span className="px-1.5 py-0.5 bg-[#EFF6FF] border border-[#93C5FD] text-[#1D4ED8] font-bold text-[9.5px]">
                    GRADE {activeReport.translationalReport.grade}
                  </span>
                </div>
                <div className="text-[#334155]">
                  u_c = {(activeReport.translationalReport.combinedStandardUncertainty * 1000).toFixed(2)} mm |{' '}
                  U_95.45 = &plusmn;{(activeReport.translationalReport.expandedUncertainty9545 * 1000).toFixed(2)} mm
                  {' '}(k = {activeReport.translationalReport.coverageFactorK.toFixed(2)}, &nu;_eff ={' '}
                  {formatNuEff(activeReport.translationalReport.effectiveDegreesOfFreedom)})
                </div>
              </div>
              <div className="bg-white border border-[#CBD5E1] p-2.5 font-mono text-[10.5px]">
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold uppercase text-[#0F172A]">
                    6-DOF Rotational Domain (deg)
                  </span>
                  <span className="px-1.5 py-0.5 bg-[#EFF6FF] border border-[#93C5FD] text-[#1D4ED8] font-bold text-[9.5px]">
                    GRADE {activeReport.rotationalReport.grade}
                  </span>
                </div>
                <div className="text-[#334155]">
                  u_c = {activeReport.rotationalReport.combinedStandardUncertainty.toFixed(3)} deg |{' '}
                  U_95.45 = &plusmn;{activeReport.rotationalReport.expandedUncertainty9545.toFixed(3)} deg
                  {' '}(k = {activeReport.rotationalReport.coverageFactorK.toFixed(2)}, &nu;_eff ={' '}
                  {formatNuEff(activeReport.rotationalReport.effectiveDegreesOfFreedom)})
                </div>
              </div>
            </div>
          )}

          {/* IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band Conformity Banner & Notices */}
          <div className="bg-white border border-[#CBD5E1] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-mono text-[11px]">
                <span className="font-bold uppercase text-[#0F172A]">
                  IS/ISO/IEC 17025:2017 Cl. 7.8.6 Conformity:
                </span>
                {guardBand && (
                  <span
                    id="audit-guard-band-status"
                    className={`px-2 py-0.5 border text-[10px] font-bold uppercase ${formatGuardBandBadgeStyle(
                      guardBand.status
                    )}`}
                  >
                    {guardBand.status}
                  </span>
                )}
                {clearanceGuardBand && (
                  <span
                    className={`px-2 py-0.5 border text-[10px] font-bold uppercase ${formatGuardBandBadgeStyle(
                      clearanceGuardBand.status
                    )}`}
                  >
                    CLEARANCE: {clearanceGuardBand.status}
                  </span>
                )}
              </div>
              {guardBand && (
                <span className="text-[10.5px] font-mono text-[#334155]">{guardBand.summary}</span>
              )}
            </div>
            <div className="text-[10.5px] font-mono text-[#475569] bg-[#F8FAFC] border border-[#E2E8F0] px-2.5 py-1.5">
              {DECISION_RULE_17025_STATEMENT}
            </div>
            {(activeReport.lensDistortionNotice ||
              (activeReport.gradeGateReasons && activeReport.gradeGateReasons.length > 0)) && (
              <div className="space-y-1 text-[10.5px] font-mono text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] px-2.5 py-1.5">
                {activeReport.lensDistortionNotice && (
                  <div className="flex items-start gap-1.5">
                    <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
                    <span>{activeReport.lensDistortionNotice}</span>
                  </div>
                )}
                {activeReport.gradeGateReasons?.map((reason, idx) => (
                  <div key={idx} className="flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
                    <span>{reason}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Mathematical Formulation & Reference Parameters */}
          <div className="bg-white border border-[#CBD5E1] p-3 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[#334155]">
              <span>
                <strong className="text-[#0F172A]">Evaluated Channel:</strong>{' '}
                {activeReport.channelLabel} ({activeReport.unit})
              </span>
              <span>
                <strong className="text-[#0F172A]">Ref Scale (S_ref):</strong>{' '}
                {activeReport.characteristicScale.toFixed(4)} {activeReport.unit}
              </span>
              <span>
                <strong className="text-[#0F172A]">Mean Reproj Residual:</strong> {reprojText}
              </span>
              <span>
                <strong className="text-[#0F172A]">Filter Factor (&eta;_filt):</strong>{' '}
                <span className="inline-flex items-center px-1 bg-[#F1F5F9] border border-[#CBD5E1] text-[#0F172A]">
                  <Sliders className="w-2.5 h-2.5 mr-1 text-[#2563EB]" />
                  {activeReport.filterAttenuationFactor.toFixed(3)}
                </span>
              </span>
            </div>
            <div className="text-[10px] text-[#64748B]">
              Welch-Satterthwaite: &nu;_eff = {nuEffStr} &rarr; k_95.45 = {k95.toFixed(2)} (JCGM 100 Table G.2)
            </div>
          </div>

          {/* Primary GUM Budget Table */}
          {renderBudgetTable(
            rotationalRows.length > 0
              ? 'TRANSLATIONAL UNCERTAINTY BUDGET (NABL-141 / JCGM 100 GUM — BOTTOM-UP RSS)'
              : 'UNCERTAINTY PROPAGATION & ERROR BUDGET (NABL-141 / JCGM 100 GUM — BOTTOM-UP RSS)',
            budgetRows,
            true
          )}

          {/* Secondary Rotational GUM Budget Table for 6-DOF */}
          {rotationalRows.length > 0 &&
            renderBudgetTable(
              'ROTATIONAL UNCERTAINTY BUDGET (MONOCULAR 6-DOF ATTITUDE — DEG)',
              rotationalRows,
              false
            )}

          {/* Per-Frame 2-Sigma Outlier Summary */}
          {(() => {
            const outlierFrames = activeReport.perFrame.filter((f) => f.isOutlier2Sigma);
            return (
              <div className="bg-white border border-[#CBD5E1] p-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center space-x-2 text-[11px] font-mono">
                  <AlertTriangle
                    className={`w-4 h-4 ${
                      outlierFrames.length > 0 ? 'text-[#DC2626]' : 'text-[#16A34A]'
                    }`}
                  />
                  <span className="font-bold text-[#0F172A]">
                    Expanded Confidence (k={k95.toFixed(2)}) Exceedance Audit:
                  </span>
                  <span className="text-[#475569]">
                    {outlierFrames.length} of {activeReport.sampleCount} frames exceed &plusmn;
                    {activeReport.p95ErrorPct.toFixed(2)}% envelope
                  </span>
                </div>
                {outlierFrames.length > 0 && onSelectFrame && (
                  <div className="flex items-center flex-wrap gap-1">
                    <span className="text-[10px] font-mono text-[#64748B] mr-1">
                      Inspect Outliers:
                    </span>
                    {outlierFrames.slice(0, 8).map((f) => (
                      <button
                        key={f.frame}
                        type="button"
                        onClick={() => {
                          onSelectFrame(f.frame);
                          onClose();
                        }}
                        className="px-1.5 py-0.5 bg-[#FEF2F2] hover:bg-[#FEE2E2] text-[#DC2626] border border-[#FECACA] text-[10px] font-mono font-bold transition-colors"
                        title={`Frame ${f.frame}: Error ${f.errorPct.toFixed(2)}%`}
                      >
                        Fr {f.frame} ({f.errorPct.toFixed(2)}%)
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        {/* Footer */}
        <div className="bg-[#F1F3F5] px-4 py-2 border-t border-[#CBD5E1] flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-[#475569]">
          <span>
            Standard Compliance: NABL-141 Issue 04 &bull; JCGM 100 (GUM) &bull; IS/ISO/IEC 17025:2017 Clause 7.8.6
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1 bg-[#181B20] hover:bg-[#2D333B] text-white font-semibold uppercase"
          >
            Close Audit
          </button>
        </div>
      </div>
    </div>
  );
};
