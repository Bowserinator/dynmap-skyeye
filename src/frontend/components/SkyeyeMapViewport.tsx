import { useEffect, useRef } from 'react';
import L from 'leaflet';
import { clamp } from '../../utils/math';
import { DEFAULT_SEALEVEL, type DynmapProjection } from '../../utils/projection';
import { escapeHtml, unescapeHtml } from '../../utils/strings';
import { formatCompactDuration, SECOND_MS } from '../../utils/time';
import {
  createDynmapCrs,
  leafletLatLngToWorld,
  MAX_OVERZOOM,
  MAX_UNDERZOOM,
  worldToLeafletLatLng,
} from '../lib/dynmapCrs';
import { createDynmapTileLayer } from '../lib/dynmapTileLayer';
import { DEFAULT_HEATMAP_BG_OPACITY, heatmapGradientColor } from '../lib/playback';
import { sanitizePopupHtml } from '../lib/sanitizeHtml';
import type {
  HeatmapCellItem,
  LayerToggles,
  MarkerEntityItem,
  PlayerSnapshotItem,
  PlayerTrackItem,
  SkyeyeMapMetadata,
  SkyeyeWorldMetadata,
} from '../types';

/**
 * Interactive Leaflet map viewport for archived Dynmap tiles and overlays.
 */

export interface CursorWorldCoords {
  x: number;
  z: number;
}

export interface MapFocusSignal {
  nonce: number;
  x: number;
  y: number;
  z: number;
}

export interface PersistentTrailRange {
  startTs: number;
  endTs: number;
}

interface SkyeyeMapViewportProps {
  worldMeta: SkyeyeWorldMetadata;
  mapMeta: SkyeyeMapMetadata;
  selectedTimeMs: number;
  tileTimeMs: number;
  trailWindowMs: number;
  initialCenter: { x: number; z: number };
  initialZoom: number;
  layers: LayerToggles;
  entities: MarkerEntityItem[];
  players: PlayerSnapshotItem[];
  playerValidityMs: number;
  heatmapCells: HeatmapCellItem[];
  heatmapCellSize: number;
  heatmapScale?: number;
  heatmapBgOpacity?: number;
  playerTracks: PlayerTrackItem[];
  persistentTrailRange?: PersistentTrailRange | null;
  panLocked?: boolean;
  followTarget?: { x: number; y: number; z: number } | null;
  onViewChange: (view: { x: number; z: number; zoom: number }) => void;
  onCursorMove: (coords: CursorWorldCoords | null) => void;
  onTilesLoadingChange?: (loading: boolean) => void;
  zoomControlSignal: { nonce: number; delta: number };
  focusSignal: MapFocusSignal;
}

const TRAIL_COLORS = ['#0284c7', '#16a34a', '#d97706', '#dc2626', '#7c3aed', '#0d9488'];
const MAX_PLAYER_STAT = 20;
const CIRCLE_SEGMENTS = 24;
const MIN_GAP_THRESHOLD_MS = 10 * SECOND_MS;

