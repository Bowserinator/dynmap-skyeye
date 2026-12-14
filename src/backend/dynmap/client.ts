import { formatTileRelativePath } from '../../utils/tiles';
import type { HttpResponseData, RateLimitedHttpClient } from '../http/client';
import {
  DynmapConfigurationSchema,
  DynmapMarkerFileSchema,
  DynmapWorldUpdateSchema,
  type DynmapConfiguration,
  type DynmapMarkerFile,
  type DynmapWorldUpdate,
} from './schemas';

export class DynmapApiClient {
  private readonly baseUrl: string;
  private readonly http: RateLimitedHttpClient;

  constructor(baseUrl: string, http: RateLimitedHttpClient) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.http = http;
  }

  async getConfiguration(signal?: AbortSignal): Promise<DynmapConfiguration> {
    const raw = await this.http.getJson(`${this.baseUrl}/up/configuration`, {
      kind: 'config',
      signal,
    });
    return DynmapConfigurationSchema.parse(raw);
  }

  async getWorldUpdate(
    worldName: string,
    cursorMs: number,
    signal?: AbortSignal
  ): Promise<DynmapWorldUpdate> {
    const encodedWorld = encodeURIComponent(worldName);
    const cursor = Math.max(0, Math.floor(cursorMs));
    const raw = await this.http.getJson(`${this.baseUrl}/up/world/${encodedWorld}/${cursor}`, {
      kind: 'world',
      world: worldName,
      signal,
    });
    return DynmapWorldUpdateSchema.parse(raw);
  }

  async getMarkers(worldName: string, signal?: AbortSignal): Promise<DynmapMarkerFile> {
    const encodedWorld = encodeURIComponent(worldName);
    const raw = await this.http.getJson(
      `${this.baseUrl}/tiles/_markers_/marker_${encodedWorld}.json`,
      {
        kind: 'markers',
        world: worldName,
        signal,
      }
    );
    return DynmapMarkerFileSchema.parse(raw);
  }

  tileUrl(
    worldName: string,
    prefix: string,
    zoom: number,
    x: number,
    y: number,
    ext: string
  ): string {
    const rel = formatTileRelativePath(prefix, zoom, x, y, ext);
    return `${this.baseUrl}/tiles/${encodeURIComponent(worldName)}/${rel}`;
  }

  async getTile(
    params: {
      world: string;
      prefix: string;
      zoom: number;
      x: number;
      y: number;
      ext: string;
      etag?: string | null;
      lastModified?: string | null;
    },
    signal?: AbortSignal
  ): Promise<HttpResponseData> {
    return this.http.get(
      this.tileUrl(params.world, params.prefix, params.zoom, params.x, params.y, params.ext),
      {
        kind: 'tile_get',
        world: params.world,
        etag: params.etag,
        lastModified: params.lastModified,
        signal,
      }
    );
  }

  async headTile(
    params: {
      world: string;
      prefix: string;
      zoom: number;
      x: number;
      y: number;
      ext: string;
      etag?: string | null;
      lastModified?: string | null;
    },
    signal?: AbortSignal
  ): Promise<HttpResponseData> {
    return this.http.head(
      this.tileUrl(params.world, params.prefix, params.zoom, params.x, params.y, params.ext),
      {
        kind: 'tile_head',
        world: params.world,
        etag: params.etag,
        lastModified: params.lastModified,
        signal,
      }
    );
  }

  async getFace(playerName: string, size: '16x16' | '32x32' = '16x16', signal?: AbortSignal): Promise<HttpResponseData> {
    const encoded = encodeURIComponent(playerName);
    return this.http.get(`${this.baseUrl}/tiles/faces/${size}/${encoded}.png`, {
      kind: 'face',
      signal,
    });
  }

  async getIcon(iconId: string, signal?: AbortSignal): Promise<HttpResponseData> {
    const clean = iconId.replace(/^\/+/, '').replace(/\.png$/i, '');
    return this.http.get(`${this.baseUrl}/tiles/_markers_/${encodeURIComponent(clean)}.png`, {
      kind: 'icon',
      signal,
    });
  }
}
