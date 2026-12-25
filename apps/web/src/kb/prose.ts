import { esc } from './escape';

export const DISCLAIMER = `<p class="kb-note">Project Comrade is an unofficial community project. It is not affiliated with Electronic Arts, Westwood Studios or any other rights holder. Classic C&C and Classic Red Alert run the original GPL engines with freeware content; those names belong to their owners and are used only to say what the Classic styles are. The Fusion Engine era styles, their factions, units and battlefields are original Project Comrade designs, and their values are tuned over time.</p>`;

export function p(text: string): string {
  return `<p>${esc(text)}</p>`;
}

export function h2(text: string): string {
  return `<h2>${esc(text)}</h2>`;
}

export const HOW_TO_PLAY = [
  h2('Start in the war room'),
  p('Open Project Comrade in your browser. Type a callsign of 1 to 24 characters. You do not need an account to play as a guest.'),
  p('The war room lists public games. Create a game and share the invite link, or join with a room code. Hosts pick the game style, the battlefield, how many humans can sit, optional AI opponents, starting credits, tech level, and other match options.'),
  h2('Pick a style and a side'),
  p('Classic C&C and Classic Red Alert run the original engines. Each commander fights the built-in enemy on the chosen map. Fusion styles run the Comrade Fusion Engine with synchronized multiplayer: you fight other humans, optional AI, or both.'),
  p('Each player picks a side. In Paradox: Second Front and Leviathan Isles you pick a nation. The Meridian Accord and the Ashen Covenant play Dawnline. The Lantern Concord and the Iron Steppe Union play Paradox. Houses Valdris, Grael and Sylk play Sandreach.'),
  h2('Deploy'),
  p('When everyone is ready, the host starts the match. Guests and free accounts may see a short advertisement while the simulation is already running. Subscribers go straight in.'),
  p('Build a base, harvest, and destroy the enemy construction yards. Press F1 in a Fusion match for controls, and F2 for the tech tree.'),
  p('Want a war that never ends? The Persistent World, in beta, is one shared battlefield that keeps running while you are away. See the Persistent World guide.'),
  h2('Lobby settings'),
  p('Starting credits: low, standard or high, from the rule pack. Tech level 3, 6, 10 or 15 caps what you can build. Sand wyrm activity, resource renewal, superweapon recharge, bonus crates and game speed are host sliders on Fusion matches.'),
  p('Keep silos and refineries up. Credits that will not fit in storage are lost on delivery. A second factory of the same kind doubles that queue\'s build rate. Low power halves production and shuts down powered defences and superweapons.'),
].join('\n');

export const CONTROLS = [
  h2('Mouse and keyboard'),
  p('Left click selects. Left click also orders move, attack or harvest. Right click deselects or cancels. Drag a box to select many units. Shift plus click or drag adds or removes. Double-click selects every unit of that type on screen.'),
  p('Ctrl plus click force-fires at any target or the ground. Alt plus click force-moves. Ctrl plus 1 to 9 creates a team. 1 to 9 selects that team; press twice to centre on it. Shift plus 1 to 9 adds a team to the selection. Alt plus 1 to 9 adds the selection to a team.'),
  p('T selects the same type (twice: the whole map). P selects all combat units. G guard. X scatter. S stop. D deploy. A attack-move. H jumps home. Space jumps to the last alert. Esc cancels. F1 opens this help. F2 opens the tech tree. M mutes.'),
  p('Click a selected MCV to deploy it. The mouse wheel zooms. Arrow keys and the screen edge scroll the map.'),
  h2('Special orders'),
  p('An Engineer on a building captures an enemy structure or repairs one of yours. A Spy infiltrates. Park a damaged vehicle on a repair pad. Aircraft rearm at an airfield. Units on your transport board it; D unloads.'),
  p('D also digs in Riflemen, sets up Blight Troopers and starts Lure Infantry. The Phase Gate is two steps: pick the area, then the destination.'),
  h2('Touch'),
  p('Tap to select. Tap again to order move, attack or harvest. Drag to move the map. Pinch to zoom. Hold then drag to box-select. Hold or double-tap a unit to select all of that type on screen. Two-finger tap deselects. Buildings: tap a ready item in the drawer, tap the map to place the outline, tap the outline to build.'),
].join('\n');

