import type { LayerToggles } from '../types';

/**
 * URL query-string serialization for share links so view state round-trips cleanly.
 */

export interface ShareViewState {
  world: string;
  map: string;
  zoom: number;
  x: number;
  z: number;
  t: number;
  live: boolean;
  layers: LayerToggles;
}

export const DEFAULT_LAYERS: LayerToggles = {
  claims: true,
  markers: true,
  players: true,
  heatmap: false,
  trails: false,
};

export function parseShareState(search: string): Partial<ShareViewState> {
  const params = new URLSearchParams(search);
  const out: Partial<ShareViewState> = {};

  const world = params.get('world');
  if (world) out.world = world;

  const map = params.get('map');
  if (map) out.map = map;

  const zoom = Number(params.get('zoom'));
  if (params.has('zoom') && Number.isFinite(zoom)) out.zoom = zoom;

  const x = Number(params.get('x'));
  if (params.has('x') && Number.isFinite(x)) out.x = x;

  const z = Number(params.get('z'));
  if (params.has('z') && Number.isFinite(z)) out.z = z;

  const t = Number(params.get('t'));
  if (params.has('t') && Number.isFinite(t) && t > 0) out.t = t;

  if (params.has('live')) {
    out.live = params.get('live') !== '0';
  }

  const layersRaw = params.get('layers');
  if (layersRaw !== null) {
    const active = new Set(layersRaw.split(',').filter(Boolean));
    out.layers = {
      claims: active.has('claims'),
      markers: active.has('markers'),
      players: active.has('players'),
      heatmap: active.has('heatmap'),
      trails: active.has('trails'),
    };
  }

  return out;
}

export function serializeShareState(
  state: ShareViewState,
  baseUrl?: string
): string {
  const params = new URLSearchParams();
  params.set('world', state.world);
  params.set('map', state.map);
  params.set('zoom', String(Math.round(state.zoom * 100) / 100));
  params.set('x', String(Math.round(state.x)));
  params.set('z', String(Math.round(state.z)));
  if (!state.live) {
    params.set('t', String(Math.floor(state.t)));
  }
  params.set('live', state.live ? '1' : '0');

  const enabledLayers = (Object.keys(DEFAULT_LAYERS) as Array<keyof LayerToggles>).filter(
    (k) => state.layers[k]
  );
  params.set('layers', enabledLayers.join(','));

  const origin =
    baseUrl ??
    (typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : '/');
  return `${origin}?${params.toString()}`;
}
