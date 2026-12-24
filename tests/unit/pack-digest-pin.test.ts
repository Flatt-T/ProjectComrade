// Beta blank-map incident (24 December 2026): the Starfront rename changed only
// player-facing names, but the content fingerprint hashes the whole pack. Every
// checkpoint of the main region was then rejected and the runner fell back to
// replaying weeks of journal, so the world never loaded. This pin makes any
// change to a persistent pack's definitions fail here first. If the change is
// presentation-only, record the old digest in
// PRESENTATION_EQUIVALENT_PACK_DIGESTS (with evidence) before re-pinning;
// if it changes simulation data, persistent regions need a migration.
import { describe, expect, it } from 'vitest';
import {
  PRESENTATION_EQUIVALENT_PACK_DIGESTS, acceptedContentFingerprints, packDigest, regionFingerprints,
} from '../../apps/service/src/mmo/fingerprints';
import { PERSISTENT_RULES_V1 } from '../../packages/contracts/src/index';
import type { RegionSimSpec } from '../../apps/service/src/mmo/runner';

const PINNED: Record<string, string> = {
  'mashup-world': '2c39ff830c9af5ec9a531b7ceecd1dce61600dce34013faa17f323c8d15e6316',
  conquer: '22af62bbd622c0eb10748ed3ba4bd738c62a62f6fe4e85cd5e4194d1c628a054',
  td: 'bbdb9847e330885e33f9e6e4fd45a29fd57414d1bcda4e7d89e56803917fc046',
  ra1: 'c5e9fa29b8a632ae44f2f43a3ead52b2713c0be9bb021c2cd97f2da9013eb170',
  ra2: '8a8e4fa085fd0e628d0e3d07d33597754a7f58cf1d50a328ad0ac3cbf8273d5d',
  dune: 'f9ab52639fbee0ea81f9279b88a39eeb37c641edd55550b57c94bddd80cbae7e',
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
    expect(accepted.size).toBe(2);
  });

  it('packs with no recorded equivalents accept only their own fingerprint', () => {
    const spec: RegionSimSpec = { packId: 'td', mapId: 'td-tiberium-gardens', seed: 42, players: [] };
    expect([...acceptedContentFingerprints(spec, PERSISTENT_RULES_V1)])
      .toEqual([regionFingerprints(spec, PERSISTENT_RULES_V1).content]);
  });
});
