/**
 * @module auditTrail
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard FIPS 180-4 (SHA-256); IS/ISO/IEC 17025:2017 Cl. 7.8.2.1; IST (UTC+05:30)
 * @req REQ-PRV-002, REQ-PRV-003
 * @determinism 100% Deterministic (GENESIS Hash Chain; Injectable Clock; Zero Math.random())
 * @units Time: ISO-8601 UTC+05:30 (IST) | Digest: 64-char Lowercase Hex SHA-256
 *
 * Immutable Hash-Chained IST (UTC+05:30) Audit Trail
 *
 * Implements append-only SHA-256 hash-chained audit logging with deterministic +05:30 (IST)
 * timestamp arithmetic completely independent of host OS timezone settings, injectable clocks
 * for unit tests, and full cryptographic chain integrity verification.
 */

import { computeCanonicalObjectSha256Hex } from './provenanceHash';

export type AuditActionCategory =
  | 'CALIBRATION'
  | 'CLIP_EDIT'
  | 'ANCHOR_SYNC'
  | 'FILTER_CHANGE'
  | 'SOLVER_RUN'
  | 'TRACEABILITY_UPDATE'
  | 'EXPORT';

export interface AuditTrailEntry {
  seq: number; // Monotonic 1-based sequence number
  utcIso: string; // ISO-8601 UTC timestamp e.g. '2026-11-25T10:14:34.000Z'
  istTimestamp: string; // Deterministic '2026-11-25T15:44:34+05:30 (IST)'
  analystId: string; // Operator / Range Engineer ID
  category: AuditActionCategory;
  summary: string; // Concise human-readable action summary
  stateHashSha256: string; // SHA-256 of canonical action/state payload
  previousEntryHashSha256: string; // 'GENESIS' for seq=1, else previous entry hash
  entryHashSha256: string; // SHA-256 over canonical entry body (catches tampering on any entry including tail)
}

export interface AuditTrailVerificationResult {
  intact: boolean;
  verifiedCount: number;
  brokenAtSeq?: number;
  reason?: string;
}

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 = +330 minutes
const HEX64_RE = /^[0-9a-f]{64}$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a Date into deterministic Indian Standard Time (UTC+05:30) using UTC arithmetic,
 * completely immune to host OS timezone configuration on air-gapped workstations.
 *
 * Example: '2026-11-25T15:44:34+05:30 (IST)'
 */
