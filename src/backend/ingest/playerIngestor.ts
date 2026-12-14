import { normalizePlayerName } from '../../utils/strings';
import { isWorldEnabled, type SkyeyeConfig } from '../config/schema';
import type { PlayerRepository } from '../db/repositories/players';
import type { DynmapApiClient } from '../dynmap/client';
import type { DynmapPlayer } from '../dynmap/schemas';
import type { AppLogger } from '../logger';
import type { ImageStore } from '../store/imageStore';
import { clamp } from '../../utils/math';
import { decodeTrackChunk, encodeTrackChunk, type TrackSample } from '../store/trackCodec';

const DEFAULT_CHUNK_FLUSH_MS = 5 * 60_000;

interface ActivePlayerState {
  playerId: number;
  name: string;
  world: string;
  sessionId: number;
  lastSeenAt: number;
  samples: TrackSample[];
}

export interface PlayerTrackPoint extends TrackSample {
  gapBefore?: boolean;
}

export interface PlayerTracePoint extends TrackSample {
  world: string;
}

export interface PlayerDirectoryEntry {
  playerId: number;
  name: string;
  skin: string | null;
  lastSeen: number;
}

export interface PlayerSnapshotAtTime {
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

export class PlayerIngestor {
  private readonly config: SkyeyeConfig;
  private readonly dynmap: DynmapApiClient;
  private readonly playerRepo: PlayerRepository;
  private readonly imageStore: ImageStore;
  private readonly logger?: AppLogger;
  private readonly chunkFlushMs: number;
  private readonly absenceTimeoutMs: number;

  private readonly activePlayers = new Map<string, ActivePlayerState>();
  private readonly skinLastChecked = new Map<string, number>();
  private readonly pendingSkinFetches = new Set<string>();
  private lastGlobalPollTs = -1;

  constructor(deps: {
    config: SkyeyeConfig;
    dynmap: DynmapApiClient;
    playerRepo: PlayerRepository;
    imageStore: ImageStore;
    sampleCadenceMs?: number;
    chunkFlushMs?: number;
    logger?: AppLogger;
  }) {
    this.config = deps.config;
    this.dynmap = deps.dynmap;
    this.playerRepo = deps.playerRepo;
    this.imageStore = deps.imageStore;
    this.logger = deps.logger;
    this.chunkFlushMs = deps.chunkFlushMs ?? DEFAULT_CHUNK_FLUSH_MS;
    const cadence = deps.sampleCadenceMs ?? deps.config.sample_rate.player_metadata;
    this.absenceTimeoutMs = cadence * 2;
  }

  async ingestPlayers(
    players: DynmapPlayer[],
    observedAt: number,
    signal?: AbortSignal
  ): Promise<{ sampled: number; flushedChunks: number; closedSessions: number }> {
    if (observedAt <= this.lastGlobalPollTs) {
      return { sampled: 0, flushedChunks: 0, closedSessions: 0 };
    }
    this.lastGlobalPollTs = observedAt;

    let sampled = 0;
    let flushedChunks = 0;
    let closedSessions = 0;
    const seenThisPoll = new Set<string>();

    for (const rawPlayer of players) {
      if (!isWorldEnabled(this.config, rawPlayer.world)) continue;

      const name = normalizePlayerName(rawPlayer.name);
      if (!name) continue;
      seenThisPoll.add(name);

      const sample: TrackSample = {
        ts: observedAt,
        x: rawPlayer.x,
        y: rawPlayer.y,
        z: rawPlayer.z,
        health: rawPlayer.health,
        armor: rawPlayer.armor,
      };

      const existing = this.activePlayers.get(name);
      if (!existing) {
        const playerId = this.playerRepo.ensurePlayer(name);
        const open = this.playerRepo.getOpenSession(playerId);
        let sessionId: number;
        if (open && open.world === rawPlayer.world) {
          sessionId = open.session_id;
        } else {
          if (open) {
            this.playerRepo.closeSession(open.session_id, observedAt);
            closedSessions += 1;
          }
          sessionId = this.playerRepo.insertSession(playerId, rawPlayer.world, observedAt, null);
        }

        this.activePlayers.set(name, {
          playerId,
          name,
          world: rawPlayer.world,
          sessionId,
          lastSeenAt: observedAt,
          samples: [sample],
        });
      } else if (existing.world !== rawPlayer.world) {
        if (this.flushPlayerBuffer(existing)) {
          flushedChunks += 1;
        }
        this.playerRepo.closeSession(existing.sessionId, observedAt);
        closedSessions += 1;

        existing.world = rawPlayer.world;
        existing.sessionId = this.playerRepo.insertSession(
          existing.playerId,
          rawPlayer.world,
          observedAt,
          null
        );
        existing.lastSeenAt = observedAt;
        existing.samples = [sample];
      } else {
        existing.lastSeenAt = observedAt;
        existing.samples.push(sample);
        if (observedAt - existing.samples[0].ts >= this.chunkFlushMs) {
          if (this.flushPlayerBuffer(existing)) {
            flushedChunks += 1;
          }
        }
      }

      sampled += 1;
      void this.maybeRefreshSkin(name, observedAt, signal);
    }

    for (const [name, state] of this.activePlayers.entries()) {
      if (seenThisPoll.has(name)) continue;
      if (observedAt - state.lastSeenAt > this.absenceTimeoutMs) {
        if (this.flushPlayerBuffer(state)) {
          flushedChunks += 1;
        }
        this.playerRepo.closeSession(state.sessionId, state.lastSeenAt);
        closedSessions += 1;
        this.activePlayers.delete(name);
      }
    }

    return { sampled, flushedChunks, closedSessions };
  }

