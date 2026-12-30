/**
 * @module autoTrackBoxControls
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Interactive Template & Search Gate Box Geometry, Mouse Drag & Keyboard Arrow-Key Controls
 * @determinism 100% Pure & Deterministic (Zero DOM Dependencies)
 */

import type { AutoTrackerConfig, RoiBox } from '../math/autoTracker';

export type ActiveBoxKind = 'template' | 'search';

export type BoxDragHandle =
  | 'move'
  | 'nw'
  | 'n'
  | 'ne'
  | 'e'
  | 'se'
  | 's'
  | 'sw'
  | 'w';

export interface TemplateBoxState {
  cx: number;
  cy: number;
  width: number;
  height: number;
}

export interface SearchBoxState {
  /** Offset from Template Box center (0, 0 = symmetric around Template) */
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export interface InteractiveBoxState {
  template: TemplateBoxState;
  search: SearchBoxState;
  activeBox: ActiveBoxKind;
}

export interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

export interface BoxHitTarget {
  box: ActiveBoxKind;
  handle: BoxDragHandle;
  cursor: string;
}

export interface BoxKeyboardEventLike {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}

export type BoxKeyboardCommand = 'snap' | 'step_prev' | 'step_next' | 'track_forward';

export interface KeyboardBoxActionResult {
  nextState: InteractiveBoxState;
  handled: boolean;
  command?: BoxKeyboardCommand;
}

export const MIN_TEMPLATE_BOX_SIZE = 12;
export const MAX_TEMPLATE_BOX_SIZE = 180;
export const MIN_SEARCH_EXTRA_PADDING = 8;
export const MAX_SEARCH_BOX_SIZE = 640;

const ROUND_SUBPIXEL = (v: number): number => Math.round(v * 1000) / 1000;

export function handleToCursor(handle: BoxDragHandle): string {
  switch (handle) {
    case 'nw':
    case 'se':
      return 'nwse-resize';
    case 'ne':
    case 'sw':
      return 'nesw-resize';
    case 'n':
    case 's':
      return 'ns-resize';
    case 'e':
    case 'w':
      return 'ew-resize';
    case 'move':
    default:
      return 'move';
  }
}

export function getTemplateRect(state: InteractiveBoxState): BoxRect {
  const w = Math.max(MIN_TEMPLATE_BOX_SIZE, state.template.width);
  const h = Math.max(MIN_TEMPLATE_BOX_SIZE, state.template.height);
  return {
    x: state.template.cx - w * 0.5,
    y: state.template.cy - h * 0.5,
    width: w,
    height: h,
    cx: state.template.cx,
    cy: state.template.cy,
  };
}

export function getSearchRect(state: InteractiveBoxState): BoxRect {
  const w = Math.max(state.template.width + MIN_SEARCH_EXTRA_PADDING, state.search.width);
  const h = Math.max(state.template.height + MIN_SEARCH_EXTRA_PADDING, state.search.height);
  const cx = state.template.cx + state.search.offsetX;
  const cy = state.template.cy + state.search.offsetY;
  return {
    x: cx - w * 0.5,
    y: cy - h * 0.5,
    width: w,
    height: h,
    cx,
    cy,
  };
}

export function getBoxHandles(rect: BoxRect): Array<{ handle: BoxDragHandle; x: number; y: number }> {
  const left = rect.x;
  const right = rect.x + rect.width;
  const top = rect.y;
  const bottom = rect.y + rect.height;
  const midX = rect.cx;
  const midY = rect.cy;
  return [
    { handle: 'nw', x: left, y: top },
    { handle: 'n', x: midX, y: top },
    { handle: 'ne', x: right, y: top },
    { handle: 'e', x: right, y: midY },
    { handle: 'se', x: right, y: bottom },
    { handle: 's', x: midX, y: bottom },
    { handle: 'sw', x: left, y: bottom },
    { handle: 'w', x: left, y: midY },
  ];
}

export function clampInteractiveBoxes(
  state: InteractiveBoxState,
  frameWidth: number,
  frameHeight: number
): InteractiveBoxState {
  const fw = Math.max(MIN_TEMPLATE_BOX_SIZE + 4, frameWidth);
  const fh = Math.max(MIN_TEMPLATE_BOX_SIZE + 4, frameHeight);

  const tplW = Math.max(
    MIN_TEMPLATE_BOX_SIZE,
    Math.min(Math.min(MAX_TEMPLATE_BOX_SIZE, fw - 2), state.template.width)
  );
  const tplH = Math.max(
    MIN_TEMPLATE_BOX_SIZE,
    Math.min(Math.min(MAX_TEMPLATE_BOX_SIZE, fh - 2), state.template.height)
  );

  const halfTplW = tplW * 0.5;
  const halfTplH = tplH * 0.5;
  const cx = ROUND_SUBPIXEL(Math.max(halfTplW, Math.min(fw - halfTplW, state.template.cx)));
  const cy = ROUND_SUBPIXEL(Math.max(halfTplH, Math.min(fh - halfTplH, state.template.cy)));

  const minSearchW = Math.min(fw, tplW + MIN_SEARCH_EXTRA_PADDING);
  const minSearchH = Math.min(fh, tplH + MIN_SEARCH_EXTRA_PADDING);
  const srW = Math.max(minSearchW, Math.min(Math.min(MAX_SEARCH_BOX_SIZE, fw), state.search.width));
  const srH = Math.max(minSearchH, Math.min(Math.min(MAX_SEARCH_BOX_SIZE, fh), state.search.height));

  const halfSrW = srW * 0.5;
  const halfSrH = srH * 0.5;
  const rawSearchCx = cx + state.search.offsetX;
  const rawSearchCy = cy + state.search.offsetY;
  const clampedSearchCx = Math.max(halfSrW, Math.min(fw - halfSrW, rawSearchCx));
  const clampedSearchCy = Math.max(halfSrH, Math.min(fh - halfSrH, rawSearchCy));

  return {
    activeBox: state.activeBox,
    template: {
      cx,
      cy,
      width: ROUND_SUBPIXEL(tplW),
      height: ROUND_SUBPIXEL(tplH),
    },
    search: {
      offsetX: ROUND_SUBPIXEL(clampedSearchCx - cx),
      offsetY: ROUND_SUBPIXEL(clampedSearchCy - cy),
      width: ROUND_SUBPIXEL(srW),
      height: ROUND_SUBPIXEL(srH),
    },
  };
}

export function createInteractiveBoxStateFromCenter(
  cx: number,
  cy: number,
  templateWidth: number,
  templateHeight: number,
  searchWidth: number,
  searchHeight: number,
  frameWidth: number,
  frameHeight: number,
  activeBox: ActiveBoxKind = 'template'
): InteractiveBoxState {
  return clampInteractiveBoxes(
    {
      activeBox,
      template: {
        cx,
        cy,
        width: templateWidth,
        height: templateHeight,
      },
      search: {
        offsetX: 0,
        offsetY: 0,
        width: searchWidth,
        height: searchHeight,
      },
    },
    frameWidth,
    frameHeight
  );
}

/**
 * Hit-tests both the inner Template Box (8 handles + interior move) and outer Search Box
 * (8 handles + top "SEARCH" drag-tab + border move) in native image coordinates.
 */
export function hitTestInteractiveBoxes(
  u: number,
  v: number,
  state: InteractiveBoxState,
  hitRadiusPx: number,
  dragTabWidthPx?: number,
  dragTabHeightPx?: number
): BoxHitTarget | null {
  const tol = Math.max(2, hitRadiusPx);
  const tplRect = getTemplateRect(state);
  const srRect = getSearchRect(state);

  // 1. Template Box 8 resize handles (highest priority when template is small)
  for (const h of getBoxHandles(tplRect)) {
    if (Math.hypot(u - h.x, v - h.y) <= tol) {
      return { box: 'template', handle: h.handle, cursor: handleToCursor(h.handle) };
    }
  }

  // 2. Search Box 8 resize handles
  for (const h of getBoxHandles(srRect)) {
    if (Math.hypot(u - h.x, v - h.y) <= tol) {
      return { box: 'search', handle: h.handle, cursor: handleToCursor(h.handle) };
    }
  }

  // 3. Search Box top "SEARCH" drag-tab
  const tabW = dragTabWidthPx ?? Math.max(44, tol * 6.5);
  const tabH = dragTabHeightPx ?? Math.max(12, tol * 1.9);
  if (
    u >= srRect.x - tol * 0.4 &&
    u <= srRect.x + tabW &&
    v >= srRect.y - tabH &&
    v <= srRect.y + tol * 0.4
  ) {
    return { box: 'search', handle: 'move', cursor: 'move' };
  }

  // 4. Template Box interior move
  if (
    u >= tplRect.x &&
    u <= tplRect.x + tplRect.width &&
    v >= tplRect.y &&
    v <= tplRect.y + tplRect.height
  ) {
    return { box: 'template', handle: 'move', cursor: 'move' };
  }

  // 5. Search Box border strip move (within hit tolerance of any of the 4 edges)
  const nearLeft = Math.abs(u - srRect.x) <= tol && v >= srRect.y - tol && v <= srRect.y + srRect.height + tol;
  const nearRight =
    Math.abs(u - (srRect.x + srRect.width)) <= tol && v >= srRect.y - tol && v <= srRect.y + srRect.height + tol;
  const nearTop = Math.abs(v - srRect.y) <= tol && u >= srRect.x - tol && u <= srRect.x + srRect.width + tol;
  const nearBottom =
    Math.abs(v - (srRect.y + srRect.height)) <= tol && u >= srRect.x - tol && u <= srRect.x + srRect.width + tol;
  if (nearLeft || nearRight || nearTop || nearBottom) {
    return { box: 'search', handle: 'move', cursor: 'move' };
  }

  return null;
}

function resizeRectByHandle(
  rect: BoxRect,
  handle: BoxDragHandle,
  du: number,
  dv: number,
  minW: number,
  minH: number
): { cx: number; cy: number; width: number; height: number } {
  let left = rect.x;
  let right = rect.x + rect.width;
  let top = rect.y;
  let bottom = rect.y + rect.height;

  if (handle === 'nw' || handle === 'w' || handle === 'sw') {
    left = Math.min(right - minW, left + du);
  }
  if (handle === 'ne' || handle === 'e' || handle === 'se') {
    right = Math.max(left + minW, right + du);
  }
  if (handle === 'nw' || handle === 'n' || handle === 'ne') {
    top = Math.min(bottom - minH, top + dv);
  }
  if (handle === 'sw' || handle === 's' || handle === 'se') {
    bottom = Math.max(top + minH, bottom + dv);
  }

  const width = Math.max(minW, right - left);
  const height = Math.max(minH, bottom - top);
  return {
    cx: left + width * 0.5,
    cy: top + height * 0.5,
    width,
    height,
  };
}

/**
 * Applies a mouse drag delta (du, dv) in native image pixels to either the Template Box or Search Box.
 * Moving the Template Box preserves the Search Box's relative offset (offsetX, offsetY).
 * Moving/resizing the Search Box never alters the Template Box center or dimensions.
 */
export function applyBoxDragDelta(
  initialState: InteractiveBoxState,
  target: Pick<BoxHitTarget, 'box' | 'handle'>,
  du: number,
  dv: number,
  frameWidth: number,
  frameHeight: number
): InteractiveBoxState {
  if (target.box === 'template') {
    if (target.handle === 'move') {
      return clampInteractiveBoxes(
        {
          ...initialState,
          activeBox: 'template',
          template: {
            ...initialState.template,
            cx: initialState.template.cx + du,
            cy: initialState.template.cy + dv,
          },
        },
        frameWidth,
        frameHeight
      );
    }

    const resized = resizeRectByHandle(
      getTemplateRect(initialState),
      target.handle,
      du,
      dv,
      MIN_TEMPLATE_BOX_SIZE,
      MIN_TEMPLATE_BOX_SIZE
    );
    // Keep Search Box world center anchored while resizing Template edges
    const prevSrCx = initialState.template.cx + initialState.search.offsetX;
    const prevSrCy = initialState.template.cy + initialState.search.offsetY;
    return clampInteractiveBoxes(
      {
        ...initialState,
        activeBox: 'template',
        template: resized,
        search: {
          ...initialState.search,
          offsetX: prevSrCx - resized.cx,
          offsetY: prevSrCy - resized.cy,
        },
      },
      frameWidth,
      frameHeight
    );
  }

  // Search Box move or 8-handle resize
  if (target.handle === 'move') {
    return clampInteractiveBoxes(
      {
        ...initialState,
        activeBox: 'search',
        search: {
          ...initialState.search,
          offsetX: initialState.search.offsetX + du,
          offsetY: initialState.search.offsetY + dv,
        },
      },
      frameWidth,
      frameHeight
    );
  }

  const minSrW = initialState.template.width + MIN_SEARCH_EXTRA_PADDING;
  const minSrH = initialState.template.height + MIN_SEARCH_EXTRA_PADDING;
  const resizedSr = resizeRectByHandle(
    getSearchRect(initialState),
    target.handle,
    du,
    dv,
    minSrW,
    minSrH
  );
  return clampInteractiveBoxes(
    {
      ...initialState,
      activeBox: 'search',
      search: {
        offsetX: resizedSr.cx - initialState.template.cx,
        offsetY: resizedSr.cy - initialState.template.cy,
        width: resizedSr.width,
        height: resizedSr.height,
      },
    },
    frameWidth,
    frameHeight
  );
}

/**
 * Pure keyboard handler implementing full arrow-key nudging, resizing, Tab focus switching,
 * Search Box re-centering (R), center snapping (S), frame stepping (,/.), and Track Forward (Enter).
 */
export function applyKeyboardBoxAction(
  state: InteractiveBoxState,
  ev: BoxKeyboardEventLike,
  frameWidth: number,
  frameHeight: number
): KeyboardBoxActionResult {
  const key = ev.key;
  const shift = Boolean(ev.shiftKey);
  const alt = Boolean(ev.altKey);
  const ctrlOrMeta = Boolean(ev.ctrlKey || ev.metaKey);

  if (key === 'Tab') {
    return {
      nextState: {
        ...state,
        activeBox: state.activeBox === 'template' ? 'search' : 'template',
      },
      handled: true,
    };
  }

  if (key === 'r' || key === 'R') {
    return {
      nextState: clampInteractiveBoxes(
        {
          ...state,
          search: {
            ...state.search,
            offsetX: 0,
            offsetY: 0,
          },
        },
        frameWidth,
        frameHeight
      ),
      handled: true,
    };
  }

  if (key === 's' || key === 'S') {
    return { nextState: state, handled: true, command: 'snap' };
  }

  if (key === ',') {
    return { nextState: state, handled: true, command: 'step_prev' };
  }

  if (key === '.') {
    return { nextState: state, handled: true, command: 'step_next' };
  }

  if (key === 'Enter') {
    return { nextState: state, handled: true, command: 'track_forward' };
  }

  // Uniform +/- resize of the active box
  if (key === '+' || key === '=' || key === '-' || key === '_') {
    const sign = key === '+' || key === '=' ? 1 : -1;
    const delta = sign * (shift ? 10 : 2);
    if (state.activeBox === 'template') {
      return {
        nextState: clampInteractiveBoxes(
          {
            ...state,
            template: {
              ...state.template,
              width: state.template.width + delta,
              height: state.template.height + delta,
            },
          },
          frameWidth,
          frameHeight
        ),
        handled: true,
      };
    }
    return {
      nextState: clampInteractiveBoxes(
        {
          ...state,
          search: {
            ...state.search,
            width: state.search.width + delta,
            height: state.search.height + delta,
          },
        },
        frameWidth,
        frameHeight
      ),
      handled: true,
    };
  }

  // Arrow keys: Move (default / Shift=10px / Alt=0.25px on Template) OR Resize (Ctrl+Arrow = 2px / Ctrl+Shift = 10px)
  const isArrow =
    key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown';
  if (!isArrow) {
    return { nextState: state, handled: false };
  }

  if (ctrlOrMeta) {
    const step = shift ? 10 : 2;
    const dw = key === 'ArrowRight' ? step : key === 'ArrowLeft' ? -step : 0;
    const dh = key === 'ArrowDown' ? step : key === 'ArrowUp' ? -step : 0;
    if (state.activeBox === 'template') {
      return {
        nextState: clampInteractiveBoxes(
          {
            ...state,
            template: {
              ...state.template,
              width: state.template.width + dw,
              height: state.template.height + dh,
            },
          },
          frameWidth,
          frameHeight
        ),
        handled: true,
      };
    }
    return {
      nextState: clampInteractiveBoxes(
        {
          ...state,
          search: {
            ...state.search,
            width: state.search.width + dw,
            height: state.search.height + dh,
          },
        },
        frameWidth,
        frameHeight
      ),
      handled: true,
    };
  }

  const moveStep =
    alt && state.activeBox === 'template' ? 0.25 : shift ? 10 : 1;
  const dx = key === 'ArrowRight' ? moveStep : key === 'ArrowLeft' ? -moveStep : 0;
  const dy = key === 'ArrowDown' ? moveStep : key === 'ArrowUp' ? -moveStep : 0;

  if (state.activeBox === 'template') {
    return {
      nextState: clampInteractiveBoxes(
        {
          ...state,
          template: {
            ...state.template,
            cx: state.template.cx + dx,
            cy: state.template.cy + dy,
          },
        },
        frameWidth,
        frameHeight
      ),
      handled: true,
    };
  }

  return {
    nextState: clampInteractiveBoxes(
      {
        ...state,
        search: {
          ...state.search,
          offsetX: state.search.offsetX + dx,
          offsetY: state.search.offsetY + dy,
        },
      },
      frameWidth,
      frameHeight
    ),
    handled: true,
  };
}

export function templateBoxToRoiBox(template: TemplateBoxState): RoiBox {
  return {
    x: ROUND_SUBPIXEL(template.cx - template.width * 0.5),
    y: ROUND_SUBPIXEL(template.cy - template.height * 0.5),
    width: ROUND_SUBPIXEL(template.width),
    height: ROUND_SUBPIXEL(template.height),
  };
}

export function interactiveBoxesToTrackerConfigPatch(
  state: InteractiveBoxState
): Partial<AutoTrackerConfig> {
  const templateRadius = Math.max(
    5,
    Math.min(48, Math.round(Math.max(state.template.width, state.template.height) * 0.5))
  );
  const searchRadius = Math.max(
    8,
    Math.min(260, Math.round(Math.max(state.search.width, state.search.height) * 0.5))
  );
  return {
    templateRadius,
    templateWidth: Math.round(state.template.width),
    templateHeight: Math.round(state.template.height),
    searchRadius,
    searchWidth: Math.round(state.search.width),
    searchHeight: Math.round(state.search.height),
    searchOffsetX: Math.round(state.search.offsetX),
    searchOffsetY: Math.round(state.search.offsetY),
  };
}
