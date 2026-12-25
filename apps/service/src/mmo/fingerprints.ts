// PW33 (THU-2444): immutable content fingerprints for the persistent profile.
//
// A region's durable identity must pin the EXACT content that produced its
// journal and snapshots — engine artifact, resolved rules profile, pack
// definitions and world-generation settings — not just matching identifiers.
// `canonicalize` gives key-sorted JSON so equal content hashes equally across
// processes and restarts.
//
// Provenance rules (COMRADE 19/20):
//  - Regions created by this build record `fingerprints` at creation; the
//    runner refuses to start when the stored fingerprint differs from what
//    this build resolves — before any snapshot restore or journal mutation.
//  - Regions predating the column carry NULL and stay runnable: stamping
//    today's digest onto content we cannot verify would falsify provenance.
//    Migrating them is an explicit operator action, never implicit.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { packById } from '@comrade/fusion';
import type { MmoRulesProfile } from '@comrade/contracts';
import { betaDeployment } from '../config.js';
import { canonicalize } from './store.js';
import type { RegionSimSpec } from './runner.js';

export interface RegionFingerprints {
  v: 1;
  /** Pinned identity of the deployed engine artifact. */
  engine: string;
  /** sha256 of the canonical resolved pack definitions. */
  pack: string;
  /** sha256 of the canonical rules profile actually in force. */
  rules: string;
  /** sha256 of mapId + worldgen spec + sim seed inputs. */
  worldgen: string;
  /** sha256 over the four components — the single comparable value. */
  content: string;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * Compiled engine artifacts verified to replay existing beta regions exactly,
 * mapped to the historical engine ID already stored in those regions'
 * checkpoints and fingerprints. An artifact is added only with recorded
 * evidence; any other compiled engine pins to its own digest, so an
 * unverified engine change fails region start cleanly (FINGERPRINT_MISMATCH)
 * instead of reinterpreting journals. `tests/unit/beta-engine-artifact.test.ts`
 * fails when the engine in the checkout is not declared here.
 */
export const VERIFIED_BETA_ENGINES: readonly { artifact: string; checkpointEngine: string; evidence: string }[] = [
  {
    // #128: these 38 compiled Fusion and contracts modules matched in the two
    // deployed beta images.
    artifact: 'd762fef75c1f348ef519cef0b81f28fed42da6189f8005534e16707d1f3221fb',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'identical compiled modules in the two deployed beta images (#128)',
  },
  {
    // F3D stack (3D view, elevation, bridges, reserved refuge), 39 modules.
    // scripts/engine-compat/engine-replay.mjs: replay-identical to d762… from
    // genesis (120 checksums over 3,000 ticks) and when resuming d762…
    // snapshots, on a td preset with four AIs, a td frontier with AIs and a
    // mashup-world frontier; regions without bridges/elevation gain no new state.
    artifact: 'e4434782059c61997720cb649b47b52eb6595e9d34a19648403aad4a4330d55c',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to d762… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // THU-2943 seamless hand-over: `depart` gains an optional exit cell. Same
    // engine-compat runs against d762…: genesis and resume IDENTICAL on all
    // three scenarios; legacy depart (no cell) behaves exactly as before.
    artifact: '667e04b36b0d08086ec1979b7b5b747b088c4bf14782ec8fc68929690d796630',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to d762… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // THU-2943 seamless terrain: worldgen samples a shared world field for
    // specs with a world offset (absent on every earlier spec). Engine-compat
    // runs against d762…: genesis and resume IDENTICAL on all three scenarios.
    artifact: 'f8532fc8698bbd0f1684aa01027be777cedd2f1c079356254413de39baff8fc7',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to d762… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // THU-2943: the 2D renderer draws the land beyond seamless region edges
    // (presentation only). Engine-compat against d762…: IDENTICAL on all three.
    artifact: '5d721d325fcda4e5ffb7bbcca141ed07f04655960939a6ba22b46f189cc99fe7',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to d762… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // THU-2943: seam combat adds the system command 'seamHit', issued only by
    // journaled 'seam' events. Engine-compat against d762…: IDENTICAL on all three.
    artifact: 'a7583fb757403b4b5f0054dbb27336c0cd36cf68c1e0476698de0e30fca6d255',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to d762… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // THU-2944 sect doctrine and territory economy: off until a journaled
    // 'rules' event (system command setEconomy); the 2D view outlines claims.
    // Engine-compat against d762…: IDENTICAL on all three.
    artifact: '601e8e722e8d81a3eff385d63f6c907e52a264c0dd6da53f3696035103cb2752',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to d762… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // THU-2943 seam bridges and world camera: worldgen lays matching seam
    // bridge halves only for specs with `seamBridges` (new regions); bridge
    // defs may carry `seam`; the 2D renderer gains camera overscan.
    // Engine-compat against d762…: IDENTICAL on all three.
    artifact: '6d3b6bd20d3cbf9430f72eb83955e97de063b82442383dcd709b610d849c519f',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to d762… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // ADR 015 Stellar wallet bridge: persistent-profile system commands
    // bridgeDebit / bridgeCredit (journaled only) and a `walletEvents` receipt
    // feed, serialized only while receipts are pending, so snapshots without
    // bridge activity are byte-identical. Engine-compat against 6d3b…:
    // IDENTICAL on all three.
    artifact: '3fd888f5fd0ccca24240fca37637fe65e83f3e60047c30225d2afc5f4d613bf1',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to 6d3b… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // PW38 HUD: pure queries Game.placeBlock (canPlace is now defined as
    // "no refusal") and Game.deployBlock, so the HUD can name the rule that
    // refused a placement or an MCV deploy. No command, state or snapshot
    // change. Engine-compat against 3fd8…: IDENTICAL on all three.
    artifact: 'fa7d1f35e45ee72608d2022412ced1c76920aeed8227eb1aab31b4da1cdae858',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to 3fd8… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // Starfront Conquer: the conquer pack's player-facing names, descriptions
    // and catalogue text replaced with original ones. Ids are unchanged and the
    // state checksum never reads names. Engine-compat against fa7d…: IDENTICAL
    // on all three.
    artifact: 'b8d6444b12aab557027eb460cd53ab226c7186b3037aa14637b853d8bc48fbf4',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to fa7d… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // PW37 owner colours: players who share a faction colour (every commander
    // in the persistent world) are painted in distinct per-slot colours by the
    // renderers. Presentation only; engine-compat against fa7d…/b8d6…: IDENTICAL.
    artifact: '1e3c21cd8a71931791f489cf60f9c35bce7365c0fc3496581fa7fc466eaacc74',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to fa7d… (≡ b8d6…) from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // Original era presentation (THU-2644/THU-2662): the td, ra1, ra2 and dune
    // packs, the universal world's choices from them and the mashup side labels
    // take original Dawnline, Paradox and Sandreach names. Ids and every rule
    // are unchanged (PRESENTATION_EQUIVALENT_PACK_DIGESTS). Engine-compat
    // against 1e3c…: IDENTICAL on all three.
    artifact: '427316a42b53fcad09233c75006b69d9a0270a71ea6f804979876dab472c8535',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to 1e3c… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // Land handling: unit spacing, contained resource fields and building
    // room, all behind one journaled `setLand` (off in every earlier history);
    // order cursors and the settling ring are presentation only.
    // Engine-compat against 427316a4…: IDENTICAL on all three.
    artifact: '7ffb8980f22251fca756ed2717b7550787d07d95eb20f28bbe14e6e2ea4a2d3f',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to 427316a4… from genesis and from its snapshots (scripts/engine-compat)',
  },
  {
    // Structure durability rebalance behind one journaled `setToughness`
    // (off in every earlier history). Engine-compat against 7ffb8980…: IDENTICAL.
    artifact: '581a3f41e8f8ed68b8bd6606816d87a84edbadcdeabff71499c296fc0e9b4055',
    checkpointEngine: 'ef42e0e3b2405da1fa149d181c8e4496ba436c85',
    evidence: 'cross-engine replay identical to 7ffb8980… from genesis and from its snapshots (scripts/engine-compat)',
  },
];

export function engineFingerprint(): string {
  const explicit = process.env.COMRADE_ENGINE_SHA?.trim();
  if (explicit) return explicit;
  const artifactPath = process.env.COMRADE_ENGINE_ARTIFACT_PATH;
  if (betaDeployment() && artifactPath) {
    const digest = readFileSync(artifactPath, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid beta engine artifact fingerprint');
    return VERIFIED_BETA_ENGINES.find(v => v.artifact === digest)?.checkpointEngine ?? digest;
  }
  return process.env.COMRADE_COMMIT?.trim() || 'dev';
}

/**
 * Earlier full pack digests whose content differs from today's pack ONLY in
 * player-facing presentation (display names) — never in ids, stats, costs or
 * any value the simulation reads. Regions and checkpoints stamped under one of
 * these still restore. Without this, a presentation-only edit rejects every
 * recent checkpoint of a region that predates PW33 pinning, and the runner
 * falls back to deep replay of the whole journal: on beta (Starfront rename,
 * acef062) the main region spent hours replaying and every player saw an
 * empty map that never finished "Entering the persistent world…".
 *
 * Add an entry whenever tests/unit/pack-digest-pin.test.ts fails because of a
 * presentation-only change, with the evidence of what changed.
 */
export const PRESENTATION_EQUIVALENT_PACK_DIGESTS: Readonly<Record<string, readonly { digest: string; evidence: string }[]>> = {
  'mashup-world': [{
    digest: '82e561a4319e68f1fb86d451a9648c22cf09bc76262f6746acc8191e390939c8',
    evidence: 'pre-Starfront (693aae9): differs from acef062 only in 177 `name` fields of the composed conquer units',
  }, {
    digest: '2c39ff830c9af5ec9a531b7ceecd1dce61600dce34013faa17f323c8d15e6316',
    evidence: 'original era rename (THU-2644): differs from beta 7cf1f33 only in presentation; presentation-free digest identical (tests/unit/pack-presentation.test.ts)',
  }],
  td: [{ digest: 'bbdb9847e330885e33f9e6e4fd45a29fd57414d1bcda4e7d89e56803917fc046', evidence: 'original era rename (THU-2644): differs from beta 7cf1f33 only in presentation; presentation-free digest identical (tests/unit/pack-presentation.test.ts)' }],
  ra1: [{ digest: 'c5e9fa29b8a632ae44f2f43a3ead52b2713c0be9bb021c2cd97f2da9013eb170', evidence: 'original era rename (THU-2644): differs from beta 7cf1f33 only in presentation; presentation-free digest identical (tests/unit/pack-presentation.test.ts)' }],
  ra2: [{ digest: '8a8e4fa085fd0e628d0e3d07d33597754a7f58cf1d50a328ad0ac3cbf8273d5d', evidence: 'original era rename (THU-2644): differs from beta 7cf1f33 only in presentation; presentation-free digest identical (tests/unit/pack-presentation.test.ts)' }],
  dune: [{ digest: 'f9ab52639fbee0ea81f9279b88a39eeb37c641edd55550b57c94bddd80cbae7e', evidence: 'original era rename (THU-2644): differs from beta 7cf1f33 only in presentation; presentation-free digest identical (tests/unit/pack-presentation.test.ts)' }],
  conquer: [{
    digest: '406855051ebdcdfbad499e37ba99861eab04e302d9c51a2f7339598a5d65f303',
    evidence: 'pre-Starfront (693aae9): differs from acef062 only in player-facing `name` fields',
  }],
};

/**
 * Display text the simulation never reads: names, blurbs, map descriptions and
 * the credit line. `packRulesDigest` hashes a pack with these keys removed at
 * every depth, so the evidence test can prove an equivalence entry above
 * differs only in presentation.
 */
export const PRESENTATION_KEYS: ReadonlySet<string> = new Set(['name', 'blurb', 'description', 'fidelityNote']);

function withoutPresentation(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(withoutPresentation);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([k]) => !PRESENTATION_KEYS.has(k))
    .map(([k, v]) => [k, withoutPresentation(v)]));
}

