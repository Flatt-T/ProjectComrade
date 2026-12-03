// THU-2943: the seamless world's region layout. Regions are an invisible
// computational partition: each one owns a tile of a world-level grid, and a
// unit crossing an edge is handed to the region on the neighbouring tile —
// the player never sees or chooses a region.
//
// Owner decisions (3 December 2026): regions that existed before the layout
// are kept byte-for-byte and embedded as `legacy` tiles (islands); regions
// created afterwards are `contiguous` tiles. Tiles are allocated on a
// deterministic outward spiral from (0, 0), under a per-world advisory lock.
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { mmoOne, mmoQuery, mmoTransaction } from './db.js';

/** The world's shared terrain seed: stable per world, so every region samples one field. */
export function worldSeedFor(worldId: string): number {
  return parseInt(createHash('sha256').update(`comrade-world:${worldId}`).digest('hex').slice(0, 8), 16) | 0;
}

export type Edge = 'north' | 'south' | 'east' | 'west';
export interface WorldTile { world_id: string; region_id: string; tile_x: number; tile_y: number; kind: 'legacy' | 'contiguous' }

const STEP: Record<Edge, [number, number]> = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
export const OPPOSITE: Record<Edge, Edge> = { north: 'south', south: 'north', east: 'west', west: 'east' };

/** The n-th cell of the outward square spiral from (0, 0): 0,0 then 1,0, 1,1, 0,1, -1,1 … */
export function spiralCell(n: number): [number, number] {
  if (n === 0) return [0, 0];
  let x = 0, y = 0, dx = 1, dy = 0, step = 0;
  for (let run = 1; ; run++) {
    for (let turn = 0; turn < 2; turn++) {
      for (let k = 0; k < run; k++) {
        x += dx; y += dy; step++;
        if (step === n) return [x, y];
      }
      [dx, dy] = [-dy, dx];
    }
  }
}

async function lockWorld(tx: PoolClient, worldId: string) {
  await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`world-layout:${worldId}`]);
}

async function allocate(tx: PoolClient, worldId: string, regionId: string, kind: WorldTile['kind']): Promise<WorldTile> {
  const have = (await tx.query<WorldTile>('select * from world_tile where region_id = $1', [regionId])).rows[0];
  if (have) return have;
  const taken = new Set((await tx.query<{ tile_x: number; tile_y: number }>(
    'select tile_x, tile_y from world_tile where world_id = $1', [worldId])).rows.map(r => `${r.tile_x},${r.tile_y}`));
  for (let n = 0; ; n++) {
    const [x, y] = spiralCell(n);
    if (taken.has(`${x},${y}`)) continue;
    await tx.query(
      `insert into world_tile (world_id, region_id, tile_x, tile_y, kind) values ($1, $2, $3, $4, $5)`,
      [worldId, regionId, x, y, kind]);
    return { world_id: worldId, region_id: regionId, tile_x: x, tile_y: y, kind };
  }
}

/**
 * Give every region of the world a tile. Regions without one are pre-layout
 * regions and become `legacy` islands, in creation order, so the result is
 * the same whichever process runs it first.
 */
export async function ensureWorldLayout(worldId: string): Promise<void> {
  await mmoTransaction(async tx => {
    await lockWorld(tx, worldId);
    const missing = (await tx.query<{ region_id: string }>(
      `select r.region_id from region r left join world_tile t on t.region_id = r.region_id
        where r.world_id = $1 and t.region_id is null order by r.created_at, r.region_id`, [worldId])).rows;
    for (const r of missing) await allocate(tx, worldId, r.region_id, 'legacy');
  });
}

/**
 * Reserve the next free tile and create a region on it in one critical
 * section: the per-world lock is held while `create` builds the region (its
 * worldgen needs the tile offset), so two spawns can never take one tile.
 */
export async function createInNextTile<T>(
  worldId: string, create: (tile: { x: number; y: number }) => Promise<{ regionId: string; result: T }>,
): Promise<T> {
  return mmoTransaction(async tx => {
    await lockWorld(tx, worldId);
    const missing = (await tx.query<{ region_id: string }>(
      `select r.region_id from region r left join world_tile t on t.region_id = r.region_id
        where r.world_id = $1 and t.region_id is null order by r.created_at, r.region_id`, [worldId])).rows;
    for (const r of missing) await allocate(tx, worldId, r.region_id, 'legacy');
    const taken = new Set((await tx.query<{ tile_x: number; tile_y: number }>(
      'select tile_x, tile_y from world_tile where world_id = $1', [worldId])).rows.map(r => `${r.tile_x},${r.tile_y}`));
    let n = 0;
    while (taken.has(spiralCell(n).join(','))) n++;
    const [x, y] = spiralCell(n);
    const { regionId, result } = await create({ x, y });
    await tx.query(`insert into world_tile (world_id, region_id, tile_x, tile_y, kind) values ($1, $2, $3, $4, 'contiguous')`,
      [worldId, regionId, x, y]);
    return result;
  });
}

/** Place a newly created region on the next free tile (contiguous). */
export async function placeNewRegion(worldId: string, regionId: string): Promise<WorldTile> {
  return mmoTransaction(async tx => {
    await lockWorld(tx, worldId);
    // Pre-layout regions claim their tiles first, so the spiral stays stable.
    const missing = (await tx.query<{ region_id: string }>(
      `select r.region_id from region r left join world_tile t on t.region_id = r.region_id
        where r.world_id = $1 and t.region_id is null and r.region_id <> $2 order by r.created_at, r.region_id`, [worldId, regionId])).rows;
    for (const r of missing) await allocate(tx, worldId, r.region_id, 'legacy');
    return allocate(tx, worldId, regionId, 'contiguous');
  });
}

export async function tileOf(regionId: string): Promise<WorldTile | undefined> {
  return mmoOne<WorldTile>('select * from world_tile where region_id = $1', [regionId]);
}

/** The region on the tile across `edge`, or null at the edge of the world. */
export async function neighbourRegion(regionId: string, edge: Edge, q: Pick<PoolClient, 'query'> | undefined = undefined): Promise<string | null> {
  const run = async <T extends Record<string, unknown>>(sql: string, args: unknown[]) =>
    q ? (await q.query(sql, args)).rows[0] as T | undefined : mmoOne<T>(sql, args);
  let here = await run<WorldTile & Record<string, unknown>>('select * from world_tile where region_id = $1', [regionId]);
  if (!here) {
    const w = await run<{ world_id: string }>('select world_id from region where region_id = $1', [regionId]);
    if (!w) return null;
    await ensureWorldLayout(w.world_id);
    here = await run<WorldTile & Record<string, unknown>>('select * from world_tile where region_id = $1', [regionId]);
    if (!here) return null;
  }
  const [dx, dy] = STEP[edge];
  const next = await run<{ region_id: string }>(
    'select region_id from world_tile where world_id = $1 and tile_x = $2 and tile_y = $3',
    [here.world_id, here.tile_x + dx, here.tile_y + dy]);
  return next?.region_id ?? null;
}

/** All tiles of a world (for the client's world map / minimap). */
export async function worldTiles(worldId: string): Promise<WorldTile[]> {
  return mmoQuery<WorldTile>('select * from world_tile where world_id = $1 order by tile_y, tile_x', [worldId]);
}
