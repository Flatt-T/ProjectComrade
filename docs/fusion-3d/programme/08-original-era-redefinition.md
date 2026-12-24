# Original era redefinition (owner decision, 24 December 2026)

**Decision.** The owner chose to redefine every per-title Fusion 3D work order as **original content**. This decision ranks first under the authority order in `01-authority-and-scope.md`: it is a later explicit owner decision. It supersedes the homage and per-title wording of these work orders:

- RES-004…RES-023;
- ART-014…ART-019;
- PKG-001…PKG-012.

It does not change the Classic compatibility contract, the persistent-world contract or any engine, tooling or terrain work order.

## What this means

1. **Nothing title-derived ships in Fusion 3D.** That covers faction, unit, structure, power, character and place names; logos and insignia; unit and building designs and silhouettes copied from a published game; voice lines, music, cinematics, maps and campaign scripts.
2. **Genre mechanics stay.** The work may use any common real-time-strategy mechanic, each implemented and named originally. Examples:
   - harvested resources;
   - power grids;
   - stealth and detection;
   - unit conversion;
   - short-range teleport;
   - deployable bases;
   - superweapons with warning timers;
   - amphibious and transforming units;
   - hero operatives;
   - support powers bought with a separate currency.
3. **Research is role research, not catalogue copying.** A research task now produces a *role sheet* for its era style: the tactical jobs players expect an army of that kind to have (for example "cheap anti-infantry scout", "long-range siege that must be escorted", "detector"). Each job is described in the project's own words with its own proposed numbers. Published titles may be consulted only to understand genre conventions. Their names, stat tables and designs are never recorded as specifications to reproduce, and the `sourceGame/sourceEntityId` identity fields are retired for new content.
4. **Every shipped component records provenance** as an original Project Comrade design: its author, its tool and the date. That settles OPS-003 for Fusion 3D content. Third-party asset packs still need a recorded licence.
5. **Silhouette test.** A reviewer checks every new faction, unit and structure against this question: *would a player of the genre name a specific published unit on sight?* If the answer is yes, the design is reworked before acceptance. The archetype-based models already in `packages/fusion-renderer-3d` are the house style.

## Era styles

There are seven original era styles. Each has three doctrines: playable factions with their own economy, construction and tactical identity. All names are working names, owned by Project Comrade.

| Era style | Setting and visual language | Doctrines (factions) | Signature mechanics |
| --- | --- | --- | --- |
| **I · Dawnline** | Near-past conventional war. Olive, steel and canvas; riveted hulls; searchlights. | **Meridian Accord**: heavy armour, slow and durable. **Ashen Covenant**: stealth, raids, sabotage. **Northwall Pact**: massed infantry and artillery. | Harvested ore, power grid, one superweapon per doctrine with a visible countdown. |
| **II · Blightline** | A crystalline contaminant spreads across the map. Hazard yellow, glassy growths, sealed vehicles. | **Bastion Directorate**: walls, hover patrols, sensors. **Hollow Choir**: burrowing units and cloak fields. **Thornborn**: mutated scavengers that heal in the growth. | Spreading hazardous resource, subterranean movement, ion storms that ground aircraft. |
| **III · Paradox** | An alternative mid-century in which strange science won. Chrome, brass, tesla coils, pastel propaganda. | **Lantern Concord**: phase-shift and precision. **Iron Steppe Union**: brute armour and electric weapons. **Cipher Circle**: unit conversion and clones. | Short-range phase jumps, conversion with a resistance timer, weather control. |
| **IV · Fracture** | Present-day asymmetric conflict. Desert camouflage, drones, technicals. | **Sentinel Coalition**: air power and laser-guided precision. **Ironveil Republic**: horde infantry, propaganda, nuclear-style ordnance. **Dustborne Cells**: tunnels, booby traps, salvage upgrades. | Builder units in place of a construction yard, purchasable doctrine powers, salvage that upgrades whoever collects it. |
| **V · Shardwar** | Mid-future high-tech war over a living mineral. Hard white armour, red glass, alien bio-metal. | **Aegis Command**: heavy walkers and orbital strikes. **Veiled Ascendancy**: shields, stealth, fanatics. **Lumen Drift**: alien harvesters that warp in. | Support-power currency, walker units, crashing debris that makes temporary cover. |
| **VI · Tidefront** | Archipelago war of the far future. Bright naval paint, transforming craft, sea forts. | **Gale Federation**: freeze and shrink weapons. **Kesh Dominion**: shapeshifting mecha and nano-swarm bases. **Ember Republic**: magnetic and sonic weapons, amphibious armour. | Amphibious and transforming units, bases that can be built on water, secondary abilities on every unit. |
| **VII · Crawler** | Mobile-base campaign war. Giant tracked crawlers, modular armour. | Three classes rather than factions: **Assault**, **Bulwark** (defence) and **Relay** (support). | Mobile crawler bases, a unit cap instead of an economy, node control for score. |

