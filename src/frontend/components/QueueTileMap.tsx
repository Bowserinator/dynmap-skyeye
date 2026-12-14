import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import { getParentTile } from '../../utils/tiles';
import { createDynmapCrs, dynmapTileLatLngBounds, MAX_OVERZOOM, worldToLeafletLatLng } from '../lib/dynmapCrs';
import { resolveWorldAndMap } from '../lib/worldUtils';
import { createDynmapTileLayer } from '../lib/dynmapTileLayer';
import type { QueueTilesApiResponse, WorldsApiResponse } from '../types';

/**
 * Pannable, zoomable map of the archived tiles with queued tiles overlaid in translucent red.
 */

const QUEUE_COLOR = '#dc2626';

interface MapSelection {
  world: string;
  map: string;
}

interface QueueTileMapProps {
  refreshToken: number;
  preferred: MapSelection | null;
}

export function QueueTileMap({ refreshToken, preferred }: QueueTileMapProps) {
  const [worldsData, setWorldsData] = useState<WorldsApiResponse | null>(null);
  const [selection, setSelection] = useState<MapSelection | null>(null);
  const [tileData, setTileData] = useState<{ key: string; resp: QueueTilesApiResponse } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const overlayRef = useRef<L.LayerGroup | null>(null);
  const fittedRef = useRef(false);

  const worldMeta = worldsData?.worlds.find((w) => w.name === selection?.world) ?? null;
  const mapMeta = worldMeta?.maps.find((m) => m.name === selection?.map) ?? null;
  const selectionKey = selection ? `${selection.world}\0${selection.map}` : '';

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/worlds');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as WorldsApiResponse;
        if (cancelled) return;
        setWorldsData(json);
        setSelection((prev) => {
          if (prev) return prev;
          const resolved = resolveWorldAndMap(json);
          return resolved ? { world: resolved.world.name, map: resolved.map.name } : null;
        });
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (preferred) setSelection(preferred);
  }, [preferred?.world, preferred?.map]);

  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    const key = selectionKey;
    void (async () => {
      try {
        const params = new URLSearchParams({ world: selection.world, map: selection.map });
        const res = await fetch(`/api/queue/tiles?${params.toString()}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const resp = (await res.json()) as QueueTilesApiResponse;
        setTileData({ key, resp });
        setError(null);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => controller.abort();
  }, [selectionKey, refreshToken]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !worldMeta || !mapMeta) return;

    const { crs, proj, mapZoomOut } = createDynmapCrs(mapMeta);
    const maxZoom = mapZoomOut + MAX_OVERZOOM;
    const tileTime = Date.now();
    fittedRef.current = false;

    const map = L.map(container, {
      crs,
      center: worldToLeafletLatLng(proj, worldMeta.center.x, worldMeta.sealevel, worldMeta.center.z),
      zoom: Math.max(0, mapZoomOut - 2),
      minZoom: 0,
      maxZoom,
      attributionControl: false,
      preferCanvas: true,
    });

    const tiles = createDynmapTileLayer({
      world: worldMeta.name,
      map: mapMeta.name,
      mapZoomOut,
      getTime: () => tileTime,
    });
    tiles.layer.addTo(map);
    overlayRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    return () => {
      tiles.dispose();
      map.remove();
      mapRef.current = null;
      overlayRef.current = null;
    };
  }, [worldMeta?.name, mapMeta?.name]);

  useEffect(() => {
    const map = mapRef.current;
    const overlay = overlayRef.current;
    if (!map || !overlay) return;

    overlay.clearLayers();
    if (!tileData || tileData.key !== selectionKey) return;

    const tiles = tileData.resp.tiles;
    const maxZoom = tiles.reduce((m, t) => Math.max(m, t[0]), 0);
    const containsQueued = new Set<string>();
    for (const [zoom, x, y] of tiles) {
      let parent = { zoom, x, y };
      while (parent.zoom < maxZoom) {
        parent = getParentTile(parent.zoom, parent.x, parent.y);
        if (containsQueued.has(`${parent.zoom}:${parent.x}:${parent.y}`)) break;
        containsQueued.add(`${parent.zoom}:${parent.x}:${parent.y}`);
      }
    }

    // Tiles that contain other queued tiles are outlined only, so coarse tiles don't flood the map
    const sorted = [...tiles].sort((a, b) => b[0] - a[0]);
    let extent: L.LatLngBounds | null = null;
    for (const [zoom, x, y] of sorted) {
      const bounds = dynmapTileLatLngBounds({ zoom, x, y });
      const isContainer = containsQueued.has(`${zoom}:${x}:${y}`);
      L.rectangle(bounds, {
        color: QUEUE_COLOR,
        weight: 1,
        opacity: isContainer ? 0.45 : 0.8,
        fillColor: QUEUE_COLOR,
        fillOpacity: isContainer ? 0 : 0.35,
        interactive: false,
      }).addTo(overlay);
      extent = extent
        ? extent.extend(bounds)
        : L.latLngBounds(bounds.getSouthWest(), bounds.getNorthEast());
    }

    if (extent && !fittedRef.current) {
      fittedRef.current = true;
      map.fitBounds(extent, { padding: [24, 24] });
    }
  }, [tileData, selectionKey, worldMeta?.name, mapMeta?.name]);

  const current = tileData && tileData.key === selectionKey ? tileData.resp : null;

  return (
    <div className="border border-slate-300 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-2.5">
        <h2 className="text-xs font-semibold text-slate-900">
          Queue Map
          {current && (
            <span className="ml-2 font-mono font-normal text-slate-500">
              {current.total.toLocaleString()} queued
              {current.truncated ? `, showing first ${current.tiles.length.toLocaleString()}` : ''}
            </span>
          )}
        </h2>

        {worldsData && selection && (
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="flex items-center gap-1.5">
              <span className="font-medium text-slate-600">World:</span>
              <select
                value={selection.world}
                onChange={(e) => {
                  const world = worldsData.worlds.find((w) => w.name === e.target.value);
                  if (world && world.maps.length > 0) {
                    setSelection({ world: world.name, map: world.maps[0].name });
                  }
                }}
                className="border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              >
                {worldsData.worlds.map((w) => (
                  <option key={w.name} value={w.name}>
                    {w.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              <span className="font-medium text-slate-600">Map:</span>
              <select
                value={selection.map}
                onChange={(e) => setSelection({ world: selection.world, map: e.target.value })}
                className="border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              >
                {(worldMeta?.maps ?? []).map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.title}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </div>

      {error && <div className="border-b border-red-300 bg-red-50 px-4 py-2 text-xs text-red-700">{error}</div>}

      {worldsData && !selection ? (
        <div className="px-4 py-6 text-center text-xs text-slate-500">No maps available.</div>
      ) : (
        <div ref={containerRef} className="h-[480px] w-full" />
      )}
    </div>
  );
}
