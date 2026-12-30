/**
 * @module projectRevision
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Zero-Stall Idle Auto-Save & Deterministic Dirty-Revision Tracking
 * @determinism 100% Deterministic (Frame Playback Ticks Never Increment Project Revision or Trigger Serialization)
 * @units Revision Integer Counter | Milliseconds
 */

export const IDLE_AUTOSAVE_DEBOUNCE_MS = 2500;

export interface ProjectRevisionState {
  /** Monotonic counter incremented ONLY on genuine project data mutations (NEVER on currentFrame ticks) */
  projectRevision: number;
  /** Revision last explicitly saved to a .trk file or loaded from disk/initial state */
  lastSavedRevision: number;
  /** Revision last flushed to browser auto-save (localStorage / IndexedDB) */
  lastAutoSavedRevision: number;
}

export function createInitialProjectRevisionState(initialRevision = 0): ProjectRevisionState {
  return {
    projectRevision: initialRevision,
    lastSavedRevision: initialRevision,
    lastAutoSavedRevision: initialRevision,
  };
}

export type ProjectMutationKind =
  | 'track_edit'
  | 'calibration_edit'
  | 'axes_edit'
  | 'clip_edit'
  | 'triangulation_edit'
  | 'graph_config_edit'
  | 'six_dof_edit'
  | 'metrology_edit'
  | 'reference_sensor_edit'
  | 'video_load'
  | 'frame_playback_tick';

/**
 * Pure reducer that decides whether a workspace event mutates persisted project data.
 * High-frequency `frame_playback_tick` events NEVER increment `projectRevision`.
 */
export function applyProjectMutationEvent(
  state: ProjectRevisionState,
  kind: ProjectMutationKind
): ProjectRevisionState {
  if (kind === 'frame_playback_tick') {
    return state;
  }
  return {
    ...state,
    projectRevision: state.projectRevision + 1,
  };
}

/**
 * Marks the current revision as cleanly persisted to disk (.trk / bundle save or fresh load).
 */
export function markProjectRevisionSaved(state: ProjectRevisionState): ProjectRevisionState {
  return {
    ...state,
    lastSavedRevision: state.projectRevision,
    lastAutoSavedRevision: state.projectRevision,
  };
}

/**
 * Computes whether the user has unsaved edits relative to the last explicit save/load.
 */
export function hasUnsavedProjectChanges(state: ProjectRevisionState): boolean {
  return state.projectRevision !== state.lastSavedRevision;
}

export interface AutoSaveGateInput {
  isHydrated: boolean;
  isRestoringSession: boolean;
  isVideoPlaying: boolean;
  isAutoTracking: boolean;
  isPointerDragging: boolean;
  projectRevision: number;
  lastAutoSavedRevision: number;
}

/**
 * Strict gate ensuring auto-save serialization NEVER executes during active playback,
 * auto-tracking, pointer drags, hydration, or when no real project revision change occurred.
 */
export function shouldScheduleIdleAutoSave(input: AutoSaveGateInput): boolean {
  if (!input.isHydrated || input.isRestoringSession) return false;
  if (input.isVideoPlaying || input.isAutoTracking || input.isPointerDragging) return false;
  if (input.projectRevision <= 0) return false;
  if (input.projectRevision === input.lastAutoSavedRevision) return false;
  return true;
}
