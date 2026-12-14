import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Globe, Layers, Link2, Minus, Plus, Radio } from 'lucide-react';
import { clamp } from '../utils/math';
import {
  formatCompactDuration,
  formatLocalDateTime,
  HOUR_MS,
  MIN_TIMELINE_SPAN_MS,
  MINUTE_MS,
  SECOND_MS,
} from '../utils/time';
import { CompassRose } from './components/CompassRose';
import { HeatmapControlsBar } from './components/HeatmapControlsBar';
import { PinnablePanel } from './components/PinnablePanel';
import { PlaybackControlsCard } from './components/PlaybackControlsCard';
import { PlaybackSetupModal, type PlaybackSetupSubmit } from './components/PlaybackSetupModal';
import { PlayerHead } from './components/PlayerHead';
import {
  SkyeyeMapViewport,
  type CursorWorldCoords,
  type MapFocusSignal,
  type PersistentTrailRange,
} from './components/SkyeyeMapViewport';
import { SkyeyeTimeline } from './components/SkyeyeTimeline';
import { computeCompassPose, MAX_OVERZOOM, MAX_UNDERZOOM } from './lib/dynmapCrs';
import {
  buildCumulativeHeatmapCells,
  buildPersistentWorldTrack,
  DEFAULT_HEATMAP_BG_OPACITY,
  DEFAULT_HEATMAP_RESOLUTION,
  elapsedAtStepIndex,
  extractMovementEvents,
  findTracePointAtOrBefore,
  HEATMAP_BASE_CELL_SIZE,
  playbackFrameCount,
  stepIndexAtElapsed,
} from './lib/playback';
import { DEFAULT_LAYERS, parseShareState, serializeShareState } from './lib/shareState';
import { useElementHeight } from './lib/useElementHeight';
import { useElementWidth } from './lib/useElementWidth';
import { useTimelineSummary } from './lib/useTimelineSummary';
import { resolveWorldAndMap } from './lib/worldUtils';
import type {
  HeatmapCellItem,
  HeatmapFramesResponse,
  LayerToggles,
  MarkerEntityItem,
  PlaybackMode,
  PlayerDirectoryItem,
  PlayerSnapshotItem,
  PlayerTracePoint,
  PlayerTraceResponse,
  PlayerTrackItem,
  WorldStateApiResponse,
  WorldsApiResponse,
} from './types';

/**
 * Interactive time-capsule map viewer with timeline scrubbing and playback modes.
 */

const DEFAULT_TILE_REFRESH_MS = 5 * MINUTE_MS;
const DEFAULT_TRAIL_WINDOW_MS = 5 * MINUTE_MS;
const LIVE_BUCKET_REFRESH_MS = 5 * SECOND_MS;
const SCRUB_DEBOUNCE_MS = 120;
const PLAYBACK_API_SYNC_MS = 350;
const PLAYBACK_TILE_SYNC_MS = 1_500;
const MAP_LOAD_TIMEOUT_MS = 4_000;
const SHARE_COPIED_RESET_MS = 1_800;

interface PlaybackSession {
  mode: PlaybackMode;
  fromMs: number;
  toMs: number;
  durationSec: number;
  elapsedSec: number;
  paused: boolean;
  speed: number;
  savedLayers: LayerToggles;
  trace?: {
    playerId: number;
    playerName: string;
    playerSkin: string | null;
    showTrails: boolean;
    onlyUpdateOnMove: boolean;
    allPoints: PlayerTracePoint[];
    stepPoints: PlayerTracePoint[];
    firstEverTs: number;
    lastEverTs: number;
  };
  heatmap?: {
    world: string;
    frameCount: number;
    baseCellSize: number;
    frames: Array<[number, number, number, number]>;
  };
}

const MODE_BUTTONS: ReadonlyArray<{ mode: PlaybackMode; label: string }> = [
  { mode: 'trace', label: 'Trace player' },
  { mode: 'timelapse', label: 'Timelapse' },
  { mode: 'heatmap', label: 'Heatmap' },
];