  getActiveSamplesSnapshot(): Array<{
    playerId: number;
    name: string;
    world: string;
    samples: TrackSample[];
  }> {
    const out: Array<{ playerId: number; name: string; world: string; samples: TrackSample[] }> = [];
    for (const state of this.activePlayers.values()) {
      if (state.samples.length === 0) continue;
      out.push({
        playerId: state.playerId,
        name: state.name,
        world: state.world,
        samples: state.samples.slice(),
      });
    }
    return out;
  }

  flushAll(): number {
    let flushed = 0;
    for (const state of this.activePlayers.values()) {
      if (this.flushPlayerBuffer(state)) {
        flushed += 1;
      }
    }
    return flushed;
  }

  private flushPlayerBuffer(state: ActivePlayerState): boolean {
    if (state.samples.length === 0) return false;
    const blob = encodeTrackChunk(state.samples);
    this.playerRepo.insertTrackChunk({
      playerId: state.playerId,
      world: state.world,
      tStart: state.samples[0].ts,
      tEnd: state.samples[state.samples.length - 1].ts,
      n: state.samples.length,
      blob,
    });
    state.samples = [];
    return true;
  }

  private async maybeRefreshSkin(
    name: string,
    observedAt: number,
    signal?: AbortSignal
  ): Promise<void> {
    const refreshMs = this.config.sample_rate.player_head_images;
    const lastChecked = this.skinLastChecked.get(name);
    if (lastChecked !== undefined && observedAt - lastChecked < refreshMs) {
      return;
    }
    if (this.pendingSkinFetches.has(name)) return;

    const playerId = this.playerRepo.ensurePlayer(name);
    const latestSkin = this.playerRepo.getLatestSkinAtOrBefore(playerId, observedAt);
    if (
      latestSkin &&
      observedAt - latestSkin.last_seen < refreshMs &&
      this.imageStore.existsOnDisk('player', latestSkin.image_name)
    ) {
      this.skinLastChecked.set(name, observedAt);
      return;
    }

    this.pendingSkinFetches.add(name);
    this.skinLastChecked.set(name, observedAt);
    try {
      const res = await this.dynmap.getFace(name, '16x16', signal);
      const saved = this.imageStore.putImage({
        kind: 'player',
        subject: name,
        bytes: res.body,
        observedAt,
        contentType: res.headers['content-type'] ?? null,
      });
      this.playerRepo.recordSkin(playerId, saved.row.name, observedAt);
    } catch (err) {
      this.logger?.warn({ player: name, err }, 'Failed to fetch player face image');
    } finally {
      this.pendingSkinFetches.delete(name);
    }
  }
}

/**
 * Query snapped player positions and skin history at a target timestamp.
 */
export type ActiveSamplesProvider = () => Array<{
  playerId: number;
  name: string;
  world: string;
  samples: TrackSample[];
}>;

export class PlayerReadService {
  private readonly playerRepo: PlayerRepository;
  private readonly activeProvider?: ActiveSamplesProvider;

  constructor(playerRepo: PlayerRepository, activeProvider?: ActiveSamplesProvider) {
    this.playerRepo = playerRepo;
    this.activeProvider = activeProvider;
  }

