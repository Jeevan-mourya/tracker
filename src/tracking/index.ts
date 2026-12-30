/**
 * @module tracking
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 *
 * Unified pure-math tracking core barrel exporting constants, zero-allocation scratch
 * buffers, image primitives & 2D integral images, IC-LK sub-pixel Gauss-Newton refiner,
 * Forward-Backward consistency verification, static-camera median background suppression,
 * and zero-phase kinematic consistency auditing.
 */

export * from './trackerConstants';
export * from './scratchBuffers';
export * from './imagePrimitives';
export * from './icLkRefiner';
export * from './backgroundModel';
export * from './kinematicAudit';