export const SIDE_INTRO: Record<string, string> = {
  '/kb/dawnline/meridian-accord': [
    p('The Meridian Accord wins with armour and firepower. Expand to verdite, put a second Weapons Factory down, and upgrade it before you roll Bastion Tanks. The Orbital Lance and the Dropship Bay close games. Keep power up or the Advanced Guard Towers go dark.'),
    p('Start with an MCV, three Minigunners and a Scout Jeep. Open the tech tree with F2 to see what the Construction Yard and Weapons Factory upgrades unlock.'),
  ].join('\n'),
  '/kb/dawnline/ashen-covenant': [
    p('The Ashen Covenant wins with speed, stealth and pressure. Raider Buggies and bikes scout. Stealth Tanks and the Pale Spire punish slow Accord pushes. The Sanctum upgrade opens the Chemical Missile. A Stealth Field hides your base while you set the nuclear strike.'),
    p('Start with an MCV, three Minigunners and a Raider Buggy. Upgrade the Airstrip before you call in bombers, Stealth Tanks and SSM Launchers.'),
  ].join('\n'),
  '/kb/paradox-first-front/lantern-concord': [
    p('The Lantern Concord is mobile and owns the water. Rangers and a navy hold the early map. Vela and the Phase Gate decide the late game. Upgrade the War Factory so Concord artillery and the Mobile Shroud Generator come online. The Storm Engine is your storm.'),
    p('Start with an MCV, three Rifle Infantry and a Ranger. Build a Lantern Airbase for your own helicopters and paratroopers. Do not skip the navy on water maps.'),
  ].join('\n'),
  '/kb/paradox-first-front/iron-steppe-union': [
    p('The Iron Steppe Union grinds. Heavy tanks, arc coils, dogs and numbers. The Bulwark Field saves a push. The Missile Silo ends a base. Upgrade the War Factory on the way to Colossus Tanks. The Airfield sends bomber-borne paratroopers.'),
    p('Start with an MCV, three Rifle Infantry and an Attack Dog. Keep arc coils powered. A second War Factory doubles the tank line.'),
  ].join('\n'),
  '/kb/sandreach/valdris': [
    p('House Valdris fights with honour, Grenadiers and sound. Build only on rock. Lay concrete or new buildings start at half health. Ochre blooms and sand wyrms make every harvest a risk. The Palace calls a nomad war party with wyrm riders. After the Palace upgrade, the Resonance Array walks a barrage across the target.'),
    p('The Construction Yard upgrades three times. That ladder opens advanced moisture towers, the Starport, the Arcanum and the Palace. Upgrade the Heavy Factory twice for siege tanks and the Heavy Harvester. The Resonance Tank is yours alone.'),
  ].join('\n'),
  '/kb/sandreach/grael': [
    p('House Grael is brute force. Praetorians, Ravagers and the Grael Hammer. Same rock-and-concrete rules as the other houses. Upgrade factories on the same ladder, then the Palace. After the Palace upgrade, the Drop Platform delivers Ravagers to your base.'),
    p('Keep Skylifters on the ochre. Wyrms eat harvesters that linger on open sand. A second Heavy Factory doubles the armour queue.'),
  ].join('\n'),
  '/kb/sandreach/sylk': [
    p('House Sylk buys time and tricks. Raiders are fast. The Subverter turns enemy vehicles. The Palace sends a Saboteur cell to your base. After the Palace upgrade, the Guild Observation Post reveals the map. The Starport sells units at a drifting Guild price. The Scrambler Field hides your base.'),
    p('Watch the Guild price. Sometimes the Starport is cheaper than the factory. Upgrade the Light Factory for the Quad, and the High Tech Factory for assault flapwings.'),
  ].join('\n'),
  '/kb/paradox-second-front/lantern-concord': [
    p('The Concord nations share one arsenal and each adds one special. Aurelia drops paratroopers from the Air Command HQ. Thornwick trains the Sniper. Bellegarde builds the Bellegarde Cannon. Hohenmark builds the Tank Destroyer. Seren flies the Night Kite.'),
    p('Phase Miners teleport home with ore. Lens Towers and Lens Tanks reward good power. Upgrade the War Factory and Battle Lab. The Phase Gate, the Storm Engine and the Lens Array are the late Concord powers.'),
  ].join('\n'),
  '/kb/paradox-second-front/iron-steppe-union': [
    p('The Union nations share one arsenal and each adds one special. Krasnar builds the Arc Tank. Isla Brava trains the Bomb Runner. Ashkar trains the Blight Trooper. Dusthaven builds the Demolition Truck.'),
    p('Steppe Heavy Tanks and Conscripts hold the line. Behemoth Airships and Juggernaut Tanks finish. Upgrade the War Factory and Battle Lab. The Bulwark Field, the Nuclear Missile and Airlift Command (a Juggernaut and a Steppe Heavy Tank at your base) are the late Union powers.'),
  ].join('\n'),
};

