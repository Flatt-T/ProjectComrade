// THU-2943 regression, REAL PostgreSQL: a transfer row references both its
// source and destination regions. When the source releases one transfer while
// the destination lands another, each transaction holds its own region's fence
// and updates a transfer row, whose foreign-key checks take KEY SHARE on the
// other region. A fence taken FOR UPDATE blocks that and the two deadlock; the
// fence must take FOR NO KEY UPDATE.
// Requires MMO_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeMmoDatabase, mmoTransaction, resetMmoDatabase } from '../../apps/service/src/mmo/db.js';
import { assertRegionFence, createTransfer } from '../../apps/service/src/mmo/store.js';
import { seedFixtureWorld, type FixtureWorld } from '../../apps/service/src/mmo/fixture.js';

const DB_URL = process.env.MMO_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describeDb('region fence locks (THU-2943, real PostgreSQL)', () => {
  let a: FixtureWorld, b: FixtureWorld;

  beforeAll(async () => {
    process.env.MMO_DATABASE_URL = DB_URL;
    await resetMmoDatabase();
    a = await seedFixtureWorld({ leaseMs: 300_000, sim: null });
    b = await seedFixtureWorld({ leaseMs: 300_000, sim: null });
  }, 60_000);

  afterAll(async () => { await closeMmoDatabase(); });

  it('a source releasing and a destination landing at once do not deadlock', async () => {
    const out = await createTransfer({ entityId: randomUUID(), sourceRegionId: a.regionId, destRegionId: b.regionId, payload: {} });
    const back = await createTransfer({ entityId: randomUUID(), sourceRegionId: b.regionId, destRegionId: a.regionId, payload: {} });
    let fenced = 0;
    const run = (fx: FixtureWorld, transferId: string) => mmoTransaction(async tx => {
      await assertRegionFence(tx, { regionId: fx.regionId, workerId: fx.workerId, epoch: fx.epoch });
      fenced++;
      while (fenced < 2) await sleep(5); // both fences held before either touches a transfer
      // Two updates of the same row in one transaction: the second one runs the
      // foreign-key checks (the row's current version is this transaction's own).
      for (let i = 0; i < 2; i++) {
        await tx.query('update region_transfer set updated_at = clock_timestamp() where transfer_id = $1', [transferId]);
      }
    });
    await expect(Promise.all([run(a, out.transfer_id), run(b, back.transfer_id)])).resolves.toBeDefined();
  }, 30_000);
});
