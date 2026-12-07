import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LaunchRequest, styleInfo } from '@comrade/contracts';
import Lobby from './Lobby';
import Battle from './Battle';
import FusionBattle from './FusionBattle';
import FusionRequests from './FusionRequests';
import PersistentWorld from './PersistentWorld';
import ConsentBanner from './ConsentBanner';
import { RoomConnection } from './net';
import { currentToken, onToken } from './api';
import { AuthProvider, useAuth } from './auth';
import { appState, Link, replaceLocation, RouterProvider, useRoute } from './router';
import { Avatar, TierBadge } from './ui';
import Tiers from './pages/Tiers';
import { Forgot, Register, SignIn } from './pages/Auth';
import Account from './pages/Account';
import Billing from './pages/Billing';
import { Commander, History, Match } from './pages/Record';
import Vote from './pages/Vote';
import Legal from './pages/Legal';
import './style.css';
import './platform.css';

export default function App() {
  return <AuthProvider><RouterProvider><Shell /></RouterProvider></AuthProvider>;
}

/** The account corner of the header: who you are, your tier, and the way out. */
function AccountMenu() {
  const { ready, signedIn, profile, tier, open } = useAuth();
  const { path } = useRoute();
  const [menu, setMenu] = useState(false);
  if (!ready || open) return null;
  if (!signedIn || !profile) return <span className="account-menu">
    <Link to={`/signin?next=${encodeURIComponent(path)}`}>Sign in</Link>
    <Link to="/register" className="register-link">Register</Link>
  </span>;
  return <span className={`account-menu signed-in${menu ? ' open' : ''}`}>
    <button onClick={() => setMenu(m => !m)} aria-expanded={menu} aria-label="Your account">
      <Avatar handle={profile.handle} version={profile.avatarVersion} hasAvatar={profile.hasAvatar} size={28} name={profile.displayName} />
      <b>{profile.displayName || profile.handle}</b>
      <TierBadge tier={tier} small />
    </button>
    {menu && <div className="account-dropdown" onClick={() => setMenu(false)}>
      <Link to="/account">Your account</Link>
      <Link to="/account/billing">Subscription and invoices</Link>
      <Link to="/account/history">Match history</Link>
      <Link to={`/commanders/${profile.handle}`}>Your commander page</Link>
      <Link to="/vote">Vote on features</Link>
      <SignOut />
    </div>}
  </span>;
}

