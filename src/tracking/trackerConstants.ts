/**
 * @module tracking/trackerConstants
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Optical Metrology & High-Speed Photogrammetry Tracking Constants
 * @req REQ-GEO-001, REQ-MET-001
 * @determinism 100% Deterministic Immutable Physical Thresholds
 *
 * Central registry of every tracking threshold and numerical guard with explicit
 * physical/mathematical rationale — eliminating silent magic numbers across CV kernels.
 */

export const TRACKER_NUMERICAL = Object.freeze({
  /** Minimum weighted L2 patch norm to reject uniform/flat templates (8-bit luma units) */
  MIN_PATCH_STDDEV: 1e-6,
  /** Minimum target patch variance sum to prevent divide-by-zero in ZNCC */
  MIN_TARGET_VARIANCE_SQ: 1e-12,
  /** Strict concavity floor for 1D parabolic peak fitting (2 * f'' < -1e-9) */
  MIN_PARABOLA_CONCAVITY: -1e-9,
  /** Flat-patch peak-to-peak dynamic range guard eliminating FP32 rounding drift */
  FLAT_RANGE_EPSILON: 1e-4,
  /** Minimum squared weighted residual before taking sqrt for stdDev */
  FLAT_SQSUM_EPSILON: 1e-7,
  /** Radian-to-degree conversion factor */
  RAD_TO_DEG: 180 / Math.PI,
  /** Spatial Gaussian sigma fraction of template radius (suppresses outer box corners) */
  GAUSSIAN_MASK_SIGMA_RATIO: 0.44,
});

export const IC_LK_CONSTANTS = Object.freeze({
  /** Maximum Gauss-Newton / Inverse Compositional Lucas-Kanade iterations per frame */
  MAX_ITERS: 8,
  /** Sub-pixel convergence stop criterion ||Δp|| < 0.005 px */
  CONVERGENCE_EPS_PX: 0.005,
  /** Maximum allowed excursion from coarse ZNCC basin of attraction (px) */
  MAX_EXCURSION_PX: 3.5,
  /** Maximum single-iteration Newton step clamp (px) to prevent overshoot */
  MAX_SINGLE_STEP_PX: 1.5,
  /** Minimum 2x2 Hessian determinant rejecting flat/zero-texture patches */
  MIN_HESSIAN_DET: 1e-4,
  /** Minimum smallest Hessian eigenvalue λ_min rejecting 1D edges / calibration ruler bars */
  MIN_HESSIAN_LAMBDA_MIN: 8.0,
  /** Maximum Hessian eigenvalue ratio λ_max / λ_min (condition number) rejecting aperture-problem edges */
  MAX_HESSIAN_COND: 45.0,
  /** Relative residual improvement tolerance for accepting final IC-LK step */
  MAX_RESIDUAL_GROWTH_RATIO: 1.35,
});

export const FB_CONSISTENCY_CONSTANTS = Object.freeze({
  /** Forward-Backward error ≤ 1.5 px is eligible for High-Confidence (Green) lock */
  LOCKED_MAX_PX: 1.5,
  /** 1.5 < FB-error ≤ 3.5 px downgrades to Amber Low-Conf and continues tracking without freezing */
  LOW_CONF_MAX_PX: 3.5,
  /** Hard rejection threshold (px): only hard-reject if ALSO forward zncc < 0.78 OR psr < 4.5 OR fbCorr < 0.35 */
  REJECT_THRESHOLD_PX: 3.5,
  /** Local reverse search radius around p_t (= p_{t+1} - Δ) when verifying P_{t+1} inside frame t */
  REVERSE_SEARCH_RADIUS_PX: 8,
  /** Minimum reverse normalized correlation score for valid backward match */
  MIN_REVERSE_CORR: 0.35,
  /** Forward ZNCC threshold above which strong forward lock downgrades to Amber instead of hard rejection */
  STRONG_FORWARD_ZNCC: 0.78,
  /** Forward PSR threshold above which strong forward lock downgrades to Amber instead of hard rejection */
  STRONG_FORWARD_PSR: 4.5,
});

export const CONFIDENCE_GATE_CONSTANTS = Object.freeze({
  /** Default minimum ZNCC/hybrid score for Green Locked status */
  DEFAULT_LOCKED_ZNCC: 0.72,
  /** Below 0.45 is Red Occluded/Lost */
  DEFAULT_LOST_ZNCC: 0.45,
  /** Hard PSR floor: PSR < 3.0 is NEVER labeled high-confidence green */
  HARD_MIN_LOCKED_PSR: 3.0,
  /** Zero-drift template governance: anchored blend T_curr = 0.85 * T_canon + 0.15 * T_recent */
  ANCHORED_CANONICAL_WEIGHT: 0.85,
  ANCHORED_RECENT_WEIGHT: 0.15,
  /** Strict gates required before updating T_recent */
  ADAPT_MIN_ZNCC: 0.82,
  ADAPT_MIN_PSR: 5.0,
  ADAPT_MAX_FB_ERROR_PX: 0.4,
  /** Minimum canonical t0 anchor correlation required during adaptation */
  ADAPT_MIN_CANONICAL_ZNCC: 0.55,
  /** Search gate edge proximity ratio triggering 2-stage dynamic expansion */
  GATE_EDGE_TRIGGER_RATIO: 0.85,
  /** Dynamic recovery expansion factors (stage 1 -> stage 2) */
  EXPANSION_FACTORS: [1.8, 2.8] as readonly number[],
  /** Maximum dynamic search radius cap (px) */
  MAX_DYNAMIC_SEARCH_RADIUS_PX: 220,
});

export const BG_SUPPRESSION_CONSTANTS = Object.freeze({
  /** Number of evenly spaced frames sampled across clip to compute temporal median background */
  SAMPLE_FRAME_COUNT: 7,
  /** Global median |I_t - I_{t-1}| above 4.5 luma units indicates panning/handheld camera */
  CAMERA_PAN_MEDIAN_MAD: 4.5,
  /** Foreground residual energy threshold (luma units) for adaptive mask boost */
  FG_ENERGY_THRESHOLD: 10.0,
  /** Minimum background weight floor inside template disk to keep Jacobian well-conditioned */
  FG_WEIGHT_FLOOR: 0.04,
  /** Spatial grid size for fast O(1) camera pan detection */
  PAN_GRID_W: 24,
  PAN_GRID_H: 18,
});

export const KINEMATIC_AUDIT_CONSTANTS = Object.freeze({
  /** Half-window of neighboring high-confidence frames for local 2nd-order polynomial fit */
  NEIGHBOR_HALF_WINDOW: 3,
  /** Minimum neighbors required to fit local quadratic trajectory */
  MIN_FIT_NEIGHBORS: 4,
  /** Minimum absolute residual (px) to flag an isolated kinematic outlier spike */
  MIN_OUTLIER_RESIDUAL_PX: 2.0,
  /** MAD multiplier above local noise floor for flagging isolated spikes */
  OUTLIER_MAD_MULTIPLIER: 3.5,
});

export const ROI_EXTRACTION_CONSTANTS = Object.freeze({
  /** Extra pixel safety margin around search gate + template radius during ROI-only extraction */
  SAFETY_MARGIN_PX: 20,
  /** Minimum ROI dimension (px) to preserve clean border padding for Sobel/IC-LK */
  MIN_ROI_DIM_PX: 64,
});
