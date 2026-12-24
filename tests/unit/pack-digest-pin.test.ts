// Beta blank-map incident (24 December 2026): the Starfront rename changed only
// player-facing names, but the content fingerprint hashes the whole pack. Every
// checkpoint of the main region was then rejected and the runner fell back to
// replaying weeks of journal, so the world never loaded. This pin makes any
// change to a persistent pack's definitions fail here first. If the change is
// presentation-only, record the old digest in
// PRESENTATION_EQUIVALENT_PACK_DIGESTS (with evidence) before re-pinning;
// if it changes simulation data, persistent regions need a migration.
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { canonicalize } from '../../apps/service/src/mmo/store';
import {
  JOURNAL_ADOPTED_RULES_DIGESTS, PRESENTATION_EQUIVALENT_PACK_DIGESTS, VERIFIED_BETA_ENGINES, acceptedContentFingerprints, packDigest, regionFingerprints,
} from '../../apps/service/src/mmo/fingerprints';
import { PERSISTENT_RULES_V1 } from '../../packages/contracts/src/index';
import type { RegionSimSpec } from '../../apps/service/src/mmo/runner';

const PINNED: Record<string, string> = {
  'mashup-world': '2a984fd2f459d6a4ec9d76002cf1098310cc4f24647596ceca430b2d82aa8f67',
  conquer: '22af62bbd622c0eb10748ed3ba4bd738c62a62f6fe4e85cd5e4194d1c628a054',
  td: 'b66603d7f70c6ce8a5c3518926f7611f217c10d94c4d3aeb40036145ec2b2913',
  ra1: 'fb8eba9a44808466234055ae66c856312249d80cab65f23221b1472ca3e308b2',
  ra2: 'a72bda314b1f1f134d580e2e09c714acf9dec78dc3113a3a68799f0994e5fb4d',
  dune: '52e7efe8b23d169610b7fbf475dece017eb62c7afcf713e0c87662e9e1ce84de',
};

describe('persistent pack digest pin', () => {
  for (const [id, digest] of Object.entries(PINNED)) {
    it(`${id} definitions are unchanged (or their old digest is recorded as presentation-equivalent)`, () => {
      expect(packDigest(id)).toBe(digest);
    });
  }

  it('accepts checkpoints stamped before the presentation-only Starfront rename', () => {
    const spec: RegionSimSpec = { packId: 'mashup-world', mapId: 'worldgen', seed: 7, players: [] };
    const accepted = acceptedContentFingerprints(spec, PERSISTENT_RULES_V1);
    expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1).content)).toBe(true);
    const legacy = PRESENTATION_EQUIVALENT_PACK_DIGESTS['mashup-world'][0].digest;
    expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1, legacy).content)).toBe(true);
    // Anything else is still refused.
    expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1, 'f'.repeat(64)).content)).toBe(false);
  });

  it('accepts checkpoints stamped with the raw digest of a verified-equivalent engine', () => {
    const checkpointEngine = VERIFIED_BETA_ENGINES[0].checkpointEngine;
    vi.stubEnv('COMRADE_ENGINE_SHA', checkpointEngine);
    try {
      const spec: RegionSimSpec = { packId: 'leviathan', mapId: 'leviathan-isles', seed: 42, players: [] };
      const accepted = acceptedContentFingerprints(spec, PERSISTENT_RULES_V1);
      for (const v of VERIFIED_BETA_ENGINES) {
        expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1, undefined, v.artifact).content)).toBe(true);
      }
      expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1, undefined, 'e'.repeat(64)).content)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts beta main-region checkpoints stamped under the pre-economy rules profile', () => {
    // Inputs reported by beta's start status for region 918087cb (24 Dec).
    const spec: RegionSimSpec = {
      packId: 'mashup-world', mapId: 'worldgen', seed: 689432934, players: [],
      worldgen: {
        width: 192, height: 192, rivers: 6, version: 1, seaLevel: 118, landTerrain: 'clear', maxAttempts: 64,
        biomeTerrain: 'snow', blockTerrain: 'cliff', shoreTerrain: 'clear', waterTerrain: 'water',
        spawnSitesMin: 16, resourceRadius: 8, resourceClusters: 56,
      } as RegionSimSpec['worldgen'],
    };
    vi.stubEnv('COMRADE_ENGINE_SHA', 'ef42e0e3b2405da1fa149d181c8e4496ba436c85');
    try {
      const refused = '9c6bd9242d0c65f45b777c411f7440d3472d3a671ed6c881cac0f30edb619a40';
      expect(regionFingerprints(spec, PERSISTENT_RULES_V1,
        PRESENTATION_EQUIVALENT_PACK_DIGESTS['mashup-world'][0].digest, undefined,
        JOURNAL_ADOPTED_RULES_DIGESTS[0].digest).content).toBe(refused);
      expect(acceptedContentFingerprints(spec, PERSISTENT_RULES_V1).has(refused)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the pre-economy rules digest is exactly today\'s profile without economy', () => {
    const before: Partial<typeof PERSISTENT_RULES_V1> = { ...PERSISTENT_RULES_V1 };
    delete before.economy;
    expect(createHash('sha256').update(canonicalize(before)).digest('hex')).toBe(JOURNAL_ADOPTED_RULES_DIGESTS[0].digest);
  });

  it('packs with no recorded equivalents accept only their own pack', () => {
    const spec: RegionSimSpec = { packId: 'leviathan', mapId: 'leviathan-isles', seed: 42, players: [] };
    const accepted = acceptedContentFingerprints(spec, PERSISTENT_RULES_V1);
    expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1).content)).toBe(true);
    expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1, 'f'.repeat(64)).content)).toBe(false);
  });
});
