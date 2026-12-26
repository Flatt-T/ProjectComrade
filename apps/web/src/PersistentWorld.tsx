// Persistent-world region view (PW08): the browser restores the authoritative Fusion
// snapshot, runs the same deterministic sim locally, sends orders as durable intents
// over /mmo, and applies the server's resolved command stream in journal order.
// Authoritative checksums arrive as observations; a mismatch (or a lost event gap)
// triggers a fresh snapshot — the client never predicts its own state.
import { FusionAudio, loadAudioSettings } from '../../../packages/fusion/src/audio';
import { attachTouchGestures, isTouchDevice } from './touch';
import React, { useEffect, useRef, useState } from 'react';
import {
  Entity, Game, PACKS, QueueKind, WORLD_PACK_ID, claimIncome, registryPacks, restoreGame, type SectDoctrine,
} from '../../../packages/fusion/src/index';
import { FusionRenderer, drawIcon } from '../../../packages/fusion/src/render';
import { BRIDGE_V1, bridgeQuote } from '../../../packages/fusion/src/bridges';
import { worldTerrainAt } from '../../../packages/fusion/src/worldgen';
import { materials } from '../../../packages/fusion/src/art/terrain';
import { type ViewControl, createBattleView, maxZoomOf, preferredView, savePreferredView, webglAvailable } from './view3d';
import { MmoConnection, PersistentSession, SnapshotState } from './mmo';
import { MASHUP_SLOT_IDS, mmoEntityId } from '@comrade/contracts';
import type {
  BarterItem, Loadout, MmoAwayReport, MmoNotification, MmoNotificationKind, MmoNotificationPrefs, MmoNotifyChannel,
} from '@comrade/contracts';
import { api, type MmoWorldMapResponse } from './api';
import type {
  MmoAllianceResponse, MmoLadderResponse, MmoLoadoutCatalogue, MmoObjectivesResponse, MmoPlayersResponse,
  MmoProtectionResponse, MmoTradeOffersResponse, MmoTransfersResponse,
} from './api';
import { enterBattleHelp, toggleHelp, typingIn } from './help';
import { WalletPanel } from './WalletPanel';
import { PLACE_TEXT, itemName, nextStep, rejectText } from './pw-hud';
import './pw-hud.css';