export function SkyeyeViewer() {
  const initialQuery = useMemo(
    () => (typeof window !== 'undefined' ? parseShareState(window.location.search) : {}),
    []
  );

  const [worldsData, setWorldsData] = useState<WorldsApiResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedWorldName, setSelectedWorldName] = useState<string>(initialQuery.world ?? '');
  const [selectedMapName, setSelectedMapName] = useState<string>(initialQuery.map ?? '');
  const [mapCenter, setMapCenter] = useState<{ x: number; z: number }>({
    x: initialQuery.x ?? 0,
    z: initialQuery.z ?? 0,
  });
  const [mapZoom, setMapZoom] = useState<number>(initialQuery.zoom ?? 4);
  const [zoomSignal, setZoomSignal] = useState<{ nonce: number; delta: number }>({
    nonce: 0,
    delta: 0,
  });

  const initialLive = initialQuery.live ?? initialQuery.t === undefined;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [dataMinMs, setDataMinMs] = useState<number | null>(null);
  const [dataMaxMs, setDataMaxMs] = useState<number | null>(null);
  const [isLive, setIsLive] = useState<boolean>(initialLive);
  const [selectedTimeMs, setSelectedTimeMs] = useState<number>(() => {
    const now = Date.now();
    return !initialLive && initialQuery.t ? Math.min(now, initialQuery.t) : now;
  });
  const [debouncedTimeMs, setDebouncedTimeMs] = useState<number>(selectedTimeMs);
  const [tileTimeMs, setTileTimeMs] = useState<number>(selectedTimeMs);

  const [timelineRange, setTimelineRange] = useState<{ from: number; to: number }>(() => {
    const now = Date.now();
    const anchor = initialQuery.t ? Math.min(now, initialQuery.t) : now;
    return { from: anchor - 4 * HOUR_MS, to: Math.max(anchor, now) };
  });

  const [layers, setLayers] = useState<LayerToggles>(initialQuery.layers ?? DEFAULT_LAYERS);
  const [cursorCoords, setCursorCoords] = useState<CursorWorldCoords | null>(null);

  const [worldState, setWorldState] = useState<WorldStateApiResponse | null>(null);
  const [entities, setEntities] = useState<MarkerEntityItem[]>([]);
  const [players, setPlayers] = useState<PlayerSnapshotItem[]>([]);
  const [playerValidityMs, setPlayerValidityMs] = useState<number>(4 * SECOND_MS);
  const [heatmapCells, setHeatmapCells] = useState<HeatmapCellItem[]>([]);
  const [heatmapCellSize, setHeatmapCellSize] = useState<number>(DEFAULT_HEATMAP_RESOLUTION);
  const [playerTracks, setPlayerTracks] = useState<PlayerTrackItem[]>([]);

  const [focusSignal, setFocusSignal] = useState<MapFocusSignal>({ nonce: 0, x: 0, y: 0, z: 0 });
  const [shareCopied, setShareCopied] = useState(false);

  const [setupModalMode, setSetupModalMode] = useState<PlaybackMode | null>(null);
  const [setupSubmitting, setSetupSubmitting] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [playback, setPlayback] = useState<PlaybackSession | null>(null);
  const [heatmapScale, setHeatmapScale] = useState<number>(1);
  const [heatmapBgOpacity, setHeatmapBgOpacity] = useState<number>(DEFAULT_HEATMAP_BG_OPACITY);
  const [heatmapResolution, setHeatmapResolution] = useState<number>(DEFAULT_HEATMAP_RESOLUTION);
  const [mapTilesLoading, setMapTilesLoading] = useState<boolean>(false);
  const [waitingForMap, setWaitingForMap] = useState<boolean>(false);

  const [timelineWrapRef, timelineWidthPx] = useElementWidth<HTMLDivElement>();
  const [timelineBoxRef, timelineHeightPx] = useElementHeight<HTMLDivElement>();
  const lastHeatBucketRef = useRef<string>('');
  const isLiveRef = useRef(isLive);
  isLiveRef.current = isLive;
  const prevNowRef = useRef(nowMs);
  const dataMinMsRef = useRef(dataMinMs);
  dataMinMsRef.current = dataMinMs;
  const mapTilesLoadingRef = useRef(mapTilesLoading);
  mapTilesLoadingRef.current = mapTilesLoading;
  const mapWaitStartedAtRef = useRef<number | null>(null);
  const worldSwitchPendingRef = useRef<boolean>(false);
  const lastPlaybackApiSyncRef = useRef<number>(0);
  const lastPlaybackTileSyncRef = useRef<number>(0);

  const tileRefreshIntervalMs = worldsData?.tileRefreshIntervalMs ?? DEFAULT_TILE_REFRESH_MS;
  const trailWindowMs = worldsData?.playerTrailWindowMs ?? DEFAULT_TRAIL_WINDOW_MS;
  const liveTickMs = clamp(
    worldsData?.sampleRates?.playerMetadataMs ?? 2 * SECOND_MS,
    SECOND_MS,
    LIVE_BUCKET_REFRESH_MS
  );

  useEffect(() => {
    let active = true;
    fetch('/api/worlds')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as WorldsApiResponse;
      })
      .then((data) => {
        if (!active) return;
        setWorldsData(data);
        const boundsMin = data.dataBounds?.minMs ?? null;
        const boundsMax = data.dataBounds?.maxMs ?? null;
        setDataMinMs(boundsMin);
        setDataMaxMs(boundsMax);
        if (boundsMin !== null) {
          const now = Date.now();
          const effectiveMax = Math.max(now, boundsMax ?? now);
          setTimelineRange((prev) => {
            const to = Math.min(effectiveMax, Math.max(prev.to, boundsMin + MIN_TIMELINE_SPAN_MS));
            const from = Math.max(boundsMin, Math.min(prev.from, to - MIN_TIMELINE_SPAN_MS));
            return { from, to };
          });
          if (!initialLive && initialQuery.t !== undefined && initialQuery.t < boundsMin) {
            setSelectedTimeMs(boundsMin);
            setDebouncedTimeMs(boundsMin);
          }
        }

        const resolved = resolveWorldAndMap(data, initialQuery.world, initialQuery.map);
        if (resolved) {
          setSelectedWorldName(resolved.world.name);
          setSelectedMapName(resolved.map.name);
          if (initialQuery.zoom === undefined) {
            setMapZoom(Math.max(1, resolved.map.mapzoomout - 1));
          }
          if (initialQuery.x === undefined && initialQuery.z === undefined) {
            setMapCenter({ x: resolved.world.center.x, z: resolved.world.center.z });
          }
        }
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, []);

  const currentWorld = useMemo(
    () => worldsData?.worlds.find((w) => w.name === selectedWorldName) ?? worldsData?.worlds[0] ?? null,
    [worldsData, selectedWorldName]
  );

  const currentMap = useMemo(
    () => currentWorld?.maps.find((m) => m.name === selectedMapName) ?? currentWorld?.maps[0] ?? null,
    [currentWorld, selectedMapName]
  );

  const handleTilesLoadingChange = useCallback((loading: boolean) => {
    mapTilesLoadingRef.current = loading;
    setMapTilesLoading(loading);
    if (!loading) {
      worldSwitchPendingRef.current = false;
      mapWaitStartedAtRef.current = null;
    }
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      const prevNow = prevNowRef.current;
      prevNowRef.current = now;
      setNowMs(now);

      if (isLiveRef.current) {
        setSelectedTimeMs(now);
        setDebouncedTimeMs(now);
        setTimelineRange((prev) => {
          if (prevNow - prev.to > 15 * SECOND_MS) return prev;
          const span = Math.max(MIN_TIMELINE_SPAN_MS, prev.to - prev.from);
          const floorMin = dataMinMsRef.current;
          const nextFrom = floorMin !== null ? Math.max(floorMin, now - span) : now - span;
          return { from: nextFrom, to: now };
        });
      }
    }, liveTickMs);
    return () => clearInterval(timer);
  }, [liveTickMs]);

  useEffect(() => {
    if (isLive) return;
    if (playback) {
      const now = performance.now();
      if (playback.paused || now - lastPlaybackApiSyncRef.current >= PLAYBACK_API_SYNC_MS) {
        lastPlaybackApiSyncRef.current = now;
        setDebouncedTimeMs(selectedTimeMs);
        return;
      }
      const remaining = PLAYBACK_API_SYNC_MS - (now - lastPlaybackApiSyncRef.current);
      const timer = setTimeout(() => {
        lastPlaybackApiSyncRef.current = performance.now();
        setDebouncedTimeMs(selectedTimeMs);
      }, remaining);
      return () => clearTimeout(timer);
    }
    const timer = setTimeout(() => {
      setDebouncedTimeMs(selectedTimeMs);
    }, SCRUB_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [selectedTimeMs, isLive, playback !== null, playback?.paused]);

  useEffect(() => {
    if (!isLive) {
      if (playback) {
        const now = performance.now();
        if (
          playback.paused ||
          now - lastPlaybackTileSyncRef.current >= PLAYBACK_TILE_SYNC_MS
        ) {
          lastPlaybackTileSyncRef.current = now;
          setTileTimeMs(debouncedTimeMs);
        }
        return;
      }
      setTileTimeMs(debouncedTimeMs);
      return;
    }

    const timer = setInterval(() => {
      setTileTimeMs(Date.now());
    }, tileRefreshIntervalMs);
    return () => clearInterval(timer);
  }, [isLive, tileRefreshIntervalMs, debouncedTimeMs, playback?.paused, playback !== null]);

  const exitPlayback = useCallback(() => {
    setPlayback((prev) => {
      if (prev) setLayers(prev.savedLayers);
      return null;
    });
    worldSwitchPendingRef.current = false;
    mapWaitStartedAtRef.current = null;
    setWaitingForMap(false);
  }, []);

  const handleJumpToLive = useCallback(() => {
    exitPlayback();
    const now = Date.now();
    prevNowRef.current = now;
    setNowMs(now);
    setIsLive(true);
    setSelectedTimeMs(now);
    setDebouncedTimeMs(now);
    setTileTimeMs(now);
    setTimelineRange((prev) => {
      const span = Math.max(MIN_TIMELINE_SPAN_MS, prev.to - prev.from);
      const floorMin = dataMinMsRef.current;
      const nextFrom = floorMin !== null ? Math.max(floorMin, now - span) : now - span;
      return { from: nextFrom, to: now };
    });
  }, [exitPlayback]);

  const playbackTimeMs = useMemo(() => {
    if (!playback) return null;
    if (playback.mode === 'trace' && playback.trace) {
      if (playback.trace.onlyUpdateOnMove) {
        const steps = playback.trace.stepPoints;
        if (steps.length === 0) return playback.fromMs;
        return steps[stepIndexAtElapsed(playback.elapsedSec, playback.durationSec, steps.length)].ts;
      }
    }
    const frac = playback.durationSec > 0 ? clamp(playback.elapsedSec / playback.durationSec, 0, 1) : 1;
    return Math.round(playback.fromMs + frac * (playback.toMs - playback.fromMs));
  }, [playback]);

  const tracedPoint = useMemo(() => {
    if (!playback || playback.mode !== 'trace' || !playback.trace) return null;
    if (playback.trace.onlyUpdateOnMove) {
      const steps = playback.trace.stepPoints;
      if (steps.length === 0) return null;
      return steps[stepIndexAtElapsed(playback.elapsedSec, playback.durationSec, steps.length)];
    }
    return findTracePointAtOrBefore(playback.trace.allPoints, playbackTimeMs ?? playback.fromMs);
  }, [playback, playbackTimeMs]);

  useEffect(() => {
    if (playbackTimeMs === null) return;
    setSelectedTimeMs(playbackTimeMs);
    setTimelineRange((prev) => {
      const span = Math.max(MIN_TIMELINE_SPAN_MS, prev.to - prev.from);
      if (playbackTimeMs >= prev.from && playbackTimeMs <= prev.to) return prev;
      const maxBound = Math.max(Date.now(), dataMaxMs ?? Date.now());
      const minBound = dataMinMsRef.current ?? playbackTimeMs - span;
      const nextTo = clamp(playbackTimeMs + span * 0.25, minBound + span, maxBound);
      const nextFrom = Math.max(minBound, nextTo - span);
      return { from: nextFrom, to: nextTo };
    });
  }, [playbackTimeMs, dataMaxMs]);

  useEffect(() => {
    if (!tracedPoint || !worldsData || !currentWorld) return;
    if (tracedPoint.world !== currentWorld.name) {
      const resolved = resolveWorldAndMap(worldsData, tracedPoint.world, selectedMapName);
      if (resolved) {
        worldSwitchPendingRef.current = true;
        mapTilesLoadingRef.current = true;
        mapWaitStartedAtRef.current = performance.now();
        setMapTilesLoading(true);
        setSelectedWorldName(resolved.world.name);
        setSelectedMapName(resolved.map.name);
        setMapCenter({ x: tracedPoint.x, z: tracedPoint.z });
        setMapZoom((z) =>
          clamp(z, -MAX_UNDERZOOM, Math.max(0, resolved.map.mapzoomout) + MAX_OVERZOOM)
        );
      }
    }
  }, [tracedPoint, worldsData, currentWorld?.name, selectedMapName]);

  const playbackRunning = playback !== null && !playback.paused;
  useEffect(() => {
    if (!playbackRunning) {
      setWaitingForMap(false);
      return;
    }

    let rafId = 0;
    let lastFrameMs = performance.now();

    const step = (now: number) => {
      const dtSec = Math.min(0.25, Math.max(0, (now - lastFrameMs) / SECOND_MS));
      lastFrameMs = now;

      const blockedByMap = worldSwitchPendingRef.current || mapTilesLoadingRef.current;
      if (blockedByMap) {
        if (mapWaitStartedAtRef.current === null) {
          mapWaitStartedAtRef.current = now;
        }
        const waitedMs = now - mapWaitStartedAtRef.current;
        if (waitedMs < MAP_LOAD_TIMEOUT_MS) {
          setWaitingForMap(true);
          rafId = requestAnimationFrame(step);
          return;
        }
        worldSwitchPendingRef.current = false;
        mapTilesLoadingRef.current = false;
        mapWaitStartedAtRef.current = null;
      }

      setWaitingForMap(false);
      setPlayback((prev) => {
        if (!prev || prev.paused) return prev;
        const nextElapsed = prev.elapsedSec + dtSec * prev.speed;
        if (nextElapsed >= prev.durationSec) {
          return { ...prev, elapsedSec: prev.durationSec, paused: true };
        }
        return { ...prev, elapsedSec: nextElapsed };
      });
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [playbackRunning]);

  useEffect(() => {
    if (!playback || playback.mode !== 'heatmap' || !currentWorld) return;
    if (playback.heatmap?.world === currentWorld.name) return;

    let active = true;
    const frameCount = playbackFrameCount(playback.durationSec);
    fetch(
      `/api/heatmap/frames?world=${encodeURIComponent(currentWorld.name)}&from=${Math.floor(playback.fromMs)}&to=${Math.floor(playback.toMs)}&frames=${frameCount}&cell=${HEATMAP_BASE_CELL_SIZE}`
    )
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((body: HeatmapFramesResponse) => {
        if (!active) return;
        setPlayback((prev) =>
          prev && prev.mode === 'heatmap'
            ? {
                ...prev,
                heatmap: {
                  world: body.world,
                  frameCount: body.frameCount,
                  baseCellSize: body.baseCellSize,
                  frames: body.frames,
                },
              }
            : prev
        );
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [playback?.mode, playback?.fromMs, playback?.toMs, playback?.durationSec, playback?.heatmap?.world, currentWorld?.name]);

  useEffect(() => {
    if (!currentWorld) return;
    let active = true;
    const worldName = currentWorld.name;
    const t = Math.floor(debouncedTimeMs);

    Promise.all([
      fetch(`/api/world-state?world=${encodeURIComponent(worldName)}&t=${t}`).then((r) => r.json()),
      fetch(`/api/markers?world=${encodeURIComponent(worldName)}&t=${t}`).then((r) => r.json()),
      fetch(`/api/players?t=${t}`).then((r) => r.json()),
    ])
      .then(([wsRes, markersRes, playersRes]) => {
        if (!active) return;
        setWorldState(wsRes as WorldStateApiResponse);
        setEntities((markersRes as { entities: MarkerEntityItem[] }).entities ?? []);
        const pData = playersRes as { players: PlayerSnapshotItem[]; validityWindowMs?: number };
        setPlayers(pData.players ?? []);
        if (pData.validityWindowMs) setPlayerValidityMs(pData.validityWindowMs);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [currentWorld?.name, debouncedTimeMs]);

  useEffect(() => {
    if (playback?.mode === 'heatmap') return;
    if (!currentWorld || !layers.heatmap) {
      if (!layers.heatmap) {
        lastHeatBucketRef.current = '';
        setHeatmapCells([]);
      }
      return;
    }

    const bucketKey = `${currentWorld.name}:${Math.floor(debouncedTimeMs / HOUR_MS)}:${heatmapResolution}`;
    if (lastHeatBucketRef.current === bucketKey) return;
    lastHeatBucketRef.current = bucketKey;

    let active = true;
    fetch(
      `/api/heatmap?world=${encodeURIComponent(currentWorld.name)}&t=${Math.floor(debouncedTimeMs)}&cell=${heatmapResolution}`
    )
      .then((r) => r.json())
      .then((res: { cellSize?: number; cells?: HeatmapCellItem[] }) => {
        if (!active) return;
        setHeatmapCellSize(res.cellSize ?? DEFAULT_HEATMAP_RESOLUTION);
        setHeatmapCells(res.cells ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [currentWorld?.name, layers.heatmap, debouncedTimeMs, playback?.mode, heatmapResolution]);

  useEffect(() => {
    if (playback?.mode === 'trace' && playback.trace?.showTrails) return;
    if (!currentWorld || !layers.trails) {
      if (!layers.trails) setPlayerTracks([]);
      return;
    }

    let active = true;
    const to = Math.floor(debouncedTimeMs);
    const from = Math.floor(debouncedTimeMs - trailWindowMs);
    fetch(
      `/api/players/tracks?world=${encodeURIComponent(currentWorld.name)}&from=${from}&to=${to}`
    )
      .then((r) => r.json())
      .then((res: { tracks?: PlayerTrackItem[] }) => {
        if (!active) return;
        setPlayerTracks(res.tracks ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [currentWorld?.name, layers.trails, debouncedTimeMs, trailWindowMs, playback?.mode, playback?.trace?.showTrails]);

  const heatmapPlaybackFrame = useMemo(() => {
    if (!playback || playback.mode !== 'heatmap' || !playback.heatmap) return -1;
    const progress =
      playback.durationSec > 0 ? clamp(playback.elapsedSec / playback.durationSec, 0, 1) : 1;
    return clamp(
      Math.floor(progress * playback.heatmap.frameCount),
      0,
      Math.max(0, playback.heatmap.frameCount - 1)
    );
  }, [playback]);

  const activeHeatmapCells = useMemo(() => {
    if (playback?.mode === 'heatmap') {
      if (
        !playback.heatmap ||
        heatmapPlaybackFrame < 0 ||
        playback.heatmap.world !== currentWorld?.name
      ) {
        return [];
      }
      return buildCumulativeHeatmapCells(
        playback.heatmap.frames,
        playback.heatmap.baseCellSize,
        heatmapPlaybackFrame,
        heatmapResolution
      );
    }
    return heatmapCells;
  }, [
    playback?.mode,
    playback?.heatmap,
    heatmapPlaybackFrame,
    heatmapResolution,
    heatmapCells,
    currentWorld?.name,
  ]);

  const heatmapLocked = playback?.mode === 'heatmap';
  const effectiveLayers = useMemo(
    () => (heatmapLocked ? { ...layers, heatmap: true } : layers),
    [layers, heatmapLocked]
  );

  const activeHeatmapCellSize =
    playback?.mode === 'heatmap' ? heatmapResolution : heatmapCellSize;

  const activePlayerTracks = useMemo(() => {
    if (playback?.mode === 'trace' && playback.trace?.showTrails && currentWorld) {
      const track = buildPersistentWorldTrack(
        playback.trace.allPoints,
        currentWorld.name,
        selectedTimeMs,
        playback.trace.playerId,
        playback.trace.playerName
      );
      return track ? [track] : [];
    }
    return playerTracks;
  }, [playback, currentWorld?.name, selectedTimeMs, playerTracks]);

  const persistentTrailRange: PersistentTrailRange | null = useMemo(() => {
    if (playback?.mode === 'trace' && playback.trace?.showTrails) {
      return {
        startTs: playback.trace.firstEverTs,
        endTs: playback.trace.lastEverTs,
      };
    }
    return null;
  }, [playback]);

  const handleStartPlayback = useCallback(
    async (config: PlaybackSetupSubmit) => {
      setSetupError(null);
      setSetupSubmitting(true);
      try {
        const savedLayers = playback ? playback.savedLayers : { ...layers };
        const durationSec = config.outputDurationSec;
        if (playback?.mode === 'heatmap' && config.mode !== 'heatmap') {
          setLayers((prev) => ({ ...prev, heatmap: savedLayers.heatmap }));
        }

        if (config.mode === 'timelapse') {
          setIsLive(false);
          setSelectedTimeMs(config.fromMs);
          setDebouncedTimeMs(config.fromMs);
          setTileTimeMs(config.fromMs);
          setTimelineRange({ from: config.fromMs, to: config.toMs });
          setPlayback({
            mode: 'timelapse',
            fromMs: config.fromMs,
            toMs: config.toMs,
            durationSec,
            elapsedSec: 0,
            paused: false,
            speed: 1,
            savedLayers,
          });
          setSetupModalMode(null);
          return;
        }

        if (config.mode === 'trace' && config.playerId !== undefined) {
          const res = await fetch(
            `/api/players/${config.playerId}/trace?from=${Math.floor(config.fromMs)}&to=${Math.floor(config.toMs)}&frames=${playbackFrameCount(durationSec)}`
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as PlayerTraceResponse;
          if (body.points.length === 0) {
            setSetupError(`No movement data found for ${body.player.name} in the selected range.`);
            return;
          }

          const onlyMove = Boolean(config.onlyUpdateOnMove);
          const showTrails = Boolean(config.showTrails);
          const stepPoints = onlyMove ? extractMovementEvents(body.points) : body.points;
          const firstPt = stepPoints[0];
          const firstEverTs = body.points[0].ts;
          const lastEverTs = body.points[body.points.length - 1].ts;

          setIsLive(false);
          setLayers((prev) => ({ ...prev, players: true, trails: showTrails }));
          setSelectedTimeMs(firstPt.ts);
          setDebouncedTimeMs(firstPt.ts);
          setTileTimeMs(firstPt.ts);
          setTimelineRange({ from: config.fromMs, to: config.toMs });

          if (worldsData) {
            const resolved = resolveWorldAndMap(worldsData, firstPt.world, selectedMapName);
            if (resolved) {
              if (resolved.world.name !== currentWorld?.name) {
                worldSwitchPendingRef.current = true;
                mapTilesLoadingRef.current = true;
                mapWaitStartedAtRef.current = performance.now();
                setMapTilesLoading(true);
              }
              setSelectedWorldName(resolved.world.name);
              setSelectedMapName(resolved.map.name);
              setMapCenter({ x: firstPt.x, z: firstPt.z });
            }
          }

          setPlayback({
            mode: 'trace',
            fromMs: config.fromMs,
            toMs: config.toMs,
            durationSec,
            elapsedSec: 0,
            paused: false,
            speed: 1,
            savedLayers,
            trace: {
              playerId: body.player.playerId,
              playerName: body.player.name,
              playerSkin: body.player.skin,
              showTrails,
              onlyUpdateOnMove: onlyMove,
              allPoints: body.points,
              stepPoints,
              firstEverTs,
              lastEverTs,
            },
          });
          setSetupModalMode(null);
          return;
        }

        if (config.mode === 'heatmap' && currentWorld) {
          const frameCount = playbackFrameCount(durationSec);
          const res = await fetch(
            `/api/heatmap/frames?world=${encodeURIComponent(currentWorld.name)}&from=${Math.floor(config.fromMs)}&to=${Math.floor(config.toMs)}&frames=${frameCount}&cell=${HEATMAP_BASE_CELL_SIZE}`
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as HeatmapFramesResponse;

          setIsLive(false);
          setLayers((prev) => ({ ...prev, heatmap: true }));
          setSelectedTimeMs(config.fromMs);
          setDebouncedTimeMs(config.fromMs);
          setTileTimeMs(config.fromMs);
          setTimelineRange({ from: config.fromMs, to: config.toMs });
          setPlayback({
            mode: 'heatmap',
            fromMs: config.fromMs,
            toMs: config.toMs,
            durationSec,
            elapsedSec: 0,
            paused: false,
            speed: 1,
            savedLayers,
            heatmap: {
              world: body.world,
              frameCount: body.frameCount,
              baseCellSize: body.baseCellSize,
              frames: body.frames,
            },
          });
          setSetupModalMode(null);
        }
      } catch (err) {
        setSetupError(err instanceof Error ? err.message : String(err));
      } finally {
        setSetupSubmitting(false);
      }
    },
    [playback, layers, worldsData, selectedMapName, currentWorld]
  );

  const liveBucketPhase = isLive ? Math.floor(nowMs / LIVE_BUCKET_REFRESH_MS) : 0;
  const { buckets: timelineBuckets, dataBounds: timelineDataBounds } = useTimelineSummary({
    fromMs: timelineRange.from,
    toMs: timelineRange.to,
    widthPx: timelineWidthPx,
    refreshKey: liveBucketPhase,
  });

  useEffect(() => {
    if (!timelineDataBounds) return;
    setDataMinMs(timelineDataBounds.minMs);
    setDataMaxMs(timelineDataBounds.maxMs);
  }, [timelineDataBounds]);

  useEffect(() => {
    if (!currentWorld || !currentMap || typeof window === 'undefined') return;
    const url = serializeShareState({
      world: currentWorld.name,
      map: currentMap.name,
      zoom: mapZoom,
      x: mapCenter.x,
      z: mapCenter.z,
      t: selectedTimeMs,
      live: true,
      layers,
    });
    const parsed = new URL(url);
    window.history.replaceState(null, '', `${parsed.pathname}${parsed.search}`);
  }, [currentWorld?.name, currentMap?.name, mapZoom, mapCenter.x, mapCenter.z, layers]);

  const handleCopyShareLink = useCallback(() => {
    if (!currentWorld || !currentMap) return;
    const link = serializeShareState({
      world: currentWorld.name,
      map: currentMap.name,
      zoom: mapZoom,
      x: mapCenter.x,
      z: mapCenter.z,
      t: selectedTimeMs,
      live: isLive,
      layers,
    });
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(link);
    }
    setShareCopied(true);
    setTimeout(() => setShareCopied(false), SHARE_COPIED_RESET_MS);
  }, [currentWorld, currentMap, mapZoom, mapCenter, selectedTimeMs, isLive, layers]);

  const sortedPlayers = useMemo(
    () =>
      [...players].sort(
        (a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)
      ),
    [players]
  );
  const onlineCount = useMemo(() => players.filter((p) => p.online).length, [players]);

  const fallbackDirectory: PlayerDirectoryItem[] = useMemo(
    () =>
      sortedPlayers.map((p) => ({
        playerId: p.playerId,
        name: p.name,
        skin: p.skin,
        lastSeen: p.sampleTs,
      })),
    [sortedPlayers]
  );

  const handleFocusPlayer = useCallback(
    (player: PlayerSnapshotItem) => {
      if (!worldsData) return;
      const resolved = resolveWorldAndMap(worldsData, player.world, selectedMapName);
      if (!resolved) return;
      setSelectedWorldName(resolved.world.name);
      setSelectedMapName(resolved.map.name);
      setMapCenter({ x: player.x, z: player.z });
      setFocusSignal((s) => ({ nonce: s.nonce + 1, x: player.x, y: player.y, z: player.z }));
    },
    [worldsData, selectedMapName]
  );

  const isPlayerStale = useMemo(() => {
    if (!currentWorld) return false;
    const inWorld = players.filter((p) => p.online && p.world === currentWorld.name);
    if (inWorld.length === 0) return worldState?.isStale ?? false;
    const minAge = inWorld.reduce((m, p) => Math.min(m, p.ageMs), Infinity);
    return minAge > playerValidityMs || (worldState?.isStale ?? false);
  }, [currentWorld, players, playerValidityMs, worldState?.isStale]);

  const compassPose = currentMap ? computeCompassPose(currentMap) : { rotationDeg: 0, tiltDeg: 0 };
  const timelineMinMs =
    dataMinMs !== null ? Math.min(dataMinMs, nowMs - MIN_TIMELINE_SPAN_MS) : nowMs - 4 * HOUR_MS;
  const timelineMaxMs = Math.max(nowMs, dataMaxMs ?? nowMs);

  const displayPlayers = useMemo(() => {
    if (playback?.mode !== 'trace' || !playback.trace || !tracedPoint) return players;
    const { playerId, playerName, playerSkin } = playback.trace;
    const tracedSnapshot: PlayerSnapshotItem = {
      playerId,
      name: playerName,
      world: tracedPoint.world,
      x: tracedPoint.x,
      y: tracedPoint.y,
      z: tracedPoint.z,
      health: tracedPoint.health,
      armor: tracedPoint.armor,
      sampleTs: tracedPoint.ts,
      ageMs: Math.abs(selectedTimeMs - tracedPoint.ts),
      skin: playerSkin,
      online: true,
    };
    const idx = players.findIndex((p) => p.playerId === playerId);
    if (idx === -1) return [...players, tracedSnapshot];
    const next = [...players];
    next[idx] = tracedSnapshot;
    return next;
  }, [players, playback, tracedPoint, selectedTimeMs]);

  const followTarget = useMemo(() => {
    if (playback?.mode !== 'trace' || !tracedPoint || tracedPoint.world !== currentWorld?.name) {
      return null;
    }
    return { x: tracedPoint.x, y: tracedPoint.y, z: tracedPoint.z };
  }, [playback?.mode, tracedPoint, currentWorld?.name]);

  const playbackCardLabel = useMemo(() => {
    if (!playback) return undefined;
    if (playback.mode === 'trace' && playback.trace) {
      return `Tracing ${playback.trace.playerName}`;
    }
    if (playback.mode === 'heatmap') return 'Heatmap';
    return 'Timelapse';
  }, [playback]);

  if (loadError) {
    return (
      <div className="border border-red-200 bg-red-50 p-6 text-sm text-red-700">
        Failed to initialize map metadata: {loadError}
      </div>
    );
  }

  if (!worldsData || !currentWorld || !currentMap) {
    return (
      <div className="flex h-[560px] items-center justify-center border border-slate-200 bg-white text-sm text-slate-500">
        Loading worlds and projection matrices...
      </div>
    );
  }

  const displayX = cursorCoords ? cursorCoords.x : Math.round(mapCenter.x);
  const displayZ = cursorCoords ? cursorCoords.z : Math.round(mapCenter.z);

  return (
    <div className="flex h-screen min-h-[620px] flex-col border border-slate-200 bg-white">
      <div className="grid grid-cols-1 items-center gap-2 border-b border-slate-200 bg-white px-4 py-[5px] md:grid-cols-[1fr_auto_1fr] md:gap-4">
        <div className="hidden md:block" aria-hidden="true" />

        <div className="flex items-baseline justify-center gap-2 font-mono whitespace-nowrap tabular-nums">
          <span className="text-sm leading-5 font-semibold text-slate-900">
            {formatLocalDateTime(selectedTimeMs)}
          </span>
          <span className="text-xs text-slate-400" aria-hidden="true">
            •
          </span>
          <span className="text-xs text-slate-500">
            {worldState?.serverTimeInfo
              ? `Server Day ${worldState.serverTimeInfo.day}, ${worldState.serverTimeInfo.clock} (${worldState.serverTimeInfo.phase})`
              : 'Server time unavailable at selected timestamp'}
          </span>
        </div>

        <div
          className={`items-center justify-center md:flex md:justify-end ${
            isPlayerStale ? 'flex' : 'hidden'
          }`}
        >
          {isPlayerStale && (
            <div
              role="status"
              className="inline-flex items-center gap-1.5 border border-red-300 bg-red-50 px-2.5 py-px text-xs leading-4 font-medium text-red-700 whitespace-nowrap"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              no data, showing last known data
            </div>
          )}
        </div>
      </div>

      <div className="relative flex-1 overflow-hidden">
        <SkyeyeMapViewport
          worldMeta={currentWorld}
          mapMeta={currentMap}
          selectedTimeMs={debouncedTimeMs}
          tileTimeMs={tileTimeMs}
          trailWindowMs={trailWindowMs}
          initialCenter={mapCenter}
          initialZoom={mapZoom}
          layers={effectiveLayers}
          entities={entities}
          players={displayPlayers}
          playerValidityMs={playerValidityMs}
          heatmapCells={activeHeatmapCells}
          heatmapCellSize={activeHeatmapCellSize}
          heatmapScale={heatmapScale}
          heatmapBgOpacity={heatmapBgOpacity}
          playerTracks={activePlayerTracks}
          persistentTrailRange={persistentTrailRange}
          panLocked={playback?.mode === 'trace'}
          followTarget={followTarget}
          onViewChange={(view) => {
            setMapCenter({ x: view.x, z: view.z });
            setMapZoom(view.zoom);
          }}
          onCursorMove={setCursorCoords}
          onTilesLoadingChange={handleTilesLoadingChange}
          zoomControlSignal={zoomSignal}
          focusSignal={focusSignal}
        />

        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-[400]"
          style={{ bottom: timelineHeightPx }}
        >
          <div className="pointer-events-none absolute top-3 left-3 z-[400] flex flex-col items-start gap-2">
            <div className="pointer-events-auto flex flex-col border border-slate-300 border-b-2 border-b-slate-400 bg-white">
              <button
                type="button"
                aria-label="Zoom in"
                onClick={() => setZoomSignal((s) => ({ nonce: s.nonce + 1, delta: 1 }))}
                className="flex h-8 w-8 items-center justify-center border-b border-slate-200 text-slate-900 transition-colors hover:bg-slate-100 active:bg-slate-200"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Zoom out"
                onClick={() => setZoomSignal((s) => ({ nonce: s.nonce + 1, delta: -1 }))}
                className="flex h-8 w-8 items-center justify-center text-slate-900 transition-colors hover:bg-slate-100 active:bg-slate-200"
              >
                <Minus className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <PinnablePanel icon={<Layers className="h-3.5 w-3.5" aria-hidden="true" />} label="Layers">
              <div className="min-w-[152px] space-y-1.5 p-2.5">
                {(
                  [
                    ['claims', 'Claims & Areas'],
                    ['markers', 'Markers'],
                    ['players', 'Players'],
                    ['heatmap', 'Heatmap'],
                    ['trails', 'Player Trails'],
                  ] as const
                ).map(([key, label]) => (
                  <label
                    key={key}
                    className="flex cursor-pointer items-center gap-2 text-xs leading-4 text-slate-800 select-none"
                  >
                    <input
                      type="checkbox"
                      checked={effectiveLayers[key]}
                      disabled={key === 'heatmap' && heatmapLocked}
                      onChange={(e) => setLayers((prev) => ({ ...prev, [key]: e.target.checked }))}
                      className="skyeye-checkbox"
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </PinnablePanel>

            <div className="pointer-events-auto border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-800 tabular-nums">
              <span>
                <b>X: </b>
                {displayX}, <b>Z: </b>
                {displayZ}
              </span>
            </div>

            {effectiveLayers.heatmap && (
              <HeatmapControlsBar
                scale={heatmapScale}
                resolution={heatmapResolution}
                bgOpacity={heatmapBgOpacity}
                onBgOpacityChange={setHeatmapBgOpacity}
                onScaleChange={setHeatmapScale}
                onResolutionChange={setHeatmapResolution}
              />
            )}
          </div>

          <div className="pointer-events-none absolute top-3 right-3 bottom-3 z-[400] flex flex-col items-end gap-2">
            <div className="flex h-48 shrink-0 items-center">
              <CompassRose
                deg={compassPose.rotationDeg}
                tiltDeg={compassPose.tiltDeg}
                title={`North ${compassPose.rotationDeg}°`}
              />
            </div>

            <PinnablePanel
              icon={<Globe className="h-3.5 w-3.5" aria-hidden="true" />}
              label="Worlds"
              className="w-[216px]"
            >
              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto py-1">
                {worldsData.worlds.map((w, idx) => (
                  <div key={w.name}>
                    <div
                      className={`my-0.5 flex items-baseline gap-1 border-b border-slate-200 px-3 py-0.5 text-xs leading-4 font-semibold text-slate-800 ${
                        idx === 0 ? '' : 'border-t'
                      }`}
                    >
                      <span className="truncate">{w.title}</span>
                      <span className="shrink-0 font-mono text-[10px] font-normal text-slate-400">
                        ({w.name})
                      </span>
                    </div>
                    <div className="flex flex-col">
                      {w.maps.map((m) => {
                        const isSelected = w.name === currentWorld.name && m.name === currentMap.name;
                        return (
                          <button
                            key={`${w.name}/${m.name}`}
                            type="button"
                            onClick={() => {
                              if (w.name === currentWorld.name) {
                                setMapZoom((z) => Math.min(z, Math.max(0, m.mapzoomout) + MAX_OVERZOOM));
                              } else {
                                setMapCenter({ x: w.center.x, z: w.center.z });
                                setMapZoom(Math.max(1, m.mapzoomout - 1));
                              }
                              setSelectedWorldName(w.name);
                              setSelectedMapName(m.name);
                            }}
                            className={`flex w-full items-center justify-between px-3.5 py-0.5 text-left text-[11px] leading-4 transition-colors ${
                              isSelected
                                ? 'bg-slate-900 font-medium text-white'
                                : 'text-slate-700 hover:bg-slate-100'
                            }`}
                          >
                            <span>{m.title}</span>
                            <span className="font-mono text-[10px] opacity-75">z{m.mapzoomout}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}

                <div>
                  <div className="my-0.5 border-y border-slate-200 px-3 py-0.5 text-xs leading-4 font-semibold text-slate-800">
                    Players ({onlineCount} online)
                  </div>
                  {sortedPlayers.length === 0 ? (
                    <div className="px-3.5 py-0.5 text-[11px] leading-4 text-slate-400">
                      No players seen
                    </div>
                  ) : (
                    <div className="flex flex-col">
                      {sortedPlayers.map((p) => (
                        <button
                          key={p.playerId}
                          type="button"
                          onClick={() => handleFocusPlayer(p)}
                          title={
                            p.online ? undefined : `Offline · last seen ${formatCompactDuration(p.ageMs)} ago`
                          }
                          className={`flex w-full items-center gap-1.5 px-3.5 py-0.5 text-left text-[11px] leading-4 transition-colors hover:bg-slate-100 ${
                            p.online ? 'text-slate-700' : 'text-slate-500 opacity-40'
                          }`}
                        >
                          <PlayerHead name={p.name} skin={p.skin} />
                          <span className="truncate">{p.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </PinnablePanel>
          </div>

          <div className="pointer-events-auto absolute bottom-3 left-3 z-[400]">
            <button
              type="button"
              onClick={handleCopyShareLink}
              className="skyeye-btn inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              {shareCopied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  Link Copied
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Share Link
                </>
              )}
            </button>
          </div>

          {playback && (
            <PlaybackControlsCard
              mode={playback.mode}
              label={playbackCardLabel}
              progress={playback.durationSec > 0 ? playback.elapsedSec / playback.durationSec : 1}
              elapsedSec={playback.elapsedSec}
              durationSec={playback.durationSec}
              paused={playback.paused}
              speed={playback.speed}
              waitingForMap={waitingForMap}
              onTogglePause={() =>
                setPlayback((prev) => {
                  if (!prev) return null;
                  if (prev.paused && prev.elapsedSec >= prev.durationSec) {
                    return { ...prev, elapsedSec: 0, paused: false };
                  }
                  return { ...prev, paused: !prev.paused };
                })
              }
              onSkip={(deltaSec) =>
                setPlayback((prev) =>
                  prev
                    ? { ...prev, elapsedSec: clamp(prev.elapsedSec + deltaSec, 0, prev.durationSec) }
                    : null
                )
              }
              onSeekProgress={(f) =>
                setPlayback((prev) =>
                  prev ? { ...prev, elapsedSec: clamp(f, 0, 1) * prev.durationSec } : null
                )
              }
              onSpeedChange={(speed) =>
                setPlayback((prev) => (prev ? { ...prev, speed } : null))
              }
              onExit={exitPlayback}
            />
          )}
        </div>

        <div
          ref={timelineBoxRef}
          className="pointer-events-none absolute inset-x-0 bottom-0 z-[400] px-3 pb-3"
        >
          <div className="pointer-events-auto flex items-stretch border border-slate-300 bg-white">
            <div ref={timelineWrapRef} className="min-w-0 flex-1">
              <SkyeyeTimeline
                rangeFromMs={timelineRange.from}
                rangeToMs={timelineRange.to}
                minTimeMs={timelineMinMs}
                maxTimeMs={timelineMaxMs}
                selectedTimeMs={selectedTimeMs}
                isStale={isPlayerStale}
                buckets={timelineBuckets}
                onRangeChange={(from, to) => setTimelineRange({ from, to })}
                onSelectTime={(tsMs) => {
                  setIsLive(false);
                  if (playback) {
                    if (playback.mode === 'trace' && playback.trace?.onlyUpdateOnMove) {
                      const steps = playback.trace.stepPoints;
                      let bestIdx = 0;
                      for (let i = 0; i < steps.length; i += 1) {
                        if (steps[i].ts <= tsMs) bestIdx = i;
                        else break;
                      }
                      const nextElapsed = elapsedAtStepIndex(bestIdx, playback.durationSec, steps.length);
                      setPlayback((prev) => (prev ? { ...prev, elapsedSec: nextElapsed } : null));
                    } else {
                      const clampedTs = clamp(tsMs, playback.fromMs, playback.toMs);
                      const frac =
                        (clampedTs - playback.fromMs) / Math.max(1, playback.toMs - playback.fromMs);
                      setPlayback((prev) =>
                        prev ? { ...prev, elapsedSec: frac * prev.durationSec } : null
                      );
                    }
                  }
                  setSelectedTimeMs(tsMs);
                }}
                onJumpToLive={handleJumpToLive}
              />
            </div>
    
            <div className="flex shrink-0 items-stretch gap-1 border-l border-slate-300 p-1">
              <div className="flex w-28 flex-col gap-1">
                {MODE_BUTTONS.map(({ mode, label }) => {
                  const active = playback?.mode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => {
                        setSetupError(null);
                        setSetupModalMode(mode);
                      }}
                      className={`flex flex-1 items-center justify-center px-2 text-xs font-medium whitespace-nowrap ${
                        active ? 'skyeye-btn-dark' : 'skyeye-btn'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
    
              <button
                type="button"
                onClick={() => {
                  if (isLive) {
                    setIsLive(false);
                  } else {
                    handleJumpToLive();
                  }
                }}
                className={`flex w-28 items-center justify-center gap-1.5 px-3 text-xs font-medium whitespace-nowrap ${
                  isLive ? 'skyeye-btn-dark' : 'skyeye-btn'
                }`}
              >
                {isLive ? (
                  <>
                    <Radio className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Live
                  </>
                ) : (
                  'Latest ›'
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      {setupModalMode && (
        <PlaybackSetupModal
          mode={setupModalMode}
          minTimeMs={timelineMinMs}
          defaultFromMs={timelineRange.from}
          defaultToMs={timelineRange.to}
          fallbackPlayers={fallbackDirectory}
          submitting={setupSubmitting}
          externalError={setupError}
          onClose={() => {
            setSetupModalMode(null);
            setSetupError(null);
          }}
          onSubmit={(cfg) => {
            void handleStartPlayback(cfg);
          }}
        />
      )}
    </div>
  );
}
