import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  FileWarning,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { SavedProjectData } from '../types';
import type { ProjectErrorStage } from '../utils/projectPersistence';
import type { SchemaValidationIssue } from '../utils/projectSerializer';

export interface ProjectFileErrorModalState {
  operation: 'open' | 'save';
  fileName?: string;
  stage: ProjectErrorStage;
  detectedFormat?: string;
  error: string;
  validationIssues?: SchemaValidationIssue[];
  checksumStatus?: 'verified' | 'mismatch' | 'absent';
  expectedChecksumSha256?: string;
  actualChecksumSha256?: string;
  diagnosticReport?: string;
  recoverableData?: SavedProjectData;
}

interface ProjectFileErrorModalProps {
  errorState: ProjectFileErrorModalState | null;
  onClose: () => void;
  onForceRecover?: (data: SavedProjectData, fileName?: string) => void;
}

export const ProjectFileErrorModal: React.FC<ProjectFileErrorModalProps> = ({
  errorState,
  onClose,
  onForceRecover,
}) => {
  const [copied, setCopied] = useState(false);

  if (!errorState) return null;

  const isChecksumMismatch = errorState.checksumStatus === 'mismatch';
  const reportText =
    errorState.diagnosticReport ||
    [
      `Operation: ${errorState.operation.toUpperCase()}`,
      `Stage: ${errorState.stage}`,
      errorState.fileName ? `File: ${errorState.fileName}` : '',
      errorState.detectedFormat ? `Format: ${errorState.detectedFormat}` : '',
      `Reason: ${errorState.error}`,
    ]
      .filter(Boolean)
      .join('\n');

  const handleCopyReport = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(reportText);
      } else {
        const ta = document.createElement('textarea');
        ta.value = reportText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      id="project-file-error-modal"
      className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-file-error-title"
    >
      <div className="w-full max-w-2xl bg-[#181B20] border border-[#333842] rounded-[3px] shadow-2xl text-[#E2E8F0] overflow-hidden flex flex-col max-h-[85vh]">
        {/* Header */}
        <div
          className={`px-4 py-3 border-b flex items-center justify-between gap-3 ${
            isChecksumMismatch
              ? 'bg-[#292012] border-[#F59E0B]/50'
              : 'bg-[#291517] border-[#EF4444]/50'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            {isChecksumMismatch ? (
              <ShieldAlert className="w-5 h-5 text-[#F59E0B] shrink-0" />
            ) : (
              <FileWarning className="w-5 h-5 text-[#EF4444] shrink-0" />
            )}
            <div className="min-w-0">
              <h2
                id="project-file-error-title"
                className="text-sm font-bold text-white tracking-tight truncate"
              >
                {isChecksumMismatch
                  ? 'Project File Checksum Mismatch (Integrity Warning)'
                  : errorState.operation === 'save'
                  ? 'Project Save Aborted — Verification Failed'
                  : 'Unable to Open Project File'}
              </h2>
              <div className="text-[11px] font-mono text-[#CBD5E1] flex items-center gap-2 mt-0.5 flex-wrap">
                <span className="px-1.5 py-0.5 bg-[#0F1216] border border-[#333842] rounded-[2px] text-[#F8FAFC]">
                  Stage: {errorState.stage}
                </span>
                {errorState.detectedFormat && (
                  <span className="px-1.5 py-0.5 bg-[#0F1216] border border-[#333842] rounded-[2px] text-[#94A3B8]">
                    Format: {errorState.detectedFormat}
                  </span>
                )}
                {errorState.fileName && (
                  <span className="truncate text-[#94A3B8]" title={errorState.fileName}>
                    File: {errorState.fileName}
                  </span>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-[#94A3B8] hover:text-white hover:bg-[#2A2E37] rounded-[2px] cursor-pointer"
            aria-label="Close error dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto space-y-3 text-xs">
          <div className="bg-[#111318] border border-[#2A2E37] rounded-[2px] p-3">
            <div className="text-[10px] font-mono uppercase tracking-wider text-[#94A3B8] mb-1">
              Exact Diagnostic Reason
            </div>
            <div className="font-mono text-[#F8FAFC] break-words leading-relaxed">
              {errorState.error}
            </div>
          </div>

          {isChecksumMismatch && (
            <div className="bg-[#1E1A11] border border-[#F59E0B]/40 rounded-[2px] p-3 space-y-2">
              <div className="flex items-center gap-1.5 text-[#FBBF24] font-semibold">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>SHA-256 Payload Integrity Comparison</span>
              </div>
              <div className="font-mono text-[11px] space-y-1 text-[#E2E8F0]">
                <div className="break-all">
                  <span className="text-[#94A3B8]">Expected: </span>
                  <span>{errorState.expectedChecksumSha256 || 'N/A'}</span>
                </div>
                <div className="break-all">
                  <span className="text-[#94A3B8]">Computed: </span>
                  <span className="text-[#FBBF24]">{errorState.actualChecksumSha256 || 'N/A'}</span>
                </div>
              </div>
              <p className="text-[11px] text-[#CBD5E1]">
                The JSON structure itself parsed cleanly, but its contents differ from the SHA-256
                checksum recorded at save time (for example, after manual text editing). You may
                cancel to keep your current workspace untouched, or click{' '}
                <strong>Inspect &amp; Force Recover</strong> to load the parsed telemetry.
              </p>
            </div>
          )}

          {errorState.validationIssues && errorState.validationIssues.length > 0 && (
            <div className="bg-[#111318] border border-[#2A2E37] rounded-[2px] p-3">
              <div className="text-[10px] font-mono uppercase tracking-wider text-[#94A3B8] mb-1.5">
                Schema Validation Field Errors ({errorState.validationIssues.length})
              </div>
              <ul className="space-y-1 font-mono text-[11px] max-h-40 overflow-y-auto">
                {errorState.validationIssues.map((issue, idx) => (
                  <li key={`${issue.path}-${idx}`} className="flex items-start gap-2">
                    <span className="text-[#F87171] shrink-0">[{issue.path}]</span>
                    <span className="text-[#E2E8F0]">{issue.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <details className="bg-[#111318] border border-[#2A2E37] rounded-[2px] p-2.5">
            <summary className="cursor-pointer font-mono text-[11px] text-[#94A3B8] hover:text-white select-none">
              Full Diagnostic Report (Copyable)
            </summary>
            <pre className="mt-2 p-2 bg-[#0B0D11] border border-[#242830] rounded-[2px] text-[10.5px] font-mono text-[#CBD5E1] overflow-x-auto whitespace-pre-wrap break-all">
              {reportText}
            </pre>
          </details>
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 bg-[#14171C] border-t border-[#2A2E37] flex items-center justify-between gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => void handleCopyReport()}
            className="px-3 py-1.5 bg-[#262A33] hover:bg-[#333842] border border-[#3B4252] text-[#E2E8F0] rounded-[2px] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-[#22C55E]" />
                <span>Copied Report</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Diagnostic Report</span>
              </>
            )}
          </button>

          <div className="flex items-center gap-2">
            {isChecksumMismatch && errorState.recoverableData && onForceRecover && (
              <button
                type="button"
                onClick={() => {
                  onForceRecover(errorState.recoverableData!, errorState.fileName);
                  onClose();
                }}
                className="px-3 py-1.5 bg-[#D97706] hover:bg-[#B45309] text-white rounded-[2px] text-xs font-semibold cursor-pointer"
              >
                Inspect &amp; Force Recover
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-[2px] text-xs font-semibold cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