type Mode = 'normal' | 'place' | 'repair' | 'attackMove' | 'super' | 'sell';
const ALL_TABS: { id: QueueKind; label: string }[] = [
  { id: 'structure', label: 'Base' }, { id: 'defense', label: 'Defence' }, { id: 'infantry', label: 'Infantry' },
  { id: 'vehicle', label: 'Vehicles' }, { id: 'aircraft', label: 'Air' }, { id: 'naval', label: 'Navy' },
];
const RANKS = ['', ' · Veteran', ' · Elite'];
/** Shield durations offered in the panel (seconds). */
const SHIELD_PRESETS = [3600, 4 * 3600, 8 * 3600, 24 * 3600];
function fmtDur(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
const NOTE_TEXT: Record<MmoNotificationKind, string> = {
  compound_under_attack: 'Your compound is under attack',
  shield_ending: 'Your shield is ending soon',
  storage_full: 'Storage is full',
  superweapon_nearby: 'A superweapon was deployed near you',
  trade_offer: 'You have a trade offer',
  ally_call: 'An ally is calling for help',
  objective_done: 'Objective complete',
  system: 'Notification',
};

interface UiState {
  tick: number; credits: number; storage: number; powerGen: number; powerUse: number;
  options: Record<string, string[]>; costs: Record<string, number>;
  /** PW38: each production queue, as the sidebar shows it. */
  queues: Record<string, { items: string[]; paid: number; ready: boolean }>;
  names: Record<string, string>;
  /** PW38: a powered radar stands (same rule as the skirmish minimap). */
  radar: boolean;
  /** PW38: the one next action the player should take, or null. */
  next: string | null;
  selection: { name: string; hp: number; max: number; count: number; own: boolean; structure: boolean; id: number; packed: boolean; packable: boolean } | null;
  status: string; connected: boolean; slot: number;
  supers: { id: number; name: string; frac: number; ready: boolean }[];
  recovering: boolean;
  /** Newcomer setup protection: this player can neither attack nor be attacked. */
  settling?: boolean;
  /** THU-2944: this player's sect doctrine and their group's claimed land (absent: economy off). */
  economy?: {
    doctrine: SectDoctrine | null;
    claimCells: number; groupIncome: number; allied: boolean;
    /** Others in this region: who may cross my land. */
    neighbours: { slot: number; pid?: string; name: string; granted: boolean; allied: boolean }[];
  };
}

/** THU-2944: plain-language summary of a sect doctrine. */
function doctrineLines(d: SectDoctrine): string[] {
  const out: string[] = [];
  if (d.costDiscount) out.push(`Units cost ${d.costDiscount}% less`);
  if (d.buildSpeed) out.push(`Units train ${d.buildSpeed}% faster`);
  if (d.moveSpeed) out.push(`Units move ${d.moveSpeed}% faster`);
  if (d.sightCells) out.push(`+${d.sightCells} sight`);
  if (d.fieldRepair) out.push(`Field repair ${d.fieldRepair}%/min`);
  if (d.veterancy) out.push(`Veterancy +${d.veterancy}%`);
  if (d.upkeepSurcharge) out.push(`Army upkeep +${d.upkeepSurcharge}%`);
  return out;
}

type Edge = 'north' | 'south' | 'east' | 'west';
const STEP: Record<Edge, [number, number]> = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
/** THU-2943: how far (cells) the camera may look past a seamless region's edge, and where it crosses over. */
const OVERSCAN = 10, CROSS_AT = 4;
/** World map: tiles shown each side of the current one, canvas size, and sampling stride (cells). */
const WORLD_MAP_R = 3, WORLD_MAP_PX = 336, WORLD_MAP_SAMPLES = 24;

export default function PersistentWorld({ regionId, settled = true, onExit, at, onTravel }: {
  regionId: string; settled?: boolean; onExit: () => void;
  /** THU-2943: where to centre the camera on entry (cells), when arriving from a neighbouring region. */
  at?: { x: number; y: number };
  /** THU-2943: move the view to another region of the one continuous world. */
  onTravel?: (regionId: string, at: { x: number; y: number }) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const minimap = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  // THU-2943 one continuous world: the tiles around this region, the camera
  // crossing into neighbours where the player has forces, and following units
  // that were ordered across a frontier.
  const [worldMap, setWorldMap] = useState<MmoWorldMapResponse | null>(null);
  const worldMapRef = useRef<MmoWorldMapResponse | null>(null);
  const [showMap, setShowMap] = useState(false);
  const worldCanvas = useRef<HTMLCanvasElement>(null);
  const travelling = useRef(false);
  const entryAt = useRef(at);
  const follow = useRef<{ edge: Edge; to: { x: number; y: number }; transferIds: string[]; until: number } | null>(null);
  const lastSeam = useRef<{ edge: Edge; to: { x: number; y: number } } | null>(null);
  const loadWorldMap = () => api.mmoWorldMap(regionId).then(m => { worldMapRef.current = m; setWorldMap(m); return m; }).catch(() => null);
  const neighbourTile = (edge: Edge) => {
    const m = worldMapRef.current;
    if (!m?.here) return undefined;
    const [dx, dy] = STEP[edge];
    return m.tiles.find(t => t.x === m.here!.x + dx && t.y === m.here!.y + dy);
  };
  // World map: terrain from the shared world field (cached per centre tile),
  // presence outlines, home star and the camera's view, redrawn while open.
  const mapTerrain = useRef<{ key: string; canvas: HTMLCanvasElement } | null>(null);
  useEffect(() => {
    if (!showMap) return;
    const draw = () => {
      const cv = worldCanvas.current, r = rig.current, m = worldMapRef.current;
      const ctx = cv?.getContext('2d');
      if (!cv || !ctx || !r || !m?.here) return;
      const N = WORLD_MAP_R * 2 + 1, T = WORLD_MAP_PX / N;
      const spec = r.game.worldgenSpec;
      const { w, h } = r.game.map;
      const key = `${m.here.x},${m.here.y},${spec?.world ? 1 : 0}`;
      if (mapTerrain.current?.key !== key) {
        const off = document.createElement('canvas');
        off.width = off.height = WORLD_MAP_PX;
        const o = off.getContext('2d')!;
        o.fillStyle = '#0d1418'; o.fillRect(0, 0, WORLD_MAP_PX, WORLD_MAP_PX);
        const mats = materials(r.game.pack);
        const stride = Math.max(1, Math.round(w / WORLD_MAP_SAMPLES));
        const sx = Math.ceil(w / stride), sy = Math.ceil(h / stride);
        for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
          const tx = m.here.x + i - WORLD_MAP_R, ty = m.here.y + j - WORLD_MAP_R;
          if (!spec?.world) continue; // an island region: only the tile grid below
          for (let b = 0; b < sy; b++) for (let a = 0; a < sx; a++) {
            const t = worldTerrainAt(r.game.pack, spec, tx * w + a * stride, ty * h + b * stride);
            const [cr, cg, cb] = mats[t]?.base ?? [80, 90, 70];
            o.fillStyle = `rgb(${cr},${cg},${cb})`;
            o.fillRect(i * T + (a * T) / sx, j * T + (b * T) / sy, T / sx + 0.6, T / sy + 0.6);
          }
        }
        mapTerrain.current = { key, canvas: off };
      }
      ctx.drawImage(mapTerrain.current.canvas, 0, 0);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const tx = m.here.x + i - WORLD_MAP_R, ty = m.here.y + j - WORLD_MAP_R;
        const t = m.tiles.find(q => q.x === tx && q.y === ty);
        // Dim everything the player has no forces in; uncharted land dimmer still.
        if (!t?.regionId) { ctx.fillStyle = t ? 'rgba(8,12,16,0.3)' : 'rgba(8,12,16,0.5)'; ctx.fillRect(i * T, j * T, T, T); }
        if (t?.kind === 'legacy') { ctx.fillStyle = 'rgba(70,90,110,0.55)'; ctx.fillRect(i * T + 4, j * T + 4, T - 8, T - 8); }
        if (t?.regionId && !(tx === m.here.x && ty === m.here.y)) {
          ctx.strokeStyle = '#7dff7a'; ctx.lineWidth = 1.5; ctx.strokeRect(i * T + 1, j * T + 1, T - 2, T - 2);
        }
        if (t?.home) { ctx.fillStyle = '#ffd24a'; ctx.font = `${Math.round(T / 3)}px sans-serif`; ctx.fillText('\u2605', i * T + 3, j * T + T / 3); }
      }
      // The camera's view on the current tile.
      const c = canvas.current;
      if (c) {
        const k = [r.renderer.screenToCell(0, 0), r.renderer.screenToCell(c.width, c.height),
          r.renderer.screenToCell(c.width, 0), r.renderer.screenToCell(0, c.height)];
        const xs = k.map(p => p.x), ys = k.map(p => p.y);
        const ox = WORLD_MAP_R * T, oy = WORLD_MAP_R * T;
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5;
        ctx.strokeRect(ox + (Math.min(...xs) / w) * T, oy + (Math.min(...ys) / h) * T,
          ((Math.max(...xs) - Math.min(...xs)) / w) * T, ((Math.max(...ys) - Math.min(...ys)) / h) * T);
        ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.setLineDash([3, 3]); ctx.strokeRect(ox + 0.5, oy + 0.5, T - 1, T - 1); ctx.setLineDash([]);
      }
    };
    draw();
    const timer = window.setInterval(draw, 500);
    return () => window.clearInterval(timer);
  }, [showMap, worldMap]);

  const travel = (to: string, cell: { x: number; y: number }) => {
    if (travelling.current || !onTravel || to === regionId) return;
    travelling.current = true;
    onTravel(to, { x: Math.round(cell.x), y: Math.round(cell.y) });
  };
  const rig = useRef<{ game: Game; session: PersistentSession; renderer: FusionRenderer } | null>(null);
  /** Unit voices and battle sound: orders are acknowledged the instant they are given. */
  const audio = useRef<FusionAudio | null>(null);
  const connRef = useRef<MmoConnection | null>(null);
  const mode = useRef<Mode>('normal');
  const placing = useRef<string | null>(null);
  /** PW38: the floating placement verdict that follows the cursor. */
  const placeHint = useRef<HTMLDivElement>(null);
  // The floating support launcher would cover the sidebar; Help lives in the tools grid instead (as in skirmish).
  useEffect(() => enterBattleHelp(), []);
  const superId = useRef(0);
  const superFrom = useRef<{ x: number; y: number } | null>(null);
  const pointer = useRef({ x: 0, y: 0, inside: false, down: false, sx: 0, sy: 0, dragging: false });
  const keys = useRef(new Set<string>());
  const [tab, setTab] = useState<QueueKind>('structure');
  const [ui, setUi] = useState<UiState | null>(null);
  const [modeView, setModeView] = useState<Mode>('normal');
  const [notice, setNotice] = useState('');
  // PW11: newcomers pick a faction, then the journaled `settle` action grants
  // the starter army and the one-hour setup protection window.
  const [needSettle, setNeedSettle] = useState(!settled);
  // PW28: universal-world settlers pick a mashup loadout (every pack's
  // buildings and forces) instead of a two-faction roster.
  const [catalogue, setCatalogue] = useState<MmoLoadoutCatalogue | null>(null);
  const [loadout, setLoadout] = useState<Partial<Record<string, string>>>({});
  // Mirrors "the durable player owns a roster slot" for the polling effect,
  // which cannot see state updates. The ladder endpoint 400s pre-settlement.
  const rosteredRef = useRef(settled);
  // PW28: fetch the universal world's loadout catalogue once settlement looms.
  useEffect(() => {
    if (!needSettle) return;
    let live = true;
    api.mmoLoadoutCatalogue().then(c => { if (live) setCatalogue(c); }).catch(() => {});
    return () => { live = false; };
  }, [needSettle]);

  // PW25: notification inbox, channel opt-ins and the offline timeline.
  const [notes, setNotes] = useState<MmoNotification[]>([]);
  const [prefs, setPrefs] = useState<MmoNotificationPrefs | null>(null);
  const [away, setAway] = useState<MmoAwayReport | null>(null);
  const [showNotes, setShowNotes] = useState(false);
  // PW27: earned-shield selection — armed records activate on the offline
  // transition; the panel shows live remaining hours from the durable record.
  const [prot, setProt] = useState<MmoProtectionResponse | null>(null);
  const [showShield, setShowShield] = useState(false);
  const [gl] = useState(webglAvailable);
  const [view3d, setView3d] = useState(() => gl && preferredView() === '3d');
  const viewCtl = useRef<ViewControl | null>(null);
  const toggleView = async () => {
    const ctl = viewCtl.current; if (!ctl) return;
    const mode = await ctl.setMode(ctl.mode === '3d' ? '2d' : '3d');
    if (viewCtl.current !== ctl) return;
    savePreferredView(mode);
    setView3d(mode === '3d');
  };
  const [shieldCustom, setShieldCustom] = useState('');
  // PW13: barter inbox/outbox — offers are authored via the wire protocol;
  // this panel answers, cancels and lists them.
  const [offers, setOffers] = useState<MmoTradeOffersResponse | null>(null);
  const [showTrade, setShowTrade] = useState(false);
  // PW19: world roster, region browser, live transfers and alliance state —
  // every panel is read-only REST state plus journaled intents.
  const [players, setPlayers] = useState<MmoPlayersResponse | null>(null);
  const [transfers, setTransfers] = useState<MmoTransfersResponse | null>(null);
  const [alliance, setAlliance] = useState<MmoAllianceResponse | null>(null);
  const [showPlayers, setShowPlayers] = useState(false);
  const [showAlliance, setShowAlliance] = useState(false);
  // ADR 015: the wallet button appears only where the bridge is switched on.
  const [walletOn, setWalletOn] = useState(false);
  const [showWallet, setShowWallet] = useState(false);
  useEffect(() => { void api.mmoWallet().then(() => setWalletOn(true)).catch(() => setWalletOn(false)); }, []);
  const [showLand, setShowLand] = useState(false);
  const [tradeAmount, setTradeAmount] = useState(500);
  const [showTransfer, setShowTransfer] = useState(false);
  const [barterTo, setBarterTo] = useState('');
  const [barterGive, setBarterGive] = useState('credits');
  const [barterGiveAmt, setBarterGiveAmt] = useState('100');
  const [barterWant, setBarterWant] = useState('credits');
  const [barterWantAmt, setBarterWantAmt] = useState('100');
  const [allyName, setAllyName] = useState('');
  // PW19: region/alliance chat — journaled world action, delivered back on the
  // event stream; the client renders, never authors state.
  const [chat, setChat] = useState<{ channel: string; fromId: string; fromName: string; text: string }[]>([]);
  const [chatChannel, setChatChannel] = useState<'region' | 'alliance'>('region');
  const [chatText, setChatText] = useState('');
  // PW19: daily/weekly objectives — progress is server-bumped; claims are
  // journaled world actions that grant earned shield seconds.
  const [objectives, setObjectives] = useState<MmoObjectivesResponse | null>(null);
  const [ladder, setLadder] = useState<MmoLadderResponse | null>(null);
  // PW34: allied Engineer capture consent — the owner answers private requests
  // (queued by requestId); the requester tracks asks so an accepted grant
  // auto-issues the enter order. Durable list recovers state on mount/reconnect.
  const [consentQueue, setConsentQueue] = useState<{ requestId: string; requesterName: string; engineerId: string; buildingId: string }[]>([]);
  const [myConsents, setMyConsents] = useState<{ requestId: string; state: string; role: string; otherName: string; engineerId: string; buildingId: string }[]>([]);
  const pendingConsent = useRef(new Map<string, { engineerId: string; buildingId: string }>());

  useEffect(() => {
    let game: Game | null = null;
    let renderer: FusionRenderer | null = null;
    let session: PersistentSession | null = null;
    let raf = 0;
    // The frontier hint shows once each time the view crosses an edge, never over order feedback.
    let uiTimer = 0, mmTimer = 0, frontierEdge: Edge | null = null;
    let last = performance.now();
    let slot = 0;

    // Each notice clears only itself, so an older timer never wipes a newer message.
    const flash = (text: string) => { setNotice(text); window.setTimeout(() => setNotice(cur => (cur === text ? '' : cur)), 4000); };

    const conn = new MmoConnection({
      onWelcome: info => {
        connRef.current = conn;
        if (info.slot !== null) slot = info.slot;
        else { rosteredRef.current = false; setNeedSettle(true); } // rostered nowhere yet — settle (or rejoin) first
      },
      onSnapshot: header => {
        const state = header.state as SnapshotState | undefined;
        if (!state?.snapshot) { flash('Region snapshot unavailable'); return; }
        // Recover consent state on (re)connect. Only now is the authority epoch
        // known; sent earlier, the command is refused as STALE_EPOCH.
        conn.command({ t: 'engineerConsentList' });
        try {
          game = restoreGame(state.snapshot, registryPacks());
        } catch { flash('Could not restore region state'); return; }
        // A fresh snapshot replaces the whole rig: it is the authoritative baseline.
        // The old view (and any GPU resources) goes with the old baseline, but a
        // reconnect or resync keeps what the player was looking at (PW38): the
        // camera centre, zoom and any selection that still exists.
        const prev = renderer && canvas.current ? {
          centre: renderer.screenToCell(canvas.current.width / 2, canvas.current.height / 2),
          zoom: renderer.camera.zoom,
          selected: [...renderer.selected],
        } : null;
        viewCtl.current?.dispose();
        {
          const made = createBattleView(canvas.current!, game, slot, gl ? (viewCtl.current?.mode ?? preferredView()) : '2d');
          renderer = made.view;
          viewCtl.current = made.control;
          const fresh = game;
          void made.ready.then(m => {
            if (viewCtl.current !== made.control) return;
            setView3d(m === '3d');
            // The 3D view allows a closer zoom than the 2D proxy it starts as.
            if (prev && renderer && !entryAt.current) {
              renderer.camera.zoom = Math.min(prev.zoom, maxZoomOf(renderer));
              renderer.clampCamera();
              renderer.centerOn(prev.centre.x, prev.centre.y);
            }
          });
          if (prev) renderer.selected = new Set(prev.selected.filter(id => (fresh.entities.get(id)?.hp ?? 0) > 0));
        }
        session = new PersistentSession(game, slot, conn, regionId);
        rig.current = { game, session, renderer };
        // A resnapshot builds a fresh game: give it a fresh sound stage.
        try {
          void audio.current?.ctx.close();
          const sfx = new FusionAudio(game, slot, loadAudioSettings());
          audio.current = sfx;
          void sfx.load();
          sfx.resume();
        } catch { audio.current = null; }
        {
          // Acknowledge every unit order on the click itself, not when the
          // journaled order comes back from the server.
          const s = session, send = s.issue.bind(s);
          s.issue = cmd => {
            send(cmd);
            const ids = (cmd as { ids?: number[] }).ids;
            if (ids?.length) {
              const own = ids.map(id => s.game.entities.get(id)).filter((e): e is Entity => !!e && e.owner === s.slot && e.kind === 'unit');
              audio.current?.reply(own, 'order');
            }
          };
        }
        // Read-only handle for beta scenario tooling: exposes the live rig so an
        // external driver can translate map cells to screen coordinates. The beta
        // contract already accepts modified clients, so this grants nothing new.
        (window as unknown as { __comradeWorld?: unknown }).__comradeWorld = rig.current;
        // Open on the player's own base (a settlement need not sit on a preset
        // start cell), else the preset start, else the map centre.
        const own = [...game.entities.values()].filter(e => e.owner === slot && e.hp > 0 && !e.carriedBy);
        const anchor = own.find(e => e.kind === 'structure') ?? own[0];
        const start = entryAt.current
          ?? (anchor ? { x: Math.floor(anchor.x / 256), y: Math.floor(anchor.y / 256) } : undefined)
          ?? game.mapPreset.starts[slot] ?? { x: game.map.w >> 1, y: game.map.h >> 1 };
        const resumed = !entryAt.current && prev;
        entryAt.current = undefined; // a later resync keeps the player's view
        if (game.worldgenSpec?.world) renderer.overscan = OVERSCAN;
        if (resumed) {
          renderer.camera.zoom = Math.min(prev.zoom, maxZoomOf(renderer));
          renderer.clampCamera();
          renderer.centerOn(prev.centre.x, prev.centre.y);
        } else renderer.centerOn(start.x, start.y);
        // PW31: anchor the render-delay tracker to the snapshot's authoritative
        // tick/epoch and route divergence through one debounced resnapshot.
        session.noteServerTick(Number(header.tick), performance.now(), header.epoch);
        session.onNeedResync = () => { flash('State diverged — resyncing'); conn.resync(); };
      },
      onSim: (atTick, fromSlot, command, key) => session?.applyRemote(atTick, fromSlot, command, key),
      onObservation: (tick, checksum, epoch) => {
        const g = rig.current?.game;
        if (!g) return;
        session?.observeChecksum(tick, checksum, epoch, performance.now());
        // Safety net: the client sim stalled far behind the authoritative tick
        // (e.g. a hidden tab that missed its catch-up) — one resnapshot.
        if (tick - g.tick > 900) {
          flash('Fell behind — resyncing');
          conn.resync();
        }
      },
      onResult: (_commandId, status, result) => {
        const r = result as { accepted?: boolean; reason?: string; requests?: { requestId: string; state: string; role: string; otherName: string; engineerId: string; buildingId: string }[] } | undefined;
        // PW34: durable consent list — rebuilds the owner queue and the
        // requester's request ledger after mount/reconnect.
        if (Array.isArray(r?.requests)) {
          setMyConsents(r.requests!);
          setConsentQueue(q => {
            const pendingOwner = r.requests!.filter(x => x.role === 'owner' && x.state === 'pending');
            const kept = q.filter(x => pendingOwner.some(p => p.requestId === x.requestId));
            const known = new Set(kept.map(x => x.requestId));
            const added = pendingOwner.filter(p => !known.has(p.requestId))
              .map(p => ({ requestId: p.requestId, requesterName: p.otherName, engineerId: p.engineerId, buildingId: p.buildingId }));
            return [...kept, ...added];
          });
          return;
        }
        // PW28+: legacy regions refuse new settlements once a universal region
        // exists — re-enter so the server routes us to the right one.
        if (r?.reason === 'REGION_RETIRED') { window.location.assign('/world'); return; }
        // THU-2943: units ordered across a frontier — follow them over once they arrive.
        const moved = (result as { moved?: { transferId: string }[] } | undefined)?.moved;
        if (status === 'applied' && Array.isArray(moved) && moved.length && lastSeam.current) {
          // Slow infantry on a long march can take minutes to reach the frontier.
          follow.current = { ...lastSeam.current, transferIds: moved.map(m => m.transferId), until: Date.now() + 600_000 };
        }
        if (r?.reason === 'BRIDGE_OUT') { flash('The bridge is down on the far side — rebuild it before crossing'); return; }
        if (r?.reason === 'NO_ROUTE') { flash('No way across from here — those units cannot reach that stretch of frontier'); return; }
        const noRoute = (result as { noRoute?: number } | undefined)?.noRoute;
        if (status === 'applied' && noRoute) flash(`${noRoute} unit${noRoute === 1 ? '' : 's'} cannot reach that crossing and stayed behind`);
        // 'received' and 'committed_pending_application' are interim acks; the
        // applied result (or an outright rejection) follows and decides.
        if (status === 'received' || status === 'committed_pending_application') return;
        if (status !== 'applied' || r?.accepted === false) flash(rejectText(r?.reason));
      },
      onError: (code, message) => flash(`${code}: ${message}`),
      onRetry: (code, _ms, message) => flash(code === 'REGION_STARTING' && message ? `${message}. Joining automatically…` : 'The world is starting up. Joining automatically in a moment…'),
      onStatus: connected => {
        // PW38: nothing can be placed while the link is down, so drop the
        // placement outline instead of letting it promise a placement.
        if (!connected && mode.current === 'place') {
          setMode('normal');
          if (renderer) renderer.ghost = null;
          flash('Connection lost — placement cancelled. Your finished building stays READY.');
        }
        setUi(u => u ? { ...u, connected } : { tick: 0, credits: 0, storage: 0, powerGen: 0, powerUse: 0, options: {}, costs: {}, queues: {}, names: {}, radar: false, next: null, selection: null, status: connected ? '' : 'Reconnecting…', connected, slot, supers: [], recovering: false });
      },
    });
    conn.subscribe(regionId);

    // PW25: live notifications arrive on the socket; the inbox, prefs and the
    // away report come from the durable API once per mount.
    const offNotes = conn.on(msg => {
      if (msg.type === 'event' && msg.eventKind === 'chat') {
        const p = msg.payload as { channel?: string; fromId?: string; fromName?: string; text?: string };
        if (p.text) {
          const text = p.text;
          setChat(cs => [...cs.slice(-49), {
            channel: p.channel ?? 'region', fromId: p.fromId ?? '',
            fromName: p.fromName ?? 'Commander', text,
          }]);
        }
        return;
      }
      if (msg.type === 'event' && msg.eventKind === 'private') {
        const p = msg.payload as {
          kind?: string; requestId?: string; requesterName?: string;
          engineerId?: string; buildingId?: string; decision?: string;
        };
        if (p.kind === 'engineer-consent-request' && p.requestId) {
          const req = {
            requestId: p.requestId, requesterName: p.requesterName ?? 'Commander',
            engineerId: p.engineerId ?? '', buildingId: p.buildingId ?? '',
          };
          setConsentQueue(q => q.some(r => r.requestId === req.requestId) ? q : [...q, req]);
        } else if (p.kind === 'engineer-consent-result' && p.engineerId && p.buildingId) {
          const key = `${p.engineerId}:${p.buildingId}`;
          const pending = pendingConsent.current.get(key);
          pendingConsent.current.delete(key);
          if (p.decision === 'accepted' && pending) {
            connRef.current?.command({ t: 'enter', entityIds: [pending.engineerId], targetId: pending.buildingId });
            flash('Capture consent granted — Engineer moving in');
          } else {
            flash(`Capture consent ${p.decision ?? 'failed'}`);
          }
        } else if (p.kind === 'engineer-consent-request-closed' && p.requestId) {
          setConsentQueue(q => q.filter(r => r.requestId !== p.requestId));
          setMyConsents(cs => cs.map(c => c.requestId === p.requestId ? { ...c, state: p.decision ?? 'closed' } : c));
        }
        // Any consent lifecycle event may change durable state — resync the list.
        connRef.current?.command({ t: 'engineerConsentList' });
        return;
      }
      if (msg.type !== 'notification') return;
      const n: MmoNotification = {
        notificationId: msg.notificationId, playerId: '', kind: msg.kind,
        payload: msg.payload ?? {}, createdAt: msg.createdAt, readAt: null,
      };
      setNotes(ns => [n, ...ns].slice(0, 30));
      flash(NOTE_TEXT[msg.kind] ?? 'New notification');
    });
    void api.mmoNotifications().then(r => {
      setPrefs(r.prefs);
      setNotes(r.notifications.slice(0, 30));
    }).catch(() => undefined);
    void api.mmoAwayReport().then(r => { if (r.entries.length) setAway(r); }).catch(() => undefined);
    const loadProt = () => void api.mmoProtection().then(setProt).catch(() => undefined);
    loadProt();
    const protTimer = window.setInterval(loadProt, 15_000);
    const loadOffers = () => void api.mmoTradeOffers().then(setOffers).catch(() => undefined);
    loadOffers();
    const offersTimer = window.setInterval(loadOffers, 15_000);
    // PW19: roster/regions/transfers/alliance refresh alongside offers.
    const loadWorld = () => {
      void api.mmoPlayers().then(setPlayers).catch(() => undefined);
      void api.mmoTransfers().then(setTransfers).catch(() => undefined);
      void api.mmoAlliance().then(setAlliance).catch(() => undefined);
      void api.mmoObjectives().then(setObjectives).catch(() => undefined);
      if (rosteredRef.current) void api.mmoLadder().then(setLadder).catch(() => undefined);
    };
    loadWorld();
    const worldTimer = window.setInterval(loadWorld, 15_000);
    void loadWorldMap();
    const mapTimer = window.setInterval(() => void loadWorldMap(), 30_000);
    const followTimer = window.setInterval(() => {
      const f = follow.current;
      if (!f) return;
      if (Date.now() > f.until) { follow.current = null; return; }
      void api.mmoTransfers().then(async live => {
        setTransfers(live);
        if (follow.current !== f || live.transfers.some(t => f.transferIds.includes(t.transferId))) return;
        follow.current = null;
        await loadWorldMap();
        const n = neighbourTile(f.edge), r = rig.current;
        if (!n?.regionId || !r) { flash('Your units have crossed the frontier'); return; }
        // Follow only while the player is still watching that frontier.
        const c = r.renderer.screenToCell(canvas.current!.width / 2, canvas.current!.height / 2);
        const { w, h } = r.game.map;
        const d = f.edge === 'west' ? c.x : f.edge === 'east' ? w - 1 - c.x : f.edge === 'north' ? c.y : h - 1 - c.y;
        if (d <= 24) travel(n.regionId, f.to);
        else flash('Your units have crossed the frontier — pan over to follow them');
      }).catch(() => undefined);
    }, 2_500);

    const resize = () => {
      const el = stage.current!, c = canvas.current!;
      c.width = Math.max(320, el.clientWidth); c.height = Math.max(240, el.clientHeight);
      rig.current?.renderer.clampCamera();
    };
    resize();
    const observer = new ResizeObserver(resize);
    if (stage.current) observer.observe(stage.current);

    // Advance the simulation by wall time; a worker timer keeps a hidden tab stepping
    // so server observations keep lining up with the local checksum.
    const advance = (now: number) => {
      const dt = Math.min(2000, now - last); last = now;
      rig.current?.session.update(dt);
    };
    let ticker: Worker | null = null;
    try {
      ticker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 50);'], { type: 'text/javascript' })));
      ticker.onmessage = () => { if (document.hidden) advance(performance.now()); };
    } catch { ticker = null; }

    const loop = (now: number) => {
      const dt = Math.min(2000, now - last); last = now;
      const r = rig.current;
      if (r) {
        const sim = r.game;
        // PW11: the journaled join lands on the sim stream; once our durable pid
        // owns a slot, adopt it for orders, fog-of-war and the HUD.
        const mine = conn.playerId ? sim.players.findIndex(pl => pl.pid === conn.playerId) : -1;
        // The first settler of an empty region lands in slot 0, the session's
        // default, so adoption keys on not yet being rostered as well.
        if (mine >= 0 && (r.session.slot !== mine || !rosteredRef.current)) {
          r.session.setSlot(mine); r.renderer.viewer = mine; slot = mine;
          rosteredRef.current = true;
          setNeedSettle(false);
          const home = [...sim.entities.values()].find(e => e.owner === mine && e.hp > 0);
          if (home) { const c = sim.cellOf(home); r.renderer.centerOn(c % sim.map.w, Math.floor(c / sim.map.w)); }
        }
        const alpha = r.session.update(dt);
        const p = pointer.current, c = canvas.current!;
        const speed = (Math.min(dt, 50) * 0.9) / r.renderer.camera.zoom;
        let dx = 0, dy = 0;
        if (keys.current.has('ArrowLeft') || p.inside && !p.down && p.x < 14) dx -= speed;
        if (keys.current.has('ArrowRight') || p.inside && !p.down && p.x > c.width - 14) dx += speed;
        if (keys.current.has('ArrowUp') || p.inside && !p.down && p.y < 14) dy -= speed;
        if (keys.current.has('ArrowDown') || p.inside && !p.down && p.y > c.height - 14) dy += speed;
        if (r.game.worldgenSpec?.world && r.renderer.overscan !== OVERSCAN) { r.renderer.overscan = OVERSCAN; r.renderer.clampCamera(); }
        if (dx || dy) { r.renderer.camera.x += dx; r.renderer.camera.y += dy; r.renderer.clampCamera(); }
        // THU-2943: the camera carries on into the neighbouring region where the
        // player has forces; elsewhere it looks over the frontier and stops.
        if (r.game.worldgenSpec?.world && !travelling.current) {
          const cc = r.renderer.screenToCell(c.width / 2, c.height / 2);
          const { w, h } = r.game.map;
          const edge: Edge | null = cc.x < -CROSS_AT ? 'west' : cc.x > w - 1 + CROSS_AT ? 'east'
            : cc.y < -CROSS_AT ? 'north' : cc.y > h - 1 + CROSS_AT ? 'south' : null;
          if (edge) {
            const n = neighbourTile(edge);
            if (n?.regionId) {
              travel(n.regionId, {
                x: edge === 'east' ? cc.x - w : edge === 'west' ? cc.x + w : cc.x,
                y: edge === 'south' ? cc.y - h : edge === 'north' ? cc.y + h : cc.y,
              });
            } else if (frontierEdge !== edge) {
              frontierEdge = edge;
              flash(worldMapRef.current?.here && !n ? 'The edge of the known world' : 'Beyond the frontier — send units across to see further');
            }
          } else frontierEdge = null;
        }
        if (mode.current === 'place' && placing.current) {
          const def = r.game.pack.structures[placing.current];
          const cell = r.renderer.screenToCell(p.x, p.y);
          const gx = cell.x - ((def.w - 1) >> 1), gy = cell.y - ((def.h - 1) >> 1);
          r.renderer.ghost = { item: placing.current, x: gx, y: gy };
          const hint = placeHint.current, me = r.game.players[r.session.slot];
          if (hint && me) {
            const why = r.game.placeBlock(me, placing.current, gx, gy);
            const text = why ? PLACE_TEXT[why] : `Place ${itemName(r.game.pack, placing.current)} — click · Esc cancels`;
            if (hint.textContent !== text) hint.textContent = text;
            hint.className = `pw-place-hint ${why ? 'bad' : 'ok'}`;
            hint.style.display = p.inside ? 'block' : 'none';
            hint.style.transform = `translate(${Math.round(p.x + 16)}px, ${Math.round(p.y + 18)}px)`;
          }
        } else {
          r.renderer.ghost = null;
          if (placeHint.current && placeHint.current.style.display !== 'none') placeHint.current.style.display = 'none';
        }
        for (const id of [...r.renderer.selected]) { const e = r.game.entities.get(id); if (!e || e.hp <= 0) r.renderer.selected.delete(id); }
        if (r.renderer.beyondDecks !== borderDecks) r.renderer.beyondDecks = borderDecks;
        r.renderer.draw(alpha);
        if (canvas.current) audio.current?.update({ toScreen: (x, y) => r.renderer.toScreen(x, y), width: canvas.current.width, height: canvas.current.height });
        drawBorderContacts(r.renderer);
        const mySlot = r.session.slot;
        const radar = [...r.game.entities.values()].some(e => e.owner === mySlot && e.kind === 'structure' && e.hp > 0 && r.game.pack.structures[e.type]?.radar) && !r.game.lowPower(mySlot);
        if (now - mmTimer > 200 && minimap.current) { mmTimer = now; r.renderer.drawMinimap(minimap.current, radar); }
        if (now - uiTimer > 250) {
          uiTimer = now;
          const g = r.game, me = g.players[r.session.slot];
          if (me) {
            const options: Record<string, string[]> = {};
            const costs: Record<string, number> = {};
            for (const t of ALL_TABS) {
              const list = g.buildOptions(me, t.id);
              options[t.id] = [...list];
              for (const item of list) costs[item] = g.costOf(item, me);
            }
            const queues: UiState['queues'] = {};
            const names: Record<string, string> = {};
            let readyToPlace: string | null = null, building = false;
            for (const t of ALL_TABS) {
              const q = me.queues[t.id];
              queues[t.id] = { items: [...q.items], paid: q.paid, ready: q.ready };
              if (q.items.length) building = true;
              if (q.ready && q.items[0] && (t.id === 'structure' || t.id === 'defense')) readyToPlace = itemName(g.pack, q.items[0]);
              for (const item of [...options[t.id], ...q.items]) names[item] ??= itemName(g.pack, item);
            }
            let structures = 0, mcvs = 0, hasRefinery = false;
            for (const e of g.entities.values()) {
              if (e.owner !== me.slot || e.hp <= 0) continue;
              if (e.kind === 'structure') {
                const sd = g.pack.structures[e.type];
                if (sd && !sd.floor && !sd.wall) structures++;
                if (sd?.refinery) hasRefinery = true;
              } else if (g.pack.units[e.type]?.deploysTo) mcvs++;
            }
            const next = nextStep({
              connected: conn.connected, recovering: me.recovering === true, structures, mcvs,
              powerGen: me.powerGen, powerUse: me.powerUse, hasRefinery, readyToPlace,
              placing: mode.current === 'place', canTrainInfantry: options.infantry.length > 0, building,
            });
            const sel = [...r.renderer.selected].map(id => g.entities.get(id)).filter((e): e is Entity => !!e);
            const first = sel[0];
            const fd = first ? (first.kind === 'unit' ? g.pack.units[first.type] : g.pack.structures[first.type]) : undefined;
            const fsdef = first?.kind === 'structure' ? g.pack.structures[first.type] : undefined;
            const packable = !!first && first.kind === 'structure' && first.owner === r.session.slot && first.bound === 0
              && !!g.pack.units[`pack_${first.type}`] && !fsdef?.wall && !fsdef?.floor && !fsdef?.onWater;
            const supers: UiState['supers'] = [];
            for (const e of g.entities.values()) {
              if (e.owner !== r.session.slot || e.hp <= 0) continue;
              const sw = g.superweaponOf(e);
              if (!sw) continue;
              const need = g.chargeFor(sw);
              supers.push({ id: e.id, name: sw.name, frac: Math.min(1, e.charge / need), ready: e.charge >= need });
            }
            setUi({
              tick: g.tick, credits: me.credits, storage: me.storage, powerGen: me.powerGen, powerUse: me.powerUse,
              options, costs, queues, names, radar, next,
              selection: first ? { name: (fd?.name ?? first.type) + (first.kind === 'unit' ? RANKS[first.rank] ?? '' : ''), hp: first.hp, max: first.maxHp, count: sel.length, own: first.owner === r.session.slot, structure: first.kind === 'structure', id: first.id, packed: !!first.packedType, packable } : null,
              status: '', connected: conn.connected, slot: r.session.slot, supers,
              recovering: me.recovering === true,
              settling: me.newcomerProtected === true,
              economy: g.mmo?.economy ? {
                doctrine: g.mmo.economy.doctrines ? g.sectDoctrine(me.slot) : null,
                claimCells: g.claimedCells(me.slot),
                groupIncome: g.mmo.economy.territory ? claimIncome(g.claimedCells(me.slot), g.mmo.economy.territory) : 0,
                allied: me.ally >= 0,
                neighbours: g.players.filter(p => p.slot !== me.slot && !p.defeated).map(p => ({
                  slot: p.slot, pid: p.pid, name: p.name, granted: !!me.crossing?.includes(p.slot),
                  allied: me.ally >= 0 && p.ally === me.ally,
                })),
              } : undefined,
            });
          }
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    // THU-2943: units just across this region's borders (server-filtered to
    // frontiers the player is standing at), drawn past the map edge.
    let borderUnits: { x: number; y: number; kind: string; relation: string; color: string; hpFrac: number }[] = [];
    // THU-2943 seam bridges: the far half of each bridge, in its live state.
    let borderDecks: { x: number; y: number; up: boolean }[] = [];
    const offBorder = conn.on(m => {
      if (m.type === 'borderView' && m.regionId === regionId) { borderUnits = m.units; borderDecks = m.decks ?? []; }
    });
    const drawBorderContacts = (view: FusionRenderer) => {
      if ((!borderUnits.length && !borderDecks.length) || !canvas.current) return;
      const ctx = canvas.current.getContext('2d');
      if (!ctx) return;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      for (const d of borderDecks) {
        const a = view.toScreen(d.x * 256, d.y * 256), b = view.toScreen((d.x + 1) * 256, (d.y + 1) * 256);
        const s = Math.max(2, Math.hypot(b.x - a.x, b.y - a.y) / Math.SQRT2);
        const p = view.toScreen((d.x + 0.5) * 256, (d.y + 0.5) * 256);
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = d.up ? '#8f8676' : 'rgba(70,40,28,0.7)';
        ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
        if (!d.up) {
          ctx.strokeStyle = '#ff5a4a'; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(p.x - s / 3, p.y - s / 3); ctx.lineTo(p.x + s / 3, p.y + s / 3);
          ctx.moveTo(p.x + s / 3, p.y - s / 3); ctx.lineTo(p.x - s / 3, p.y + s / 3); ctx.stroke();
        }
      }
      for (const u of borderUnits) {
        const p = view.toScreen(u.x * 256, u.y * 256);
        const r0 = u.kind === 'structure' ? 9 : u.kind === 'infantry' ? 4 : 6;
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = u.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, r0 * Math.max(0.6, view.camera.zoom), 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = u.relation === 'own' ? '#7dff7a' : u.relation === 'ally' ? '#6fb6ff' : '#ff5a4a';
        ctx.stroke();
      }
      ctx.restore();
    };
    const keydown = (ev: KeyboardEvent) => {
      if (typingIn(ev.target)) return;
      keys.current.add(ev.key);
      const r = rig.current; if (!r) return;
      const { game, renderer, session } = r;
      const key = ev.key.toLowerCase();
      const sel = () => [...renderer.selected].filter(id => game.entities.get(id)?.owner === session.slot && game.entities.get(id)?.kind === 'unit');
      if (key === 's') { const ids = sel(); if (ids.length) session.issue({ t: 'stop', ids }); }
      else if (key === 'g') { const ids = sel(); if (ids.length) session.issue({ t: 'guard', ids }); }
      else if (key === 'x') { const ids = sel(); if (ids.length) session.issue({ t: 'scatter', ids }); }
      else if (key === 'd') { const ids = sel(); if (ids.length && deployable(ids)) session.issue({ t: 'deploy', ids }); }
      else if (key === 'a') { if (sel().length) { mode.current = 'attackMove'; setModeView('attackMove'); } }
      else if (key === 'r') { mode.current = 'repair'; setModeView('repair'); }
      else if (key === 'v') { mode.current = 'sell'; setModeView('sell'); }
      else if (ev.key === 'Escape') { mode.current = 'normal'; setModeView('normal'); placing.current = null; superId.current = 0; renderer.selected = new Set(); }
      else if (ev.key === 'F3') { ev.preventDefault(); void toggleView(); }
    };
    const keyup = (ev: KeyboardEvent) => keys.current.delete(ev.key);
    window.addEventListener('keydown', keydown); const wakeAudio = () => audio.current?.resume(); window.addEventListener('pointerdown', wakeAudio); window.addEventListener('keydown', wakeAudio);
    window.addEventListener('keyup', keyup);

    return () => {
      cancelAnimationFrame(raf); observer.disconnect(); ticker?.terminate();
      offNotes();
      window.removeEventListener('keydown', keydown); window.removeEventListener('keyup', keyup); window.removeEventListener('pointerdown', wakeAudio); window.removeEventListener('keydown', wakeAudio);
      offBorder();
      window.clearInterval(mapTimer); window.clearInterval(followTimer);
      session?.dispose(); conn.close(); rig.current = null;
      void audio.current?.ctx.close(); audio.current = null;
      viewCtl.current?.dispose(); viewCtl.current = null;
      window.clearInterval(protTimer);
      window.clearInterval(offersTimer);
      window.clearInterval(worldTimer);
    };
  }, [regionId]);

  // THU-2451: real Web Push opt-in. Toggling 'push' on registers the service
  // worker and creates a PushSubscription; toggling off removes it. When the
  // server has no VAPID keys the channel simply records the pref — delivery
  // reports 'push-unconfigured' rather than pretending.
  const pushSupported = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  function urlB64ToUint8Array(base64: string): Uint8Array {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function subscribePush(): Promise<boolean> {
    if (!pushSupported) return false;
    const key = await api.mmoPushKey();
    if (!key.configured || !key.publicKey) { flashNotice('Push not configured on this server'); return false; }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { flashNotice('Notifications blocked by browser'); return false; }
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlB64ToUint8Array(key.publicKey) as BufferSource,
    });
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys) return false;
    await api.mmoPushSubscribe(json.endpoint, json.keys);
    return true;
  }

  async function unsubscribePush(): Promise<void> {
    if (!pushSupported) return;
    const reg = await navigator.serviceWorker.getRegistration('/sw.js');
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (!sub) return;
    await api.mmoPushUnsubscribe(sub.endpoint).catch(() => undefined);
    await sub.unsubscribe().catch(() => undefined);
  }

  function toggleNotifyPref(channel: MmoNotifyChannel) {
    if (!prefs) return;
    const enabled = !prefs[channel];
    if (channel === 'push' && enabled) {
      void subscribePush().then(ok => {
        if (!ok) return;
        setPrefs(p => p ? { ...p, push: true } : p);
        void api.mmoSetNotifyPref('push', true).then(r => setPrefs(r.prefs)).catch(() => undefined);
      });
      return;
    }
    if (channel === 'push' && !enabled) void unsubscribePush();
    setPrefs({ ...prefs, [channel]: enabled });
    void api.mmoSetNotifyPref(channel, enabled)
      .then(r => setPrefs(r.prefs)).catch(() => setPrefs(p => p ? { ...p, [channel]: !enabled } : p));
  }

  function openNotes() {
    setShowNotes(v => !v);
    const unread = notes.filter(n => n.readAt === null).map(n => n.notificationId);
    if (unread.length) {
      setNotes(ns => ns.map(n => ({ ...n, readAt: n.readAt ?? new Date().toISOString() })));
      void api.mmoMarkNotificationsRead(unread).catch(() => undefined);
    }
  }

  /**
   * PW38: an MCV refused by the engine only shows a 'denied' flash; say why
   * (same rule as Game.deploy) and keep the order unsent. Other deployables
   * (stances, transports) are never blocked here.
   */
  function deployable(ids: number[]): boolean {
    const r = rig.current; if (!r) return false;
    const mcvs = ids.map(id => r.game.entities.get(id)).filter((e): e is Entity => !!e && !!r.game.pack.units[e.type]?.deploysTo);
    if (!mcvs.length || mcvs.length < ids.length) return true;
    const blocked = mcvs.map(e => r.game.deployBlock(e));
    if (blocked.some(b => b === null)) return true;
    flashNotice(`Can't set up here: ${PLACE_TEXT[blocked[0]!].replace(/^./, c => c.toLowerCase())}. Move the MCV to open, level ground.`);
    return false;
  }

  /** PW38: queue an item, or arm placement once a structure is ready (as the skirmish sidebar does). */
  function clickItem(item: string, queue: QueueKind) {
    const r = rig.current; if (!r) return;
    const q = r.game.players[r.session.slot]?.queues[queue];
    if ((queue === 'structure' || queue === 'defense') && q?.ready && q.items[0] === item) { placing.current = item; setMode('place'); return; }
    if ((queue === 'structure' || queue === 'defense') && q?.items.length && q.items[0] !== item) {
      flashNotice(`Finish or cancel ${itemName(r.game.pack, q.items[0]!)} first — right-click it to cancel.`); return;
    }
    r.session.issue({ t: 'build', item });
  }
  function cancelItem(ev: React.MouseEvent, item: string) {
    ev.preventDefault();
    const r = rig.current; if (!r) return;
    if (placing.current === item) setMode('normal');
    r.session.issue({ t: 'cancel', item });
  }
  /** Radar: click, or press and drag, to move the view. */
  function onMinimap(ev: React.PointerEvent) {
    const r = rig.current; if (!r || !ui?.radar || !minimap.current) return;
    if (ev.type === 'pointermove' && !ev.buttons) return;
    if (ev.type === 'pointerdown') minimap.current.setPointerCapture?.(ev.pointerId);
    const rect = minimap.current.getBoundingClientRect();
    r.renderer.minimapJump(Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)), Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)));
  }

  function setMode(m: Mode) {
    mode.current = m; setModeView(m);
    if (m !== 'place') placing.current = null;
    if (m !== 'super') { superId.current = 0; superFrom.current = null; }
  }

  // PW12: the player's choice ends recovery early — ordinary vulnerability
  // returns at the next journal boundary. compoundId is advisory: the region
  // resolves the active recovery episode itself.
  // Settling protection stops your own weapons too; the player can end it
  // early to fight. Journaled world action; the flag drops at the next boundary.
  function endSettling() {
    if (!window.confirm('End your settling protection now? Other commanders will be able to attack you, and it cannot be turned back on.')) return;
    connRef.current?.command({ t: 'endSetupProtection' });
    setNotice('Ending your settling protection — your forces can fight in a moment.');
    window.setTimeout(() => setNotice(''), 5000);
  }

  function endRecovery() {
    const r = rig.current; if (!r) return;
    const own = [...r.game.entities.values()].find(e => e.owner === r.session.slot && e.hp > 0);
    const compoundId = own ? mmoEntityId(regionId, own.id) : mmoEntityId(regionId, 0);
    connRef.current?.command({ t: 'endRecovery', compoundId });
    setNotice('Ending recovery…');
    window.setTimeout(() => setNotice(''), 4000);
  }

  // PW27: arm/clear an earned-shield selection on a live compound. The action is
  // journaled; the armed record activates when the offline eval sees the owner
  // leave — nothing is applied optimistically here.
  function armShield(compoundId: string, seconds: number) {
    connRef.current?.command({ t: 'selectShield', compoundId, seconds });
    setNotice(`Shield selection sent (${fmtDur(seconds)}).`);
    window.setTimeout(() => setNotice(''), 4000);
    window.setTimeout(() => void api.mmoProtection().then(setProt).catch(() => undefined), 1500);
  }
  function disarmShield(compoundId: string) {
    connRef.current?.command({ t: 'clearShield', compoundId });
    setNotice('Shield selection cleared.');
    window.setTimeout(() => setNotice(''), 4000);
    window.setTimeout(() => void api.mmoProtection().then(setProt).catch(() => undefined), 1500);
  }

  // PW13: answer, cancel or accept barter offers. Settlement is journaled and
  // atomic — the UI only sends the intent and refreshes the offer list.
  function barterAction(kind: 'barterAccept' | 'barterDecline' | 'barterCancel', offerId: string) {
    connRef.current?.command({ t: kind, offerId });
    setNotice(kind === 'barterAccept' ? 'Acceptance sent…' : 'Offer update sent.');
    window.setTimeout(() => setNotice(''), 4000);
    window.setTimeout(() => void api.mmoTradeOffers().then(setOffers).catch(() => undefined), 1500);
  }
  const barterItemText = (i: BarterItem) =>
    `${i.kind}${i.ref ? ` ${i.ref.slice(0, 8)}` : ''} ×${i.amount}`;

  // PW19: author a barter offer. Both sides are explicit items; entity refs
  // come from the current single selection. The offer is journaled — nothing
  // is shown as traded until the recipient accepts and the commit lands.
  function sendBarterOffer() {
    const r = rig.current;
    if (!r || !players?.self || !barterTo) { setNotice('Pick a player first'); return; }
    const sel = ui?.selection;
    const selRef = sel && sel.own && sel.count === 1 ? mmoEntityId(regionId, sel.id) : null;
    const needSel = barterGive === 'unit' || barterGive === 'packedBuilding';
    if (needSel && !selRef) { setNotice('Select the unit or packed building to give first'); return; }
    const item = (kind: string, amt: string, ref?: string): BarterItem =>
      kind === 'unit' || kind === 'packedBuilding'
        ? { kind: kind as BarterItem['kind'], ref: ref as BarterItem['ref'], amount: 1 }
        : { kind: kind as BarterItem['kind'], amount: Math.max(1, Math.floor(Number(amt) || 1)) };
    const give: BarterItem[] = [item(barterGive, barterGiveAmt, selRef ?? undefined)];
    const want: BarterItem[] = [item(barterWant, barterWantAmt)];
    connRef.current?.command({
      t: 'barterOffer',
      offer: {
        offerId: crypto.randomUUID(), regionId,
        fromId: players.self, toId: barterTo,
        give, want, createdAtMs: Date.now(), expiresAtMs: Date.now() + 24 * 3600_000,
      },
    });
    setNotice('Offer sent — waiting for the other side.');
    window.setTimeout(() => setNotice(''), 4000);
    window.setTimeout(() => void api.mmoTradeOffers().then(setOffers).catch(() => undefined), 1500);
  }

  // PW19: cross-region transfer of the selected unit — it walks to the map
  // edge, then the durable protocol carries it. Cancel is only possible while
  // the transfer is still PREPARED.
  function cancelTransfer(entityId: string) {
    connRef.current?.command({ t: 'regionTransferCancel', entityId });
    setNotice('Cancelling transfer…');
    window.setTimeout(() => setNotice(''), 4000);
    window.setTimeout(() => void api.mmoTransfers().then(setTransfers).catch(() => undefined), 1500);
  }

  // PW19: chat is a journaled world action; the message appears for everyone
  // only when the fan-out envelope comes back on the event stream.
  function sendChat() {
    const text = chatText.trim();
    if (!text) return;
    connRef.current?.command({ t: 'chat', channel: chatChannel, text });
    setChatText('');
  }

  // PW19: objective claims are journaled; the reward lands as earned shield
  // seconds only after the server accepts.
  function claimObjective(objectiveId: string) {
    connRef.current?.command({ t: 'objectiveClaim', objectiveId });
    setNotice('Claim sent…');
    window.setTimeout(() => setNotice(''), 4000);
    window.setTimeout(() => void api.mmoObjectives().then(setObjectives).catch(() => undefined), 1500);
  }

  // PW19: alliance intents — create/invite/join/leave are journaled world
  // actions; permission grants remain leader/officer-only server-side.
  function allianceCommand(action: Parameters<NonNullable<typeof connRef.current>['command']>[0]) {
    connRef.current?.command(action);
    setNotice('Alliance update sent.');
    window.setTimeout(() => setNotice(''), 4000);
    window.setTimeout(() => void api.mmoAlliance().then(setAlliance).catch(() => undefined), 1500);
  }

  // PW14: pack the selected structure into its dedicated carrier, or redeploy a
  // carrier centered on its own cell. Both are journaled world actions; the
  // durable entity id is identical in every form, so barter refs stay stable.
  function packBuilding() {
    const r = rig.current; if (!r || !ui?.selection) return;
    connRef.current?.command({ t: 'pack', entityId: mmoEntityId(regionId, ui.selection.id) });
    setNotice('Packing…');
    window.setTimeout(() => setNotice(''), 4000);
  }
  function unpackBuilding() {
    const r = rig.current; if (!r || !ui?.selection) return;
    const e = r.game.entities.get(ui.selection.id);
    if (!e?.packedType) return;
    const sdef = r.game.pack.structures[e.packedType];
    if (!sdef) return;
    const c = r.game.cellOf(e);
    const cx = c % r.game.map.w, cy = Math.floor(c / r.game.map.w);
    connRef.current?.command({
      t: 'unpack', entityId: mmoEntityId(regionId, e.id),
      x: Math.max(0, cx - (sdef.w >> 1)), y: Math.max(0, cy - (sdef.h >> 1)),
    });
    setNotice('Redeploying…');
    window.setTimeout(() => setNotice(''), 4000);
  }

  // PW11: send the journaled settle intent; the server picks the spawn cell and
  // grants the starter army + one-hour setup protection. x/y are a preference —
  // 0,0 asks the authority for its own valid frontier cell.
  function chooseFaction(factionId: string) {
    connRef.current?.command({ t: 'settle', regionId, faction: factionId, x: 0, y: 0 });
    setNotice('Settling into the persistent world…');
    window.setTimeout(() => setNotice(''), 4000);
  }

  // PW28: universal-world settle — the loadout picks whose buildings and forces
  // the commander fields; the region validates every slot key at apply time.
  function chooseLoadout() {
    connRef.current?.command({ t: 'settle', regionId, faction: 'commander', x: 0, y: 0, loadout: loadout as Loadout });
    setNotice('Settling into the persistent world…');
    window.setTimeout(() => setNotice(''), 4000);
  }

  const local = (ev: React.MouseEvent) => { const r = canvas.current!.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };

  function onMouseDown(ev: React.MouseEvent) {
    if (ev.button !== 0) return;
    const p = local(ev);
    Object.assign(pointer.current, { down: true, sx: p.x, sy: p.y, dragging: false });
  }
  function onMouseMove(ev: React.MouseEvent) {
    const p = local(ev);
    const pt = pointer.current;
    Object.assign(pt, { x: p.x, y: p.y, inside: true });
    const r = rig.current; if (!r) return;
    if (pt.down && mode.current === 'normal' && Math.hypot(p.x - pt.sx, p.y - pt.sy) > 6) pt.dragging = true;
    r.renderer.dragBox = pt.dragging ? { x1: pt.sx, y1: pt.sy, x2: p.x, y2: p.y } : null;
    r.renderer.hover = r.renderer.pick(p.x, p.y)?.id ?? 0;
    if (!pt.dragging && canvas.current) {
      const want = intentAt(p.x, p.y, ev.ctrlKey || ev.metaKey);
      if (canvas.current.style.cursor !== want) canvas.current.style.cursor = want;
    }
  }
  function onMouseUp(ev: React.MouseEvent) {
    if (ev.button !== 0) return;
    const r = rig.current; if (!r) return;
    const pt = pointer.current;
    const p = local(ev);
    pt.down = false;
    if (pt.dragging) {
      pt.dragging = false; r.renderer.dragBox = null;
      boxSelect(pt.sx, pt.sy, p.x, p.y, ev.shiftKey);
      return;
    }
    click(p.x, p.y, { shift: ev.shiftKey, ctrl: ev.ctrlKey || ev.metaKey, alt: ev.altKey });
  }
  function onWheel(ev: React.WheelEvent) {
    const p = local(ev);
    zoomAt(p.x, p.y, ev.deltaY > 0 ? 0.9 : 1.1);
  }
  /** Zoom by `factor` about a screen point (wheel and pinch). */
  function zoomAt(x: number, y: number, factor: number) {
    const r = rig.current; if (!r) return;
    const cam = r.renderer.camera;
    const before = { x: x / cam.zoom + cam.x, y: y / cam.zoom + cam.y };
    // PW28 camera: wide enough to read a base layout (~28 cells on 1080p) but
    // never the whole 192-cell world; tight enough to inspect single units.
    cam.zoom = Math.max(0.2, Math.min(maxZoomOf(r.renderer), cam.zoom * factor));
    cam.x = before.x - x / cam.zoom; cam.y = before.y - y / cam.zoom;
    r.renderer.clampCamera();
  }
  /** Select own units inside a screen rectangle (mouse drag and long-press drag). */
  function boxSelect(ax: number, ay: number, bx: number, by: number, add: boolean) {
    const r = rig.current; if (!r) return;
    const x1 = Math.min(ax, bx), x2 = Math.max(ax, bx), y1 = Math.min(ay, by), y2 = Math.max(ay, by);
    const picked: number[] = [];
    for (const e of r.game.entities.values()) {
      if (e.owner !== r.session.slot || e.kind !== 'unit' || e.hp <= 0) continue;
      const s = r.renderer.toScreen(e.x, e.y);
      if (s.x >= x1 && s.x <= x2 && s.y >= y1 && s.y <= y2) picked.push(e.id);
    }
    r.renderer.selected = new Set(add ? [...r.renderer.selected, ...picked] : picked);
    audio.current?.reply(picked.map(id => r.game.entities.get(id)).filter((e): e is Entity => !!e), 'select');
  }
  /** Select every own unit of the type under the point. */
  function selectSameType(x: number, y: number) {
    const r = rig.current; if (!r || mode.current !== 'normal') return;
    const t = r.renderer.pick(x, y);
    if (t?.kind === 'unit' && t.owner === r.session.slot) {
      const same = [...r.game.entities.values()].filter(e => e.owner === r.session.slot && e.kind === 'unit' && e.type === t.type && e.hp > 0);
      r.renderer.selected = new Set(same.map(e => e.id));
      audio.current?.reply([t], 'select');
    }
  }
  function cancelOrDeselect() {
    const r = rig.current; if (!r) return;
    if (mode.current !== 'normal') setMode('normal');
    else r.renderer.selected = new Set();
  }
  function onContextMenu(ev: React.MouseEvent) {
    ev.preventDefault();
    cancelOrDeselect();
  }

  const flashNotice = (text: string) => { setNotice(text); window.setTimeout(() => setNotice(''), 4000); };

  /** Say why an attack order will not land, instead of units silently holding fire. */
  function explainAttack(target: Entity) {
    const r = rig.current; if (!r) return;
    const me = r.game.players[r.session.slot];
    if (target.kind === 'structure' && r.game.pack.structures[target.type]?.site) {
      flashNotice('Capture sites cannot be destroyed. Click the site (without Ctrl) to send your units to capture it.');
    } else if (me?.newcomerProtected) {
      flashNotice('You are still settling, so your forces cannot fire. Use "End protection and fight" to attack now.');
    } else if (target.owner >= 0 && r.game.players[target.owner]?.newcomerProtected) {
      flashNotice(`${r.game.players[target.owner]?.name ?? 'That commander'} is still settling (blue ring) and cannot be attacked yet.`);
    }
  }

  /** Order cursors: red target to attack, gold to harvest, green to move. */
  const svgCursor = (svg: string, fallback: string) =>
    `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='32' height='32'>${svg}</svg>`)}") 16 16, ${fallback}`;
  const CURSORS = {
    attack: svgCursor(`<circle cx='16' cy='16' r='9' fill='none' stroke='#000' stroke-width='4'/><circle cx='16' cy='16' r='9' fill='none' stroke='#ff4030' stroke-width='2'/><path d='M16 2v8M16 22v8M2 16h8M22 16h8' stroke='#000' stroke-width='4'/><path d='M16 2v8M16 22v8M2 16h8M22 16h8' stroke='#ff4030' stroke-width='2'/>`, 'crosshair'),
    harvest: svgCursor(`<path d='M16 5l9 11-9 11-9-11z' fill='#f2c14e' stroke='#000' stroke-width='2'/>`, 'cell'),
    capture: svgCursor(`<path d='M10 27V5' stroke='#000' stroke-width='4'/><path d='M10 27V5' stroke='#ffd24a' stroke-width='2'/><path d='M11 6h13l-4 4 4 4H11z' fill='#ffd24a' stroke='#000' stroke-width='1.5'/>`, 'pointer'),
    move: svgCursor(`<path d='M16 4l5 8h-3v8h-4v-8h-3z' transform='rotate(180 16 16)' fill='#7dff7a' stroke='#000' stroke-width='1.5'/><ellipse cx='16' cy='25' rx='8' ry='3' fill='none' stroke='#7dff7a' stroke-width='2'/>`, 'default'),
  };

  /** What a left click here would do with the current selection: drives the cursor. */
  function intentAt(x: number, y: number, ctrl: boolean): string {
    const r = rig.current; if (!r) return 'default';
    const { game, renderer, session } = r;
    if (mode.current !== 'normal') return 'crosshair';
    const units = [...renderer.selected].map(id => game.entities.get(id)).filter((e): e is Entity => !!e && e.owner === session.slot && e.kind === 'unit' && e.hp > 0);
    const target = renderer.pick(x, y);
    if (!units.length) return target ? 'pointer' : 'default';
    if (target && target.kind === 'structure' && game.pack.structures[target.type]?.site && target.owner !== session.slot) return CURSORS.capture;
    if (ctrl) return CURSORS.attack;
    if (target && target.owner !== session.slot && game.isEnemy(session.slot, target.owner)) return CURSORS.attack;
    const cell = renderer.screenToCell(x, y);
    const inMap = cell.x >= 0 && cell.y >= 0 && cell.x < game.map.w && cell.y < game.map.h;
    if (inMap && game.map.res[cell.y * game.map.w + cell.x] > 0 && units.some(u => game.pack.units[u.type].harvester)) return CURSORS.harvest;
    if (target && target.owner === session.slot) return 'pointer';
    return CURSORS.move;
  }

  function click(x: number, y: number, mods: { shift: boolean; ctrl: boolean; alt: boolean }) {
    const r = rig.current; if (!r) return;
    const { game, renderer, session } = r;
    const pack = game.pack;
    const cell = renderer.screenToCell(x, y);
    const target = renderer.pick(x, y);
    const me = game.players[session.slot];
    const mark = (color: string) => renderer.markers.push({ cx: cell.x, cy: cell.y, color, until: performance.now() + 450 });
    if (!me) return;
    if (mode.current === 'place' && placing.current) {
      const item = placing.current, def = pack.structures[item];
      const px = cell.x - ((def.w - 1) >> 1), py = cell.y - ((def.h - 1) >> 1);
      const why = game.placeBlock(me, item, px, py);
      if (!why) { session.issue({ t: 'place', item, x: px, y: py }); setMode('normal'); }
      else flashNotice(PLACE_TEXT[why]);
      return;
    }
    if (mode.current === 'super' && superId.current) {
      const s = game.entities.get(superId.current);
      const sw = s ? game.superweaponOf(s) : undefined;
      const cx = Math.max(0, cell.x), cy = Math.max(0, cell.y);
      if (sw?.kind === 'chrono' && !superFrom.current) { superFrom.current = { x: cx, y: cy }; mark('#8fd4ff'); return; }
      if (sw?.kind === 'chrono' && superFrom.current) session.issue({ t: 'super', id: superId.current, x: superFrom.current.x, y: superFrom.current.y, x2: cx, y2: cy });
      else session.issue({ t: 'super', id: superId.current, x: cx, y: cy });
      mark('#ff5a4a'); superId.current = 0; superFrom.current = null; setMode('normal');
      return;
    }
    if (mode.current === 'repair') {
      if (target && target.owner === session.slot && target.kind === 'structure') session.issue({ t: 'repair', id: target.id });
      return;
    }
    if (mode.current === 'sell') {
      // PW19: sell-for-credit is a journaled world action — the server
      // validates bound assets and credits the refund; nothing is optimistic.
      if (target && target.owner === session.slot && target.kind === 'structure' && target.hp > 0) {
        connRef.current?.command({ t: 'sell', entityId: mmoEntityId(regionId, target.id) });
        mark('#ffd24a');
      }
      return;
    }
    const units = [...renderer.selected].map(id => game.entities.get(id)).filter((e): e is Entity => !!e && e.owner === session.slot && e.kind === 'unit');
    if (mode.current === 'attackMove' && units.length) {
      session.issue({ t: 'attackMove', ids: units.map(u => u.id), x: cell.x, y: cell.y }); mark('#ff5a4a'); setMode('normal'); return;
    }
    const onField = cell.x >= 0 && cell.y >= 0 && cell.x < game.map.w && cell.y < game.map.h && game.map.res[cell.y * game.map.w + cell.x] > 0;
    if (mods.ctrl && onField) {
      const diggers = units.filter(u => pack.units[u.type].harvester);
      if (diggers.length) { session.issue({ t: 'harvest', ids: diggers.map(u => u.id), x: cell.x, y: cell.y, lock: true }); mark('#f2c14e'); return; }
    }
    if (mods.ctrl && units.length) {
      if (target && !(target.kind === 'unit' && renderer.selected.has(target.id))) {
        session.issue({ t: 'attack', ids: units.map(u => u.id), target: target.id, force: true });
        explainAttack(target);
      }
      else session.issue({ t: 'fireAt', ids: units.map(u => u.id), x: Math.max(0, cell.x), y: Math.max(0, cell.y) });
      mark('#ff5a4a'); return;
    }
    if (mods.alt && units.length) {
      session.issue({ t: 'move', ids: units.map(u => u.id), x: Math.max(0, cell.x), y: Math.max(0, cell.y) });
      mark('#7dff7a'); return;
    }
    // F3D: an Engineer sent onto a damaged bridge (deck or hut) repairs it — a journaled order.
    if (units.length && cell.x >= 0 && cell.y >= 0 && cell.x < game.map.w && cell.y < game.map.h) {
      const at = cell.y * game.map.w + cell.x;
      const bridge = game.map.bridges?.find(b => b.huts.includes(at) || b.spans.some(sp => sp.cells.includes(at)));
      const engineer = units.find(u => pack.units[u.type].engineer);
      const state = bridge && game.bridges[bridge.id];
      if (bridge && engineer && state && state.spans.some(hp => hp < BRIDGE_V1.spanHp)) {
        session.issue({ t: 'repairBridge', ids: [engineer.id], bridge: bridge.id });
        const q = bridgeQuote(state);
        flashNotice(q ? `Engineer to the bridge hut: repair costs ${q.cost}` : 'Engineer to the bridge hut');
        mark('#e8c040'); return;
      }
    }
    if (target && target.kind === 'structure' && units.length) {
      const sdef = pack.structures[target.type];
      const enemy = game.isEnemy(session.slot, target.owner);
      const enter = units.filter(u => {
        const d = pack.units[u.type];
        if (d.engineer) return enemy || target.owner === session.slot && target.hp < target.maxHp;
        if (d.spy) return enemy;
        if (d.harvester && sdef.refinery && target.owner === session.slot) return true;
        return target.owner === session.slot && (sdef.repairPad && d.kind !== 'infantry' && d.kind !== 'aircraft' || sdef.airfield && d.kind === 'aircraft');
      });
      // PW34: an allied building needs the owner's private consent first —
      // request it for each selected Engineer instead of issuing an enter
      // order the sim would reject. The accepted grant auto-issues the order.
      const consentEngineers = units.filter(u => {
        const d = pack.units[u.type];
        return !!d.engineer && !enemy && target.owner !== session.slot
          && me.ally >= 0 && game.players[target.owner]?.ally === me.ally;
      });
      if (consentEngineers.length) {
        const buildingId = mmoEntityId(regionId, target.id);
        for (const u of consentEngineers) {
          const engineerId = mmoEntityId(regionId, u.id);
          pendingConsent.current.set(`${engineerId}:${buildingId}`, { engineerId, buildingId });
          connRef.current?.command({ t: 'engineerRequest', engineerId, buildingId });
        }
        flashNotice(`Capture consent requested from ${game.players[target.owner]?.name ?? 'the owner'}`);
      }
      if (enter.length) {
        session.issue({ t: 'enter', ids: enter.map(u => u.id), target: target.id });
        const rest = units.filter(u => !enter.includes(u));
        if (rest.length && enemy) session.issue({ t: 'attack', ids: rest.map(u => u.id), target: target.id });
        mark(enemy ? '#ffd24a' : '#7dff7a'); return;
      }
      if (consentEngineers.length) return; // consent requested — hold position
    }
    if (target && target.kind === 'unit' && target.owner === session.slot && !renderer.selected.has(target.id) && pack.units[target.type].transport) {
      const boarders = units.filter(u => game.canBoard(u, target));
      if (boarders.length) { session.issue({ t: 'enter', ids: boarders.map(u => u.id), target: target.id }); mark('#7dff7a'); return; }
    }
    if (target && target.owner === session.slot) {
      if (target.kind === 'unit' && renderer.selected.has(target.id) && renderer.selected.size === 1 && pack.units[target.type].deploysTo) {
        if (deployable([target.id])) session.issue({ t: 'deploy', ids: [target.id] }); return;
      }
      if (mods.shift && target.kind === 'unit') { if (renderer.selected.has(target.id)) renderer.selected.delete(target.id); else renderer.selected.add(target.id); }
      else renderer.selected = new Set([target.id]);
      if (target.kind === 'unit') audio.current?.reply([target], 'select');
      return;
    }
    if (!units.length) { renderer.selected = target ? new Set([target.id]) : new Set(); return; }
    // Capture sites cannot be destroyed: they change hands when your units
    // hold the ground beside them. Send the selection there instead of an
    // attack order the units would drop.
    if (target && target.kind === 'structure' && pack.structures[target.type]?.site && units.length && target.owner !== session.slot) {
      const sx = target.cx + (target.w >> 1), sy = target.cy + (target.h >> 1);
      session.issue({ t: 'move', ids: units.map(u => u.id), x: sx, y: sy }); mark('#ffd24a');
      flashNotice(`${pack.structures[target.type].name}: sites cannot be destroyed. Keep units beside it to capture it — more units capture faster.`);
      return;
    }
    if (target && game.isEnemy(session.slot, target.owner)) {
      session.issue({ t: 'attack', ids: units.map(u => u.id), target: target.id }); mark('#ff5a4a');
      explainAttack(target);
      return;
    }
    const i = cell.y * game.map.w + cell.x;
    const harvesters = units.filter(u => pack.units[u.type].harvester);
    if (cell.x >= 0 && cell.y >= 0 && cell.x < game.map.w && cell.y < game.map.h && game.map.res[i] > 0 && harvesters.length) {
      session.issue({ t: 'harvest', ids: harvesters.map(u => u.id), x: cell.x, y: cell.y });
      const others = units.filter(u => !pack.units[u.type].harvester);
      if (others.length) session.issue({ t: 'move', ids: others.map(u => u.id), x: cell.x, y: cell.y });
      mark('#f2c14e'); return;
    }
    // THU-2943 seamless world: an order onto the map's edge carries the units
    // on across it. The server resolves what lies beyond from the world layout;
    // players never pick (or see) a region.
    const { w: mw, h: mh } = game.map;
    const edge: Edge | null = cell.x <= 0 ? 'west' : cell.x >= mw - 1 ? 'east' : cell.y <= 0 ? 'north' : cell.y >= mh - 1 ? 'south' : null;
    if (edge && units.length) {
      const along = edge === 'west' || edge === 'east' ? Math.max(0, Math.min(mh - 1, cell.y)) : Math.max(0, Math.min(mw - 1, cell.x));
      // Carry on a few cells past the seam on the far side.
      const onward = edge === 'east' ? { toX: 4, toY: along } : edge === 'west' ? { toX: mw - 5, toY: along }
        : edge === 'south' ? { toX: along, toY: 4 } : { toX: along, toY: mh - 5 };
      lastSeam.current = { edge, to: { x: onward.toX, y: onward.toY } };
      connRef.current?.command({ t: 'seamMove', entityIds: units.map(u => mmoEntityId(regionId, u.id)), edge, along, ...onward });
      flashNotice('Moving on across the frontier…');
      mark('#7dff7a'); return;
    }
    session.issue({ t: 'move', ids: units.map(u => u.id), x: Math.max(0, cell.x), y: Math.max(0, cell.y) });
    mark('#7dff7a');
  }

  // Touch: one finger pans, tap selects/orders, pinch zooms, long-press drags a
  // selection box (or, held still, selects that unit type), double tap selects
  // the type, two-finger tap deselects. Attached once; handlers read through a ref.
  const gestures = useRef({ click, zoomAt, boxSelect, selectSameType, cancelOrDeselect });
  gestures.current = { click, zoomAt, boxSelect, selectSameType, cancelOrDeselect };
  useEffect(() => {
    const el = canvas.current;
    if (!el || !isTouchDevice()) return;
    const box = { x: 0, y: 0, on: false };
    const plain = { shift: false, ctrl: false, alt: false };
    return attachTouchGestures(el, {
      tap: (x, y) => gestures.current.click(x, y, plain),
      doubleTap: (x, y) => gestures.current.selectSameType(x, y),
      pan: (dx, dy) => {
        const r = rig.current; if (!r) return;
        r.renderer.camera.x -= dx / r.renderer.camera.zoom; r.renderer.camera.y -= dy / r.renderer.camera.zoom;
        r.renderer.clampCamera();
      },
      pinch: (f, x, y) => gestures.current.zoomAt(x, y, f),
      boxStart: (x, y) => {
        Object.assign(box, { x, y, on: mode.current === 'normal' });
        if (box.on && rig.current) rig.current.renderer.dragBox = { x1: x, y1: y, x2: x, y2: y };
      },
      boxMove: (x, y) => { if (box.on && rig.current) rig.current.renderer.dragBox = { x1: box.x, y1: box.y, x2: x, y2: y }; },
      boxEnd: (x, y) => {
        if (rig.current) rig.current.renderer.dragBox = null;
        if (!box.on) { gestures.current.click(x, y, plain); return; }
        box.on = false;
        if (Math.hypot(x - box.x, y - box.y) < 12) gestures.current.selectSameType(x, y);
        else gestures.current.boxSelect(box.x, box.y, x, y, false);
      },
      boxCancel: () => { box.on = false; if (rig.current) rig.current.renderer.dragBox = null; },
      twoFingerTap: () => gestures.current.cancelOrDeselect(),
    });
  }, []);

  return <div className="fusion-battle pw-hud">
    <div ref={stage} className="battle-stage">
      <canvas ref={canvas} className="battle-canvas" onMouseDown={onMouseDown} onMouseMove={onMouseMove} onMouseUp={onMouseUp}
        onDoubleClick={ev => {
          const p = local(ev), r = rig.current; if (!r || mode.current !== 'normal') return;
          const t = r.renderer.pick(p.x, p.y);
          if (t?.kind === 'unit' && t.owner === r.session.slot) {
            const same = [...r.game.entities.values()].filter(e => e.owner === r.session.slot && e.kind === 'unit' && e.type === t.type && e.hp > 0);
            r.renderer.selected = new Set(same.map(e => e.id));
          }
        }}
        onContextMenu={onContextMenu} onWheel={onWheel} />
      <div className={`pw-minimap${ui?.radar ? ' live' : ''}`}>
        <canvas ref={minimap} className="minimap" width={180} height={180} onPointerDown={onMinimap} onPointerMove={onMinimap}
          title={ui?.radar ? 'Radar — click or drag to move the view' : undefined} />
        {!ui?.radar && <span className="pw-minimap-off">Radar offline<small>Build a radar and keep it powered</small></span>}
      </div>
      <div ref={placeHint} className="pw-place-hint" style={{ display: 'none' }} aria-live="polite" />
      {notice && <div className="notice">{notice}</div>}
      {!ui && <div className="notice">Entering the persistent world…</div>}
      {away && <div className="settle-overlay">
        <div className="settle-card away-card">
          <h2>Away report</h2>
          <p className="away-since">While you were offline since {new Date(away.since ?? '').toLocaleString()}:</p>
          <div className="away-list">
            {away.entries.map((e, i) => (
              <div key={i} className="away-entry">
                <time>{new Date(e.at).toLocaleString()}</time>
                <span>{e.summary}</span>
              </div>
            ))}
          </div>
          <button className="settle-faction" onClick={() => setAway(null)}>Dismiss</button>
        </div>
      </div>}
      {needSettle && ui && (
        <div className="settle-overlay">
          <div className="settle-card">
            {!rig.current?.game ? (
              // The connection status can light up `ui` before the snapshot
              // restores the sim — never show a faction/loadout picker until
              // the authoritative pack is known, or legacy GDI/Nod buttons
              // flash over the map on slow connections.
              <p>Entering the persistent world…</p>
            ) : rig.current.game.pack.id === WORLD_PACK_ID ? (
              catalogue ? (
                <>
                  <h2>Choose your loadout</h2>
                  <p>Pick whose buildings and forces you fight with — every pack in the game is on offer.</p>
                  <div className="settle-factions loadout-slots">
                    {catalogue.slots.map(slot => {
                      const opts = catalogue.choices[slot.id] ?? [];
                      const sel = loadout[slot.id];
                      const chosen = opts.find(c => c.key === sel);
                      return (
                        <label key={slot.id} className="loadout-slot">
                          <span className="loadout-slot-name">{slot.label}</span>
                          <select value={sel ?? ''} onChange={e => setLoadout(l => ({ ...l, [slot.id]: e.target.value || undefined }))}>
                            {!sel && slot.id === 'structures' && <option value="" disabled>— choose buildings —</option>}
                            {slot.id !== 'structures' && <option value="">— none —</option>}
                            {opts.map(c => (
                              <option key={c.key} value={c.key}>{c.packName} · {c.label} ({c.count})</option>
                            ))}
                          </select>
                          {chosen && <small className="loadout-blurb">{chosen.blurb}</small>}
                        </label>
                      );
                    })}
                  </div>
                  <button className="settle-faction" disabled={
                    !loadout.structures || !MASHUP_SLOT_IDS.some(s => s !== 'structures' && loadout[s])
                  } onClick={chooseLoadout}>Settle</button>
                </>
              ) : <p>Loading the arsenal…</p>
            ) : (
              <>
                <h2>Found your settlement</h2>
                <p>Choose your faction. You will receive a starter army and one hour of setup protection.</p>
                <div className="settle-factions">
                  {(rig.current?.game.pack.factions ?? PACKS['td'].factions).map(f => (
                    <button key={f.id} className="settle-faction" style={{ borderColor: f.color }}
                      onClick={() => chooseFaction(f.id)}>
                      <strong>{f.name}</strong><span>{f.blurb}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
    <aside className="sidebar">
      <div className="res-bar">
        {ui && <>
          <span className="res credits" title="Credits"><i>⬡</i>{ui.credits.toLocaleString()}<small>credits</small></span>
          <span className={`res power${ui.powerUse > ui.powerGen ? ' low' : ''}`} title="Power: generated / used"><i>⚡</i>{ui.powerGen}/{ui.powerUse}<small>power</small></span>
          <span className="res store" title={`Storage · tick ${ui.tick}`}><i>▣</i>{ui.storage.toLocaleString()}<small>storage</small></span>
        </>}
        <span className={`conn ${ui?.connected ? 'ok' : 'bad'}`}>{ui?.connected ? 'LIVE' : 'OFFLINE'}</span>
        {ui?.recovering && <span className="res recovering">RECOVERY</span>}
        <button className="notify-bell" onClick={openNotes} data-label="Alerts" title="Notifications">
          {'\u{1F514}'}{notes.some(n => n.readAt === null) ? ' •' : ''}
        </button>
        <button className="notify-bell" onClick={() => setShowShield(v => !v)} data-label="Shield" title="Compound shield">
          {'\u{1F6E1}'}
        </button>
        <button className="notify-bell" onClick={() => setShowTrade(v => !v)} data-label="Trade" title="Trade offers">
          {'\u{1F91D}'}{offers && offers.incoming.length ? ' •' : ''}
        </button>
        <button className="notify-bell" onClick={() => setShowPlayers(v => !v)} data-label="Players" title="Players & barter">
          {'\u{1F465}'}
        </button>
        {ui?.economy && <button className="notify-bell" onClick={() => setShowLand(v => !v)} data-label="Land" title="Sect doctrine and territory">
          {'\u{1F3F0}'}{ui.economy.claimCells ? ' •' : ''}
        </button>}
        {walletOn && <button className={`notify-bell${showWallet ? ' on' : ''}`} onClick={() => setShowWallet(v => !v)} data-label="Wallet" title="Wallet: move credits to and from your own Stellar wallet">
          {'\u{1F45B}'}
        </button>}
        <button className="notify-bell" onClick={() => setShowAlliance(v => !v)} data-label="Alliance" title="Alliance">
          {'\u2691'}{alliance?.invites.length ? ' •' : ''}
        </button>
        <button className={`notify-bell${view3d ? ' on' : ''}`} disabled={!gl} onClick={() => void toggleView()} aria-pressed={view3d} data-label="View"
          title={gl ? 'Switch between the 2D and 3D world view (F3). In 3D: [ and ] rotate, backslash resets north.' : '3D needs WebGL2, which this browser has not enabled'}>
          {view3d ? '3D' : '2D'}
        </button>
        <button className={`notify-bell${showMap ? ' on' : ''}`} onClick={() => { setShowMap(v => !v); void loadWorldMap(); }} data-label="Map" title="World map">
          {'🗺'}
        </button>
        <button className="notify-bell" onClick={() => { if (!toggleHelp()) flashNotice('Help is still loading'); }} data-label="Help" title="Help, problem reports and requests">
          ?
        </button>
        <button className="notify-bell" onClick={() => setShowTransfer(v => !v)} data-label="Crossing" title="Units crossing the frontier">
          {'\u27A1'}{transfers && transfers.transfers.length ? ' •' : ''}
        </button>
      </div>
      {showMap && <div className="notes-panel world-map-panel">
        <div className="notes-head"><b>World map</b>
          <span className="notes-prefs">{worldMap?.here ? 'One continuous world' : '…'}</span>
        </div>
        <canvas ref={worldCanvas} className="world-map" width={WORLD_MAP_PX} height={WORLD_MAP_PX}
          onClick={ev => {
            const m = worldMapRef.current, r = rig.current;
            if (!m?.here || !r) return;
            const rect = ev.currentTarget.getBoundingClientRect();
            const px = ((ev.clientX - rect.left) / rect.width) * WORLD_MAP_PX, py = ((ev.clientY - rect.top) / rect.height) * WORLD_MAP_PX;
            const tile = WORLD_MAP_PX / (WORLD_MAP_R * 2 + 1);
            const tx = m.here.x + Math.floor(px / tile) - WORLD_MAP_R, ty = m.here.y + Math.floor(py / tile) - WORLD_MAP_R;
            const fx = (px % tile) / tile, fy = (py % tile) / tile;
            const cell = { x: fx * r.game.map.w, y: fy * r.game.map.h };
            if (tx === m.here.x && ty === m.here.y) { r.renderer.centerOn(Math.floor(cell.x), Math.floor(cell.y)); return; }
            const t = m.tiles.find(q => q.x === tx && q.y === ty);
            if (t?.regionId) travel(t.regionId, cell);
            else flashNotice(t ? 'You have no forces there yet — march units across a frontier to reach it' : 'Uncharted wilderness');
          }} />
        <div className="notes-empty">Bright: lands you hold forces in (click to go there). ★ home. Dim: the rest of the world.</div>
      </div>}
      {showShield && <div className="notes-panel">
        <div className="notes-head"><b>Compound shield</b>
          <span className="notes-prefs">{prot
            ? `${fmtDur(prot.nightlySeconds)} free · ${fmtDur(prot.earnedSeconds)} earned`
            : '…'}</span>
        </div>
        {!prot && <div className="notes-empty">Loading…</div>}
        {prot && prot.compounds.filter(c => c.regionId === regionId).map(c => {
          const rec = c.record;
          const activeLeft = rec?.status === 'active' && rec.endsAt
            ? Math.max(0, Math.round((Date.parse(rec.endsAt) - Date.now()) / 1000)) : rec?.remainingSeconds ?? null;
          return <div key={c.compoundId} className="note">
            <span>
              {rec?.kind === 'NEWCOMER' ? 'Newcomer setup — ' : rec?.kind === 'RECOVERY' ? 'Recovery — ' : ''}
              {rec?.status === 'active' ? `Shielded — ${fmtDur(activeLeft)} left`
                : rec?.status === 'armed' ? `Armed ${fmtDur(rec.armedSeconds)} — starts when you go offline`
                : 'No shield'}
            </span>
            <span className="notes-prefs">
              {SHIELD_PRESETS.map(s => (
                <button key={s} disabled={!prot || s > prot.availableSeconds}
                  onClick={() => armShield(c.compoundId, s)}>{fmtDur(s)}</button>
              ))}
              <input className="shield-custom" type="number" min={60} step={60}
                placeholder="sec" value={shieldCustom}
                onChange={ev => setShieldCustom(ev.target.value)} />
              <button disabled={!prot || !shieldCustom || Number(shieldCustom) <= 0 || Number(shieldCustom) > prot.availableSeconds}
                onClick={() => { const s = Math.floor(Number(shieldCustom)); if (s > 0) armShield(c.compoundId, s); }}>Set</button>
              {rec?.status === 'armed' && <button onClick={() => disarmShield(c.compoundId)}>Clear</button>}
            </span>
          </div>;
        })}
        {prot && prot.compounds.filter(c => c.regionId === regionId).length === 0 &&
          <div className="notes-empty">No standing construction yard — build one first.</div>}
      </div>}
      {showTrade && <div className="notes-panel">
        <div className="notes-head"><b>Trade offers</b>
          <span className="notes-prefs">{offers ? `${offers.incoming.length} in · ${offers.outgoing.length} out` : '…'}</span>
        </div>
        {!offers && <div className="notes-empty">Loading…</div>}
        {offers && offers.incoming.length === 0 && offers.outgoing.length === 0 &&
          <div className="notes-empty">No open offers.</div>}
        {offers?.incoming.map(o => (
          <div key={o.offer_id} className="note">
            <span>
              <b>From {o.from_player_id.slice(0, 8)}</b> gives {o.payload.give.map(barterItemText).join(', ') || 'nothing'}
              {' → '}wants {o.payload.want.map(barterItemText).join(', ') || 'nothing'}
            </span>
            <span className="notes-prefs">
              <button onClick={() => barterAction('barterAccept', o.offer_id)}>Accept</button>
              <button onClick={() => barterAction('barterDecline', o.offer_id)}>Decline</button>
            </span>
          </div>
        ))}
        {offers?.outgoing.map(o => (
          <div key={o.offer_id} className="note">
            <span>
              <b>To {o.to_player_id.slice(0, 8)}</b> — you give {o.payload.give.map(barterItemText).join(', ') || 'nothing'}
              {' → '}want {o.payload.want.map(barterItemText).join(', ') || 'nothing'}
            </span>
            <span className="notes-prefs">
              <button onClick={() => barterAction('barterCancel', o.offer_id)}>Cancel</button>
            </span>
          </div>
        ))}
        <div className="notes-head"><b>New offer</b></div>
        <div className="note">
          <span>
            To{' '}
            <select value={barterTo} onChange={ev => setBarterTo(ev.target.value)}>
              <option value="">— pick player —</option>
              {players?.players.filter(p => p.player_id !== players.self).map(p => (
                <option key={p.player_id} value={p.player_id}>{p.display_name}</option>
              ))}
            </select>
          </span>
        </div>
        <div className="note">
          <span>
            Give{' '}
            <select value={barterGive} onChange={ev => setBarterGive(ev.target.value)}>
              <option value="credits">credits</option>
              <option value="shieldSeconds">shield seconds</option>
              <option value="unit">selected unit</option>
              <option value="packedBuilding">selected packed building</option>
            </select>
            {(barterGive === 'credits' || barterGive === 'shieldSeconds') &&
              <input className="shield-custom" type="number" min={1} value={barterGiveAmt}
                onChange={ev => setBarterGiveAmt(ev.target.value)} />}
          </span>
          <span className="notes-prefs">want</span>
          <span>
            <select value={barterWant} onChange={ev => setBarterWant(ev.target.value)}>
              <option value="credits">credits</option>
              <option value="shieldSeconds">shield seconds</option>
            </select>
            <input className="shield-custom" type="number" min={1} value={barterWantAmt}
              onChange={ev => setBarterWantAmt(ev.target.value)} />
            <button onClick={sendBarterOffer}>Send</button>
          </span>
        </div>
        {(barterGive === 'unit' || barterGive === 'packedBuilding') &&
          <div className="notes-empty">
            {ui?.selection && ui.selection.own && ui.selection.count === 1
              ? `Giving: ${ui.selection.name}` : 'Select one of your units or a packed carrier first.'}
          </div>}
      </div>}
      {showPlayers && <div className="notes-panel">
        <div className="notes-head"><b>Players</b>
          <span className="notes-prefs">{players ? `${players.players.length} in world` : '…'}</span>
        </div>
        {!players && <div className="notes-empty">Loading…</div>}
        {players?.players.filter(p => p.player_id !== players.self).map(p => (
          <div key={p.player_id} className="note">
            <span>
              <b>{p.display_name}</b>
              {p.region_id === regionId ? ' · in this region' : p.region_id ? ' · another region' : ' · not settled'}
            </span>
            <span className="notes-prefs">
              {p.region_id === regionId &&
                <button onClick={() => { setBarterTo(p.player_id); setShowTrade(true); }}>Trade</button>}
            </span>
          </div>
        ))}
        {players && players.players.length <= 1 &&
          <div className="notes-empty">No other players in this world yet.</div>}
        <div className="notes-head"><b>Objectives</b>
          <span className="notes-prefs">{objectives ? `${objectives.objectives.filter(o => o.status === 'active').length} active` : '…'}</span>
        </div>
        {!objectives && <div className="notes-empty">Loading…</div>}
        {objectives?.objectives.filter(o => o.status !== 'expired').map(o => (
          <div key={o.objectiveId} className="note">
            <span>
              <b>{o.period === 'weekly' ? 'Weekly' : 'Daily'}</b> — {o.title}
              {' '}({o.progress}/{o.target}) → {fmtDur(o.rewardSeconds)} earned shield
              {o.status === 'claimed' ? ' · claimed' : ''}
            </span>
            <span className="notes-prefs">
              {o.status === 'active' && o.progress >= o.target &&
                <button onClick={() => claimObjective(o.objectiveId)}>Claim</button>}
            </span>
          </div>
        ))}
        {objectives && objectives.objectives.every(o => o.status === 'expired') &&
          <div className="notes-empty">No objectives yet.</div>}
        <div className="notes-head"><b>Ladder · 30d</b></div>
        {!ladder && <div className="notes-empty">Loading…</div>}
        {ladder?.rows.slice(0, 10).map((r, i) => (
          <div key={r.subject_id} className="note">
            <span>{i + 1}. {players?.players.find(p => p.player_id === r.subject_id)?.display_name
              ?? r.subject_id.slice(0, 8)}</span>
            <span className="notes-prefs">{Number(r.points).toLocaleString()} pts</span>
          </div>
        ))}
        {ladder && ladder.rows.length === 0 &&
          <div className="notes-empty">No scored play yet.</div>}
      </div>}
      {showWallet && <WalletPanel credits={ui?.credits ?? 0}
        command={action => connRef.current?.command(action)} onClose={() => setShowWallet(false)} />}
      {showAlliance && <div className="notes-panel">
        <div className="notes-head"><b>Alliance</b>
          <span className="notes-prefs">{alliance?.alliance ? alliance.alliance.name : ''}</span>
        </div>
        {!alliance && <div className="notes-empty">Loading…</div>}
        {alliance?.invites.map(i => (
          <div key={i.alliance_id} className="note">
            <span>Invite to <b>{i.name}</b></span>
            <span className="notes-prefs">
              <button onClick={() => allianceCommand({ t: 'allianceJoin', allianceId: i.alliance_id })}>Join</button>
            </span>
          </div>
        ))}
        {alliance && !alliance.alliance && alliance.invites.length === 0 &&
          <div className="notes-empty">You are not in an alliance.</div>}
        {alliance && !alliance.alliance && (
          <div className="note">
            <span>
              Found <input value={allyName} maxLength={32} placeholder="Alliance name"
                onChange={ev => setAllyName(ev.target.value)} />
              <button disabled={allyName.trim().length < 2}
                onClick={() => allianceCommand({ t: 'allianceCreate', name: allyName.trim() })}>Create</button>
            </span>
          </div>
        )}
        {alliance?.alliance && (
          <>
            {alliance.members.map(m => (
              <div key={m.playerId} className="note">
                <span>
                  {players?.players.find(p => p.player_id === m.playerId)?.display_name ?? m.playerId.slice(0, 8)}
                  {' · '}{m.role}
                </span>
                {alliance.alliance!.role !== 'member' && m.role !== 'leader' && m.playerId !== players?.self &&
                  <span className="notes-prefs">
                    <button onClick={() => allianceCommand({ t: 'allianceKick', playerId: m.playerId })}>Kick</button>
                  </span>}
                {m.playerId !== players?.self && ui?.economy && ui.economy.neighbours.some(n => n.pid === m.playerId) &&
                  <span className="notes-prefs">
                    <button disabled={!ui.economy.claimCells || ui.credits < tradeAmount}
                      title={ui.economy.claimCells ? 'Send credits to this ally' : 'Only an alliance that holds land may trade'}
                      onClick={() => allianceCommand({ t: 'allianceTrade', playerId: m.playerId, amount: tradeAmount })}>
                      Send {tradeAmount}
                    </button>
                  </span>}
              </div>
            ))}
            {alliance.alliance!.role !== 'member' && (
              <div className="note">
                <span>
                  Invite{' '}
                  <select defaultValue="" onChange={ev => {
                    if (ev.target.value) allianceCommand({ t: 'allianceInvite', allianceId: alliance.alliance!.allianceId, playerId: ev.target.value });
                  }}>
                    <option value="">— pick player —</option>
                    {players?.players.filter(p => p.player_id !== players.self && !alliance.members.some(m => m.playerId === p.player_id)).map(p => (
                      <option key={p.player_id} value={p.player_id}>{p.display_name}</option>
                    ))}
                  </select>
                </span>
              </div>
            )}
            {ui?.economy && <div className="note">
              <span>Trade amount{' '}
                <input type="number" min={1} step={100} value={tradeAmount} style={{ width: 80 }}
                  onChange={ev => setTradeAmount(Math.max(1, Math.floor(Number(ev.target.value) || 1)))} />
              </span>
            </div>}
            <div className="note">
              <span className="notes-prefs">
                <button onClick={() => allianceCommand({ t: 'allianceLeave' })}>Leave alliance</button>
                {alliance.alliance!.role === 'leader' &&
                  <button onClick={() => allianceCommand({ t: 'allianceDisband' })}>Disband</button>}
              </span>
            </div>
          </>
        )}
      </div>}
      {showLand && ui?.economy && <div className="notes-panel">
        <div className="notes-head"><b>Sect &amp; territory</b>
          <span className="notes-prefs">{ui.economy.doctrine ? `arms class ${ui.economy.doctrine.armsClass}%` : ''}</span>
        </div>
        {ui.economy.doctrine && <div className="note"><span>
          {ui.economy.doctrine.armsClass < 100 ? 'Light arms: your sect makes up in skill what it lacks in firepower. '
            : ui.economy.doctrine.armsClass > 100 ? 'Heavy arms: superior weapons, but a costlier army to keep in the field. '
            : 'Standard arms. '}
          {doctrineLines(ui.economy.doctrine).join(' · ')}
        </span></div>}
        <div className="note"><span>
          {ui.economy.claimCells
            ? `${ui.economy.allied ? 'Your alliance holds' : 'You hold'} ${ui.economy.claimCells} cells of land: +${ui.economy.groupIncome} credits/min${ui.economy.allied ? ' shared by its border holders' : ''}. Home ground repairs and shields your forces, and slows and exposes intruders.`
            : 'Close a perimeter of walls and defences (rock and cliffs count as natural borders) to claim the land inside. Held land pays every minute, repairs and shields your forces at home, and slows and exposes intruders.'}
        </span></div>
        {ui.economy.neighbours.filter(n => !n.allied && n.pid).length > 0 && <div className="note"><span>Border crossing rights</span></div>}
        {ui.economy.neighbours.filter(n => !n.allied && n.pid).map(n => (
          <div key={n.slot} className="note">
            <span>{n.name}{n.granted ? ' · may cross' : ''}</span>
            <span className="notes-prefs">
              <button onClick={() => { connRef.current?.command({ t: 'setCrossing', playerId: n.pid!, on: !n.granted }); setNotice(n.granted ? `Revoked ${n.name}'s crossing rights.` : `Granted ${n.name} free passage.`); }}>
                {n.granted ? 'Revoke' : 'Grant passage'}
              </button>
            </span>
          </div>
        ))}
      </div>}
      {showTransfer && <div className="notes-panel">
        <div className="notes-head"><b>Units crossing the frontier</b>
          <span className="notes-prefs">{transfers ? `${transfers.transfers.length} in transit` : '…'}</span>
        </div>
        {!transfers && <div className="notes-empty">Loading…</div>}
        {transfers?.transfers.map(t => (
          <div key={t.transferId} className="note">
            <span>
              Unit crossing — {t.state === 'COMPLETED' ? 'arrived' : t.state === 'PREPARED' ? 'heading for the edge' : 'on the move'}
            </span>
            <span className="notes-prefs">
              {t.state === 'PREPARED' &&
                <button onClick={() => cancelTransfer(t.entityId)}>Cancel</button>}
            </span>
          </div>
        ))}
        {transfers && transfers.transfers.length === 0 &&
          <div className="notes-empty">Nothing crossing right now. Order units to the edge of the map to carry on into the land beyond.</div>}
      </div>}
      {showNotes && <div className="notes-panel">
        <div className="notes-head">
          <b>Notifications</b>
          <span className="notes-prefs">
            {(['inapp', 'email', 'push'] as MmoNotifyChannel[]).map(ch => (
              <label key={ch}>
                <input type="checkbox" checked={prefs?.[ch] === true}
                  onChange={() => toggleNotifyPref(ch)} />{ch}
              </label>
            ))}
          </span>
        </div>
        {notes.length === 0 && <div className="notes-empty">Nothing yet.</div>}
        {notes.map(n => (
          <div key={n.notificationId} className={`note ${n.readAt ? '' : 'unread'}`}>
            <span>{NOTE_TEXT[n.kind] ?? n.kind}</span>
            <time>{new Date(n.createdAt).toLocaleString()}</time>
          </div>
        ))}
      </div>}
      {ui?.next && <div className="pw-next" role="status"><b>Next</b><span>{ui.next}</span></div>}
      <div className="tabs">
        {ALL_TABS.map(t => {
          const n = ui?.options[t.id]?.length ?? 0, q = ui?.queues[t.id];
          return <button key={t.id} className={`${tab === t.id ? 'on' : ''}${n ? '' : ' empty'}${q?.ready ? ' ready' : ''}`}
            onClick={() => setTab(t.id)} title={n ? `${t.label}: ${n} available` : `${t.label}: nothing available yet`}>
            {t.label}{q?.ready ? <i className="pw-dot" aria-label="ready" /> : q?.items.length ? <i className="pw-dot busy" aria-label="building" /> : null}
          </button>;
        })}
      </div>
      <div className="build-list">
        {ui && (ui.options[tab] ?? []).map(item => {
          const cost = ui.costs[item] ?? 0, name = ui.names[item] ?? item;
          const q = ui.queues[tab], active = q?.items[0] === item;
          const count = q?.items.filter(i => i === item).length ?? 0;
          const ready = active && !!q?.ready;
          const progress = active && !ready ? Math.min(1, (q?.paid ?? 0) / Math.max(1, cost)) : 0;
          const short = !count && !!cost && ui.credits < cost;
          return <button key={item} data-item={item}
            className={`pw-item${placing.current === item ? ' on' : ''}${ready ? ' ready' : ''}${short ? ' short' : ''}`}
            title={`${name} — ${cost.toLocaleString()} credits${short ? ' (not enough credits yet)' : ''}. Click to ${ready ? 'place' : 'build'}; right-click to cancel.`}
            onClick={() => clickItem(item, tab)} onContextMenu={ev => cancelItem(ev, item)}>
            <Icon game={rig.current?.game} item={item} color="#7dff7a" accent="#0a2a12" />
            {active && !ready && <span className="pw-progress" style={{ width: `${Math.round(progress * 100)}%` }} />}
            <span className="pw-item-name">{ready ? 'READY — place' : name}</span>
            <span className="pw-item-cost">{active && !ready ? `${Math.round(progress * 100)}%` : cost.toLocaleString()}</span>
            {count > 1 && <span className="pw-item-count">×{count}</span>}
          </button>;
        })}
        {ui && !ui.options[tab]?.length && <p className="pw-empty">{tab === 'structure' || tab === 'defense'
          ? 'Deploy your MCV to start building.' : 'Build the matching factory to unlock this tab.'}</p>}
      </div>
      {ui?.selection && <div className="selection">
        <b>{ui.selection.name}</b>
        <span>{Math.max(0, Math.round(ui.selection.hp))}/{ui.selection.max} · ×{ui.selection.count}</span>
        <div className="hp"><i style={{ width: `${ui.selection.max ? (ui.selection.hp / ui.selection.max) * 100 : 0}%` }} /></div>
        {ui.selection.own && ui.selection.count === 1 && (ui.selection.packable || ui.selection.packed) && <div className="sel-actions">
          {ui.selection.packable && <button onClick={packBuilding}>Pack</button>}
          {ui.selection.packed && <button onClick={unpackBuilding}>Redeploy here</button>}
        </div>}
      </div>}
      {ui?.settling && <div className="recovery-banner settling-banner">
        <span>Settling — you are protected for your first hour online: nobody can attack you, and your forces cannot fire. Other commanders see a blue ring round your base.</span>
        <button onClick={endSettling}>End protection and fight</button>
      </div>}
      {ui?.recovering && <div className="recovery-banner">
        <span>Rebuilding protected — yard, power, refinery and barracks only. Your MCV redeploys at the compound; other assets must be rebuilt or recovered.</span>
        <button onClick={endRecovery}>End recovery</button>
      </div>}
      {ui?.supers.length ? <div className="supers">
        {ui.supers.map(s => <div key={s.id} className={`super ${s.ready ? 'ready' : ''}`}>
          <span>{s.name}</span><i style={{ width: `${s.frac * 100}%` }} />
          {s.ready && <button onClick={() => { const r = rig.current; if (r) { superId.current = s.id; setMode('super'); } }}>Fire</button>}
        </div>)}
      </div> : null}
      {ui?.status && <div className="status-line">{ui.status}</div>}
      <div className="chat-box">
        <div className="chat-log">
          {chat.map((c, i) => (
            <div key={i} className={`chat-line ${c.channel}`}>
              <b>[{c.channel === 'alliance' ? 'A' : '#'}] {c.fromName}:</b> {c.text}
            </div>
          ))}
        </div>
        <div className="chat-input">
          <select value={chatChannel} onChange={ev => setChatChannel(ev.target.value as 'region' | 'alliance')}>
            <option value="region">Region</option>
            <option value="alliance">Alliance</option>
          </select>
          <input value={chatText} maxLength={500} placeholder="Message…"
            onChange={ev => setChatText(ev.target.value)}
            onKeyDown={ev => { if (ev.key === 'Enter') sendChat(); }} />
          <button onClick={sendChat}>Send</button>
        </div>
      </div>
      <div className="modes">
        <button className={modeView === 'attackMove' ? 'on' : ''} onClick={() => setMode('attackMove')}>Attack-move (A)</button>
        <button className={modeView === 'repair' ? 'on' : ''} onClick={() => setMode('repair')}>Repair (R)</button>
        <button className={modeView === 'sell' ? 'on' : ''} onClick={() => setMode('sell')}>Sell (V)</button>
      </div>
      {modeView === 'sell' &&
        <div className="status-line">Sell mode — click your buildings for credits. Selling your last building starts protected recovery: your MCV redeploys at the compound.</div>}
      {consentQueue.length > 0 && consentQueue[0] && <div className="consent-dialog">
        <b>{consentQueue[0].requesterName} requests capture consent{consentQueue.length > 1 ? ` (+${consentQueue.length - 1} more)` : ''}</b>
        <span>Their Engineer wants to take your building. Accept grants a one-use capture — shields and ownership are rechecked when it arrives.</span>
        <div>
          <button onClick={() => {
            const req = consentQueue[0]!;
            connRef.current?.command({ t: 'engineerConsent', requestId: req.requestId, decision: 'accept' });
            setConsentQueue(q => q.filter(r => r.requestId !== req.requestId));
          }}>Accept</button>
          <button onClick={() => {
            const req = consentQueue[0]!;
            connRef.current?.command({ t: 'engineerConsent', requestId: req.requestId, decision: 'decline' });
            setConsentQueue(q => q.filter(r => r.requestId !== req.requestId));
          }}>Decline</button>
        </div>
      </div>}
      {myConsents.length > 0 && <div className="consent-requests">
        <b>Capture requests</b>
        {myConsents.slice(0, 8).map(c => <div key={c.requestId} className="consent-request-row">
          <span>{c.role === 'owner' ? `From ${c.otherName}` : `To ${c.otherName}`} — {c.state}</span>
          {c.role === 'requester' && c.state === 'pending' &&
            <button onClick={() => connRef.current?.command({ t: 'engineerCancel', requestId: c.requestId })}>Withdraw</button>}
        </div>)}
      </div>}
      <button className="leave" onClick={onExit}>Leave region</button>
    </aside>
  </div>;
}

/** Sidebar cameo, drawn procedurally once per item (same helper the classic view uses). */
function Icon({ game, item, color, accent }: { game?: Game; item: string; color: string; accent: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => { if (game && ref.current) drawIcon(ref.current, game, item, color, accent); }, [game, item]);
  return <canvas ref={ref} width={64} height={48} className="cameo" />;
}
