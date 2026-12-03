// Cross-engine replay evidence. Usage:
//   node engine-replay.mjs record <treeRoot> <out.json>   (reference engine)
//   node engine-replay.mjs verify <treeRoot> <in.json>    (candidate engine)
// Runs persistent scenarios shaped like live beta regions (no bridges, no
// elevation), records checksum streams and a mid-run snapshot, then proves the
// candidate engine reproduces the streams from genesis AND continues the
// reference engine's snapshot identically.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const [mode, root, file] = process.argv.slice(2);
const F = await import(pathToFileURL(join(root, 'packages/fusion/dist/index.js')).href);
const { Game, PACKS, captureGame, restoreGame, registryPacks, worldgenSpecFor, worldPack } = F;

const TUNING = {
  structureHpMultiplier: 3, supplyCap: 60, upkeepPerPointPerMinute: 1, maxCompounds: 3,
  recoveryCreditCap: 4000, recoveryBuildRoles: ['yard', 'power', 'refinery', 'barracks', 'factory'],
  salvage: { percentOfCost: 25, decaySeconds: 600, mismatchFloorRatio: 0, scoreWeights: { structure: 1, unit: 1, tech: 0 } },
  sites: undefined,
};
const TOTAL = 3000, SNAP = 1500, EVERY = 25;
const WG = { width: 96, height: 96, seaLevel: 118, rivers: 3, resourceClusters: 14, resourceRadius: 6, spawnSitesMin: 8, maxAttempts: 24 };

function scenarios() {
  const td = PACKS.td;
  const world = worldPack().pack;
  return {
    'td-preset-ai': () => new Game({ pack: td, mapId: td.maps[0].id, seed: 4242, persistent: true, mmo: TUNING,
      players: [0, 1, 2, 3].map(i => ({ name: `P${i}`, faction: td.factions[i % td.factions.length].id, ai: true })) }),
    'td-frontier-ai': () => {
      const seed = 9001;
      return new Game({ pack: td, mapId: 'worldgen', seed, persistent: true, mmo: TUNING, worldgen: worldgenSpecFor(td, WG, seed),
        players: [0, 1].map(i => ({ name: `P${i}`, faction: td.factions[i % td.factions.length].id, ai: true })) });
    },
    'mashup-frontier': () => {
      const seed = 777;
      return new Game({ pack: world, mapId: 'worldgen', seed, persistent: true, mmo: TUNING, worldgen: worldgenSpecFor(world, WG, seed),
        players: [0, 1].map(i => ({ name: `P${i}`, faction: world.factions[0].id, ai: false })) });
    },
  };
}
const seedOf = name => ({ 'td-preset-ai': 4242, 'td-frontier-ai': 9001, 'mashup-frontier': 777 })[name];

if (mode === 'record') {
  const out = {};
  for (const [name, make] of Object.entries(scenarios())) {
    const g = make();
    const sums = [];
    let snapshot = null;
    for (let t = 1; t <= TOTAL; t++) {
      g.step();
      if (t % EVERY === 0) sums.push(g.checksum());
      if (t === SNAP) snapshot = captureGame(g, { seed: seedOf(name) });
    }
    out[name] = { sums, snapshot, entities: g.entities.size, tick: g.tick };
    console.log(`${name}: tick ${g.tick}, entities ${g.entities.size}, final ${sums[sums.length - 1]}`);
  }
  writeFileSync(file, JSON.stringify(out));
} else {
  const ref = JSON.parse(readFileSync(file, 'utf8'));
  let failures = 0;
  for (const [name, make] of Object.entries(scenarios())) {
    const r = ref[name];
    // 1. Genesis replay: identical checksum stream.
    const g = make();
    let genesisOk = true;
    for (let t = 1, k = 0; t <= TOTAL; t++) {
      g.step();
      if (t % EVERY === 0 && g.checksum() !== r.sums[k++]) { genesisOk = false; console.log(`${name}: genesis diverged at tick ${t}`); break; }
    }
    // 2. Resume the reference engine's snapshot on this engine.
    const c = restoreGame(r.snapshot, registryPacks());
    let resumeOk = true;
    for (let t = SNAP + 1; t <= TOTAL; t++) {
      c.step();
      if (t % EVERY === 0 && c.checksum() !== r.sums[t / EVERY - 1]) { resumeOk = false; console.log(`${name}: resume diverged at tick ${t}`); break; }
    }
    // 3. Reference snapshots carry no bridge state; the candidate adds none.
    const noBridges = c.bridges.length === 0 && !c.map.height && !c.map.deck;
    console.log(`${name}: genesis ${genesisOk ? 'IDENTICAL' : 'DIVERGED'} (${r.sums.length} checksums), resume-from-reference-snapshot ${resumeOk ? 'IDENTICAL' : 'DIVERGED'}, bridge/elevation state ${noBridges ? 'absent' : 'PRESENT'}`);
    if (!genesisOk || !resumeOk || !noBridges) failures++;
  }
  console.log(failures ? `FAIL: ${failures} scenario(s)` : 'PASS: candidate engine is replay-identical to the reference engine on all scenarios');
  process.exit(failures ? 1 : 0);
}