  getPositionsAt(t: number, searchWindowMs = 10 * 60_000): PlayerSnapshotAtTime[] {
    const players = this.playerRepo.listAllPlayers();
    const onlinePlayerIds = this.playerRepo.getOnlinePlayerIdsAt(t);
    const activeByPlayerId = new Map<number, { world: string; samples: TrackSample[] }>();
    if (this.activeProvider) {
      for (const entry of this.activeProvider()) {
        activeByPlayerId.set(entry.playerId, { world: entry.world, samples: entry.samples });
      }
    }
    const results: PlayerSnapshotAtTime[] = [];

    for (const player of players) {
      let chunks = this.playerRepo.listTrackChunksNearTime(player.player_id, t, searchWindowMs);
      if (chunks.length === 0) {
        const prev = this.playerRepo.getLastTrackChunkBefore(player.player_id, t);
        if (prev) chunks = [prev];
      }
      const active = activeByPlayerId.get(player.player_id);
      if (chunks.length === 0 && !active) continue;

      let bestSample: TrackSample | null = null;
      let bestWorld = chunks[0]?.world ?? active?.world ?? '';
      let bestDist = Infinity;

      for (const chunk of chunks) {
        const samples = decodeTrackChunk(chunk.blob);
        for (const s of samples) {
          const dist = Math.abs(s.ts - t);
          if (dist < bestDist) {
            bestDist = dist;
            bestSample = s;
            bestWorld = chunk.world;
          }
        }
      }

      if (active) {
        for (const s of active.samples) {
          const dist = Math.abs(s.ts - t);
          if (dist < bestDist) {
            bestDist = dist;
            bestSample = s;
            bestWorld = active.world;
          }
        }
      }

      if (!bestSample) continue;
      const skin = this.playerRepo.getLatestSkinAtOrBefore(player.player_id, t);
      results.push({
        playerId: player.player_id,
        name: player.name,
        world: bestWorld,
        x: bestSample.x,
        y: bestSample.y,
        z: bestSample.z,
        health: bestSample.health,
        armor: bestSample.armor,
        sampleTs: bestSample.ts,
        ageMs: Math.abs(t - bestSample.ts),
        skin: skin?.image_name ?? null,
        online: onlinePlayerIds.has(player.player_id),
      });
    }

    return results;
  }

  listPlayerDirectory(): PlayerDirectoryEntry[] {
    return this.playerRepo.listPlayersWithLatestSkin().map((row) => ({
      playerId: row.player_id,
      name: row.name,
      skin: row.skin,
      lastSeen: row.last_seen,
    }));
  }

  getPlayerTrace(
    playerId: number,
    fromMs: number,
    toMs: number,
    frames?: number
  ): { player: PlayerDirectoryEntry; points: PlayerTracePoint[] } | null {
    const entry = this.listPlayerDirectory().find((p) => p.playerId === playerId);
    if (!entry) return null;

    const points: PlayerTracePoint[] = [];
    const chunks = this.playerRepo.queryPlayerTrackChunksAllWorlds(playerId, fromMs, toMs);
    for (const chunk of chunks) {
      for (const s of decodeTrackChunk(chunk.blob)) {
        if (s.ts >= fromMs && s.ts <= toMs) {
          points.push({ ...s, world: chunk.world });
        }
      }
    }

    if (this.activeProvider) {
      for (const active of this.activeProvider()) {
        if (active.playerId !== playerId) continue;
        for (const s of active.samples) {
          if (s.ts >= fromMs && s.ts <= toMs) {
            points.push({ ...s, world: active.world });
          }
        }
      }
    }

    points.sort((a, b) => a.ts - b.ts);
    const deduped: PlayerTracePoint[] = [];
    for (const pt of points) {
      const prev = deduped[deduped.length - 1];
      if (prev && prev.ts === pt.ts && prev.world === pt.world) continue;
      deduped.push(pt);
    }

    if (frames === undefined || deduped.length <= frames) {
      return { player: entry, points: deduped };
    }

    const span = Math.max(1, toMs - fromMs);
    const sampled: PlayerTracePoint[] = [];
    let lastBucket = -1;
    for (const pt of deduped) {
      const bucket = clamp(Math.floor(((pt.ts - fromMs) / span) * frames), 0, frames - 1);
      if (bucket === lastBucket) {
        sampled[sampled.length - 1] = pt;
      } else {
        sampled.push(pt);
        lastBucket = bucket;
      }
    }

    return { player: entry, points: sampled };
  }

