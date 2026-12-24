/** Public origin used in canonical URLs, Open Graph and the sitemap. */
export const SITE_ORIGIN = 'https://projectcomrade.co.uk';

/** Same public widget key as apps/web/index.html — this is the site embed key, not a secret. */
export const HELPDOT_API_KEY = 'sh_03a26280997620149987f25eb65ab5d5da66ee4a9d3127fd';

export interface PageMeta {
  /** Absolute site path, no trailing slash except the guide home `/kb`. */
  path: string;
  title: string;
  description: string;
  group: string;
  navLabel: string;
}

export const PAGES: PageMeta[] = [
  {
    path: '/kb', title: 'Project Comrade game guide',
    description: 'How to play Project Comrade in the browser: games, sides, upgrades, units, controls and the war room.',
    group: 'Play', navLabel: 'Guide home',
  },
  {
    path: '/kb/how-to-play', title: 'How to play Project Comrade',
    description: 'Enter a callsign, create or join a war-room game, pick a style and a side, then deploy. No install.',
    group: 'Play', navLabel: 'How to play',
  },
  {
    path: '/kb/games', title: 'Games available in Project Comrade',
    description: 'Classic C&C and Classic Red Alert, then the Fusion era styles: Dawnline, Paradox, Sandreach, Leviathan Isles, Starfront and more.',
    group: 'Play', navLabel: 'Games',
  },
  {
    path: '/kb/controls', title: 'Project Comrade controls',
    description: 'Mouse, keyboard and touch controls for Fusion Engine matches, including teams, attack-move and the tech tree.',
    group: 'Play', navLabel: 'Controls',
  },
  {
    path: '/kb/persistent-world', title: 'The Persistent World (beta)',
    description: 'One shared world that runs while you are away: settle, cross the frontier, claim territory, shield your compound, trade and ally.',
    group: 'Play', navLabel: 'Persistent World',
  },
  {
    path: '/kb/classic-cnc', title: 'Classic C&C in Project Comrade',
    description: 'Play Tiberian Dawn on the original GPL engine with freeware art. Each commander fights the built-in enemy.',
    group: 'Classic', navLabel: 'Classic C&C',
  },
  {
    path: '/kb/classic-red-alert', title: 'Classic Red Alert in Project Comrade',
    description: 'Play Red Alert on the original GPL engine. Greece and the USSR, freeware content, two authored battlefields.',
    group: 'Classic', navLabel: 'Classic Red Alert',
  },
  {
    path: '/kb/dawnline', title: 'Dawnline on the Fusion Engine',
    description: 'The Meridian Accord against the Ashen Covenant: spreading verdite, building upgrades, the Orbital Lance and the Ashen Sanctum.',
    group: 'Fusion', navLabel: 'Dawnline',
  },
  {
    path: '/kb/paradox-first-front', title: 'Paradox: First Front on the Fusion Engine',
    description: 'The Lantern Concord against the Iron Steppe Union with ore and gems, navies, the Phase Gate, the Bulwark Field and arc coils.',
    group: 'Fusion', navLabel: 'Paradox: First Front',
  },
  {
    path: '/kb/sandreach', title: 'Sandreach on the Fusion Engine',
    description: 'Houses Valdris, Grael and Sylk on the desert: ochre, sand wyrms, rock-only building and Palace powers.',
    group: 'Fusion', navLabel: 'Sandreach',
  },
  {
    path: '/kb/paradox-second-front', title: 'Paradox: Second Front on the Fusion Engine',
    description: 'Nine nations on two sides. Lens and arc tech, Phase Miners, national specials and battle-lab upgrades.',
    group: 'Fusion', navLabel: 'Paradox: Second Front',
  },
  {
    path: '/kb/leviathan-isles', title: 'Fusion: Leviathan Isles',
    description: 'Paradox: Second Front armies on a wyrm-infested archipelago. Thin ore at home, riches in the centre, sand wyrms in the sea.',
    group: 'Fusion', navLabel: 'Leviathan Isles',
  },
  {
    path: '/kb/dawnline/meridian-accord', title: 'The Meridian Accord in Dawnline',
    description: 'How to play the Meridian Accord in Project Comrade: Bastion Tanks, the Orbital Lance, Dropship Bay, upgrades and the full unit list.',
    group: 'Sides', navLabel: 'Meridian Accord',
  },
  {
    path: '/kb/dawnline/ashen-covenant', title: 'The Ashen Covenant in Dawnline',
    description: 'How to play the Ashen Covenant: stealth, the Pale Spire, nuclear strike, chemical missiles and Covenant units.',
    group: 'Sides', navLabel: 'Ashen Covenant',
  },
  {
    path: '/kb/paradox-first-front/lantern-concord', title: 'The Lantern Concord in Paradox: First Front',
    description: 'How to play the Lantern Concord in Project Comrade: Vela, the Phase Gate, navy, artillery upgrade and Concord units.',
    group: 'Sides', navLabel: 'Lantern Concord (First Front)',
  },
  {
    path: '/kb/paradox-first-front/iron-steppe-union', title: 'The Iron Steppe Union in Paradox: First Front',
    description: 'How to play the Iron Steppe Union in Project Comrade: heavy tanks, arc coils, the Bulwark Field, the bomb and Union units.',
    group: 'Sides', navLabel: 'Iron Steppe Union (First Front)',
  },
  {
    path: '/kb/sandreach/valdris', title: 'House Valdris in Sandreach',
    description: 'How to play House Valdris: nomad war parties, the Resonance Tank, Grenadiers, Construction Yard upgrades and units.',
    group: 'Sides', navLabel: 'Valdris',
  },
  {
    path: '/kb/sandreach/grael', title: 'House Grael in Sandreach',
    description: 'How to play House Grael: Praetorians, the Ravager, the Grael Hammer, factory upgrades and Grael units.',
    group: 'Sides', navLabel: 'Grael',
  },
  {
    path: '/kb/sandreach/sylk', title: 'House Sylk in Sandreach',
    description: 'How to play House Sylk: Raiders, the Subverter, the Saboteur cell, Guild Starport prices and Sylk upgrades.',
    group: 'Sides', navLabel: 'Sylk',
  },
  {
    path: '/kb/paradox-second-front/lantern-concord', title: 'The Lantern Concord in Paradox: Second Front',
    description: 'Aurelia, Thornwick, Bellegarde, Hohenmark and Seren: Lens Tanks, the Phase Gate, the Storm Engine and Concord units.',
    group: 'Sides', navLabel: 'Lantern Concord (Second Front)',
  },
  {
    path: '/kb/paradox-second-front/iron-steppe-union', title: 'The Iron Steppe Union in Paradox: Second Front',
    description: 'Krasnar, Isla Brava, Ashkar and Dusthaven: Juggernaut Tanks, the Bulwark Field, the nuclear missile, arc tech and Union units.',
    group: 'Sides', navLabel: 'Iron Steppe Union (Second Front)',
  },
  {
    path: '/kb/upgrades', title: 'Upgrade progression for every side',
    description: 'Building upgrade ladders for every Fusion side: Dawnline, Paradox and Sandreach, with the Second Front nations.',
    group: 'Reference', navLabel: 'Upgrades',
  },
  {
    path: '/kb/units', title: 'Units in Project Comrade',
    description: 'Every Fusion Engine unit by game and side, with cost and what you need to build it. Linked to each side guide.',
    group: 'Reference', navLabel: 'Units',
  },
];

