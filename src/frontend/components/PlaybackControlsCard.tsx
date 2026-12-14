import { useEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { clamp } from '../../utils/math';
import { formatPlaybackClock, PLAYBACK_SKIP_SEC, PLAYBACK_SPEEDS } from '../lib/playback';
import type { PlaybackMode } from '../types';

/**
 * Floating playback control card rendered above the timeline for timelapse, trace, and heatmap modes.
 */

interface PlaybackControlsCardProps {
  mode: PlaybackMode;
  label?: string;
  progress: number;
  elapsedSec: number;
  durationSec: number;
  paused: boolean;
  speed: number;
  waitingForMap: boolean;
  onTogglePause: () => void;
  onSkip: (deltaSec: number) => void;
  onSeekProgress: (progress: number) => void;
  onSpeedChange: (speed: number) => void;
  onExit: () => void;
}

const EXIT_LABELS: Record<PlaybackMode, string> = {
  timelapse: 'Exit timelapse',
  trace: 'Exit trace',
  heatmap: 'Exit heatmap',
};

export function PlaybackControlsCard({
  mode,
  label,
  progress,
  elapsedSec,
  durationSec,
  paused,
  speed,
  waitingForMap,
  onTogglePause,
  onSkip,
  onSeekProgress,
  onSpeedChange,
  onExit,
}: PlaybackControlsCardProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef(onTogglePause);
  toggleRef.current = onTogglePause;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.code === 'Space' || e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        toggleRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const seekFromClientX = (clientX: number) => {
    const el = barRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    onSeekProgress(clamp((clientX - rect.left) / rect.width, 0, 1));
  };

  const handleBarPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    seekFromClientX(e.clientX);
  };

  const handleBarPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    seekFromClientX(e.clientX);
  };

  const pct = clamp(progress, 0, 1) * 100;

  return (
    <div className="pointer-events-auto absolute bottom-3 left-1/2 z-[400] w-[min(560px,calc(100%-17rem))] -translate-x-1/2 border border-slate-300 bg-white px-3 py-2 shadow-sm">
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] leading-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold text-slate-800">{label ?? mode}</span>
          {waitingForMap && (
            <span className="font-mono text-[10px] text-amber-700">Loading map...</span>
          )}
        </div>
        <span className="shrink-0 font-mono text-[11px] text-slate-500 tabular-nums">
          {formatPlaybackClock(elapsedSec)} / {formatPlaybackClock(durationSec)}
        </span>
      </div>

      <div
        ref={barRef}
        role="slider"
        tabIndex={0}
        aria-label="Playback progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        onPointerDown={handleBarPointerDown}
        onPointerMove={handleBarPointerMove}
        className="relative mb-2 h-2.5 w-full cursor-pointer border border-slate-300 bg-slate-100"
      >
        <div className="h-full bg-slate-900" style={{ width: `${pct}%` }} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onSkip(-PLAYBACK_SKIP_SEC)}
            title={`Back ${PLAYBACK_SKIP_SEC}s`}
            aria-label={`Back ${PLAYBACK_SKIP_SEC} seconds`}
            className="skyeye-btn flex h-7 w-7 items-center justify-center"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onTogglePause}
            title={paused ? 'Play (Space / K)' : 'Pause (Space / K)'}
            aria-label={paused ? 'Play' : 'Pause'}
            className="skyeye-btn-dark flex h-7 w-8 items-center justify-center"
          >
            {paused ? (
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={() => onSkip(PLAYBACK_SKIP_SEC)}
            title={`Forward ${PLAYBACK_SKIP_SEC}s`}
            aria-label={`Forward ${PLAYBACK_SKIP_SEC} seconds`}
            className="skyeye-btn flex h-7 w-7 items-center justify-center"
          >
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <select
            aria-label="Playback speed"
            value={speed}
            onChange={(e) => onSpeedChange(Number(e.target.value))}
            className="skyeye-btn h-7 px-2 font-mono text-xs font-medium"
          >
            {PLAYBACK_SPEEDS.map((opt) => (
              <option key={opt} value={opt}>
                {opt}x
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={onExit}
            className="skyeye-btn-danger h-7 px-2.5 text-xs font-medium whitespace-nowrap"
          >
            {EXIT_LABELS[mode]}
          </button>
        </div>
      </div>
    </div>
  );
}