/** Whether this deployment serves the persistent world (beta only), from /health. */
function useWorldAvailable(): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let live = true;
    fetch('/health', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((h: { world?: boolean } | null) => { if (live) setAvailable(h?.world === true); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);
  return available;
}

function SignOut() {
  const { signOut } = useAuth();
  return <button className="link-button" onClick={() => void signOut()}>Sign out</button>;
}

function Shell() {
  // One connection for the whole visit: lockstep matches outlive the lobby view.
  const conn = useMemo(() => new RoomConnection(), []);
  const [session, setSession] = useState<{ launch: LaunchRequest; mapName: string } | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [requests, setRequests] = useState(() => new URLSearchParams(location.search).get('view') === 'fusion-requests');
  const { path, navigate } = useRoute();
  const { ready, entitlements } = useAuth();
  const world = useWorldAvailable();
  const showRequests = (on: boolean) => {
    setRequests(on);
    replaceLocation(on ? `${location.pathname}?view=fusion-requests` : location.pathname);
  };
  const fusion = session && styleInfo(session.launch.style).engine === 'fusion';

  // Keep the room socket's idea of who we are in step with the signed-in account, so the
  // service can count the right allowance and attribute the match to the right commander.
  useEffect(() => {
    conn.identify(currentToken());
    return onToken(token => conn.identify(token));
  }, [conn]);

  // Back during a match ends the operation and stays on the site. The battlefield is its own
  // history entry, so the browser steps back onto the war room instead of the previous website.
  const exit = useCallback((fromHistory = false) => {
    if (!sessionRef.current) return;
    sessionRef.current = null;
    conn.send({ type: 'leave' });
    conn.resetTurns();
    setSession(null);
    if (fromHistory) return;
    if (window.history.state?.match) window.history.back();
    else if (path === '/') replaceLocation(location.pathname);
  }, [conn, path]);

  useEffect(() => {
    if (!session || window.history.state?.match) return;
    window.history.pushState(appState(true), '', `${window.location.pathname}${window.location.search}`);
  }, [session]);

  useEffect(() => {
    const onPop = () => {
      if (sessionRef.current) exit(true);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [exit]);

  // A match takes over the whole window, wherever in the site it was started from.
  if (session) {
    return <main className={`battle-shell ${fusion ? 'wide' : ''}`}>
      {fusion
        ? <FusionBattle launch={session.launch} mapName={session.mapName} conn={conn} onExit={exit} />
        : <Battle launch={session.launch} mapName={session.mapName} conn={conn} onExit={exit} />}
    </main>;
  }

  const warRoom = path === '/';
  return <main className={`battle-shell${warRoom ? '' : ' site'}`}>
    <header>
      <Link to="/" className="brand"><b className="mark">C</b>
        <div><strong>PROJECT COMRADE</strong><small>BROWSER RTS CLASSICS · TIBERIAN DAWN · RED ALERT · DUNE · RED ALERT 2</small></div>
      </Link>
      {warRoom && <span className="badge">WAR ROOM</span>}
      <nav className="site-nav">
        <Link to="/" className={warRoom ? 'on' : ''}>War room</Link>
        {world && <Link to="/world" className={`world-link${path === '/world' ? ' on' : ''}`}>Persistent World <small>beta</small></Link>}
        <a href="/kb">Guide</a>
        <Link to="/tiers" className={path === '/tiers' ? 'on' : ''}>Tiers</Link>
        <Link to="/vote" className={path === '/vote' ? 'on' : ''}>Vote</Link>
        {warRoom && <a href="?view=fusion-requests" onClick={e => { e.preventDefault(); showRequests(!requests); }}>
          {requests ? 'War room' : 'Fusion requests'}
        </a>}
      </nav>
      <AccountMenu />
      <a href="https://github.com/Flatt-T/ProjectComrade">Source ↗</a>
    </header>

    {warRoom && !requests && <div className="battle-top">
      <div><p className="eyebrow">{ready && entitlements?.registered ? 'YOUR DAY · YOUR RECORD' : 'FREE TO PLAY · NO INSTALL'}</p>
        <h1>Command the classics, in your browser</h1></div>
      <p className="mission-objective">Pick a callsign. Create or join a game.<br />
        <span>Share the link. Choose your side and deploy.</span></p>
    </div>}

    <Routes conn={conn} onLaunch={(launch, mapName) => setSession({ launch, mapName })}
      requests={requests} showRequests={showRequests} navigate={navigate} />

    <ConsentBanner />

    <footer>
      <span>VANILLA CONQUER · COMRADE FUSION ENGINE</span>
      <span>Classic C&amp;C runs the original GPL engine with freeware artwork. The Fusion Engine styles — Tiberian Dawn, Red Alert, Dune and Red Alert 2 — are independent gameplay replications with original procedural art.</span>
      <a href="/content/td/manifest.json">Content credits ↗</a> <a href="/content/audio/manifest.json">Sound credits ↗</a>
      <a href="/engines/source.txt">Engine licence ↗</a>
      <a href="/kb">Game guide</a>
      <Link to="/legal/terms">Terms</Link> <Link to="/legal/privacy">Privacy</Link>
      <Link to="/legal/cookies">Cookies &amp; advertising</Link> <Link to="/legal/refunds">Refunds</Link>
    </footer>
  </main>;
}

/** PW11: resolve the player's persistent-world entry, then render the region. */
function PersistentEntry({ onExit, onTravel }: { onExit: () => void; onTravel: (regionId: string, at: { x: number; y: number }) => void }) {
  const [entry, setEntry] = useState<{ regionId: string; settled: boolean } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    fetch('/api/mmo/enter', { credentials: 'same-origin' })
      .then(async res => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
        return body as { regionId: string; settled: boolean };
      })
      .then(e => { if (live) setEntry(e); })
      .catch(err => { if (live) setError(err instanceof Error ? err.message : String(err)); });
    return () => { live = false; };
  }, []);
  if (error) return <section className="page">
    <h1>Persistent world unavailable</h1>
    <p>{error}</p>
    <p><Link to="/">Back to the war room</Link></p>
  </section>;
  if (!entry) return <section className="page"><p>Entering the persistent world…</p></section>;
  return <PersistentWorld key={entry.regionId} regionId={entry.regionId} settled={entry.settled} onExit={onExit} onTravel={onTravel} />;
}

/** THU-2943: the view moves to a neighbouring region of the one world; the camera lands at `at`. */
function worldTravel(navigate: (to: string) => void) {
  return (regionId: string, at: { x: number; y: number }) =>
    navigate(`/world?region=${encodeURIComponent(regionId)}&at=${at.x},${at.y}`);
}

function parseAt(v: string | null): { x: number; y: number } | undefined {
  const m = /^(-?\d+),(-?\d+)$/.exec(v ?? '');
  return m ? { x: Number(m[1]), y: Number(m[2]) } : undefined;
}

function Routes({ conn, onLaunch, requests, showRequests, navigate }: {
  conn: RoomConnection;
  onLaunch: (launch: LaunchRequest, mapName: string) => void;
  requests: boolean;
  showRequests: (on: boolean) => void;
  navigate: (to: string) => void;
}) {
  const { path, match, search } = useRoute();

  if (path === '/world') {
    const regionId = search.get('region') ?? '';
    // PW11: no explicit region means "enter the persistent world" — the service
    // resolves the player's settlement region or provisions a frontier one.
    if (!regionId) return <PersistentEntry onExit={() => navigate('/')} onTravel={worldTravel(navigate)} />;
    return <PersistentWorld key={regionId} regionId={regionId} at={parseAt(search.get('at'))}
      onExit={() => navigate('/')} onTravel={worldTravel(navigate)} />;
  }
  if (path === '/tiers') return <Tiers />;
  if (path === '/signin') return <SignIn />;
  if (path === '/signin/forgot') return <Forgot />;
  if (path === '/register') return <Register />;
  if (path === '/account') return <Account />;
  if (path === '/account/billing' || path === '/billing') return <Billing />;
  if (path === '/account/history') return <History />;
  if (match('/commanders/:handle')) return <Commander />;
  if (match('/match/:id')) return <Match />;
  if (path === '/vote') return <Vote />;
  if (path.startsWith('/legal')) return <Legal />;
  if (path !== '/') return <section className="page">
    <h1>Nothing here</h1>
    <p>That page does not exist. <Link to="/">Back to the war room</Link>.</p>
  </section>;

  return requests
    ? <FusionRequests onBack={() => showRequests(false)} />
    : <Lobby conn={conn} onLaunch={onLaunch} />;
}