/**
 * Guide URLs that moved when the Fusion styles took original names (24 December
 * 2026). Each old path is written as a small redirect page, so links and search
 * results keep working; redirects are not listed in the sitemap.
 */
export const KB_REDIRECTS: Record<string, string> = {
  '/kb/tiberian-dawn': '/kb/dawnline',
  '/kb/tiberian-dawn/gdi': '/kb/dawnline/meridian-accord',
  '/kb/tiberian-dawn/nod': '/kb/dawnline/ashen-covenant',
  '/kb/red-alert': '/kb/paradox-first-front',
  '/kb/red-alert/allies': '/kb/paradox-first-front/lantern-concord',
  '/kb/red-alert/soviets': '/kb/paradox-first-front/iron-steppe-union',
  '/kb/dune': '/kb/sandreach',
  '/kb/dune/atreides': '/kb/sandreach/valdris',
  '/kb/dune/harkonnen': '/kb/sandreach/grael',
  '/kb/dune/ordos': '/kb/sandreach/sylk',
  '/kb/red-alert-2': '/kb/paradox-second-front',
  '/kb/red-alert-2/allies': '/kb/paradox-second-front/lantern-concord',
  '/kb/red-alert-2/soviets': '/kb/paradox-second-front/iron-steppe-union',
};

export function pageByPath(path: string): PageMeta | undefined {
  return PAGES.find(p => p.path === path);
}

export function canonicalUrl(path: string): string {
  return `${SITE_ORIGIN}${path}`;
}

export const LEGAL_SITEMAP_PATHS = [
  '/legal/terms', '/legal/privacy', '/legal/refunds', '/legal/cookies', '/legal/acceptable-use',
];

export const EXTRA_SITEMAP_PATHS = ['/', '/tiers', ...LEGAL_SITEMAP_PATHS];