/** sha256 of a pack's canonical content without its presentation keys. */
export function packRulesDigest(packId: string): string {
  const pack = packById(packId);
  if (!pack) throw new Error(`fingerprint: unknown pack ${packId}`);
  return sha256(canonicalize(withoutPresentation(pack)));
}

// Pack definitions only change across deploys; cache the digest per process.
const packDigestCache = new Map<string, string>();
export function packDigest(packId: string): string {
  const cached = packDigestCache.get(packId);
  if (cached) return cached;
  const pack = packById(packId);
  if (!pack) throw new Error(`fingerprint: unknown pack ${packId}`);
  const digest = sha256(canonicalize(pack));
  packDigestCache.set(packId, digest);
  return digest;
}

/** Compute the full fingerprint set for a region sim spec + rules profile. */
/**
 * Earlier rules-profile digests whose regions run correctly under today's
 * profile, because what was added reaches existing regions through the
 * journal, never through their genesis setup. Checkpoints stamped under one of
 * these still restore. Without this, beta's main region refused every
 * checkpoint since the THU-2944 economy shipped (4 Dec) and fell back to a
 * replay of weeks of history, leaving every player on an empty map.
 */
export const JOURNAL_ADOPTED_RULES_DIGESTS: readonly { digest: string; evidence: string }[] = [{
  digest: '43c344685b9788147eda8e44a284cdf605b053b44f46db9bfd157c6b22465dac',
  evidence: 'PERSISTENT_RULES_V1 before THU-2944 (846ef4b): differs only by the added `economy` block, which an existing region adopts through one journaled `rules` event (RegionRunner.adoptEconomy), and the optional, unset `worldgen.bridges`',
}];

