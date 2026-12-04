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
