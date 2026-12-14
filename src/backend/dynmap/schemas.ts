import { z } from 'zod';

/**
 * Zod schemas for Dynmap HTTP API responses.
 * All object schemas use .passthrough() so unknown fields added in server upgrades
 * are preserved rather than stripped or failing validation.
 */

export const DynmapMapConfigSchema = z
  .object({
    name: z.string(),
    title: z.string().optional(),
    prefix: z.string(),
    type: z.string().optional(),
    scale: z.number().optional(),
    'image-format': z.string().default('jpg'),
    mapzoomout: z.number().int().min(0).default(5),
    mapzoomin: z.number().int().min(0).optional(),
    worldtomap: z.array(z.number()).length(9),
    maptoworld: z.array(z.number()).length(9),
    compassview: z.string().optional(),
    azimuth: z.number().optional(),
    inclination: z.number().optional(),
    icon: z.string().nullish(),
  })
  .passthrough();

export const DynmapWorldConfigSchema = z
  .object({
    name: z.string(),
    title: z.string().optional(),
    center: z
      .object({
        x: z.number(),
        y: z.number(),
        z: z.number(),
      })
      .passthrough()
      .optional(),
    extrazoomout: z.number().optional(),
    sealevel: z.number().optional(),
    worldheight: z.number().optional(),
    protected: z.boolean().optional(),
    maps: z.array(DynmapMapConfigSchema).default([]),
  })
  .passthrough();

export const DynmapConfigurationSchema = z
  .object({
    updaterate: z.number().positive().default(2000),
    confighash: z.number(),
    defaultworld: z.string().optional(),
    defaultmap: z.string().optional(),
    defaultzoom: z.number().optional(),
    maxcount: z.number().optional(),
    showofflineplayers: z.boolean().optional(),
    worlds: z.array(DynmapWorldConfigSchema).default([]),
  })
  .passthrough();

export const DynmapPlayerSchema = z
  .object({
    world: z.string(),
    name: z.string(),
    account: z.string(),
    x: z.number(),
    y: z.number(),
    z: z.number(),
    health: z.number().default(20),
    armor: z.number().default(0),
    sort: z.number().optional(),
    type: z.string().optional(),
  })
  .passthrough();

export const DynmapTileUpdateEventSchema = z
  .object({
    type: z.literal('tile'),
    name: z.string(),
    timestamp: z.number(),
  })
  .passthrough();

export const DynmapComponentUpdateEventSchema = z
  .object({
    type: z.literal('component'),
    msg: z.string().optional(),
    ctype: z.string().optional(),
    set: z.string().optional(),
    id: z.string().optional(),
    label: z.string().optional(),
    icon: z.string().optional(),
    timestamp: z.number(),
  })
  .passthrough();

export const DynmapGenericUpdateEventSchema = z
  .object({
    type: z.string(),
    timestamp: z.number(),
  })
  .passthrough();

export const DynmapUpdateEventSchema = z.union([
  DynmapTileUpdateEventSchema,
  DynmapComponentUpdateEventSchema,
  DynmapGenericUpdateEventSchema,
]);

export const DynmapWorldUpdateSchema = z
  .object({
    currentcount: z.number().optional(),
    hasStorm: z.boolean().default(false),
    isThundering: z.boolean().default(false),
    confighash: z.number(),
    servertime: z.number(),
    timestamp: z.number(),
    players: z.array(DynmapPlayerSchema).default([]),
    updates: z.array(DynmapUpdateEventSchema).default([]),
  })
  .passthrough();

export const DynmapMarkerSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    z: z.number(),
    icon: z.string().nullish(),
    dim: z.string().optional(),
    label: z.string().default(''),
    markup: z.boolean().optional(),
  })
  .passthrough();

export const DynmapAreaSchema = z
  .object({
    x: z.array(z.number()),
    z: z.array(z.number()),
    ytop: z.number().optional(),
    ybottom: z.number().optional(),
    label: z.string().default(''),
    desc: z.string().optional(),
    color: z.string().optional(),
    fillcolor: z.string().optional(),
    opacity: z.number().optional(),
    fillopacity: z.number().optional(),
    weight: z.number().optional(),
    markup: z.boolean().optional(),
  })
  .passthrough();

export const DynmapLineSchema = z
  .object({
    x: z.array(z.number()),
    y: z.array(z.number()).optional(),
    z: z.array(z.number()),
    label: z.string().default(''),
    desc: z.string().optional(),
    color: z.string().optional(),
    opacity: z.number().optional(),
    weight: z.number().optional(),
  })
  .passthrough();

export const DynmapCircleSchema = z
  .object({
    x: z.number(),
    y: z.number().optional(),
    z: z.number(),
    xr: z.number(),
    zr: z.number(),
    label: z.string().default(''),
    desc: z.string().optional(),
    color: z.string().optional(),
    fillcolor: z.string().optional(),
  })
  .passthrough();

export const DynmapMarkerSetSchema = z
  .object({
    label: z.string().default(''),
    hide: z.boolean().default(false),
    layerprio: z.number().default(0),
    markers: z.record(z.string(), DynmapMarkerSchema).default({}),
    areas: z.record(z.string(), DynmapAreaSchema).default({}),
    lines: z.record(z.string(), DynmapLineSchema).default({}),
    circles: z.record(z.string(), DynmapCircleSchema).default({}),
  })
  .passthrough();

export const DynmapMarkerFileSchema = z
  .object({
    sets: z.record(z.string(), DynmapMarkerSetSchema).default({}),
    timestamp: z.number().optional(),
  })
  .passthrough();

export type DynmapMapConfig = z.infer<typeof DynmapMapConfigSchema>;
export type DynmapWorldConfig = z.infer<typeof DynmapWorldConfigSchema>;
export type DynmapConfiguration = z.infer<typeof DynmapConfigurationSchema>;
export type DynmapPlayer = z.infer<typeof DynmapPlayerSchema>;
export type DynmapUpdateEvent = z.infer<typeof DynmapUpdateEventSchema>;
export type DynmapWorldUpdate = z.infer<typeof DynmapWorldUpdateSchema>;
export type DynmapMarker = z.infer<typeof DynmapMarkerSchema>;
export type DynmapArea = z.infer<typeof DynmapAreaSchema>;
export type DynmapLine = z.infer<typeof DynmapLineSchema>;
export type DynmapCircle = z.infer<typeof DynmapCircleSchema>;
export type DynmapMarkerSet = z.infer<typeof DynmapMarkerSetSchema>;
export type DynmapMarkerFile = z.infer<typeof DynmapMarkerFileSchema>;