Colour, insignia and faction emblems are designed fresh for each doctrine. Player owner colours (PW37) still override team panels.

## Mapping of the redefined work orders

| Work order | Was | Now |
| --- | --- | --- |
| RES-004, RES-005 | Research two named early titles | Dawnline role sheets: Meridian Accord, Ashen Covenant, Northwall Pact |
| RES-006, RES-007 | Research a named mid-era title and its expansion | Blightline role sheets and hazard-resource rules |
| RES-008, RES-009 | Research a named alternative-history title and its expansion | Paradox role sheets and conversion / phase-jump rules |
| RES-010, RES-011 | Research a named modern title and its expansion | Fracture role sheets, builder-unit and doctrine-power rules |
| RES-012, RES-013 | Research a named high-tech title and its expansion | Shardwar role sheets, support-power currency and walker rules |
| RES-014, RES-015 | Research a named amphibious title and its expansion | Tidefront role sheets, transforming and amphibious rules |
| RES-016 | Research a named mobile-base title | Crawler class role sheets and unit-cap economy |
| RES-017 | Research a named shooter spin-off | Original *field operative* hero units (no first-person mode) |
| RES-018 | Research a named arena spin-off | Original arena skirmish variant: one controllable unit per player and pickups |
| RES-019 | Research remaster and console port deltas | Input parity study: gamepad, touch and mouse controls for every era style |
| RES-020, RES-021, RES-022 | Research named browser and mobile titles | Compact ruleset study: short sessions, lane maps and mobile-first readability |
| RES-023 | Research the Dune lineage | Compatibility audit of the existing shipped packs (see below) |
| ART-014 | Produce two named early eras | Produce Dawnline (three doctrines) |
| ART-015 | Produce two named mid eras | Produce Blightline and Paradox |
| ART-016 | Produce a named modern title | Produce Fracture |
| ART-017 | Produce a named high-tech title | Produce Shardwar |
| ART-018 | Produce a named amphibious title | Produce Tidefront |
| ART-019 | Later titles and existing-pack presentation | Produce Crawler, field operatives and the original presentation for existing packs |
| PKG-001, PKG-002 | Delivery gates for named early titles | Dawnline delivery gate (Meridian and Northwall; Ashen Covenant) |
| PKG-003 | Delivery gate for a named title | Blightline delivery gate |
| PKG-004 | Delivery gate for a named title | Paradox delivery gate |
| PKG-005 | Delivery gate for a named title | Fracture delivery gate |
| PKG-006 | Delivery gate for a named title | Shardwar delivery gate |
| PKG-007 | Delivery gate for a named title | Tidefront delivery gate |
| PKG-008 | Delivery gate for a named title | Crawler classes delivery gate |
| PKG-009 | Delivery gate for shooter adaptations | Field operative hero units delivery gate |
| PKG-010 | Delivery gate for arena, remaster and console deltas | Arena variant and input-parity delivery gate |
| PKG-011 | Delivery gate for browser and mobile titles | Compact ruleset delivery gate |
| PKG-012 | Delivery gate for existing Dune and custom Fusion packs | Existing-pack compatibility and original-presentation delivery gate |

The engine, tooling, rigging, animation, effects, terrain-kit, UX and quality work orders are unchanged. Dependencies between the redefined orders stay as published. Only their content changes.

## Existing shipped packs

Several Fusion packs already live on beta use faction and unit names from published games: `td`, `ra1`, `ra2`, `dune`, and parts of `mashup-world`. The `conquer` pack has already been renamed to **Starfront Conquer**. Under this decision, RES-023, ART-019 and PKG-012 do the same for the remaining packs:

- new player-facing names, descriptions and emblems;
- original model presentation.

Internal definition ids (for example `w-st-td-nod-nuke`) stay the same, so persistent saves, ledgers, fingerprints and replay stay valid. The rename is presentation-only and goes through the same fingerprint-pin process as Starfront Conquer.
