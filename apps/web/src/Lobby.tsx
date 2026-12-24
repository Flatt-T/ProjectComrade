import React, { useEffect, useRef, useState } from 'react';
import {
  AILevel, CRATES_MAX, CreditsPreset, DEFAULT_SETTINGS, Doctrine, GameStyle, LaunchRequest, Loadout, MapInfo, MASHUP_STYLE,
  type ClientMessage,
  RENEWAL_CLASSIC, RENEWAL_MAX, RoomOptions, RoomState, RoomSummary,
  SPEED_MAX, SPEED_MIN, SPEED_STEP, STYLES, SUPER_CHARGE_MAX, SUPER_CHARGE_MIN, SUPER_CHARGE_STEP,
  playKind, styleAllowedFor, styleInfo, WORMS_MAX,
} from '@comrade/contracts';
import {
  MASHUP_SLOTS, MASHUP_SLOT_BLURB, MASHUP_SLOT_LABEL, MashupSlot, PACKS,
  mashupCatalogue, mashupLoadoutProblem, mashupMap, packHasDoctrines, wholePackLoadout,
} from '../../../packages/fusion/src/index';
import type { RoomConnection } from './net';
import Chat from './Chat';
import CreditGate from './CreditGate';
import HelpDock from './HelpDock';
import { api } from './api';
import { useAuth } from './auth';
import { Link, replaceLocation } from './router';
import { Allowances, TierBadge } from './ui';
import { emblemFor, emblemSvg } from './emblems';

interface LobbyMap { id: string; name: string; description: string; maxPlayers: number; detail: string }

const CREDIT_LABELS: Record<string, Record<CreditsPreset, string>> = {
  'td-classic': { low: 'Low (3000)', standard: 'Standard (6000)', high: 'High (12000)' },
};
// Every set a Custom Mashup can draw on, derived from the rule packs themselves: a pack
// added to the platform turns up here with no change to the lobby.
const MASHUP = mashupCatalogue();
const CODE_WORDS = ['fox', 'hawk', 'bear', 'wolf', 'echo', 'nova', 'iron', 'rook', 'kilo', 'zulu'];
const randomCode = () => `${CODE_WORDS[Math.floor(Math.random() * CODE_WORDS.length)]}-${Math.floor(1000 + Math.random() * 8999)}`;

/** The rule pack a room's world comes from: the style's own, or a mashup's battlefield. */
function arenaPack(style: GameStyle, map: string) {
  if (style === MASHUP_STYLE) { try { return mashupMap(map).pack; } catch { return undefined; } }
  const info = styleInfo(style);
  return info.pack ? PACKS[info.pack] : undefined;
}

function creditLabels(style: GameStyle, map: string): Record<CreditsPreset, string> {
  const arena = arenaPack(style, map);
  if (arena) {
    const c = arena.startCredits;
    return { low: `Low (${c.low})`, standard: `Standard (${c.standard})`, high: `High (${c.high})` };
  }
  return CREDIT_LABELS[style] ?? CREDIT_LABELS['td-classic'];
}

/** A coherent starting loadout: one pack fielded whole, so a new room is playable at once. */
function houseLoadout(map: string, seat: number): Loadout {
  const arena = mashupMap(map).pack;
  const loadout = wholePackLoadout(arena.id, arena.factions[seat % arena.factions.length].id);
  // No water, no navy: nothing is proposed that would have nowhere to sail.
  if (MASHUP.maps.find(m => m.mapId === map)?.water === false) delete loadout.naval;
  return loadout;
}

const MASHUP_SEAT_COLORS = ['#2f6fd0', '#c2281f', '#3c9b44', '#d5bc68'];

/** The faction's original emblem as inline SVG, for Fusion styles that have one. */
function factionEmblem(style: GameStyle, faction: string): string | undefined {
  const info = styleInfo(style);
  const side = info.pack ? PACKS[info.pack]?.factions.find(f => f.id === faction)?.side : undefined;
  const emblem = emblemFor(info.pack, side);
  return emblem && emblemSvg(emblem, 26);
}

