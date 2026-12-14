/**
 * Shared frontend TypeScript contracts for the Skyeye Read API.
 */

export interface SkyeyeMapMetadata {
  name: string;
  title: string;
  prefix: string;
  type: string | null;
  scale: number | null;
  imageFormat: string;
  mapzoomout: number;
  mapzoomin: number;
  worldtomap: number[];
  maptoworld: number[];
  compassview: string;
  azimuth: number | null;
  inclination: number | null;
}

export interface SkyeyeWorldMetadata {
  name: string;
  title: string;
  center: { x: number; y: number; z: number };
  extrazoomout: number;
  sealevel: number;
  maps: SkyeyeMapMetadata[];
}

export interface WorldsApiResponse {
  updaterate: number;
  confighash: number | null;
  defaultworld: string | null;
  defaultmap: string | null;
  defaultzoom: number | null;
  storageMode: string;
  sampleRates?: {
    playerMetadataMs: number;
    worldMetadataMs: number;
    markerMetadataMs: number;
  };
  tileRefreshIntervalMs?: number;
  playerTrailWindowMs?: number;
  dataBounds?: {
    minMs: number | null;
    maxMs: number | null;
  };
  worlds: SkyeyeWorldMetadata[];
}

export interface WorldStateApiResponse {
  world: string | null;
  t: number;
  latestTs: number | null;
  validityWindowMs: number;
  ageMs: number | null;
  isStale: boolean;
  state: {
    id: number;
    world: string;
    ts: number;
    server_time: number;
    has_storm: number;
    is_thundering: number;
    player_count: number;
    confighash: number;
  } | null;
  serverTimeInfo: {
    ticks: number;
    normalizedTicks: number;
    day: number;
    hours: number;
    minutes: number;
    clock: string;
    phase: 'day' | 'dusk' | 'night' | 'dawn';
  } | null;
}

export interface MarkerEntityItem {
  intervalId: number;
  recordId: number;
  world: string;
  kind: 'marker' | 'area' | 'line' | 'circle';
  setId: string;
  entityKey: string;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  icon: string | null;
  iconImage?: string | null;
  validFrom: number;
  lastConfirmed: number;
  validTo: number | null;
  data: {
    label?: string;
    desc?: string;
    x?: number | number[];
    y?: number | number[];
    z?: number | number[];
    xr?: number;
    zr?: number;
    color?: string;
    fillcolor?: string;
    opacity?: number;
    fillopacity?: number;
    weight?: number;
    icon?: string;
  };
}

export interface PlayerSnapshotItem {
  playerId: number;
  name: string;
  world: string;
  x: number;
  y: number;
  z: number;
  health: number;
  armor: number;
  sampleTs: number;
  ageMs: number;
  skin: string | null;
  online: boolean;
}

export interface PlayerTrackItem {
  playerId: number;
  name: string;
  points: Array<{
    ts: number;
    x: number;
    y: number;
    z: number;
    health: number;
    armor: number;
    gapBefore?: boolean;
  }>;
}

export interface TimelineBucketItem {
  bucket: number;
  startMs: number;
  endMs: number;
  kind: string;
  ok: number;
  unchanged: number;
  failed: number;
}

export interface HeatmapCellItem {
  cellX: number;
  cellZ: number;
  x: number;
  z: number;
  count: number;
}

export interface LayerToggles {
  claims: boolean;
  markers: boolean;
  players: boolean;
  heatmap: boolean;
  trails: boolean;
}

export interface QueueMapSummary {
  world: string;
  worldTitle: string;
  map: string;
  mapTitle: string;
  mapzoomout: number;
  expectedRootCount: number;
  downloadedCount: number;
  versionCount: number;
  queuedCount: number;
  unprobedCount: number;
  missingOrFailedCount: number;
  notDownloadedCount: number;
}

export interface QueuedTileEntry {
  source: 'dirty_event' | 'sweep';
  world: string;
  map: string;
  zoom: number;
  x: number;
  y: number;
  reason: string;
  forceReprobe: boolean;
  eventTs?: number;
}

export interface NotDownloadedTileEntry {
  world: string;
  map: string;
  zoom: number;
  x: number;
  y: number;
  reason: 'unprobed_root' | 'unprobed_child' | 'missing_404' | 'checked_no_record';
  lastChecked: number | null;
  lastStatus: number | null;
  inQueue: boolean;
}

export interface ActiveSweepSummary {
  world: string;
  map: string;
  reason: string;
  startedAt: number;
  pendingCount: number;
  currentTile: { zoom: number; x: number; y: number } | null;
  stats: {
    world: string;
    map: string;
    probed: number;
    fetched: number;
    recordsInserted: number;
    unchanged: number;
    missing: number;
    errors: number;
  };
}

export interface QueueApiResponse {
  capturedAt: number;
  mode: 'live' | 'standalone';
  dirtyQueueCount: number;
  activeSweepCount: number;
  discoveredMaps: string[];
  fullSweepNeededWorlds: string[];
  pendingClaimReevalWorlds: string[];
  activeSweeps: ActiveSweepSummary[];
  maps: QueueMapSummary[];
  queued: QueuedTileEntry[];
  queuedTruncated: boolean;
  notDownloaded: NotDownloadedTileEntry[];
  notDownloadedTotal: number;
  notDownloadedTruncated: boolean;
}

export interface QueueTilesApiResponse {
  capturedAt: number;
  mode: 'live' | 'standalone';
  world: string;
  map: string;
  tiles: Array<[zoom: number, x: number, y: number]>;
  total: number;
  truncated: boolean;
}

export type PlaybackMode = 'timelapse' | 'trace' | 'heatmap';

export interface PlayerDirectoryItem {
  playerId: number;
  name: string;
  skin: string | null;
  lastSeen: number;
}

export interface PlayerTracePoint {
  ts: number;
  world: string;
  x: number;
  y: number;
  z: number;
  health: number;
  armor: number;
}

export interface PlayerTraceResponse {
  player: PlayerDirectoryItem;
  from: number;
  to: number;
  points: PlayerTracePoint[];
}

export interface HeatmapFramesResponse {
  world: string;
  from: number;
  to: number;
  frameCount: number;
  baseCellSize: number;
  frames: Array<[frameIdx: number, cellX: number, cellZ: number, count: number]>;
}
