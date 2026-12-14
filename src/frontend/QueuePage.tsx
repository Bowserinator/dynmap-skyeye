import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { QueueTileMap } from './components/QueueTileMap';
import type { QueueApiResponse } from './types';

function formatTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString();
}

const REASON_LABELS: Record<string, string> = {
  unprobed_root: 'Unprobed root',
  unprobed_child: 'Unprobed child',
  missing_404: 'Missing (404)',
  checked_no_record: 'Checked, no record',
  dirty_event: 'Live tile event',
  first_discovery: 'Initial sweep',
  full_sweep: 'Full sweep',
  sweep_wilderness: 'Wilderness sweep',
  sweep_claimed: 'Claimed sweep',
  claim_reeval: 'Claim zoom expansion',
};

export function QueuePage() {
  const [data, setData] = useState<QueueApiResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [worldFilter, setWorldFilter] = useState('');
  const [mapFilter, setMapFilter] = useState('');
  const [reasonFilter, setReasonFilter] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);

  const loadQueue = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (worldFilter) params.set('world', worldFilter);
      if (mapFilter) params.set('map', mapFilter);
      if (reasonFilter) params.set('reason', reasonFilter);
      params.set('limit', '500');
      const res = await fetch(`/api/queue?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as QueueApiResponse;
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [worldFilter, mapFilter, reasonFilter]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      void loadQueue();
    }, 5000);
    return () => window.clearInterval(id);
  }, [autoRefresh, loadQueue]);

  const worldOptions = useMemo(() => {
    if (!data) return [];
    return Array.from(new Set(data.maps.map((m) => m.world)));
  }, [data]);

  const mapOptions = useMemo(() => {
    if (!data) return [];
    return Array.from(
      new Set(
        data.maps
          .filter((m) => !worldFilter || m.world === worldFilter)
          .map((m) => m.map)
      )
    );
  }, [data, worldFilter]);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border border-slate-300 bg-white px-4 py-3">
          <div>
            <h1 className="text-base font-semibold text-slate-900">Tile Download Queue</h1>
            <div className="font-mono text-xs text-slate-500">
              {data
                ? `Captured ${formatTime(data.capturedAt)} · Mode: ${data.mode} · Dirty queue: ${data.dirtyQueueCount} · Active sweeps: ${data.activeSweepCount}`
                : 'Loading queue state...'}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs leading-4 text-slate-700 select-none">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="skyeye-checkbox"
              />
              <span>Auto-refresh (5s)</span>
            </label>
            <button
              type="button"
              onClick={() => void loadQueue()}
              className="skyeye-btn inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>

        {error && (
          <div className="border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-700">
            Failed to load queue state: {error}
          </div>
        )}

        {data && (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {data.maps.map((m) => {
                const selected = worldFilter === m.world && mapFilter === m.map;
                return (
                  <button
                    key={`${m.world}/${m.map}`}
                    type="button"
                    onClick={() => {
                      if (selected) {
                        setWorldFilter('');
                        setMapFilter('');
                      } else {
                        setWorldFilter(m.world);
                        setMapFilter(m.map);
                      }
                    }}
                    className={`p-3 text-left ${
                      selected ? 'skyeye-btn-dark' : 'skyeye-btn'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">
                        {m.worldTitle} / {m.mapTitle}
                      </span>
                      <span className="font-mono text-[11px] opacity-75">z{m.mapzoomout}</span>
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-xs tabular-nums">
                      <div>
                        <span className="opacity-70">Queued: </span>
                        <span className="font-semibold">{m.queuedCount}</span>
                      </div>
                      <div>
                        <span className="opacity-70">Missing: </span>
                        <span className="font-semibold">{m.notDownloadedCount}</span>
                      </div>
                      <div>
                        <span className="opacity-70">Downloaded: </span>
                        <span>{m.downloadedCount}</span>
                      </div>
                      <div>
                        <span className="opacity-70">Roots: </span>
                        <span>{m.expectedRootCount}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            {data.activeSweeps.length > 0 && (
              <div className="border border-slate-300 bg-white">
                <div className="border-b border-slate-200 px-4 py-2 text-xs font-semibold text-slate-900">
                  Active Sweeps ({data.activeSweeps.length})
                </div>
                <div className="divide-y divide-slate-200">
                  {data.activeSweeps.map((sw, idx) => (
                    <div
                      key={`${sw.world}/${sw.map}/${idx}`}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 font-mono text-xs"
                    >
                      <div>
                        <span className="font-semibold text-slate-900">
                          {sw.world} / {sw.map}
                        </span>{' '}
                        <span className="text-slate-500">
                          ({REASON_LABELS[sw.reason] ?? sw.reason})
                        </span>
                      </div>
                      <div className="text-slate-700 tabular-nums">
                        Pending: {sw.pendingCount} · Probed: {sw.stats.probed} · Fetched:{' '}
                        {sw.stats.fetched} · Errors: {sw.stats.errors}
                        {sw.currentTile
                          ? ` · Current: z${sw.currentTile.zoom} (${sw.currentTile.x}, ${sw.currentTile.y})`
                          : ''}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <QueueTileMap
              refreshToken={data.capturedAt}
              preferred={worldFilter && mapFilter ? { world: worldFilter, map: mapFilter } : null}
            />

            <div className="flex flex-wrap items-center gap-3 border border-slate-300 bg-white px-4 py-2.5 text-xs">
              <label className="flex items-center gap-1.5">
                <span className="font-medium text-slate-600">World:</span>
                <select
                  value={worldFilter}
                  onChange={(e) => {
                    setWorldFilter(e.target.value);
                    setMapFilter('');
                  }}
                  className="border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                >
                  <option value="">All worlds</option>
                  {worldOptions.map((w) => (
                    <option key={w} value={w}>
                      {w}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-1.5">
                <span className="font-medium text-slate-600">Map:</span>
                <select
                  value={mapFilter}
                  onChange={(e) => setMapFilter(e.target.value)}
                  className="border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                >
                  <option value="">All maps</option>
                  {mapOptions.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-1.5">
                <span className="font-medium text-slate-600">Not-downloaded reason:</span>
                <select
                  value={reasonFilter}
                  onChange={(e) => setReasonFilter(e.target.value)}
                  className="border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                >
                  <option value="">All reasons</option>
                  <option value="unprobed_root">Unprobed root</option>
                  <option value="unprobed_child">Unprobed child</option>
                  <option value="missing_404">Missing (404)</option>
                  <option value="checked_no_record">Checked, no record</option>
                </select>
              </label>

              {(worldFilter || mapFilter || reasonFilter) && (
                <button
                  type="button"
                  onClick={() => {
                    setWorldFilter('');
                    setMapFilter('');
                    setReasonFilter('');
                  }}
                  className="skyeye-btn px-2.5 py-1 text-xs font-medium"
                >
                  Clear filters
                </button>
              )}
            </div>

            <div className="border border-slate-300 bg-white">
              <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5">
                <h2 className="text-xs font-semibold text-slate-900">
                  Queued for Download ({data.queued.length}
                  {data.queuedTruncated ? '+' : ''})
                </h2>
                {data.mode === 'standalone' && (
                  <span className="font-mono text-[11px] text-slate-500">
                    Read-only API mode (no live ingest queue attached)
                  </span>
                )}
              </div>
              {data.queued.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-slate-500">
                  No tiles currently queued for download.
                </div>
              ) : (
                <div className="max-h-80 overflow-auto">
                  <table className="w-full border-collapse text-left font-mono text-xs">
                    <thead className="sticky top-0 bg-slate-100 text-[11px] text-slate-600">
                      <tr>
                        <th className="border-b border-slate-200 px-3 py-1.5">World</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Map</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Zoom</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">X</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Y</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Source</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Reason</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Event Time</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.queued.map((t, i) => (
                        <tr key={`q-${t.world}-${t.map}-${t.zoom}-${t.x}-${t.y}-${i}`}>
                          <td className="px-3 py-1.5">{t.world}</td>
                          <td className="px-3 py-1.5">{t.map}</td>
                          <td className="px-3 py-1.5 tabular-nums">z{t.zoom}</td>
                          <td className="px-3 py-1.5 tabular-nums">{t.x}</td>
                          <td className="px-3 py-1.5 tabular-nums">{t.y}</td>
                          <td className="px-3 py-1.5">{t.source}</td>
                          <td className="px-3 py-1.5 font-sans">
                            {REASON_LABELS[t.reason] ?? t.reason}
                          </td>
                          <td className="px-3 py-1.5">{formatTime(t.eventTs ?? null)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="border border-slate-300 bg-white">
              <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5">
                <h2 className="text-xs font-semibold text-slate-900">
                  Not Downloaded ({data.notDownloadedTotal.toLocaleString()} total
                  {data.notDownloadedTruncated ? `, showing first ${data.notDownloaded.length}` : ''})
                </h2>
              </div>
              {data.notDownloaded.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-slate-500">
                  All expected tiles matching the current filter are downloaded.
                </div>
              ) : (
                <div className="max-h-[480px] overflow-auto">
                  <table className="w-full border-collapse text-left font-mono text-xs">
                    <thead className="sticky top-0 bg-slate-100 text-[11px] text-slate-600">
                      <tr>
                        <th className="border-b border-slate-200 px-3 py-1.5">World</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Map</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Zoom</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">X</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Y</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Status</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Queued</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">HTTP</th>
                        <th className="border-b border-slate-200 px-3 py-1.5">Last Checked</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.notDownloaded.map((t) => (
                        <tr key={`nd-${t.world}-${t.map}-${t.zoom}-${t.x}-${t.y}`}>
                          <td className="px-3 py-1.5">{t.world}</td>
                          <td className="px-3 py-1.5">{t.map}</td>
                          <td className="px-3 py-1.5 tabular-nums">z{t.zoom}</td>
                          <td className="px-3 py-1.5 tabular-nums">{t.x}</td>
                          <td className="px-3 py-1.5 tabular-nums">{t.y}</td>
                          <td className="px-3 py-1.5 font-sans">
                            {REASON_LABELS[t.reason] ?? t.reason}
                          </td>
                          <td className="px-3 py-1.5">{t.inQueue ? 'Yes' : 'No'}</td>
                          <td className="px-3 py-1.5 tabular-nums">{t.lastStatus ?? '—'}</td>
                          <td className="px-3 py-1.5">{formatTime(t.lastChecked)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {loading && !data && (
          <div className="border border-slate-300 bg-white px-4 py-8 text-center text-xs text-slate-500">
            Loading tile queue...
          </div>
        )}
      </div>
    </div>
  );
}
