import React, { useEffect, useRef, useState } from 'react';

export interface PlotPlayheadOverlayProps {
  /** Active X value at currentFrame (null hides overlay) */
  xVal: number | null;
  /** Optional active Y value at currentFrame for highlighting the active dot */
  yVal?: number | null;
  /** Exact visible X domain [min, max] */
  xDomain: [number, number];
  /** Optional visible Y domain [min, max] for placing the active dot */
  yDomain?: [number, number] | null;
  /** Monotonic key that changes when static chart geometry/config changes */
  layoutKey?: string | number;
  /** Dot fill color (default crimson #DC2626) */
  dotColor?: string;
}

interface PlotRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Lightweight Dynamic Playhead Overlay rendered ABOVE a Memoized Static Trace Layer.
 * Moves a single vertical cursor line and optional highlighted active dot on `currentFrame`
 * changes without triggering any Recharts SVG tree re-render during 30–60 fps video playback.
 */
export const PlotPlayheadOverlay: React.FC<PlotPlayheadOverlayProps> = React.memo(
  ({ xVal, yVal = null, xDomain, yDomain = null, layoutKey = 0, dotColor = '#DC2626' }) => {
    const overlayRef = useRef<HTMLDivElement | null>(null);
    const [plotRect, setPlotRect] = useState<PlotRect | null>(null);

    useEffect(() => {
      const el = overlayRef.current;
      const parent = el?.parentElement;
      if (!parent) return;

      const measureGrid = () => {
        const parentBox = parent.getBoundingClientRect();
        if (parentBox.width <= 0 || parentBox.height <= 0) return;

        // Locate Recharts cartesian grid or clip-path rect for pixel-exact plot area alignment
        const gridEl =
          parent.querySelector<SVGGElement>('.recharts-cartesian-grid') ||
          parent.querySelector<SVGRectElement>('clipPath rect');
        if (gridEl) {
          const gridBox = gridEl.getBoundingClientRect();
          if (gridBox.width > 10 && gridBox.height > 10) {
            setPlotRect({
              left: gridBox.left - parentBox.left,
              top: gridBox.top - parentBox.top,
              width: gridBox.width,
              height: gridBox.height,
            });
            return;
          }
        }
        // Deterministic fallback margins matching standard Recharts axis gutters
        setPlotRect({
          left: Math.min(60, parentBox.width * 0.15),
          top: 10,
          width: Math.max(10, parentBox.width - 80),
          height: Math.max(10, parentBox.height - 34),
        });
      };

      let rafId = requestAnimationFrame(measureGrid);
      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => {
          cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(measureGrid);
        });
        ro.observe(parent);
      }

      return () => {
        cancelAnimationFrame(rafId);
        ro?.disconnect();
      };
    }, [layoutKey]);

    if (
      !plotRect ||
      xVal === null ||
      !Number.isFinite(xVal) ||
      !Number.isFinite(xDomain[0]) ||
      !Number.isFinite(xDomain[1])
    ) {
      return <div ref={overlayRef} className="pointer-events-none absolute inset-0 z-10" />;
    }

    const xSpan = xDomain[1] - xDomain[0];
    if (xSpan <= 1e-12) {
      return <div ref={overlayRef} className="pointer-events-none absolute inset-0 z-10" />;
    }

    const xFrac = (xVal - xDomain[0]) / xSpan;
    if (xFrac < -0.02 || xFrac > 1.02) {
      return <div ref={overlayRef} className="pointer-events-none absolute inset-0 z-10" />;
    }
    const clampedXFrac = Math.min(1, Math.max(0, xFrac));
    const cursorX = plotRect.left + clampedXFrac * plotRect.width;

    let dotY: number | null = null;
    if (
      yVal !== null &&
      Number.isFinite(yVal) &&
      yDomain &&
      Number.isFinite(yDomain[0]) &&
      Number.isFinite(yDomain[1]) &&
      yDomain[1] - yDomain[0] > 1e-12
    ) {
      const yFrac = (yVal - yDomain[0]) / (yDomain[1] - yDomain[0]);
      if (yFrac >= -0.05 && yFrac <= 1.05) {
        dotY = plotRect.top + (1 - Math.min(1, Math.max(0, yFrac))) * plotRect.height;
      }
    }

    return (
      <div
        ref={overlayRef}
        aria-hidden="true"
        data-plot-playhead-overlay="true"
        className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
      >
        <div
          style={{
            position: 'absolute',
            top: plotRect.top,
            height: plotRect.height,
            left: 0,
            width: 0,
            borderLeft: '1.5px dashed #DC2626',
            transform: `translate3d(${cursorX.toFixed(2)}px, 0, 0)`,
            willChange: 'transform',
          }}
        />
        {dotY !== null && (
          <div
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              width: 10,
              height: 10,
              borderRadius: '9999px',
              backgroundColor: dotColor,
              border: '1.5px solid #FFFFFF',
              boxShadow: '0 0 0 1px rgba(15, 23, 42, 0.25)',
              transform: `translate3d(${(cursorX - 5).toFixed(2)}px, ${(dotY - 5).toFixed(2)}px, 0)`,
              willChange: 'transform',
            }}
          />
        )}
      </div>
    );
  }
);
PlotPlayheadOverlay.displayName = 'PlotPlayheadOverlay';