export function formatIstTimestamp(date: Date): string {
  const safeMs = Number.isFinite(date.getTime()) ? date.getTime() : 0;
  const ist = new Date(safeMs + IST_OFFSET_MS);
  const yyyy = ist.getUTCFullYear();
  const mm = pad2(ist.getUTCMonth() + 1);
  const dd = pad2(ist.getUTCDate());
  const hh = pad2(ist.getUTCHours());
  const mi = pad2(ist.getUTCMinutes());
  const ss = pad2(ist.getUTCSeconds());
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+05:30 (IST)`;
}

/**
 * Computes the deterministic SHA-256 hash over an entry's canonical body (excluding entryHashSha256 itself).
 */
export function computeAuditEntryHash(
  entry: Omit<AuditTrailEntry, 'entryHashSha256'>
): string {
  return computeCanonicalObjectSha256Hex({
    seq: entry.seq,
    utcIso: entry.utcIso,
    istTimestamp: entry.istTimestamp,
    analystId: entry.analystId,
    category: entry.category,
    summary: entry.summary,
    stateHashSha256: entry.stateHashSha256,
    previousEntryHashSha256: entry.previousEntryHashSha256,
  });
}

/**
 * Creates a single immutable hash-chained audit trail entry linked to `previousEntries`.
 */
export function createAuditTrailEntry(params: {
  previousEntries: readonly AuditTrailEntry[];
  analystId: string;
  category: AuditActionCategory;
  summary: string;
  statePayload: unknown;
  now?: () => Date;
}): AuditTrailEntry {
  const clockDate = params.now ? params.now() : new Date();
  const safeDate = Number.isFinite(clockDate.getTime()) ? clockDate : new Date(0);
  const seq = params.previousEntries.length + 1;
  const prev = params.previousEntries[params.previousEntries.length - 1];
  const previousEntryHashSha256 = prev
    ? prev.entryHashSha256 || computeAuditEntryHash(prev)
    : 'GENESIS';

  const body: Omit<AuditTrailEntry, 'entryHashSha256'> = {
    seq,
    utcIso: safeDate.toISOString(),
    istTimestamp: formatIstTimestamp(safeDate),
    analystId: params.analystId.trim() || 'Range Engineer',
    category: params.category,
    summary: params.summary.trim() || params.category,
    stateHashSha256: computeCanonicalObjectSha256Hex(params.statePayload),
    previousEntryHashSha256,
  };

  const entryHashSha256 = computeAuditEntryHash(body);
  return Object.freeze({
    ...body,
    entryHashSha256,
  });
}

/**
 * Appends a new hash-chained entry to an existing immutable audit trail array.
 */
export function appendAuditTrailEntry(
  entries: readonly AuditTrailEntry[],
  params: {
    analystId: string;
    category: AuditActionCategory;
    summary: string;
    statePayload: unknown;
    now?: () => Date;
  }
): AuditTrailEntry[] {
  const next = createAuditTrailEntry({
    previousEntries: entries,
    ...params,
  });
  return [...entries, next];
}

/**
 * Cryptographically verifies every sequence number, IST/UTC consistency, self-hash, and
 * hash-chain link across the entire audit trail.
 */
export function verifyAuditTrailIntegrity(
  entries: readonly AuditTrailEntry[] | null | undefined
): AuditTrailVerificationResult {
  if (!entries || entries.length === 0) {
    return { intact: true, verifiedCount: 0 };
  }

  let expectedPrevHash = 'GENESIS';

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const expectedSeq = i + 1;

    if (!e || typeof e !== 'object') {
      return {
        intact: false,
        verifiedCount: i,
        brokenAtSeq: expectedSeq,
        reason: `Malformed audit entry at position ${expectedSeq}`,
      };
    }

    if (e.seq !== expectedSeq) {
      return {
        intact: false,
        verifiedCount: i,
        brokenAtSeq: expectedSeq,
        reason: `Sequence mismatch at index ${i}: expected seq=${expectedSeq}, found seq=${e.seq}`,
      };
    }

    if (e.previousEntryHashSha256 !== expectedPrevHash) {
      return {
        intact: false,
        verifiedCount: i,
        brokenAtSeq: e.seq,
        reason: `Broken hash-chain link at seq=${e.seq} (previousEntryHashSha256 mismatch)`,
      };
    }

    if (!HEX64_RE.test(e.stateHashSha256)) {
      return {
        intact: false,
        verifiedCount: i,
        brokenAtSeq: e.seq,
        reason: `Invalid stateHashSha256 digest at seq=${e.seq}`,
      };
    }

    const parsedUtc = new Date(e.utcIso);
    if (!Number.isFinite(parsedUtc.getTime())) {
      return {
        intact: false,
        verifiedCount: i,
        brokenAtSeq: e.seq,
        reason: `Invalid UTC timestamp at seq=${e.seq}`,
      };
    }
    const expectedIst = formatIstTimestamp(parsedUtc);
    if (e.istTimestamp !== expectedIst) {
      return {
        intact: false,
        verifiedCount: i,
        brokenAtSeq: e.seq,
        reason: `IST timestamp does not match UTC+05:30 at seq=${e.seq}`,
      };
    }

    const computedEntryHash = computeAuditEntryHash({
      seq: e.seq,
      utcIso: e.utcIso,
      istTimestamp: e.istTimestamp,
      analystId: e.analystId,
      category: e.category,
      summary: e.summary,
      stateHashSha256: e.stateHashSha256,
      previousEntryHashSha256: e.previousEntryHashSha256,
    });

    if (!HEX64_RE.test(e.entryHashSha256) || e.entryHashSha256 !== computedEntryHash) {
      return {
        intact: false,
        verifiedCount: i,
        brokenAtSeq: e.seq,
        reason: `Tampered audit entry payload detected at seq=${e.seq} (entryHashSha256 mismatch)`,
      };
    }

    expectedPrevHash = computedEntryHash;
  }

  return {
    intact: true,
    verifiedCount: entries.length,
  };
}

const VALID_CATEGORIES = new Set<AuditActionCategory>([
  'CALIBRATION',
  'CLIP_EDIT',
  'ANCHOR_SYNC',
  'FILTER_CHANGE',
  'SOLVER_RUN',
  'TRACEABILITY_UPDATE',
  'EXPORT',
]);

/**
 * Sanitizes persisted `AuditTrailEntry[]` without altering hashes (so tampering on disk is still caught!).
 */
export function sanitizeAuditTrail(raw: unknown): AuditTrailEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: AuditTrailEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const cat = rec.category as AuditActionCategory;
    if (!VALID_CATEGORIES.has(cat)) continue;
    out.push({
      seq: Number(rec.seq),
      utcIso: String(rec.utcIso ?? ''),
      istTimestamp: String(rec.istTimestamp ?? ''),
      analystId: String(rec.analystId ?? ''),
      category: cat,
      summary: String(rec.summary ?? ''),
      stateHashSha256: String(rec.stateHashSha256 ?? ''),
      previousEntryHashSha256: String(rec.previousEntryHashSha256 ?? ''),
      entryHashSha256: String(rec.entryHashSha256 ?? ''),
    });
  }
  return out.length > 0 ? out : undefined;
}