export const GAME_OVERVIEWS: Record<string, string> = {
  '/kb/dawnline': [
    p('Dawnline is near-past conventional war: the Meridian Accord against the Ashen Covenant on the Comrade Fusion Engine. The two-player battlefields match the Classic C&C maps cell for cell. You also get Fusion-only maps. Multiplayer is lockstep. You may add up to three AI opponents.'),
    p('Verdite, a green crystal, spreads from its fields. Upgrade the Construction Yard, then the Weapons Factory (Accord) or Airstrip (Covenant). Superweapons are the Orbital Lance, Dropship reinforcements, Satellite Sweep, nuclear strike, Chemical Missile and Stealth Field.'),
  ].join('\n'),
  '/kb/paradox-first-front': [
    p('Paradox: First Front is an alternative mid-century in which strange science won: the Lantern Concord against the Iron Steppe Union on land, sea and air. Ore and gems fund the war. Navies matter on water maps. Building upgrades unlock artillery, shroud generators, Colossus Tanks and the late powers.'),
    p('Concord late game: Phase Gate, Orbital Sweep, Storm Engine. Union late game: Bulwark Field, nuclear missile, Arc Storm. Each side has its own air facility and paratroopers.'),
  ].join('\n'),
  '/kb/sandreach': [
    p('Sandreach is desert war between Houses Valdris, Grael and Sylk. You may only build on rock. Concrete slabs keep new buildings at full health. Ochre blooms seed new fields. Sand wyrms hunt open sand. The Starport sells units at a changing Guild price. Units can earn veteran and elite ranks.'),
    p('The Construction Yard upgrades three times. Barracks, Light Factory, Heavy Factory, High Tech Factory and Palace each unlock a rung of the house. Every house has a Palace power and a second power after the Palace upgrade.'),
  ].join('\n'),
  '/kb/paradox-second-front': [
    p('Paradox: Second Front is isometric. You pick a nation, not only a side. Nine nations sit on two sides, the Lantern Concord and the Iron Steppe Union. Each nation brings one special. Ore regrows. Phase Miners teleport. Units earn veteran and elite ranks.'),
    p('Upgrade the Construction Yard, the War Factory and the Battle Lab. Labs also unlock ore purifiers, spy satellites, industrial plants, cloning vats and cipher sensors. Superweapons are balanced by class with the other Fusion packs.'),
  ].join('\n'),
  '/kb/leviathan-isles': [
    p('Leviathan Isles is a community fusion. The armies, nations and superweapons are Paradox: Second Front. The map is an archipelago. Each home island has too little ore to win. The real wealth sits on the central island. Sandreach sand wyrms hunt water and sand, especially near resource fields.'),
    p('Play it like Paradox: Second Front, but respect the wyrms. Short harvester runs, navy as a gamble, and a fight for the centre. Pick the same nations as Paradox: Second Front.'),
  ].join('\n'),
};

export const INDEX_INTRO = [
  p('Project Comrade is a browser RTS. Enter a callsign, create or join a game, pick a style and a side, and deploy. Nothing to install.'),
  p('This guide is the player knowledgebase: how to play, every game on the roster, every side, the upgrade ladders, and the units. Open the in-game help chat if something is broken.'),
  p('Classic C&C and Classic Red Alert run original GPL engines with freeware art. The Fusion styles are original era styles with original procedural art.'),
].join('\n');

export const CLASSIC_CNC = [
  p('Classic C&C is Tiberian Dawn on the original GPL engine (Vanilla Conquer compiled to WebAssembly) with freeware artwork. Each commander fights the built-in enemy on the map the host chose. You share a lobby, not a lockstep match against other humans.'),
  p('Sides are GDI and Nod. The authentic 640×400 framebuffer can use an optional Enhanced view; that is a render filter, not redrawn HD art.'),
  h2('Battlefields'),
].join('\n');

export const CLASSIC_RA = [
  p('Classic Red Alert runs the original GPL engine with freeware content. Each commander fights the built-in enemy. Allies (Greece) and Soviets (USSR) are the sides.'),
  h2('Battlefields'),
].join('\n');

