import { useEffect, useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import { clamp } from '../../utils/math';
import { formatCompactDateTime, parseCompactDateTime } from '../../utils/time';
import {
  DEFAULT_OUTPUT_DURATION_SEC,
  formatOutputDuration,
  parseOutputDuration,
} from '../lib/playback';
import type { PlaybackMode, PlayerDirectoryItem } from '../types';
import { PlayerHead } from './PlayerHead';

/**
 * Shared range and mode configuration modal for timelapse, player trace, and heatmap playback.
 */

export interface PlaybackSetupSubmit {
  mode: PlaybackMode;
  fromMs: number;
  toMs: number;
  outputDurationSec: number;
  playerId?: number;
  playerName?: string;
  showTrails?: boolean;
  onlyUpdateOnMove?: boolean;
}

interface PlaybackSetupModalProps {
  mode: PlaybackMode;
  minTimeMs: number;
  defaultFromMs: number;
  defaultToMs: number;
  fallbackPlayers: PlayerDirectoryItem[];
  submitting: boolean;
  externalError: string | null;
  onClose: () => void;
  onSubmit: (config: PlaybackSetupSubmit) => void;
}

const MODE_TITLES: Record<PlaybackMode, string> = {
  timelapse: 'Timelapse',
  trace: 'Trace Player',
  heatmap: 'Heatmap',
};

export function PlaybackSetupModal({
  mode,
  minTimeMs,
  defaultFromMs,
  defaultToMs,
  fallbackPlayers,
  submitting,
  externalError,
  onClose,
  onSubmit,
}: PlaybackSetupModalProps) {
  const nowLimit = Date.now();
  const initialFrom = clamp(defaultFromMs, minTimeMs, nowLimit);
  const initialTo = clamp(defaultToMs, initialFrom, nowLimit);

  const [startInput, setStartInput] = useState(() => formatCompactDateTime(initialFrom));
  const [endInput, setEndInput] = useState(() => formatCompactDateTime(initialTo));
  const [outputInput, setOutputInput] = useState(() =>
    formatOutputDuration(DEFAULT_OUTPUT_DURATION_SEC)
  );
  const [error, setError] = useState<string | null>(null);

  const [directory, setDirectory] = useState<PlayerDirectoryItem[]>(fallbackPlayers);
  const [loadingPlayers, setLoadingPlayers] = useState(mode === 'trace');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPlayerId, setSelectedPlayerId] = useState<number | null>(null);
  const [showTrails, setShowTrails] = useState(true);
  const [onlyUpdateOnMove, setOnlyUpdateOnMove] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (mode !== 'trace') return;
    let active = true;
    setLoadingPlayers(true);
    fetch('/api/players/directory')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((body: { players?: PlayerDirectoryItem[] }) => {
        if (!active) return;
        if (body.players && body.players.length > 0) {
          setDirectory(body.players);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingPlayers(false);
      });
    return () => {
      active = false;
    };
  }, [mode]);

  const filteredPlayers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return directory;
    return directory.filter((p) => p.name.toLowerCase().includes(q));
  }, [directory, searchQuery]);

  const clampInputField = (raw: string, setter: (v: string) => void): number | null => {
    const parsed = parseCompactDateTime(raw);
    if (parsed === null) return null;
    const clamped = clamp(parsed, minTimeMs, Date.now());
    setter(formatCompactDateTime(clamped));
    return clamped;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const parsedStart = clampInputField(startInput, setStartInput);
    const parsedEnd = clampInputField(endInput, setEndInput);
    if (parsedStart === null || parsedEnd === null) {
      setError('Enter valid datetimes formatted as YYYYMMDD.HHMMSS.');
      return;
    }

    const fromMs = Math.min(parsedStart, parsedEnd);
    const toMs = Math.max(parsedStart, parsedEnd);
    if (toMs <= fromMs) {
      setError('End time must be after start time.');
      return;
    }

    const outputDurationSec = parseOutputDuration(outputInput);
    if (outputDurationSec === null) {
      setError('Enter a valid output duration formatted as [HH:]MM:SS.');
      return;
    }

    if (mode === 'trace') {
      const selected = directory.find((p) => p.playerId === selectedPlayerId);
      if (!selected) {
        setError('Select a player to trace.');
        return;
      }
      onSubmit({
        mode,
        fromMs,
        toMs,
        outputDurationSec,
        playerId: selected.playerId,
        playerName: selected.name,
        showTrails,
        onlyUpdateOnMove,
      });
      return;
    }

    onSubmit({ mode, fromMs, toMs, outputDurationSec });
  };

  const displayError = error ?? externalError;

  return (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-slate-950/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="playback-modal-title"
        className="w-full max-w-md border border-slate-300 bg-white shadow-lg"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5">
          <h2 id="playback-modal-title" className="text-sm font-semibold text-slate-900">
            {MODE_TITLES[mode]}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="skyeye-btn flex h-6 w-6 items-center justify-center"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-4">
          <div className="space-y-2">
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-slate-800">Range</div>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="block text-[11px] text-slate-500">Start</span>
                  <input
                    type="text"
                    value={startInput}
                    onChange={(e) => setStartInput(e.target.value)}
                    onBlur={() => clampInputField(startInput, setStartInput)}
                    placeholder="YYYYMMDD.HHMMSS"
                    className="w-full border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-[11px] text-slate-500">End</span>
                  <input
                    type="text"
                    value={endInput}
                    onChange={(e) => setEndInput(e.target.value)}
                    onBlur={() => clampInputField(endInput, setEndInput)}
                    placeholder="YYYYMMDD.HHMMSS"
                    className="w-full border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  />
                </label>
              </div>
            </div>

            <label className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-800">Output duration:</span>
              <input
                type="text"
                value={outputInput}
                onChange={(e) => setOutputInput(e.target.value)}
                placeholder="[HH:]MM:SS"
                className="w-28 border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              />
            </label>
          </div>

          {mode === 'trace' && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search player..."
                    aria-label="Search player"
                    className="w-full border border-slate-300 bg-white py-1.5 pr-2.5 pl-8 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  />
                </div>

                <div className="max-h-44 overflow-y-auto border border-slate-200 bg-slate-50 p-1.5">
                  {loadingPlayers && directory.length === 0 ? (
                    <div className="py-4 text-center text-xs text-slate-400">Loading players...</div>
                  ) : filteredPlayers.length === 0 ? (
                    <div className="py-4 text-center text-xs text-slate-400">No players found</div>
                  ) : (
                    <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                      {filteredPlayers.map((p) => {
                        const selected = p.playerId === selectedPlayerId;
                        return (
                          <button
                            key={p.playerId}
                            type="button"
                            onClick={() => setSelectedPlayerId(p.playerId)}
                            className={`flex items-center gap-1.5 px-2 py-1 text-left text-xs ${
                              selected ? 'skyeye-btn-dark' : 'skyeye-btn'
                            }`}
                          >
                            <PlayerHead name={p.name} skin={p.skin} />
                            <span className="truncate">{p.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-800 select-none">
                  <input
                    type="checkbox"
                    checked={showTrails}
                    onChange={(e) => setShowTrails(e.target.checked)}
                    className="skyeye-checkbox"
                  />
                  <span>Show player trails</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-800 select-none">
                  <input
                    type="checkbox"
                    checked={onlyUpdateOnMove}
                    onChange={(e) => setOnlyUpdateOnMove(e.target.checked)}
                    className="skyeye-checkbox"
                  />
                  <span>Only update on move</span>
                </label>
              </div>
            </div>
          )}

          {displayError && (
            <div className="border border-red-300 bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
              {displayError}
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
            <button type="button" onClick={onClose} className="skyeye-btn px-3 py-1.5 text-xs font-medium">
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="skyeye-btn-dark px-3.5 py-1.5 text-xs font-medium"
            >
              {submitting ? 'Loading...' : 'Submit'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
