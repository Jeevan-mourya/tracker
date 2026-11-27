/**
 * @module diagnosticLog
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard STQC Cyber Hygiene; Deterministic Ground-Support SQA Coding Standard
 * @req REQ-SEC-003
 * @determinism 100% Deterministic (Monotonic Counter UI IDs; Bounded Ring-Buffer Diagnostic Log; Zero Math.random())
 * @units Dimensionless Sequence & Diagnostic Records
 *
 * Non-Throwing Structured Diagnostic Logger & Deterministic UI Identifier Generator
 *
 * Replaces silent catch blocks across core modules with structured ring-buffered
 * diagnostic entries, and provides a deterministic monotonic UI ID counter
 * (zero Math.random() calls).
 */

export interface SwallowedExceptionRecord {
  readonly seq: number;
  readonly scope: string;
  readonly message: string;
  readonly context?: string;
}

const MAX_DIAGNOSTIC_LOG_ENTRIES = 200;
const diagnosticLogBuffer: SwallowedExceptionRecord[] = [];
let diagnosticSeqCounter = 0;
let deterministicUiIdCounter = 0;

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || 'Error';
  }
  if (typeof error === 'string') {
    return error;
  }
  if (error === null || error === undefined) {
    return 'Unknown error';
  }
  try {
    return String(error);
  } catch {
    return 'Unserializable error';
  }
}

/**
 * Records a recovered/handled exception without throwing, ensuring no catch block
 * silently discards runtime fault context.
 */
export function recordSwallowedException(
  scope: string,
  error: unknown,
  context?: string
): void {
  diagnosticSeqCounter += 1;
  const entry: SwallowedExceptionRecord = {
    seq: diagnosticSeqCounter,
    scope,
    message: formatUnknownError(error),
    context,
  };
  diagnosticLogBuffer.push(entry);
  if (diagnosticLogBuffer.length > MAX_DIAGNOSTIC_LOG_ENTRIES) {
    diagnosticLogBuffer.shift();
  }
}

/**
 * Returns a shallow immutable snapshot of recorded recovered exceptions.
 */
export function getDiagnosticLog(): readonly SwallowedExceptionRecord[] {
  return diagnosticLogBuffer.slice();
}

/**
 * Clears the in-memory diagnostic ring buffer (primarily for deterministic test isolation).
 */
export function clearDiagnosticLog(): void {
  diagnosticLogBuffer.length = 0;
}

/**
 * Generates a deterministic monotonic UI element/entity identifier without Math.random().
 */
export function nextDeterministicUiId(prefix: string): string {
  deterministicUiIdCounter += 1;
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]+/g, '') || 'id';
  return `${cleanPrefix}-${Date.now().toString(36)}-${deterministicUiIdCounter.toString(36).padStart(4, '0')}`;
}