  getHeatmapFrames(
    world: string,
    fromMs: number,
    toMs: number,
    frameCount: number,
    baseCellSize: number
  ): Array<[number, number, number, number]> {
    const safeFrames = clamp(Math.floor(frameCount), 1, 3_600);
    const safeCell = Math.max(1, Math.floor(baseCellSize));
    const span = Math.max(1, toMs - fromMs);
    const counts = new Map<string, { frame: number; cx: number; cz: number; count: number }>();

    const record = (ts: number, x: number, z: number) => {
      if (ts < fromMs || ts > toMs) return;
      const frame = clamp(Math.floor(((ts - fromMs) / span) * safeFrames), 0, safeFrames - 1);
      const cx = Math.floor(x / safeCell);
      const cz = Math.floor(z / safeCell);
      const key = `${frame}:${cx}:${cz}`;
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { frame, cx, cz, count: 1 });
      }
    };

    const chunks = this.playerRepo.queryWorldTrackChunks(world, fromMs, toMs);
    for (const chunk of chunks) {
      for (const s of decodeTrackChunk(chunk.blob)) {
        record(s.ts, s.x, s.z);
      }
    }

    if (this.activeProvider) {
      for (const active of this.activeProvider()) {
        if (active.world !== world) continue;
        for (const s of active.samples) {
          record(s.ts, s.x, s.z);
        }
      }
    }

    return Array.from(counts.values())
      .sort((a, b) => a.frame - b.frame || a.cx - b.cx || a.cz - b.cz)
      .map((e) => [e.frame, e.cx, e.cz, e.count]);
  }

  getWorldTracksRange(
    world: string,
    fromMs: number,
    toMs: number,
    playerId?: number
  ): Array<{ playerId: number; name: string; points: PlayerTrackPoint[] }> {
    const chunks = this.playerRepo.queryWorldTrackChunks(world, fromMs, toMs, playerId);
    const byPlayer = new Map<number, { playerId: number; name: string; points: PlayerTrackPoint[] }>();

    for (const chunk of chunks) {
      let entry = byPlayer.get(chunk.player_id);
      if (!entry) {
        entry = { playerId: chunk.player_id, name: chunk.player_name, points: [] };
        byPlayer.set(chunk.player_id, entry);
      }
      for (const s of decodeTrackChunk(chunk.blob)) {
        if (s.ts >= fromMs && s.ts <= toMs) {
          entry.points.push(s);
        }
      }
    }

    const otherWorldIntervals = new Map<number, Array<{ tStart: number; tEnd: number }>>();
    for (const row of this.playerRepo.queryOtherWorldTrackIntervals(world, fromMs, toMs, playerId)) {
      let list = otherWorldIntervals.get(row.player_id);
      if (!list) {
        list = [];
        otherWorldIntervals.set(row.player_id, list);
      }
      list.push({ tStart: row.t_start, tEnd: row.t_end });
    }

    if (this.activeProvider) {
      for (const active of this.activeProvider()) {
        if (playerId !== undefined && active.playerId !== playerId) continue;
        if (active.world !== world) {
          let minTs = Infinity;
          let maxTs = -Infinity;
          for (const s of active.samples) {
            if (s.ts >= fromMs && s.ts <= toMs) {
              if (s.ts < minTs) minTs = s.ts;
              if (s.ts > maxTs) maxTs = s.ts;
            }
          }
          if (Number.isFinite(minTs)) {
            let list = otherWorldIntervals.get(active.playerId);
            if (!list) {
              list = [];
              otherWorldIntervals.set(active.playerId, list);
            }
            list.push({ tStart: minTs, tEnd: maxTs });
          }
          continue;
        }
        let entry = byPlayer.get(active.playerId);
        if (!entry) {
          entry = { playerId: active.playerId, name: active.name, points: [] };
          byPlayer.set(active.playerId, entry);
        }
        for (const s of active.samples) {
          if (s.ts >= fromMs && s.ts <= toMs) {
            entry.points.push(s);
          }
        }
      }
    }

    for (const entry of byPlayer.values()) {
      entry.points.sort((a, b) => a.ts - b.ts);
      const others = otherWorldIntervals.get(entry.playerId);
      if (!others || others.length === 0) continue;
      for (let i = 1; i < entry.points.length; i += 1) {
        const prevTs = entry.points[i - 1].ts;
        const currTs = entry.points[i].ts;
        if (others.some((iv) => iv.tEnd > prevTs && iv.tStart < currTs)) {
          entry.points[i].gapBefore = true;
        }
      }
    }

    return Array.from(byPlayer.values()).filter((p) => p.points.length > 0);
  }
}
