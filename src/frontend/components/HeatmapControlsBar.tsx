import { useRef, type ReactNode } from 'react';
import { Flame, Grid3x3, Mountain } from 'lucide-react';
import { clamp } from '../../utils/math';
import { HEATMAP_RESOLUTION_STEPS } from '../lib/playback';

/**
 * Vertical threshold scale and grid resolution sliders displayed on the left during heatmap playback.
 */

interface HeatmapControlsBarProps {
  scale: number;
  resolution: number;
  bgOpacity: number;
  onBgOpacityChange: (opacity: number) => void;
  onScaleChange: (scale: number) => void;
  onResolutionChange: (cellSize: number) => void;
}

const MIN_LOG_SCALE = -1;
const MAX_LOG_SCALE = 1;

interface VerticalBarProps {
  icon: ReactNode;
  title: string;
  fraction: number;
  valueLabel: string;
  onChangeFraction: (f: number) => void;
}

function VerticalBar({ icon, title, fraction, valueLabel, onChangeFraction }: VerticalBarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);

  const updateFromClientY = (clientY: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) return;
    onChangeFraction(clamp(1 - (clientY - rect.top) / rect.height, 0, 1));
  };

  return (
    <div
      className="flex flex-col items-center gap-1.5 border border-slate-300 bg-white px-1.5 py-2"
      title={title}
    >
      <div className="text-slate-700" aria-hidden="true">
        {icon}
      </div>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fraction * 100)}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          updateFromClientY(e.clientY);
        }}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          updateFromClientY(e.clientY);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
            e.preventDefault();
            onChangeFraction(clamp(fraction + 0.05, 0, 1));
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
            e.preventDefault();
            onChangeFraction(clamp(fraction - 0.05, 0, 1));
          }
        }}
        className="relative h-32 w-3 cursor-pointer border border-slate-300 bg-slate-100"
      >
        <div
          className="absolute right-0 bottom-0 left-0 bg-slate-900"
          style={{ height: `${clamp(fraction, 0, 1) * 100}%` }}
        />
      </div>
      <span className="font-mono text-[10px] leading-none text-slate-600 tabular-nums">
        {valueLabel}
      </span>
    </div>
  );
}

export function HeatmapControlsBar({
  scale,
  resolution,
  bgOpacity,
  onBgOpacityChange,
  onScaleChange,
  onResolutionChange,
}: HeatmapControlsBarProps) {
  const scaleFraction = clamp(
    (Math.log10(Math.max(0.05, scale)) - MIN_LOG_SCALE) / (MAX_LOG_SCALE - MIN_LOG_SCALE),
    0,
    1
  );

  const resIndex = Math.max(
    0,
    HEATMAP_RESOLUTION_STEPS.indexOf(resolution as (typeof HEATMAP_RESOLUTION_STEPS)[number])
  );
  const resFraction = resIndex / Math.max(1, HEATMAP_RESOLUTION_STEPS.length - 1);

  return (
    <div className="pointer-events-auto flex items-start gap-1.5">
      <VerticalBar
        icon={<Flame className="h-3.5 w-3.5" />}
        title="Threshold scale"
        fraction={scaleFraction}
        valueLabel={`${scale >= 10 ? scale.toFixed(0) : scale.toFixed(1)}x`}
        onChangeFraction={(f) => {
          const next = Math.pow(10, MIN_LOG_SCALE + f * (MAX_LOG_SCALE - MIN_LOG_SCALE));
          onScaleChange(Math.round(next * 100) / 100);
        }}
      />
      <VerticalBar
        icon={<Grid3x3 className="h-3.5 w-3.5" />}
        title="Grid resolution"
        fraction={resFraction}
        valueLabel={`${resolution}b`}
        onChangeFraction={(f) => {
          const idx = Math.round(f * (HEATMAP_RESOLUTION_STEPS.length - 1));
          onResolutionChange(HEATMAP_RESOLUTION_STEPS[clamp(idx, 0, HEATMAP_RESOLUTION_STEPS.length - 1)]);
        }}
      />
      <VerticalBar
        icon={<Mountain className="h-3.5 w-3.5" />}
        title="Background opacity"
        fraction={bgOpacity}
        valueLabel={`${Math.round(bgOpacity * 100)}%`}
        onChangeFraction={(f) => onBgOpacityChange(Math.round(f * 100) / 100)}
      />
    </div>
  );
}