function factionColor(style: GameStyle, faction: string, seat = 0): string | undefined {
  if (style === MASHUP_STYLE) return MASHUP_SEAT_COLORS[seat % MASHUP_SEAT_COLORS.length];
  const info = styleInfo(style);
  return info.pack ? PACKS[info.pack].factions.find(f => f.id === faction)?.color : undefined;
}

export default function Lobby({ conn, onLaunch }: { conn: RoomConnection; onLaunch: (launch: LaunchRequest, mapName: string) => void }) {
  const { ready: authReady, signedIn, profile, entitlements, tier, applyMe, reload } = useAuth();
  const [connected, setConnected] = useState(conn.connected);
  const [name, setName] = useState(() => { try { return localStorage.getItem('comrade-name') || ''; } catch { return ''; } });
  const [entered, setEntered] = useState(false);
  /** Maps still inside their Gold early-access window, so the list can label and lock them. */
  const [earlyAccess, setEarlyAccess] = useState<Record<string, { opensAt: string }>>({});
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [room, setRoom] = useState<RoomState | null>(null);
  const [tdMaps, setTdMaps] = useState<MapInfo[]>([]);
  const [raMaps, setRaMaps] = useState<MapInfo[]>([]);
  const [error, setError] = useState('');
  const [joinCode, setJoinCode] = useState(() => new URLSearchParams(location.search).get('room') || '');
  const [copied, setCopied] = useState(false);
  const launched = useRef(false);
  const pendingJoin = useRef<Omit<Extract<ClientMessage, { type: 'join' }>, 'version'> | null>(null);

  // A registered commander arrives with a callsign already, so the gate is skipped.
  useEffect(() => {
    if (!signedIn || !profile) return;
    setName(profile.displayName || profile.handle);
    setEntered(true);
  }, [signedIn, profile]);

  useEffect(() => {
    api.earlyAccess().then(r => setEarlyAccess(r.items)).catch(() => undefined);
  }, []);

  // Returning from a battle-pack Checkout: pull the credits through without waiting on the webhook.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('checkout') !== 'pack' || !signedIn) return;
    const session = params.get('session') ?? undefined;
    api.syncBilling(session)
      .then(me => { applyMe(me); conn.send({ type: 'recheck' }); })
      .catch(() => { void reload(); });
    params.delete('checkout');
    params.delete('session');
    const next = params.toString();
    replaceLocation(next ? `${location.pathname}?${next}` : location.pathname);
  }, [signedIn, applyMe, reload, conn]);

  useEffect(() => {
    fetch('/content/td/manifest.json', { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null).then(m => m?.maps && setTdMaps(m.maps)).catch(() => undefined);
    fetch('/content/ra/manifest.json', { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null).then(m => m?.maps && setRaMaps(m.maps)).catch(() => undefined);
  }, []);

  useEffect(() => conn.on(message => {
    setConnected(conn.connected);
    if (message.type === 'welcome') {
      if (conn.drops > 0 && !message.resumed) {
        setRoom(null);
        setError('This waiting room expired while disconnected. Rejoin with its invite link or create a new game.');
      }
      if (pendingJoin.current) {
        const request = pendingJoin.current;
        pendingJoin.current = null;
        conn.send(request);
      }
    } else if (message.type === 'rooms') setRooms(message.rooms);
    else if (message.type === 'room') { setRoom(message); setError(''); }
    else if (message.type === 'error') setError(message.message);
  }), [conn]);

  // Ask for the public list once connected (the welcome may have arrived before mount).
  useEffect(() => { if (connected) conn.send({ type: 'list' }); }, [connected, conn]);

  const mapsFor = (style: GameStyle): LobbyMap[] => {
    const info = styleInfo(style);
    if (style === MASHUP_STYLE) {
      return MASHUP.maps.map(m => ({
        id: m.mapId, name: m.name, description: m.description, maxPlayers: m.maxPlayers,
        detail: `${m.packName === m.name ? '' : `${m.packName} · `}${m.maxPlayers} players${m.water ? '' : ' · no water'}`,
      }));
    }
    if (info.engine === 'fusion' && info.pack) {
      return PACKS[info.pack].maps.map(m => ({ id: m.id, name: m.name, description: m.description, maxPlayers: m.maxPlayers, detail: `${m.maxPlayers} players` }));
    }
    const classic = info.engine === 'vanilla-ra' ? raMaps : tdMaps;
    return classic.map(m => ({ id: m.id, name: m.name, description: m.description, maxPlayers: m.maxPlayers, detail: m.theater.toLowerCase() }));
  };

  const me = room?.players.find(p => p.id === conn.id);
  const isHost = !!me?.host;
  /** Gold-only styles: decided from this player's own entitlements, not their tier name. */
  const allowedStyle = (id: GameStyle) => styleAllowedFor(id, entitlements ?? { tier, customMashup: false });

  // When the host starts, every client in the room launches the configured match.
  useEffect(() => {
    if (room?.phase !== 'started' || !me || launched.current) return;
    launched.current = true;
    const style = styleInfo(room.options.style);
    const map = mapsFor(room.options.style).find(m => m.id === room.options.map) ?? mapsFor(room.options.style)[0];
    const players = (room.slots ?? room.players.map(p => p.id)).map(id => {
      const p = room.players.find(x => x.id === id);
      return { id, name: p?.name ?? 'Commander', faction: p?.faction ?? style.factions[0].id, team: p?.team ?? 0, loadout: p?.loadout };
    });
    onLaunch({
      version: 1, type: 'launch', map: map?.id ?? room.options.map, faction: me.faction, style: room.options.style,
      settings: room.options.settings, seed: room.seed, players, you: conn.id,
    }, map?.name ?? room.options.map);
  }, [room, me]);

  // A mashup room is playable the moment you walk in: until you choose, you field the
  // battlefield's own pack whole.
  const proposed = useRef('');
  useEffect(() => {
    if (!room || room.options.style !== MASHUP_STYLE || room.phase !== 'lobby') return;
    const mine = room.players.find(p => p.id === conn.id);
    if (!mine || mine.loadout || proposed.current === room.room + room.options.map) return;
    proposed.current = room.room + room.options.map;
    try {
      conn.send({ type: 'loadout', loadout: houseLoadout(room.options.map, room.players.findIndex(p => p.id === conn.id)) });
    } catch { /* an unknown battlefield: the picker still offers every set */ }
  }, [room, conn]);

  function enter() {
    const trimmed = name.trim();
    if (!/^[\p{L}\p{N} _-]{1,24}$/u.test(trimmed)) { setError('Enter a name (letters, numbers, 1-24 chars).'); return; }
    try { localStorage.setItem('comrade-name', trimmed); } catch { /* private mode */ }
    setEntered(true); setError('');
    if (joinCode) join(joinCode);
  }
  function join(code: string) {
    const normalized = code.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
    if (!/^[a-z0-9-]{3,32}$/.test(normalized)) { setError('Invalid game code.'); return; }
    launched.current = false;
    const request = { type: 'join', room: normalized, name: name.trim() || 'Commander', faction: 'gdi' } as const;
    if (!conn.connected || !conn.id) {
      pendingJoin.current = request;
      return;
    }
    pendingJoin.current = null;
    conn.send(request);
  }
  const createGame = () => join(randomCode());
  const configure = (patch: Partial<RoomOptions>) => room && conn.send({ type: 'configure', options: { ...room.options, ...patch } });
  const configureSettings = (patch: Partial<RoomOptions['settings']>) => room && conn.send({ type: 'configure', options: { ...room.options, settings: { ...room.options.settings, ...patch } } });
  function changeStyle(style: GameStyle) {
    if (!room) return;
    const maps = mapsFor(style);
    const map = maps[0];
    configure({ style, map: map?.id ?? room.options.map, maxPlayers: Math.min(Math.max(room.options.maxPlayers, room.players.length), map?.maxPlayers ?? 4) });
  }
  function copyLink() {
    if (!room) return;
    navigator.clipboard?.writeText(`${location.origin}/?room=${room.room}`).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800); }).catch(() => undefined);
  }

  if (!entered) return <div className="lobby-gate">
    <p className="eyebrow">COMMANDER IDENTIFICATION</p>
    <h2>Enter your callsign</h2>
    <p>No install. Pick a name and jump straight into a lobby for a taster match —
      or <Link to="/register">register a callsign</Link> to claim it for good and get three Classic
      and two Fusion matches every day, with your record kept.</p>
    <input value={name} maxLength={24} placeholder="Commander" onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && enter()} aria-label="Your name" />
    <button className="deploy" onClick={enter}>ENTER THE WAR ROOM →</button>
    {error && <small className="lobby-error">{error}</small>}
    <HelpDock />
  </div>;

  if (room) {
    const style = styleInfo(room.options.style);
    const maps = mapsFor(room.options.style);
    const chosenMap = maps.find(m => m.id === room.options.map) ?? maps[0];
    const othersReady = room.players.filter(p => p.id !== room.host).every(p => p.ready);
    const mapMax = chosenMap?.maxPlayers ?? 2;
    const aiMax = Math.max(0, mapMax - room.players.length);
    const fusion = style.engine === 'fusion';
    const arena = arenaPack(room.options.style, room.options.map);
    const hasWorms = fusion && !!arena?.mechanics.sandworm;
    // Only the packs that describe both armies are asked which one turns out.
    const hasDoctrines = fusion && !!arena && packHasDoctrines(arena);
    const mashup = room.options.style === MASHUP_STYLE;
    const canMashup = allowedStyle(MASHUP_STYLE);
    const myLoadout = me?.loadout;
    const mashupProblem = mashup ? mashupLoadoutProblem(myLoadout) : null;
    const dryNavy = mashup && !!myLoadout?.naval && MASHUP.maps.find(m => m.mapId === room.options.map)?.water === false;
    const setSlot = (slot: MashupSlot, key: string) => {
      const next: Loadout = { ...(myLoadout ?? houseLoadout(room.options.map, room.players.findIndex(p => p.id === conn.id))) };
      if (key) next[slot] = key; else delete next[slot];
      const problem = mashupLoadoutProblem(next);
      if (problem) { setError(problem); return; }
      setError('');
      conn.send({ type: 'loadout', loadout: next });
    };
    // One line of who this commander fields, with the same source named only once.
    const setsOf = (loadout: Loadout | undefined) => {
      if (!loadout) return 'CHOOSING…';
      const names = MASHUP_SLOTS.filter(slot => loadout[slot])
        .map(slot => MASHUP.choices[slot].find(c => c.key === loadout[slot])?.label ?? loadout[slot]!);
      return [...new Set(names)].join(' / ').toUpperCase();
    };
    const set = { ...DEFAULT_SETTINGS, ...room.options.settings };
    const worms = set.worms, renewal = set.renewal, superCharge = set.superCharge, crates = set.crates, speed = set.speed;
    return <div className="lobby-room">
      <div className="room-main">
        <div className="room-head"><div><p className="eyebrow">WAR ROOM · {style.name.toUpperCase()}</p><h2>{room.room}</h2></div>
          <div className="room-actions"><button onClick={copyLink}>{copied ? 'LINK COPIED ✓' : 'COPY INVITE LINK'}</button><button onClick={() => { conn.send({ type: 'leave' }); setRoom(null); }}>LEAVE</button></div></div>
        <p className="room-share">Invite link: <code>{location.origin}/?room={room.room}</code></p>

        <div className="players">
          {room.players.map((p, seat) => <div key={p.id} className={`player ${p.faction}`} style={{ borderLeftColor: factionColor(room.options.style, p.faction, seat) }}>
            <span className="pname">{p.name}{p.host && <em> · HOST</em>}{p.id === conn.id && <em> · YOU</em>}</span>
            <span className="pfaction">{mashup ? setsOf(p.loadout) : style.factions.find(f => f.id === p.faction)?.name.toUpperCase() ?? p.faction}</span>
            {p.id === conn.id
              ? <select className="pteam" aria-label="Your team" value={p.team ?? 0} onChange={e => conn.send({ type: 'team', team: Number(e.target.value) })}>
                  <option value={0}>No team</option>{[1, 2, 3, 4].map(t => <option key={t} value={t}>Team {t}</option>)}
                </select>
              : <span className="pteam">{p.team ? `TEAM ${p.team}` : ''}</span>}
            {p.tier && p.tier !== 'guest' && <TierBadge tier={p.tier as 'free'} small />}
            <span className={p.ready ? 'pready on' : 'pready'}>
              {p.connected === false ? 'RECONNECTING'
                : mashup && p.tier !== 'gold' ? 'GOLD ONLY'
                : p.entitled === false ? 'NO PLAYS LEFT' : p.id === room.host ? 'HOST' : p.ready ? 'READY' : 'NOT READY'}
            </span>
          </div>)}
          {fusion && Array.from({ length: Math.min(aiMax, room.options.settings.ai) }).map((_, i) =>
            <div key={`ai-${i}`} className="player ai"><span className="pname">Computer {i + 1}</span><span className="pfaction">AI</span><span className="pready on">READY</span></div>)}
          {Array.from({ length: Math.max(0, room.options.maxPlayers - room.players.length) }).map((_, i) =>
            <div key={`open-${i}`} className="player open"><span className="pname">Open slot</span><span className="pfaction">—</span><span className="pready">WAITING</span></div>)}
        </div>

        {mashup
          ? <div className="faction-pick mashup-pick">
              <span className="eyebrow">YOUR FORCES</span>
              <p className="map-blurb">The battlefield decides the world; you decide who fights on it. Every commander
                assembles their own army, so nobody has to agree on anything but the map.</p>
              {!canMashup && <p className="map-early locked">
                The Custom Mashup is a Gold game type. <Link to="/tiers">Gold builds its own army</Link>.
              </p>}
              <div className="mashup-slots">
                {MASHUP_SLOTS.map(slot => {
                  const options = MASHUP.choices[slot];
                  const chosen = myLoadout?.[slot] ?? '';
                  const picked = options.find(o => o.key === chosen);
                  return <label key={slot}>{MASHUP_SLOT_LABEL[slot]}
                    <select value={chosen} aria-label={`Your ${MASHUP_SLOT_LABEL[slot].toLowerCase()}`} onChange={e => setSlot(slot, e.target.value)}>
                      {slot !== 'structures' && <option value="">None</option>}
                      {options.map(o => <option key={o.key} value={o.key}>{o.label === o.packName ? o.label : `${o.packName} · ${o.label}`}</option>)}
                    </select>
                    <small>{picked ? `${picked.count} to build: ${picked.blurb}` : MASHUP_SLOT_BLURB[slot]}</small>
                  </label>;
                })}
              </div>
              {mashupProblem && <small className="lobby-error">{mashupProblem}</small>}
              {dryNavy && <small className="ad-warning">This battlefield has no water: your sea forces would have nowhere to sail.</small>}
            </div>
          : <div className="faction-pick">
              <span className="eyebrow">YOUR SIDE</span>
              <div className={`factions n${style.factions.length}`}>
                {style.factions.map(f => <button key={f.id} className={me?.faction === f.id ? 'selected' : ''} style={{ ['--house' as string]: factionColor(room.options.style, f.id) ?? (f.id === 'nod' ? '#ce745f' : '#d5bc68') }}
                  onClick={() => conn.send({ type: 'faction', faction: f.id })}>{(() => { const svg = factionEmblem(room.options.style, f.id); return svg ? <i className="faction-emblem-slot" dangerouslySetInnerHTML={{ __html: svg }} /> : null; })()}<b>{f.name.toUpperCase()}</b><span>{f.full}</span><small>{f.blurb}</small></button>)}
              </div>
            </div>}

        <div className="room-launch">
          {me?.entitled === false && (mashup && !canMashup
            ? <small className="ad-warning">The Custom Mashup is a Gold game type — no advertisement unlocks it.
              {' '}<Link to="/tiers">Subscribe to Gold</Link> to field an army of your own.</small>
            : <div className="quota-block">
              <CreditGate kind={playKind(room.options.style)} room={room.room}
                onEarned={() => conn.send({ type: 'recheck' })} />
            </div>)}
          {isHost
            ? <button className="deploy" disabled={!othersReady || me?.entitled === false || !!mashupProblem || room.players.some(p => mashup && !p.loadout)} onClick={() => conn.send({ type: 'start' })}>START OPERATION →</button>
            : <button className="deploy" disabled={me?.entitled === false || !!mashupProblem} onClick={() => conn.send({ type: 'ready', ready: !me?.ready })}>{me?.ready ? 'CANCEL READY' : 'READY UP ✓'}</button>}
          {entitlements?.ads && <small className="ad-warning">
            An advertisement plays before the match. Your base is on the field while it runs, so
            you join a little behind the subscribers.
            {' '}<Link to="/tiers">Bronze removes it</Link>.
          </small>}
          <small>{isHost ? (othersReady ? 'All commanders ready. Launch when you are.' : 'Waiting for the other commanders to ready up.') : 'Ready up — the host launches the match.'}{' '}
            {fusion ? 'Fusion Engine matches are fully synchronized: everyone fights on the same battlefield.' : 'Classic C&C runs the original engine; each commander fights the built-in enemy on the configured map.'}</small>
        </div>
        {error && <small className="lobby-error">{error}</small>}
        <Chat conn={conn} team={me?.team ?? 0} />
        <HelpDock />
      </div>

      <aside className="room-config">
        <p className="eyebrow">MATCH SETUP{!isHost && ' · HOST CONTROLLED'}</p>
        <label>Game style<select disabled={!isHost} value={room.options.style} onChange={e => changeStyle(e.target.value as GameStyle)}>
          {STYLES.map(s => <option key={s.id} value={s.id} disabled={!s.playable || !allowedStyle(s.id)}>
            {s.name}{!s.playable ? ' (coming soon)' : s.tier && !allowedStyle(s.id) ? ' (Gold only)' : ''}
          </option>)}
        </select></label>
        <p className="map-blurb">{style.blurb}</p>
        <label>Battlefield<select disabled={!isHost} value={chosenMap?.id ?? ''} onChange={e => {
          const m = maps.find(x => x.id === e.target.value);
          configure({ map: e.target.value, maxPlayers: Math.max(room.players.length, Math.min(room.options.maxPlayers, m?.maxPlayers ?? 4)) });
        }}>
          {maps.map(m => <option key={m.id} value={m.id}>
            {m.name} · {m.detail}{earlyAccess[m.id] ? ' · GOLD EARLY ACCESS' : ''}
          </option>)}
        </select></label>
        {chosenMap && <p className="map-blurb">{chosenMap.description}</p>}
        {chosenMap && earlyAccess[chosenMap.id] && <p className={`map-early ${tier === 'gold' ? 'yours' : 'locked'}`}>
          {tier === 'gold'
            ? `Gold early access — open to everyone on ${new Date(earlyAccess[chosenMap.id].opensAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}.`
            : <>In Gold early access until {new Date(earlyAccess[chosenMap.id].opensAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}. <Link to="/tiers">Gold plays it now</Link>.</>}
        </p>}
        <label>Visibility<select disabled={!isHost} value={room.options.visibility} onChange={e => configure({ visibility: e.target.value as RoomOptions['visibility'] })}>
          <option value="public">Public — listed for anyone</option>
          <option value="invite">Invite only — link required</option>
        </select></label>
        <label>Human players<select disabled={!isHost} value={room.options.maxPlayers} onChange={e => configure({ maxPlayers: Number(e.target.value) })}>
          {[2, 3, 4].filter(n => n <= Math.max(2, fusion ? mapMax : 4)).map(n => <option key={n} value={n}>{n} commanders</option>)}
        </select></label>
        {fusion && <label>AI opponents<select disabled={!isHost} value={Math.min(room.options.settings.ai, aiMax)} onChange={e => configureSettings({ ai: Number(e.target.value) })}>
          {Array.from({ length: aiMax + 1 }, (_, n) => <option key={n} value={n}>{n === 0 ? 'None' : `${n} computer${n > 1 ? 's' : ''}`}</option>)}
        </select></label>}
        {fusion && <label>AI difficulty<select disabled={!isHost} value={room.options.settings.aiLevel} onChange={e => configureSettings({ aiLevel: e.target.value as AILevel })}>
          <option value="easy">Easy</option><option value="normal">Normal</option><option value="hard">Hard</option>
        </select></label>}
        <label>Starting credits<select disabled={!isHost} value={room.options.settings.credits} onChange={e => configureSettings({ credits: e.target.value as CreditsPreset })}>
          {(['low', 'standard', 'high'] as CreditsPreset[]).map(c => <option key={c} value={c}>{creditLabels(room.options.style, room.options.map)[c]}</option>)}
        </select></label>
        <label>Tech level<select disabled={!isHost} value={room.options.settings.techLevel} onChange={e => configureSettings({ techLevel: Number(e.target.value) })}>
          {[3, 6, 10, 15].map(n => <option key={n} value={n}>Level {n}{n === 15 ? ' (full)' : ''}</option>)}
        </select></label>
        {hasDoctrines && <label>Warfare<select disabled={!isHost} value={set.doctrine} onChange={e => configureSettings({ doctrine: e.target.value as Doctrine })}>
          <option value="irregular">Irregular</option><option value="regular">Regular</option>
        </select>
          <small>{set.doctrine === 'regular'
            ? 'Every side fields a comparable army of its own make. The poorer the force, the cruder the machine — tougher and quicker to build, slower to fire and shorter-ranged.'
            : 'Each side fights with what it actually has: improvised armour, technicals, drones and very unequal budgets.'}</small>
        </label>}
        {hasWorms && <label>Sand wyrm activity · {worms === 0 ? 'Off' : `${worms}%`}
          <input type="range" min={0} max={WORMS_MAX} step={25} disabled={!isHost} value={worms} aria-label="Sand wyrm activity"
            onChange={e => configureSettings({ worms: Number(e.target.value) })} />
          <small>{worms === 0 ? 'No sand wyrms this match.' : worms < 100 ? 'Fewer wyrms, and longer between attacks.' : worms > 100 ? 'More wyrms, and less time under the sand.' : 'Standard wyrm frequency.'}</small>
        </label>}
        {fusion && <label>Resource renewal · {renewal === 0 ? 'Off' : `${renewal}%`}
          <input type="range" min={0} max={RENEWAL_MAX} step={5} disabled={!isHost} value={renewal} aria-label="Resource renewal"
            onChange={e => configureSettings({ renewal: Number(e.target.value) })} />
          <small>{renewal === 0 ? 'Mined-out ground stays bare.' : renewal < RENEWAL_CLASSIC ? 'Fields grow back slowly.' : renewal > RENEWAL_CLASSIC ? 'Fields grow back quickly.' : 'Classic renewal rate.'}</small>
        </label>}
        {fusion && <label>Superweapon recharge · {(superCharge / 100).toFixed(2)}x
          <input type="range" min={SUPER_CHARGE_MIN} max={SUPER_CHARGE_MAX} step={SUPER_CHARGE_STEP} disabled={!isHost} value={superCharge} aria-label="Superweapon recharge"
            onChange={e => configureSettings({ superCharge: Number(e.target.value) })} />
          <small>{superCharge === 100 ? 'Classic charge times.' : `Every superweapon charges ${(superCharge / 100).toFixed(2)} times as fast.`}</small>
        </label>}
        {fusion && <label>Bonus crates · {crates === 0 ? 'Off' : `${crates}%`}
          <input type="range" min={0} max={CRATES_MAX} step={25} disabled={!isHost} value={crates} aria-label="Bonus crates"
            onChange={e => configureSettings({ crates: Number(e.target.value) })} />
          <small>{crates === 0 ? 'No crates on the battlefield.' : `Crates of money, repairs, veterancy, intel or a free unit, about every ${Math.round(6000 / crates)}s.`}</small>
        </label>}
        {fusion && <label>Game speed · {speed}%
          <input type="range" min={SPEED_MIN} max={SPEED_MAX} step={SPEED_STEP} disabled={!isHost} value={speed} aria-label="Game speed"
            onChange={e => configureSettings({ speed: Number(e.target.value) })} />
          <small>{speed === 100 ? 'Classic pace.' : `Everything happens ${(speed / 100).toFixed(2)} times as fast.`}</small>
        </label>}
        {!isHost && <small>Only the host can change these.</small>}
      </aside>
    </div>;
  }

  const openRooms = rooms.filter(r => r.phase === 'lobby' && r.players < r.maxPlayers);
  return <div className="lobby-browser">
    <div className="lobby-left">
      <p className="eyebrow">WAR ROOM · {connected ? 'ONLINE' : 'CONNECTING…'}</p>
      <h2>Public games</h2>
      <div className="room-list">
        {openRooms.length === 0 && <p className="empty">No public games right now. Create one and share the link.</p>}
        {openRooms.map(r => <button key={r.room} className="room-row" onClick={() => join(r.room)}>
          <span className="rr-code">{r.room}</span>
          <span className="rr-meta">{styleInfo(r.style).name} · {mapsFor(r.style).find(m => m.id === r.map)?.name ?? r.map}</span>
          <span className="rr-count">{r.players}/{r.maxPlayers}</span>
          <span className="rr-host">host {r.hostName}</span>
        </button>)}
      </div>
    </div>
    <aside className="lobby-right">
      <p className="eyebrow">COMMANDER {name.trim().toUpperCase() || 'ANON'}</p>
      <h2>Jump in</h2>
      <button className="deploy" onClick={createGame}>CREATE A NEW GAME →</button>
      {authReady && entitlements && <div className="lobby-allowance">
        <Allowances />
        {!signedIn && <small><Link to="/register">Register a callsign</Link> for three Classic and two Fusion matches every day, free.</small>}
        {signedIn && entitlements.ads && <small><Link to="/tiers">Subscribe</Link> to play unlimited and skip the advertisement.</small>}
      </div>}
      <p className="divider">or join by code</p>
      <div className="join-row">
        <input value={joinCode} placeholder="e.g. fox-7421" onChange={e => setJoinCode(e.target.value)} onKeyDown={e => e.key === 'Enter' && join(joinCode)} aria-label="Game code" />
        <button onClick={() => join(joinCode)}>JOIN</button>
      </div>
      <small>Share a game's link and your friends drop straight into the same war room — no sign-up.</small>
      {error && <small className="lobby-error">{error}</small>}
      <HelpDock />
    </aside>
  </div>;
}
