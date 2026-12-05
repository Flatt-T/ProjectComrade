# ADR 016 — Cross-region bridges (F3D ENG-045)

Status: accepted for the current world topology, 3 December 2026. Superseded in direction by the owner decision below: regions become an invisible computational partition of one continuous world, which makes the seam protocol required work.

## Context

`fusion-bridge-v1` bridges have one authoritative region. The terrain and bridge contract (COMRADE 21, world-art/02) asks whether a bridge may cross a region boundary and, if so, how two region authorities can agree on deck state and occupants.

In the persistent world as built (PW07–PW34), **regions are not spatially adjacent**. Each region is a self-contained map: a preset or a frontier generated from a stored worldgen spec and seed. Regions are joined only by player-chosen cross-region transfers (PW18). A unit walks to any map edge, departs with a full manifest, and arrives in the destination region the player picked, through the fenced `region_transfer` state machine (`PREPARED → SOURCE_RELEASED → DESTINATION_ACCEPTED → COMPLETED`, with `RECOVERY_REQUIRED` and `CANCELLED`). No two regions share a boundary line, so no physical span can straddle one.

## Decision

1. **Every bridge is authored wholly inside one region.** The region that owns the map is the only authority over its spans, jobs, refuges and support-loss records. The map layer rejects any bridge whose deck, ends, approaches or repair huts touch the region edge, because the edge is where cross-region departures happen. Worldgen crossings are generated with the same margin.
2. **Occupants move between regions only through the existing transfer protocol.** A unit on a deck cannot depart (departures happen at the map edge, which no bridge reaches). Transfer arrivals never land on a deck (`spawnTransfer` excludes deck cells). An entity therefore always has exactly one authority and one location while near a bridge.
3. **The cross-region capability is gated, not abandoned.** If the world later gains contiguous regions with shared seams, the protocol below is the completion path, and the edge validator is relaxed only after its fixtures pass.

## Protocol for a future seamed world

- **One authority per bridge.** A seam bridge is owned by exactly one region, the *bridge authority*, recorded on a durable `bridge_authority` row with a fencing epoch. While on the deck, every occupant is under that authority.
- **Entry and exit are transfers.** Stepping onto the deck from the neighbouring region is an ordinary `region_transfer` into the bridge authority, admitted only against a committed bridge revision: the destination re-checks the span at `DESTINATION_ACCEPTED`. A transfer that arrives after a collapse is not placed on a removed deck. It is resolved by the transfer state machine (back to source, or `RECOVERY_REQUIRED`), never by a guess.
- **Neighbours mirror topology and never mutate it.** The neighbour region subscribes to bridge revisions through the outbox and acknowledges each one durably. It may refuse entries against a stale revision, and it fails closed when its mirror is older than the authority's last acknowledged revision.
- **Two-phase operations.** A rebuild that needs clearance on the neighbour's approach uses durable prepare, commit and abort records in a fenced coordinator journal. The deck reopens only after every participant's acknowledgement is committed, never on a timer.
- **Refuge across a seam.** A protected occupant's berth may lie in the neighbour region. Then the reservation is a durable cross-region record and relocation is a transfer, and the existing `bridge_support_loss` fence covers any gap.
- **Evidence required before enabling.** Partition, fence-change, crash and reconnect injection at every coordination step; convergence of all participants to one bridge revision; protected occupants and mixed cargo preserved with identical immutable assets.

## Consequences

- All acceptance criteria that apply to the shipped topology hold: one fenced authority changes bridge state, no stale neighbour exists to admit onto a removed deck, and entity identity is preserved across transfers.
- Seam bridges become a world-design decision, not an engine gap. Introducing adjacent regions is the trigger to build the protocol above.

## Owner direction — 3 December 2026

> World regions should be transparent to players; regions were only set up to manage computation. No visible regions.

The target is one continuous world. Players never see or choose a region. Regions become an internal partition of a single map, with seams the simulation coordinates across. Consequences for this ADR:

- The single-region rule and the edge validator are now **interim** safeguards, correct for the shipped topology, until seamless regions exist.
- The seam protocol above becomes **required** work, together with the wider seamless-world programme it belongs to. That programme covers contiguous region layout, seamless unit movement and visibility across seams, cross-seam combat and targeting, handover of entities at seams under one authority, and removing region choice from the player transfer UI.
- Cross-region bridges (ENG-045) are delivered as part of that programme, with the injection evidence listed above, before the edge validator is relaxed.

## Seam combat — 4 December 2026 (THU-2943 stage 5)

Units on either side of a seam fight each other without either region writing to the other.

