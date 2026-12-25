# Engine compatibility evidence

Persistent regions pin the compiled engine artifact in their content fingerprint (PW33). A build whose compiled Fusion and contracts modules differ from a region's pinned engine refuses to start that region. To ship an engine change to beta without stranding existing regions, prove that the new engine replays them identically, then declare it in `VERIFIED_BETA_ENGINES` (`apps/service/src/mmo/fingerprints.ts`).

1. Build the reference engine (the currently deployed commit) in a separate worktree: `pnpm --filter @comrade/contracts build && pnpm --filter @comrade/fusion build`.
2. Check the reference artifact with `node scripts/engine-compat/artifact.mjs <referenceRoot>`. It must print the deployed digest. This validates the local recipe against the Dockerfile's.
3. Record the reference streams with `node scripts/engine-compat/engine-replay.mjs record <referenceRoot> ref.json`.
4. Verify the candidate with `node scripts/engine-compat/engine-replay.mjs verify <candidateRoot> ref.json`. Every scenario must report IDENTICAL from genesis and when resuming from the reference snapshots.
5. Hash the candidate with `node scripts/engine-compat/artifact.mjs <candidateRoot>`, then add the digest with its evidence to `VERIFIED_BETA_ENGINES`.

`tests/unit/beta-engine-artifact.test.ts` fails if the engine in the checkout has not been declared.

## Recorded runs

| Candidate artifact | Reference | Result |
| --- | --- | --- |
| `581a3f41e8f8…` (`setToughness`: one journaled structure-durability rebalance, health fraction kept) | `7ffb8980f222…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `7ffb8980f222…` (land handling: `setLand` unit spacing, contained resource fields, building room round starts and yards; settling ring; presentation) | `427316a42b53…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `a7583fb75740…` (seam combat: `seamHit` system command) | `d762fef75c1f…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `601e8e722e8d…` (THU-2944 economy: `setEconomy`/`setCrossing`/`tradeCredits`, territory snapshot field, 2D claim outlines) | `d762fef75c1f…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `6d3b6bd20d3c…` (THU-2943 seam bridges: `seamBridges` worldgen spec field, `seam` bridge defs; 2D camera overscan) | `d762fef75c1f…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `3fd888f5fd0c…` (ADR 015 Stellar wallet bridge: `bridgeDebit`/`bridgeCredit` system commands, `walletEvents` receipts serialized only while pending) | `6d3b6bd20d3c…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `427316a42b53…` (original era presentation: td, ra1, ra2 and dune display names and the world's choices from them renamed; ids and rules unchanged) | `1e3c21cd8a71…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `1e3c21cd8a71…` (PW37: distinct per-slot owner colours when players share a faction colour; presentation only) | `fa7d1f35e45e…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `b8d6444b12aa…` (Starfront Conquer: conquer pack display names and catalogue text replaced; ids unchanged) | `fa7d1f35e45e…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `fa7d1f35e45e…` (PW38: `placeBlock`/`deployBlock` pure placement-reason queries; `canPlace` defined by `placeBlock`) | `3fd888f5fd0c…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `5d721d325fcd…` (2D land-beyond view, presentation only) | `d762fef75c1f…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `f8532fc8698b…` (seamless terrain: shared world field) | `d762fef75c1f…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `667e04b36b0d…` (seamless hand-over: `depart` exit cell) | `d762fef75c1f…` | All three scenarios: genesis IDENTICAL and resume-from-reference-snapshot IDENTICAL |
| `e4434782059c…` (F3D stack, 39 modules) | `d762fef75c1f…` (beta 846ef4b, reproduced locally) | td preset with 4 AIs, td frontier with AIs, mashup frontier: genesis IDENTICAL (120 checksums / 3,000 ticks) and resume-from-reference-snapshot IDENTICAL; no bridge or elevation state in legacy regions |