export function regionFingerprints(
  spec: RegionSimSpec, rules: MmoRulesProfile, packOverride?: string, engineOverride?: string, rulesOverride?: string,
): RegionFingerprints {
  const engine = engineOverride ?? engineFingerprint();
  const pack = packOverride ?? packDigest(spec.packId);
  const rulesHash = rulesOverride ?? sha256(canonicalize(rules));
  // F3D: a region generated with bridges also pins the capability that reads
  // them. Legacy regions hash exactly as before; a build that predates bridges
  // computes a different digest for a bridged region and refuses to start it
  // (fail closed) instead of regenerating its map without the bridges.
  // THU-2943: a seamless region likewise pins the shared-terrain capability.
  const caps = [...(spec.worldgen?.bridges ? ['fusion-bridge-v1'] : []), ...(spec.worldgen?.world ? ['seamless-terrain-v1'] : []),
    // THU-2943: and a region laid with seam bridge halves pins the capability that meets them.
    ...(spec.worldgen?.seamBridges ? ['seam-bridge-v1'] : [])];
  const capabilities = caps.length ? { capabilities: caps } : {};
  const worldgen = sha256(canonicalize({
    mapId: spec.mapId, seed: spec.seed, worldgen: spec.worldgen ?? null,
    credits: spec.credits ?? null, techLevel: spec.techLevel ?? null, worms: spec.worms ?? null,
    ...capabilities,
  }));
  const content = sha256([engine, pack, rulesHash, worldgen].join('|'));
  return { v: 1, engine, pack, rules: rulesHash, worldgen, content };
}

/**
 * Every content fingerprint this build accepts for a region: the one it stamps
 * today plus those computed with presentation-equivalent earlier pack digests.
 */
export function acceptedContentFingerprints(spec: RegionSimSpec, rules: MmoRulesProfile): Set<string> {
  // Engine identities: the one this build stamps, plus the raw digest of every
  // artifact already verified to replay identically to it (a build whose
  // artifact path was missing or unlisted stamps the raw digest instead).
  const current = engineFingerprint();
  const engines = new Set([current, ...VERIFIED_BETA_ENGINES.filter(v => v.checkpointEngine === current).map(v => v.artifact)]);
  const packs = [undefined, ...(PRESENTATION_EQUIVALENT_PACK_DIGESTS[spec.packId] ?? []).map(e => e.digest)];
  const rulesDigests = [undefined, ...JOURNAL_ADOPTED_RULES_DIGESTS.map(e => e.digest)];
  const accepted = new Set<string>();
  for (const engine of engines) for (const pack of packs) for (const r of rulesDigests) {
    accepted.add(regionFingerprints(spec, rules, pack, engine, r).content);
  }
  return accepted;
}