export function SkyeyeMapViewport({
  worldMeta,
  mapMeta,
  selectedTimeMs,
  tileTimeMs,
  trailWindowMs,
  initialCenter,
  initialZoom,
  layers,
  entities,
  players,
  playerValidityMs,
  heatmapCells,
  heatmapCellSize,
  heatmapScale = 1,
  heatmapBgOpacity = DEFAULT_HEATMAP_BG_OPACITY,
  playerTracks,
  persistentTrailRange = null,
  panLocked = false,
  followTarget = null,
  onViewChange,
  onCursorMove,
  onTilesLoadingChange,
  zoomControlSignal,
  focusSignal,
}: SkyeyeMapViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const projRef = useRef<DynmapProjection | null>(null);
  const refreshTilesRef = useRef<((nextT: number) => void) | null>(null);
  const tileTimeRef = useRef<number>(tileTimeMs);
  const lastLoadedTileTimeRef = useRef<number>(tileTimeMs);
  const callbacksRef = useRef({ onViewChange, onCursorMove, onTilesLoadingChange });
  callbacksRef.current = { onViewChange, onCursorMove, onTilesLoadingChange };
  tileTimeRef.current = tileTimeMs;

  const claimsGroupRef = useRef<L.LayerGroup | null>(null);
  const markersGroupRef = useRef<L.LayerGroup | null>(null);
  const playersGroupRef = useRef<L.LayerGroup | null>(null);
  const heatmapGroupRef = useRef<L.LayerGroup | null>(null);
  const trailsGroupRef = useRef<L.LayerGroup | null>(null);
  const canvasRendererRef = useRef<L.Canvas | null>(null);
  const tileLayerRef = useRef<L.GridLayer | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const { crs, proj, mapZoomOut } = createDynmapCrs(mapMeta);
    projRef.current = proj;
    lastLoadedTileTimeRef.current = tileTimeRef.current;

    const sealevel = worldMeta.sealevel ?? DEFAULT_SEALEVEL;
    const startLatLng = worldToLeafletLatLng(proj, initialCenter.x, sealevel, initialCenter.z);
    const maxLeafletZoom = mapZoomOut + MAX_OVERZOOM;

    const map = L.map(container, {
      crs,
      center: startLatLng,
      zoom: clamp(initialZoom, -MAX_UNDERZOOM, maxLeafletZoom),
      minZoom: -MAX_UNDERZOOM,
      maxZoom: maxLeafletZoom,
      zoomControl: false,
      attributionControl: false,
    });

    const tiles = createDynmapTileLayer({
      world: worldMeta.name,
      map: mapMeta.name,
      mapZoomOut,
      getTime: () => tileTimeRef.current,
      onLoadingChange: (loading) => callbacksRef.current.onTilesLoadingChange?.(loading),
    });
    refreshTilesRef.current = tiles.refresh;
    tiles.layer.addTo(map);
    tileLayerRef.current = tiles.layer;

    const claimsGroup = L.layerGroup().addTo(map);
    const markersGroup = L.layerGroup().addTo(map);
    const heatmapGroup = L.layerGroup().addTo(map);
    const trailsGroup = L.layerGroup().addTo(map);
    const playersGroup = L.layerGroup().addTo(map);
    const canvasRenderer = L.canvas({ padding: 0.5 });

    claimsGroupRef.current = claimsGroup;
    markersGroupRef.current = markersGroup;
    heatmapGroupRef.current = heatmapGroup;
    trailsGroupRef.current = trailsGroup;
    playersGroupRef.current = playersGroup;
    canvasRendererRef.current = canvasRenderer;
    mapRef.current = map;

    const emitView = () => {
      const c = map.getCenter();
      const worldPt = leafletLatLngToWorld(proj, c, sealevel);
      callbacksRef.current.onViewChange({
        x: worldPt.x,
        z: worldPt.z,
        zoom: map.getZoom(),
      });
    };

    const onMouseMove = (ev: L.LeafletMouseEvent) => {
      const pt = leafletLatLngToWorld(proj, ev.latlng, sealevel);
      callbacksRef.current.onCursorMove({
        x: Math.round(pt.x),
        z: Math.round(pt.z),
      });
    };
    const onMouseOut = () => callbacksRef.current.onCursorMove(null);

    map.on('moveend', emitView);
    map.on('zoomend', emitView);
    map.on('mousemove', onMouseMove);
    map.on('mouseout', onMouseOut);

    return () => {
      tiles.dispose();
      refreshTilesRef.current = null;
      map.off('moveend', emitView);
      map.off('zoomend', emitView);
      map.off('mousemove', onMouseMove);
      map.off('mouseout', onMouseOut);
      map.remove();
      mapRef.current = null;
      projRef.current = null;
      canvasRendererRef.current = null;
      tileLayerRef.current = null;
    };
  }, [worldMeta.name, mapMeta.name]);

  const fadeBaseMap = layers.heatmap;
  useEffect(() => {
    tileLayerRef.current?.setOpacity(fadeBaseMap ? heatmapBgOpacity : 1);
  }, [fadeBaseMap, heatmapBgOpacity, worldMeta.name, mapMeta.name]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (panLocked) {
      map.dragging.disable();
      map.keyboard.disable();
      map.options.scrollWheelZoom = 'center';
      map.options.doubleClickZoom = 'center';
      map.options.touchZoom = 'center';
    } else {
      map.dragging.enable();
      map.keyboard.enable();
      map.options.scrollWheelZoom = true;
      map.options.doubleClickZoom = true;
      map.options.touchZoom = true;
    }
  }, [panLocked, worldMeta.name, mapMeta.name]);

  useEffect(() => {
    const map = mapRef.current;
    const proj = projRef.current;
    if (!followTarget || !map || !proj) return;
    const target = worldToLeafletLatLng(proj, followTarget.x, followTarget.y, followTarget.z);
    map.setView(target, map.getZoom(), { animate: false });
  }, [followTarget, worldMeta.name, mapMeta.name]);

  useEffect(() => {
    if (zoomControlSignal.nonce === 0 || !mapRef.current) return;
    if (zoomControlSignal.delta > 0) {
      mapRef.current.zoomIn(1);
    } else if (zoomControlSignal.delta < 0) {
      mapRef.current.zoomOut(1);
    }
  }, [zoomControlSignal]);

  useEffect(() => {
    const map = mapRef.current;
    const proj = projRef.current;
    if (focusSignal.nonce === 0 || !map || !proj) return;
    const target = worldToLeafletLatLng(proj, focusSignal.x, focusSignal.y, focusSignal.z);
    const closeZoom = Math.max(0, mapMeta.mapzoomout) + 1;
    const zoom = Math.min(map.getMaxZoom(), Math.max(map.getZoom(), closeZoom));
    map.setView(target, zoom, { animate: true });
  }, [focusSignal]);

  useEffect(() => {
    if (lastLoadedTileTimeRef.current === tileTimeMs) return;
    lastLoadedTileTimeRef.current = tileTimeMs;
    refreshTilesRef.current?.(tileTimeMs);
  }, [tileTimeMs]);

  useEffect(() => {
    const proj = projRef.current;
    const claimsGroup = claimsGroupRef.current;
    const markersGroup = markersGroupRef.current;
    if (!proj || !claimsGroup || !markersGroup) return;

    claimsGroup.clearLayers();
    markersGroup.clearLayers();

    const sealevel = worldMeta.sealevel ?? DEFAULT_SEALEVEL;

    for (const entity of entities) {
      if (entity.entityKey.startsWith('_worldborder_')) continue;
      const isAreaLike = entity.kind === 'area' || entity.kind === 'circle' || entity.kind === 'line';
      const label = unescapeHtml(entity.data.label || entity.entityKey);
      const cleanDesc = entity.data.desc ? sanitizePopupHtml(unescapeHtml(entity.data.desc)) : '';
      const popupHtml = cleanDesc
        ? `<div class="text-xs leading-snug"><div class="font-semibold text-slate-900 mb-1">${escapeHtml(label)}</div><div class="text-slate-600">${cleanDesc}</div></div>`
        : `<div class="text-xs font-semibold text-slate-900">${escapeHtml(label)}</div>`;

      if (isAreaLike) {
        if (!layers.claims) continue;

        if (entity.kind === 'area' && Array.isArray(entity.data.x) && Array.isArray(entity.data.z)) {
          const xs = entity.data.x;
          const zs = entity.data.z;
          const pts: L.LatLng[] = [];
          const count = Math.min(xs.length, zs.length);
          if (count === 2) {
            pts.push(
              worldToLeafletLatLng(proj, xs[0], sealevel, zs[0]),
              worldToLeafletLatLng(proj, xs[1], sealevel, zs[0]),
              worldToLeafletLatLng(proj, xs[1], sealevel, zs[1]),
              worldToLeafletLatLng(proj, xs[0], sealevel, zs[1])
            );
          } else {
            for (let i = 0; i < count; i += 1) {
              pts.push(worldToLeafletLatLng(proj, xs[i], sealevel, zs[i]));
            }
          }
          if (pts.length >= 3) {
            const poly = L.polygon(pts, {
              color: entity.data.color ?? '#0284c7',
              fillColor: entity.data.fillcolor ?? entity.data.color ?? '#0284c7',
              opacity: entity.data.opacity ?? 0.85,
              fillOpacity: entity.data.fillopacity ?? 0.2,
              weight: entity.data.weight ?? 2,
            });
            poly.bindPopup(popupHtml);
            poly.addTo(claimsGroup);
          }
        } else if (entity.kind === 'line' && Array.isArray(entity.data.x) && Array.isArray(entity.data.z)) {
          const pts = entity.data.x.map((x, idx) =>
            worldToLeafletLatLng(proj, x, sealevel, (entity.data.z as number[])[idx] ?? 0)
          );
          if (pts.length >= 2) {
            const line = L.polyline(pts, {
              color: entity.data.color ?? '#d97706',
              opacity: entity.data.opacity ?? 0.9,
              weight: entity.data.weight ?? 2,
            });
            line.bindPopup(popupHtml);
            line.addTo(claimsGroup);
          }
        } else if (
          entity.kind === 'circle' &&
          typeof entity.data.x === 'number' &&
          typeof entity.data.z === 'number'
        ) {
          const xr = Math.abs(entity.data.xr ?? 16);
          const zr = Math.abs(entity.data.zr ?? 16);
          const pts: L.LatLng[] = [];
          for (let i = 0; i < CIRCLE_SEGMENTS; i += 1) {
            const angle = (i / CIRCLE_SEGMENTS) * Math.PI * 2;
            pts.push(
              worldToLeafletLatLng(
                proj,
                entity.data.x + Math.cos(angle) * xr,
                sealevel,
                entity.data.z + Math.sin(angle) * zr
              )
            );
          }
          const poly = L.polygon(pts, {
            color: entity.data.color ?? '#0284c7',
            fillColor: entity.data.fillcolor ?? '#0284c7',
            fillOpacity: 0.2,
            weight: 2,
          });
          poly.bindPopup(popupHtml);
          poly.addTo(claimsGroup);
        }
      } else if (
        entity.kind === 'marker' &&
        layers.markers &&
        typeof entity.data.x === 'number' &&
        typeof entity.data.z === 'number'
      ) {
        const y = typeof entity.data.y === 'number' ? entity.data.y : sealevel;
        const pos = worldToLeafletLatLng(proj, entity.data.x, y, entity.data.z);
        const iconFile = entity.iconImage ?? (entity.icon ? `${entity.icon}.png` : null);
        const imgTag = iconFile
          ? `<img src="/api/images/marker/${encodeURIComponent(iconFile)}" alt="" class="w-4 h-4 block" onerror="this.style.display='none'; if (this.nextElementSibling) this.nextElementSibling.style.display='block';" /><span style="display:none" class="w-1.5 h-1.5 bg-amber-600"></span>`
          : `<span class="w-1.5 h-1.5 bg-amber-600 block"></span>`;
        const divIcon = L.divIcon({
          className: '',
          iconSize: [18, 18],
          iconAnchor: [9, 9],
          html: `<div class="w-[18px] h-[18px] bg-white border border-slate-900 flex items-center justify-center" title="${escapeHtml(label)}">${imgTag}</div>`,
        });
        const marker = L.marker(pos, { icon: divIcon });
        marker.bindPopup(popupHtml);
        marker.addTo(markersGroup);
      }
    }
  }, [entities, layers.claims, layers.markers, worldMeta.sealevel]);

  useEffect(() => {
    const proj = projRef.current;
    const playersGroup = playersGroupRef.current;
    if (!proj || !playersGroup) return;

    playersGroup.clearLayers();
    if (!layers.players) return;

    for (const p of players) {
      if (p.world !== worldMeta.name) continue;
      const pos = worldToLeafletLatLng(proj, p.x, p.y, p.z);
      const offline = !p.online;
      const stale = !offline && p.ageMs > playerValidityMs;
      const healthPct = clamp((p.health / MAX_PLAYER_STAT) * 100, 0, 100);
      const armorPct = clamp((p.armor / MAX_PLAYER_STAT) * 100, 0, 100);
      const faceImg = p.skin
        ? `<img src="/api/images/player/${encodeURIComponent(p.skin)}" alt="" class="w-4 h-4 shrink-0 bg-slate-800" onerror="this.style.display='none'" />`
        : `<span class="w-4 h-4 shrink-0 bg-slate-700 text-white text-[9px] font-mono flex items-center justify-center">${escapeHtml(p.name.slice(0, 1).toUpperCase())}</span>`;

      const frameClass = offline
        ? 'border-slate-300 text-slate-500 opacity-40 grayscale'
        : stale
          ? 'border-red-600 text-slate-900 opacity-75'
          : 'border-slate-900 text-slate-900';

      const icon = L.divIcon({
        className: '',
        iconSize: [120, 28],
        iconAnchor: [10, 10],
        html: `<div class="inline-flex items-center gap-1.5 bg-white border ${frameClass} px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap">${faceImg}<span>${escapeHtml(p.name)}</span></div>`,
      });

      const statusLine = offline
        ? `<div class="text-slate-500">Offline · last seen ${formatCompactDuration(p.ageMs)} ago</div>`
        : `<div class="${stale ? 'text-red-700' : 'text-slate-500'}">Sample age: ${(p.ageMs / SECOND_MS).toFixed(1)}s</div>`;

      const marker = L.marker(pos, { icon, zIndexOffset: offline ? -1000 : 0 });
      marker.bindPopup(
        `<div class="text-xs space-y-1 font-mono"><div class="font-sans font-semibold text-slate-900">${escapeHtml(p.name)}</div><div>XYZ: ${Math.round(p.x)} / ${Math.round(p.y)} / ${Math.round(p.z)}</div><div>HP: ${p.health}/${MAX_PLAYER_STAT} (${Math.round(healthPct)}%) · Armor: ${p.armor}/${MAX_PLAYER_STAT} (${Math.round(armorPct)}%)</div>${statusLine}</div>`
      );
      marker.addTo(playersGroup);
    }
  }, [players, layers.players, worldMeta.name, playerValidityMs]);

  useEffect(() => {
    const proj = projRef.current;
    const heatmapGroup = heatmapGroupRef.current;
    const renderer = canvasRendererRef.current;
    if (!proj || !heatmapGroup || !renderer) return;

    heatmapGroup.clearLayers();
    if (!layers.heatmap || heatmapCells.length === 0) return;

    const sealevel = worldMeta.sealevel ?? DEFAULT_SEALEVEL;
    const maxCount = heatmapCells.reduce((m, c) => Math.max(m, c.count), 1);
    const half = heatmapCellSize / 2;

    for (const cell of heatmapCells) {
      const baseIntensity = Math.log1p(cell.count) / Math.log1p(maxCount);
      const intensity = clamp(baseIntensity * heatmapScale, 0, 1);
      const fillColor = heatmapGradientColor(intensity);
      const fillOpacity = 0.9;

      const corners = [
        worldToLeafletLatLng(proj, cell.x - half, sealevel, cell.z - half),
        worldToLeafletLatLng(proj, cell.x + half, sealevel, cell.z - half),
        worldToLeafletLatLng(proj, cell.x + half, sealevel, cell.z + half),
        worldToLeafletLatLng(proj, cell.x - half, sealevel, cell.z + half),
      ];
      L.polygon(corners, {
        renderer,
        stroke: false,
        fillColor,
        fillOpacity,
        interactive: false,
      }).addTo(heatmapGroup);
    }
  }, [
    heatmapCells,
    heatmapCellSize,
    heatmapScale,
    layers.heatmap,
    worldMeta.sealevel,
    worldMeta.name,
    mapMeta.name,
  ]);

  useEffect(() => {
    const proj = projRef.current;
    const trailsGroup = trailsGroupRef.current;
    const renderer = canvasRendererRef.current;
    if (!proj || !trailsGroup || !renderer) return;

    trailsGroup.clearLayers();
    if (!layers.trails) return;

    const windowMs = Math.max(1, trailWindowMs);
    const minTs = persistentTrailRange ? persistentTrailRange.startTs : selectedTimeMs - windowMs;
    const gapThresholdMs = persistentTrailRange
      ? Infinity
      : Math.max(playerValidityMs * 2.5, MIN_GAP_THRESHOLD_MS);

    playerTracks.forEach((track, idx) => {
      const pts = track.points
        .filter((pt) => pt.ts >= minTs && pt.ts <= selectedTimeMs)
        .sort((a, b) => a.ts - b.ts);
      if (pts.length < 2) return;

      const color = TRAIL_COLORS[idx % TRAIL_COLORS.length];
      const popupHtml = `<div class="text-xs font-medium text-slate-900">${escapeHtml(track.name)} trail (${pts.length} samples)</div>`;

      const runs: Array<typeof pts> = [];
      let currentRun: typeof pts = [pts[0]];
      for (let i = 1; i < pts.length; i += 1) {
        if (pts[i].gapBefore || pts[i].ts - pts[i - 1].ts > gapThresholdMs) {
          if (currentRun.length >= 2) runs.push(currentRun);
          currentRun = [pts[i]];
        } else {
          currentRun.push(pts[i]);
        }
      }
      if (currentRun.length >= 2) runs.push(currentRun);

      const fadeStart = persistentTrailRange ? persistentTrailRange.startTs : selectedTimeMs - windowMs;
      const fadeEnd = persistentTrailRange
        ? Math.max(persistentTrailRange.endTs, fadeStart + 1)
        : selectedTimeMs;
      const fadeSpan = Math.max(1, fadeEnd - fadeStart);

      for (const run of runs) {
        for (let i = 1; i < run.length; i += 1) {
          const a = run[i - 1];
          const b = run[i];
          const midTs = (a.ts + b.ts) * 0.5;
          const freshness = clamp((midTs - fadeStart) / fadeSpan, 0, 1);
          const opacity = persistentTrailRange
            ? 0.15 + 0.8 * Math.pow(freshness, 1.2)
            : 0.05 + 0.85 * Math.pow(freshness, 1.25);

          const seg = L.polyline(
            [
              worldToLeafletLatLng(proj, a.x, a.y, a.z),
              worldToLeafletLatLng(proj, b.x, b.y, b.z),
            ],
            {
              renderer,
              color,
              weight: 2.5,
              opacity,
              lineCap: 'round',
            }
          );
          seg.bindPopup(popupHtml);
          seg.addTo(trailsGroup);
        }
      }
    });
  }, [playerTracks, layers.trails, selectedTimeMs, trailWindowMs, playerValidityMs, persistentTrailRange]);

  return (
    <div
      ref={containerRef}
      data-testid="skyeye-map-canvas"
      className="skyeye-leaflet-container h-full w-full"
    />
  );
}
