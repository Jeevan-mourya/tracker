import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  XCircle,
  Play,
  Copy,
  Check,
  Download,
  FileCode2,
  ShieldCheck,
  X,
  Clock,
  Cpu,
  Activity,
  RotateCcw,
} from 'lucide-react';
import {
  MetrologyStandardsProfile,
  NABL141_DEFAULT_PROFILE,
} from '../config/metrologyStandardsProfile';
import {
  BistSuiteReport,
  DEFAULT_SOFTWARE_VERSION,
  runBistVerificationSuite,
} from '../utils/bistVerificationSuite';
import {
  CLEAN_ROOM_DECLARATION,
  SOFTWARE_CLASSIFICATION,
} from '../config/appReleaseMeta';
import {
  performanceWatchdog,
  type PerformanceWatchdogSnapshot,
} from '../utils/performanceWatchdog';

export interface BistVerificationModalProps {
  isOpen: boolean;
  onClose: () => void;
  metrologyProfile?: MetrologyStandardsProfile;
  softwareVersion?: string;
  onBistExecuted?: (report: BistSuiteReport) => void;
  onBistExported?: (format: 'json' | 'html', fileName: string, report: BistSuiteReport) => void;
}

function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatMetricValue(val: number, unit: string): string {
  if (!Number.isFinite(val)) return 'N/A';
  if (unit === 'mismatches') return String(Math.round(val));
  if (val === 0) return `0 ${unit}`;
  if (Math.abs(val) < 1e-3 || Math.abs(val) >= 1e4) {
    return `${val.toExponential(3)} ${unit}`;
  }
  return `${val.toFixed(6)} ${unit}`;
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function buildBistQualificationHtmlReport(report: BistSuiteReport): string {
  const rowsHtml = report.checks
    .map((c) => {
      const badgeClass = c.passed ? 'badge-pass' : 'badge-fail';
      const statusText = c.passed ? 'PASS' : 'FAIL';
      return `
        <tr>
          <td class="mono">${escapeHtml(c.id)}</td>
          <td>
            <div class="check-name">${escapeHtml(c.name)}</div>
            <div class="check-ref">${escapeHtml(c.standardRef)}</div>
            <div class="check-detail">${escapeHtml(c.detail)}</div>
          </td>
          <td class="mono num">${escapeHtml(formatMetricValue(c.measuredResidual, c.unit))}</td>
          <td class="mono num">&le; ${escapeHtml(formatMetricValue(c.tolerance, c.unit))}</td>
          <td class="center"><span class="${badgeClass}">${statusText}</span></td>
        </tr>`;
    })
    .join('\n');

  const overallBannerClass = report.overallPassed ? 'verdict-pass' : 'verdict-fail';
  const overallText = report.overallPassed
    ? `QUALIFIED — ${report.passedCount}/${report.totalCount} DETERMINISTIC CHECKS PASSED`
    : `VERIFICATION FAILED — ${report.passedCount}/${report.totalCount} CHECKS PASSED`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>On-Site Mathematical Verification (BIST) Qualification Report — ${escapeHtml(report.executedIstTimestamp)}</title>
<style>
  @page { size: A4; margin: 16mm; }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    color: #0f172a;
    background: #ffffff;
    margin: 0;
    padding: 28px;
    line-height: 1.45;
  }
  .page { max-width: 960px; margin: 0 auto; }
  .header {
    border-bottom: 2px solid #0f172a;
    padding-bottom: 14px;
    margin-bottom: 18px;
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 16px;
  }
  .kicker {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #1d4ed8;
    margin-bottom: 4px;
  }
  h1 { font-size: 20px; margin: 0 0 4px 0; color: #0f172a; }
  .subtitle { font-size: 11.5px; color: #475569; margin: 0; }
  .verdict-pass {
    background: #dcfce7;
    color: #15803d;
    border: 1px solid #86efac;
    padding: 10px 14px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.03em;
    margin-bottom: 16px;
  }
  .verdict-fail {
    background: #fee2e2;
    color: #b91c1c;
    border: 1px solid #fca5a5;
    padding: 10px 14px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.03em;
    margin-bottom: 16px;
  }
  .meta-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 18px;
    border: 1px solid #cbd5e1;
    background: #f8fafc;
    padding: 12px 14px;
    margin-bottom: 18px;
    font-size: 11.5px;
  }
  .meta-label { color: #64748b; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; }
  .meta-val { font-weight: 600; color: #0f172a; margin-top: 2px; word-break: break-all; }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; margin-bottom: 18px; }
  th {
    background: #0f172a;
    color: #f8fafc;
    text-align: left;
    padding: 8px 10px;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  td {
    border-bottom: 1px solid #cbd5e1;
    padding: 9px 10px;
    vertical-align: top;
  }
  tr:nth-child(even) td { background: #f8fafc; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-variant-numeric: tabular-nums; }
  .num { text-align: right; white-space: nowrap; }
  .center { text-align: center; }
  .check-name { font-weight: 700; color: #0f172a; }
  .check-ref { font-size: 10px; color: #1d4ed8; margin-top: 2px; }
  .check-detail { font-size: 10.5px; color: #475569; margin-top: 3px; }
  .badge-pass {
    display: inline-block;
    padding: 2px 8px;
    font-size: 10px;
    font-weight: 700;
    background: #dcfce7;
    color: #15803d;
    border: 1px solid #86efac;
  }
  .badge-fail {
    display: inline-block;
    padding: 2px 8px;
    font-size: 10px;
    font-weight: 700;
    background: #fee2e2;
    color: #b91c1c;
    border: 1px solid #fca5a5;
  }
  .digest-box {
    border: 1px solid #cbd5e1;
    background: #f8fafc;
    padding: 10px 14px;
    font-size: 11px;
    margin-bottom: 16px;
  }
  .footer {
    border-top: 1px solid #cbd5e1;
    padding-top: 10px;
    font-size: 10px;
    color: #475569;
  }
</style>
</head>
<body>
  <div class="page">
    <div class="header">
      <div>
        <div class="kicker">NABL-141 Issue 04 / IS/ISO/IEC 17025:2017 / Offline Ground-Support Qualification</div>
        <h1>On-Site Mathematical Verification (BIST) Report</h1>
        <p class="subtitle">Deterministic Analytical Ground-Truth Verification Suite — Air-Gapped Workstation Self-Test</p>
      </div>
      <div class="mono" style="text-align:right;font-size:11px;color:#334155;">
        <div><strong>Suite:</strong> ${escapeHtml(report.suiteVersion)}</div>
        <div><strong>Build:</strong> v${escapeHtml(report.softwareVersion)}</div>
      </div>
    </div>

    <div class="${overallBannerClass}">${escapeHtml(overallText)}</div>

    <div class="meta-grid">
      <div>
        <div class="meta-label">Execution Timestamp (IST)</div>
        <div class="meta-val mono">${escapeHtml(report.executedIstTimestamp)}</div>
      </div>
      <div>
        <div class="meta-label">Execution Timestamp (UTC ISO-8601)</div>
        <div class="meta-val mono">${escapeHtml(report.executedUtcIso)}</div>
      </div>
      <div>
        <div class="meta-label">Active Metrology Standards Profile</div>
        <div class="meta-val mono">${escapeHtml(report.profileId)} — ${escapeHtml(report.profileLabel)}</div>
      </div>
      <div>
        <div class="meta-label">Wall-Clock Execution Time (Excluded from SHA-256)</div>
        <div class="meta-val mono">${escapeHtml(report.elapsedMs.toFixed(2))} ms</div>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th style="width:92px;">Check ID</th>
          <th>Analytical Ground-Truth Test &amp; Reference Standard</th>
          <th style="width:150px;text-align:right;">Measured Residual</th>
          <th style="width:140px;text-align:right;">Pass Tolerance</th>
          <th style="width:76px;text-align:center;">Status</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>

    <div class="digest-box">
      <div class="meta-label">Canonical Report SHA-256 Digest (Deterministic — Excludes Timing Jitter)</div>
      <div class="meta-val mono" style="font-size:11.5px;margin-top:4px;">${escapeHtml(report.canonicalReportSha256)}</div>
    </div>

    <div class="footer">
      <div><strong>Software Classification:</strong> ${escapeHtml(report.softwareClassification || SOFTWARE_CLASSIFICATION)}</div>
      <div style="margin-top:4px;"><strong>Software Origin:</strong> ${escapeHtml(report.cleanRoomDeclaration || CLEAN_ROOM_DECLARATION)}</div>
    </div>
  </div>
</body>
</html>`;
}

export const BistVerificationModal: React.FC<BistVerificationModalProps> = ({
  isOpen,
  onClose,
  metrologyProfile = NABL141_DEFAULT_PROFILE,
  softwareVersion = DEFAULT_SOFTWARE_VERSION,
  onBistExecuted,
  onBistExported,
}) => {
  const [report, setReport] = useState<BistSuiteReport | null>(null);
  const [copiedDigest, setCopiedDigest] = useState(false);
  const [watchdogSnap, setWatchdogSnap] = useState<PerformanceWatchdogSnapshot>(() =>
    performanceWatchdog.getSnapshot()
  );

  const handleRunSuite = () => {
    const result = runBistVerificationSuite({
      profile: metrologyProfile,
      softwareVersion,
    });
    setReport(result);
    setCopiedDigest(false);
    onBistExecuted?.(result);
  };

  useEffect(() => {
    if (!isOpen) return;
    setWatchdogSnap(performanceWatchdog.getSnapshot());
    const unsub = performanceWatchdog.subscribe((snap) => {
      setWatchdogSnap(snap);
    });
    return unsub;
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && !report) {
      const result = runBistVerificationSuite({
        profile: metrologyProfile,
        softwareVersion,
      });
      setReport(result);
      onBistExecuted?.(result);
    }
  }, [isOpen, report, metrologyProfile, softwareVersion, onBistExecuted]);

  if (!isOpen) return null;

  const handleCopyDigest = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report.canonicalReportSha256);
      setCopiedDigest(true);
      setTimeout(() => setCopiedDigest(false), 2000);
    } catch {
      // Clipboard API unavailable in restricted context
    }
  };

  const handleDownloadJson = () => {
    if (!report) return;
    const stamp = report.executedUtcIso.replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `BIST_Qualification_Report_${stamp}Z.json`;
    const blob = new Blob([JSON.stringify(report, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    triggerBlobDownload(blob, fileName);
    onBistExported?.('json', fileName, report);
  };

  const handleDownloadHtml = () => {
    if (!report) return;
    const stamp = report.executedUtcIso.replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `BIST_Qualification_Report_${stamp}Z.html`;
    const html = buildBistQualificationHtmlReport(report);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    triggerBlobDownload(blob, fileName);
    onBistExported?.('html', fileName, report);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bist-modal-title"
    >
      <div className="bg-white border border-[#CBD5E1] rounded-[3px] shadow-2xl w-full max-w-[920px] max-h-[90vh] flex flex-col overflow-hidden text-[#0F172A]">
        {/* Header */}
        <div className="bg-[#0F172A] text-white px-4 py-3 flex items-center justify-between border-b border-[#1E293B]">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-5 h-5 text-[#38BDF8] shrink-0" />
            <div>
              <h2 id="bist-modal-title" className="text-[14px] font-bold tracking-tight">
                On-Site Mathematical Verification (BIST)
              </h2>
              <p className="text-[11px] text-[#94A3B8] font-mono">
                Deterministic 6-Check Ground-Truth Qualification Suite • Zero External Dependencies
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-[#94A3B8] hover:text-white hover:bg-[#1E293B] rounded-[2px] transition-colors cursor-pointer"
            aria-label="Close BIST verification modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Metadata & Trigger Bar */}
        <div className="bg-[#F8FAFC] border-b border-[#E2E8F0] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[11px] font-mono text-[#334155]">
            <span className="flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-[#2563EB]" />
              <strong>Build:</strong> v{softwareVersion}
            </span>
            <span>
              <strong>Profile:</strong> {metrologyProfile.profileId}
            </span>
            {report && (
              <span className="flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-[#475569]" />
                <strong>IST:</strong> {report.executedIstTimestamp}
              </span>
            )}
          </div>

          <button
            id="btn-run-bist-suite"
            type="button"
            onClick={handleRunSuite}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[11.5px] font-semibold rounded-[2px] shadow-sm transition-colors cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            <span>Run All 6 Verification Tests</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto flex-1 space-y-3.5">
          {report && (
            <>
              {/* Overall Status Banner */}
              <div
                className={`px-3.5 py-2.5 border rounded-[2px] flex items-center justify-between gap-3 ${
                  report.overallPassed
                    ? 'bg-[#F0FDF4] border-[#86EFAC] text-[#15803D]'
                    : 'bg-[#FEF2F2] border-[#FCA5A5] text-[#B91C1C]'
                }`}
              >
                <div className="flex items-center gap-2">
                  {report.overallPassed ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <XCircle className="w-4 h-4 shrink-0" />
                  )}
                  <span className="text-[12px] font-bold tracking-tight">
                    {report.overallPassed
                      ? `ALL ${report.passedCount}/${report.totalCount} MATHEMATICAL SELF-TESTS PASSED`
                      : `VERIFICATION FAILURE (${report.passedCount}/${report.totalCount} PASSED)`}
                  </span>
                </div>
                <span className="text-[11px] font-mono tabular-nums">
                  {report.suiteVersion} • {report.elapsedMs.toFixed(1)} ms
                </span>
              </div>

              {/* 6-Row Verification Ledger */}
              <div className="border border-[#CBD5E1] rounded-[2px] overflow-x-auto">
                <table className="w-full text-left border-collapse text-[11.5px]">
                  <thead>
                    <tr className="bg-[#0F172A] text-[#F8FAFC] text-[10.5px] uppercase tracking-wider">
                      <th className="py-2 px-2.5 font-semibold w-[82px]">ID</th>
                      <th className="py-2 px-2.5 font-semibold">Analytical Check &amp; Reference</th>
                      <th className="py-2 px-2.5 font-semibold text-right w-[145px]">
                        Measured Residual
                      </th>
                      <th className="py-2 px-2.5 font-semibold text-right w-[135px]">Tolerance</th>
                      <th className="py-2 px-2.5 font-semibold text-center w-[76px]">Verdict</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {report.checks.map((chk) => (
                      <tr key={chk.id} className="hover:bg-[#F8FAFC]">
                        <td className="py-2 px-2.5 font-mono font-bold text-[#1E293B] align-top">
                          {chk.id}
                        </td>
                        <td className="py-2 px-2.5 align-top">
                          <div className="font-semibold text-[#0F172A]">{chk.name}</div>
                          <div className="text-[10px] font-mono text-[#1D4ED8] mt-0.5">
                            {chk.standardRef}
                          </div>
                          <div className="text-[10.5px] text-[#475569] mt-0.5">{chk.detail}</div>
                        </td>
                        <td className="py-2 px-2.5 font-mono tabular-nums text-right text-[#0F172A] align-top whitespace-nowrap">
                          {formatMetricValue(chk.measuredResidual, chk.unit)}
                        </td>
                        <td className="py-2 px-2.5 font-mono tabular-nums text-right text-[#475569] align-top whitespace-nowrap">
                          &le; {formatMetricValue(chk.tolerance, chk.unit)}
                        </td>
                        <td className="py-2 px-2.5 text-center align-top">
                          <span
                            className={`inline-block px-2 py-0.5 text-[10px] font-mono font-bold border rounded-[2px] ${
                              chk.passed
                                ? 'bg-[#DCFCE7] text-[#15803D] border-[#86EFAC]'
                                : 'bg-[#FEE2E2] text-[#B91C1C] border-[#FCA5A5]'
                            }`}
                          >
                            {chk.passed ? 'PASS' : 'FAIL'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Canonical Deterministic SHA-256 Digest */}
              <div className="bg-[#F8FAFC] border border-[#CBD5E1] rounded-[2px] p-3">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <span className="text-[10px] font-mono uppercase tracking-wider font-bold text-[#475569]">
                    Canonical Report SHA-256 Digest (Deterministic — Excludes Timing Jitter)
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyDigest}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] font-mono bg-white hover:bg-[#EFF6FF] text-[#1E293B] border border-[#CBD5E1] rounded-[2px] transition-colors cursor-pointer"
                  >
                    {copiedDigest ? (
                      <>
                        <Check className="w-3 h-3 text-[#15803D]" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Copy SHA-256</span>
                      </>
                    )}
                  </button>
                </div>
                <div className="font-mono text-[11.5px] text-[#0F172A] break-all select-all">
                  {report.canonicalReportSha256}
                </div>
              </div>

              {/* Offline Main-Thread Long-Task Watchdog & Workstation Health */}
              <div className="bg-[#F8FAFC] border border-[#CBD5E1] rounded-[2px] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Activity className="w-3.5 h-3.5 text-[#2563EB]" />
                    <span className="text-[10.5px] font-mono uppercase tracking-wider font-bold text-[#334155]">
                      Workstation Responsiveness Watchdog (Offline Main-Thread Health)
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => performanceWatchdog.resetCounters()}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-mono bg-white hover:bg-[#EFF6FF] text-[#334155] border border-[#CBD5E1] rounded-[2px] transition-colors cursor-pointer"
                    title="Reset long-task stall counters"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Reset Counters</span>
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 font-mono text-[11px]">
                  <div className="bg-white border border-[#E2E8F0] rounded-[2px] px-2.5 py-1.5">
                    <div className="text-[9.5px] uppercase text-[#64748B]">Render FPS</div>
                    <div className="font-bold text-[#0F172A] tabular-nums">
                      {watchdogSnap.renderFps > 0 ? `${watchdogSnap.renderFps.toFixed(1)} fps` : 'Idle'}
                    </div>
                  </div>
                  <div className="bg-white border border-[#E2E8F0] rounded-[2px] px-2.5 py-1.5">
                    <div className="text-[9.5px] uppercase text-[#64748B]">Stalls &gt;50 ms</div>
                    <div
                      className={`font-bold tabular-nums ${
                        watchdogSnap.longTaskCount > 0 ? 'text-[#B45309]' : 'text-[#15803D]'
                      }`}
                    >
                      {watchdogSnap.longTaskCount}
                    </div>
                  </div>
                  <div className="bg-white border border-[#E2E8F0] rounded-[2px] px-2.5 py-1.5">
                    <div className="text-[9.5px] uppercase text-[#64748B]">Max Stall</div>
                    <div className="font-bold text-[#0F172A] tabular-nums">
                      {watchdogSnap.maxStallMs.toFixed(1)} ms
                    </div>
                  </div>
                  <div className="bg-white border border-[#E2E8F0] rounded-[2px] px-2.5 py-1.5">
                    <div className="text-[9.5px] uppercase text-[#64748B]">CV Worker</div>
                    <div className="font-bold text-[#0F172A] uppercase">
                      {watchdogSnap.workerStatus} ({watchdogSnap.activeWorkers})
                    </div>
                  </div>
                  <div className="bg-white border border-[#E2E8F0] rounded-[2px] px-2.5 py-1.5">
                    <div className="text-[9.5px] uppercase text-[#64748B]">JS Heap</div>
                    <div className="font-bold text-[#0F172A] tabular-nums">
                      {watchdogSnap.jsHeapUsedMb !== null
                        ? `${watchdogSnap.jsHeapUsedMb.toFixed(1)} MB`
                        : 'N/A'}
                    </div>
                  </div>
                </div>
              </div>

              <p className="text-[10.5px] text-[#64748B] leading-snug">
                {report.softwareClassification || SOFTWARE_CLASSIFICATION}
              </p>
            </>
          )}
        </div>

        {/* Footer Actions */}
        <div className="bg-[#F8FAFC] border-t border-[#E2E8F0] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              id="btn-export-bist-json"
              type="button"
              disabled={!report}
              onClick={handleDownloadJson}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-[#F1F5F9] disabled:opacity-50 text-[#0F172A] border border-[#CBD5E1] text-[11.5px] font-semibold rounded-[2px] transition-colors cursor-pointer"
            >
              <FileCode2 className="w-3.5 h-3.5 text-[#2563EB]" />
              <span>Export Qualification JSON</span>
            </button>
            <button
              id="btn-export-bist-html"
              type="button"
              disabled={!report}
              onClick={handleDownloadHtml}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#0F172A] hover:bg-[#1E293B] disabled:opacity-50 text-white text-[11.5px] font-semibold rounded-[2px] transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[#38BDF8]" />
              <span>Export Printable White-Paper HTML</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-[11.5px] font-semibold text-[#475569] hover:text-[#0F172A] hover:bg-[#E2E8F0] rounded-[2px] transition-colors cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
