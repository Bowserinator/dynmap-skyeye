import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { parseConfigYaml } from '../src/backend/config/loader';
import { SkyeyeRuntime } from '../src/backend/ingest/runner';

/**
 * Standalone multi-world ingestion load test exercising 3 worlds polling at 2s concurrently with full tile sweeps.
 */

const MATRIX_FLAT = [0, 0, 1, -1, 0, 0, 0, 1, 0];
const INV_FLAT = [0, -1, 0, 0, 0, 1, 1, 0, 0];

async function createSolidTileBuffer(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: {
      width: 128,
      height: 128,
      channels: 3,
      background: { r, g, b },
    },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
}

async function createFacePng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 16,
      height: 16,
      channels: 4,
      background: { r: 64, g: 132, b: 196, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

async function main(): Promise<void> {
  const durationSec = Math.max(3, Number.parseInt(process.env.SKYEYE_LOAD_SECONDS ?? '8', 10) || 8);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyeye-load-'));
  const tileBytes = await createSolidTileBuffer(46, 108, 72);
  const faceBytes = await createFacePng();
  const worlds = ['world', 'DIM-1', 'DIM1'];
  let pollCounter = 0;

  const mockConfig = {
    updaterate: 2000,
    confighash: 40404,
    defaultworld: 'world',
    defaultmap: 'flat',
    defaultzoom: 2,
    worlds: worlds.map((name) => ({
      name,
      title: name,
      center: { x: 0, y: 64, z: 0 },
      extrazoomout: 0,
      sealevel: 64,
      maps: [
        {
          name: 'flat',
          title: 'Flat',
          prefix: 'flat',
          type: 'FlatMapType',
          'image-format': 'jpg',
          mapzoomout: 3,
          mapzoomin: 0,
          worldtomap: MATRIX_FLAT,
          maptoworld: INV_FLAT,
          compassview: 'S',
        },
      ],
    })),
  };

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/up/configuration')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockConfig));
      return;
    }

    if (url.startsWith('/up/world/')) {
      pollCounter += 1;
      const now = Date.now();
      const players = Array.from({ length: 12 }, (_, i) => {
        const w = worlds[i % worlds.length];
        const angle = (pollCounter + i) * 0.25;
        return {
          world: w,
          name: `Player${i + 1}`,
          account: `Player${i + 1}`,
          x: Math.round(Math.cos(angle) * 60),
          y: 68,
          z: Math.round(Math.sin(angle) * 60),
          health: 20,
          armor: 12,
        };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          timestamp: now,
          servertime: (pollCounter * 40) % 24000,
          hasStorm: false,
          isThundering: false,
          currentcount: players.length,
          confighash: 40404,
          players,
          updates: [],
        })
      );
      return;
    }

    if (url.includes('/tiles/_markers_/marker_')) {
      const world = url.split('marker_')[1]?.split('.')[0] ?? 'world';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          timestamp: Date.now(),
          sets: {
            'flan.claims': {
              label: 'Claims',
              markers: {},
              areas: {
                [`spawn_${world}`]: {
                  label: 'Spawn',
                  x: [-128, 128],
                  z: [-128, 128],
                  color: '#0284c7',
                },
                [`_worldborder_${world}`]: {
                  label: 'World Border',
                  x: [-256, 256],
                  z: [-256, 256],
                },
              },
              lines: {},
              circles: {},
            },
          },
        })
      );
      return;
    }

    if (url.startsWith('/tiles/faces/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(faceBytes);
      return;
    }

    if (url.startsWith('/tiles/')) {
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          ETag: '"load-tile-v1"',
          'Last-Modified': 'Sat, 13 Dec 2025 00:00:00 GMT',
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        ETag: '"load-tile-v1"',
        'Last-Modified': 'Sat, 13 Dec 2025 00:00:00 GMT',
      });
      res.end(tileBytes);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const cfg = parseConfigYaml(
    `
server:
  url: "http://127.0.0.1:${port}"
  user_agent: "DynmapSkyeyeLoadTest/0.1"
  max_concurrent_requests: 6
  min_request_interval: "5ms"
  timeout: "5s"
sample_rate:
  player_metadata: "2s"
  world_metadata: "4s"
  marker_metadata: "30s"
  wilderness_world_tiles: "1m"
  claimed_world_tiles: "1m"
tiles:
  wilderness_min_z: 2
  claimed_min_z: 0
  blocks_from_claim_is_wilderness: 128
  claim_sets: ["flan.claims"]
  change_detection: "events+head"
db:
  db_path: "${tmpDir}/db"
  image_path: "${tmpDir}/img"
frontend:
  host: "127.0.0.1"
  port: 8772
`,
    tmpDir
  );

  const runtime = new SkyeyeRuntime(cfg);
  try {
    console.log(`Starting 3-world load test for ${durationSec}s against mock port ${port}...`);
    await runtime.start({ withApiServer: false });

    const endAt = Date.now() + durationSec * 1000;
    while (Date.now() < endAt) {
      await new Promise((r) => setTimeout(r, 1000));
    }

    const metrics = runtime.getMetrics();
    const memMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    console.log(
      JSON.stringify(
        {
          durationSec,
          worldsPolled: metrics.activeWorlds.map((w) => w.name),
          samplesAll: metrics.sampleStatsAll,
          queueDepth: metrics.queueDepth,
          storage: metrics.storage,
          processRssMb: memMb,
        },
        null,
        2
      )
    );
  } finally {
    await runtime.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

void main();
