// F3D rollback safety: bridged frontier regions pin the bridge capability in
// their content fingerprint, so a build that predates bridges fails closed on
// them, while legacy regions keep exactly the digest they were created with.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { regionFingerprints } from '../../apps/service/src/mmo/fingerprints.js';
import { canonicalize } from '../../apps/service/src/mmo/store.js';
import { PERSISTENT_RULES_V1 } from '../../packages/contracts/src/index.js';
import { PACKS, WORLDGEN_DEFAULT, worldgenSpecFor } from '../../packages/fusion/src/index.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
/** The worldgen digest exactly as builds before bridges computed it. */
const legacyWorldgenDigest = (spec: Parameters<typeof regionFingerprints>[0]) => sha(canonicalize({
  mapId: spec.mapId, seed: spec.seed, worldgen: spec.worldgen ?? null,
  credits: spec.credits ?? null, techLevel: spec.techLevel ?? null, worms: spec.worms ?? null,
}));

describe('region fingerprints with bridges', () => {
  const base = { packId: 'td', mapId: 'worldgen', seed: 55, players: [] };
  const legacySpec = { ...base, worldgen: worldgenSpecFor(PACKS.td, WORLDGEN_DEFAULT, 55) };
  const bridgedSpec = { ...base, worldgen: { ...worldgenSpecFor(PACKS.td, WORLDGEN_DEFAULT, 55), bridges: 3 } };

  it('legacy regions keep the exact pre-bridge worldgen digest', () => {
    expect(regionFingerprints(legacySpec as never, PERSISTENT_RULES_V1).worldgen).toBe(legacyWorldgenDigest(legacySpec as never));
    const preset = { ...base, mapId: 'td-tiberium-gardens' };
    delete (preset as { worldgen?: unknown }).worldgen;
    expect(regionFingerprints(preset as never, PERSISTENT_RULES_V1).worldgen).toBe(legacyWorldgenDigest(preset as never));
  });

  it('bridged regions differ from what a pre-bridge build computes, so that build refuses them', () => {
    const now = regionFingerprints(bridgedSpec as never, PERSISTENT_RULES_V1);
    expect(now.worldgen).not.toBe(legacyWorldgenDigest(bridgedSpec as never));
    // Stable across calls within this build.
    expect(regionFingerprints(bridgedSpec as never, PERSISTENT_RULES_V1).content).toBe(now.content);
  });
});