export const PERSISTENT_WORLD = [
  p('The Persistent World is one large, shared battlefield that keeps running when you log off. It is in beta. Play it at beta.projectcomrade.co.uk/world.'),
  h2('Found your settlement'),
  p('The first time you enter, choose your loadout: whose buildings you construct, and whose forces you field. Every pack in the game is on offer. Older worlds ask you to pick a faction instead. You start with a starter army and one hour of setup protection while you build.'),
  h2('Settling protection'),
  p('While you are settling, nobody can attack you and your own forces cannot fire. Your units and buildings show a pulsing blue ring, and your buildings a blue shield, so other commanders can see who is still settling. Protection ends after an hour online, or a day after you arrive. To fight sooner, use End protection and fight on the settling banner. This cannot be undone.'),
  h2('Build your base'),
  p('Click your MCV, then click it again (or press D) to set up your Construction Yard. If the ground is not suitable, you are told why: move the MCV to open, level ground off the roads and try again. The Next card in the sidebar always suggests one useful step, such as your first power plant or refinery.'),
  p('Click a building in the sidebar to start it. Each tab builds one structure at a time; units can queue up to nine. When a building is finished its card shows READY: click it, then click the map to place it. Right-click a card to cancel and get your credits back. If a spot is not allowed, the outline turns red and says why, such as too far from your buildings, something in the way, or uneven ground.'),
  p('Every commander\'s units and buildings wear their own colour, on the battlefield and on the minimap, so you can tell friend from foe even when two players field the same packs.'),
  p('The minimap comes online once you own a powered radar building, and goes dark again on low power. Click or drag on it to move the view. The ? button opens this help.'),
  h2('One continuous world'),
  p('The world has no loading screens and no zones to pick. Scroll past the edge of the view and the camera carries on into the next stretch of land, wherever you have forces. Land where you have no forces yet is the edge of the known world: send units across to see further.'),
  p('To march on, order units to the edge of the map. They cross the frontier and carry on into the land beyond, and the camera follows them. The frontier panel (the arrow button) lists units in transit. You can cancel a crossing while the units are still heading for the edge.'),
  p('Units that cannot reach that stretch of frontier stay where they are and you are told why. Aircraft are never held back by the ground.'),
  h2('Bridges across the frontier'),
  p('Some rivers run across the frontier, and their bridges cross it too. Each half of such a bridge can be destroyed and rebuilt like any other bridge. If the far half is down, ground units will not cross: send an Engineer to the bridge hut to rebuild it first. If the far half falls while units are crossing, they wait at the crossing until it is rebuilt, then carry on.'),
  h2('World map'),
  p('The world map button shows the lands around you. Bright tiles are lands where you hold forces: click one to go there. The star marks your home. Dim tiles are the rest of the world.'),
  h2('Shield your compound'),
  p('The shield button arms a shield on your Construction Yard. It starts when you go offline. Every day you get eight hours of free shield time, plus any shield time you have earned. You need a standing Construction Yard to arm one.'),
  h2('Territory and doctrine'),
  p('Close a perimeter of walls and defences around your land to claim it. Rock and cliffs count as natural borders. Held land pays credits every minute. On home ground your forces repair and are shielded, and intruders are slowed and exposed. You can grant a neighbour free passage through your land, and revoke it later.'),
  p('Your sect doctrine sets your arms class. Light arms make up in skill what they lack in firepower. Heavy arms bring superior weapons, but cost more to keep in the field.'),
  h2('Your own wallet'),
  p('Where the wallet bridge is switched on, the wallet button lets you move credits out of the world as tokens on the Stellar network, into a wallet you already own, and bring them back later. Link your wallet by signing a one-time message with it. Comrade only stores your public address and never asks for your secret key.'),
  p('An export debits credits from the region you are in, then sends the tokens to your linked wallet. Exports have a minimum, a maximum and a daily limit, shown in the panel. Tokens in your wallet cannot be spent in the game. To bring them back, send them from your linked wallet to the issuer address shown in the panel. Once the network confirms it, claim the credits into whichever region you are in. If a payout ever fails, the credits come back to you as a claimable refund.'),
  p('The bridge starts on the Stellar test network, where tokens have no value.'),
  h2('Trade, alliances and alerts'),
  p('Use the players and trade panels to barter units, packed buildings and credits with other commanders. Alliances that hold land can send credits to each other. Form or join an alliance from the alliance panel.'),
  p('Turn on in-app, email or push alerts in the notifications panel. You can be told when your compound is under attack, when your shield is ending, when you have a trade offer, and when an ally calls for help. When you come back, the away report lists what happened while you were offline.'),
  h2('View and controls'),
  p('With units selected, the cursor shows what a click will do: a red target over an enemy (click to attack), a gold diamond over resources when miners are selected (click to harvest), and a green marker over open ground (click to move). Hold Ctrl and click to force an attack on anything, even open ground. Over a capture site the cursor is a gold flag: sites cannot be destroyed, so a click sends your units to stand beside it and capture it.'),
  p('Units keep their own space: they will not drive through a parked unit, and they step round one that is in the way. Resource fields no longer creep across the land, and the ground round each starting point and Construction Yard is kept clear for building.'),
  p('The controls are the same as in a Fusion match. Press F3 to switch between the 2D and 3D view. In 3D, the [ and ] keys rotate the view and backslash turns it back to north.'),
  p('In 3D you can zoom right down to ground level to watch troops march, turrets track and buildings work. Page Up and Page Down tilt the view. Select a unit and press F to follow it with the camera. Press F again, or Escape, to stop following.'),
].join('\n');