- **The target's region is the authority.** Each region alone applies damage to its own entities. Once a second, the service plans, for every live region, the shots that the units of each live neighbour would fire across the shared edge at its units: armed shooters within weapon reach of the seam, hostile by world-wide alliance key, never the same player, newcomer- or recovery-protected sides excluded, and each weapon's rate of fire respected. The plan is journaled as one `seam` event on the target region, under its own fence.
- **Applied, and re-validated, by the target's simulation.** The event resolves into `seamHit` system commands. On apply, the simulation checks again that the target is alive and still within the weapon's reach of where the shot came from (out of reach counts as a miss), that the two sides are hostile, that the weapon can hit that kind of target, and that no protection or compound shield blocks it. Damage uses the same warhead, armour and veterancy arithmetic as local fire. The plan is stored with the event, so replay and failover reproduce every hit.
- **Shooters are observed, not commanded.** The shooter's position, rank and readiness come from the neighbour's live runner as a read. Nothing changes in the shooter's region: no ammunition is spent and no event is journaled there. A shooter that dies in the same second can still land its final shot.
- **Both sides stay in service.** While a watched region has armed units at a seam, the region across it is woken and held awake for 30 seconds after the last shot or approach, so the fight is two-sided. Hibernated regions do not fight.
- **Limits.** Shots fire at most once per one-second planning pass, even from faster weapons. Splash, conversion and suicide weapons do not fire across a seam. Kills across a seam carry no ladder credit unless the shooter's player also holds a slot in the target region. Planning needs both regions in one service process, as beta runs today.
- **Rollback.** The new engine (`a7583fb7…`) is replay-identical to `d762…` on every region without seam events (scripts/engine-compat). A service older than this release does not know the `seam` event kind and would skip those events on replay, so do not roll a region that has seam events back below this release.

## Seam bridges, world camera and world map — 4 December 2026 (THU-2943)

Bridges now cross region seams, the camera looks past a region's edge, and players get a world map. This is the seam protocol above, built.

- **Two halves, one authority each.** Where the shared world field puts a river across a seam, each region lays its own half of the bridge, from its own bank out to the seam edge. The crossings are found from the world field alone (`seamBridgeDefs`), so both regions find the same lanes without talking to each other, and their decks meet cell to cell at the seam. Each half is an ordinary bridge of its region, with its own bank end, approach and repair hut. Each region alone damages and repairs its own half; neither writes to the other.
- **Opt-in by worldgen spec.** The behaviour is behind a new optional spec field, `seamBridges` (lanes per edge). New regions get 2. Specs without it, which means every existing region, regenerate exactly as before. The edge validator is relaxed only for deck cells on a half's own seam edge. Bank ends, approaches, huts and every non-seam edge are still refused.
- **Crossing onto the far half.** A ground unit that leaves over a deck marks its transfer `seam.deck`.
  - The source refuses the order (`BRIDGE_OUT`) when the far region is live in this process and its half is down.
  - Otherwise, on arrival, the destination lands the unit only on its own intact half. If that half is down, the transfer is held in RECOVERY_REQUIRED and retried every pass until the span is rebuilt. The unit never jumps the gap.
  - Aircraft ignore decks.
- **No stranded crossings.** A seam order is refused per unit (`NO_ROUTE`) when the unit has no path to the exit cell. Without this check, the unit would walk to the nearest reachable cell and idle there, with its transfer stuck in PREPARED.
- **Crossing into a region for the first time.** A unit can only land for a player who is on the destination's roster. When the owner of an arriving unit is not on it, the destination journals one `visitor` event: a `join` with no base, no units and no credits, carrying the faction and loadout of the player's own settlement. The crossing lands on a later pass. The join is rebuilt from validated fields on apply, so a visitor event can never grant anything.
- **Nobody needs to be watching.** The service's wake poller now also wakes any region that has units released towards it (SOURCE_RELEASED). Before this, a crossing into a region that no one had open waited until somebody opened it.
- **Fence locks.** The region fence is now taken `FOR NO KEY UPDATE` instead of `FOR UPDATE`. It still serialises writers on a region. But a transfer row references both of its regions, and with `FOR UPDATE` a source releasing one transfer and a destination landing another, at the same moment, deadlocked: each held its own region and waited on the other's foreign-key lock. The deadlock failed the source region. It was found in local end-to-end testing and is covered by tests/integration/mmo-fence-locks.test.ts.
- **World camera.** On seamless regions the camera may travel up to 10 cells past the edge.
  - The neighbour's units and its seam-bridge decks are drawn there from the border view.
  - Pushing the view further across hands the client over to the neighbour region, at the matching cell, when the player has a presence there.
  - Otherwise the client shows a hint ("send units across to see further").
  - Units ordered across are followed over once they arrive.
- **World map.** `GET /api/mmo/world/map` returns the layout tiles around the player's region. It names a tile's region only where the player has a presence: a settlement there, a completed crossing into or out of it, or the region they are in. Other tiles show the shared world field's land, but not who holds it. Clicking a named tile travels there.
- **Rollback.**
  - The engine (`6d3b6bd20d3c…`) is replay-identical to the previous release on every scenario in scripts/engine-compat.
  - Regions created with `seamBridges` pin the `seam-bridge-v1` capability. An older service does not know that capability and refuses those regions (fail-closed), rather than regenerating them without their halves.
  - An older service ignores `seam.deck` on a transfer payload, so a crossing in flight during a rollback lands at its entry cell as an ordinary seam move.
  - Migration 26 adds the `visitor` journal kind. An older service does not apply `visitor` events, so a region that has one would replay without that player and its later arrivals would diverge. Do not roll a region with visitor events back below this release.
  - Do not roll back below this release while regions created by it are live.
