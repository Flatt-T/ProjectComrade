// ADR 015: bring-your-own Stellar wallet. Link a wallet you already own by
// signing a one-time message (SEP-53), export region credits as tokens to it,
// and claim tokens you have sent back. Comrade never sees or stores a key.
import React, { useEffect, useState } from 'react';
import type { MmoAction } from '@comrade/contracts';
import { ApiError, api, type MmoWalletResponse } from './api';

/** A browser wallet extension that implements SEP-53 message signing. */
interface SignerExtension {
  getAddress?: () => Promise<{ address?: string; error?: unknown }>;
  signMessage: (message: string, opts?: { networkPassphrase?: string; address?: string }) =>
    Promise<{ signedMessage?: string | null; signature?: string; error?: unknown }>;
}

function signerExtension(): SignerExtension | null {
  const w = window as unknown as { freighterApi?: SignerExtension; stellar?: SignerExtension };
  const ext = w.freighterApi ?? w.stellar;
  return ext && typeof ext.signMessage === 'function' ? ext : null;
}

const PASSPHRASE = {
  testnet: 'Test SDF Network ; September 2015',
  public: 'Public Global Stellar Network ; September 2015',
} as const;

const STATE_LABEL: Record<MmoWalletResponse['exports'][number]['state'], string> = {
  PENDING_DEBIT: 'Waiting for the region',
  REJECTED: 'Rejected',
  DEBITED: 'Queued for payout',
  SUBMITTING: 'Sending to your wallet',
  COMPLETED: 'In your wallet',
  PAYOUT_FAILED: 'Failed, refund claimable',
};

const short = (a: string) => `${a.slice(0, 5)}…${a.slice(-4)}`;
const message = (e: unknown) => e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong';

export function WalletPanel(props: {
  credits: number;
  command: (action: MmoAction) => void;
  onClose: () => void;
}) {
  const [wallet, setWallet] = useState<MmoWalletResponse | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [address, setAddress] = useState('');
  const [challenge, setChallenge] = useState<{ challengeId: string; message: string } | null>(null);
  const [signature, setSignature] = useState('');
  const [amount, setAmount] = useState(0);
  const [busy, setBusy] = useState(false);

  const refresh = () => api.mmoWallet().then(w => { setWallet(w); setError(''); }).catch(e => setError(message(e)));
  useEffect(() => {
    void refresh();
    const t = window.setInterval(() => void refresh(), 10_000);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => {
    if (wallet && !amount) setAmount(wallet.limits.minExportCredits);
  }, [wallet]);

  const flash = (text: string) => { setNotice(text); window.setTimeout(() => setNotice(''), 5000); };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };

  const ext = signerExtension();

  async function useExtensionAddress() {
    await run(async () => {
      const got = await ext?.getAddress?.();
      if (!got?.address) throw new Error('The wallet extension did not share an address');
      setAddress(got.address);
    });
  }

  async function startLink() {
    await run(async () => {
      const c = await api.mmoWalletChallenge(address.trim());
      setChallenge({ challengeId: c.challengeId, message: c.message });
      setSignature('');
    });
  }

  async function signWithExtension() {
    if (!ext || !challenge || !wallet) return;
    await run(async () => {
      const out = await ext.signMessage(challenge.message, { networkPassphrase: PASSPHRASE[wallet.network], address: address.trim() });
      const sig = out.signedMessage ?? out.signature;
      if (!sig) throw new Error('The wallet did not sign the message');
      await finishLink(String(sig));
    });
  }

  async function finishLink(sig: string) {
    if (!challenge) return;
    const r = await api.mmoWalletVerify(challenge.challengeId, sig.trim());
    setChallenge(null); setSignature('');
    flash(`Linked ${short(r.address)}.`);
    await refresh();
  }

  if (error && !wallet) {
    return <div className="notes-panel wallet-panel">
      <div className="notes-head"><b>Wallet</b><button onClick={props.onClose}>Close</button></div>
      <div className="notes-empty">{/not enabled/i.test(error) ? 'The wallet bridge is not open in this world yet.' : error}</div>
    </div>;
  }
  if (!wallet) {
    return <div className="notes-panel wallet-panel">
      <div className="notes-head"><b>Wallet</b><button onClick={props.onClose}>Close</button></div>
      <div className="notes-empty">Loading…</div>
    </div>;
  }

  const L = wallet.limits;
  const tokens = Math.floor(amount / L.creditsPerToken);
  const amountOk = amount >= L.minExportCredits && amount <= L.maxExportCredits
    && amount % L.creditsPerToken === 0 && amount <= props.credits;

  return <div className="notes-panel wallet-panel">
    <div className="notes-head">
      <b>Wallet</b>
      <span className="notes-prefs">
        {wallet.network === 'testnet' && <span className="wallet-badge">Testnet</span>}
        <button onClick={props.onClose}>Close</button>
      </span>
    </div>
    {notice && <div className="note wallet-notice">{notice}</div>}
    {error && <div className="note wallet-error" role="alert">{error}</div>}

    {!wallet.link && <>
      <div className="note wallet-explain">
        Link a Stellar wallet you already own to move credits out as {wallet.asset.code} tokens and back.
        Comrade only stores your public address and never asks for a secret key.
      </div>
      {!challenge && <div className="note">
        <span className="wallet-row">
          <input value={address} maxLength={56} placeholder="Public address (G…)" spellCheck={false}
            onChange={ev => setAddress(ev.target.value.trim().toUpperCase())} aria-label="Stellar public address" />
          {ext?.getAddress && <button disabled={busy} onClick={() => void useExtensionAddress()}>From wallet</button>}
          <button disabled={busy || !/^G[A-Z2-7]{55}$/.test(address)} onClick={() => void startLink()}>Link</button>
        </span>
      </div>}
      {challenge && <div className="note wallet-sign">
        <span>Sign this message in your wallet to prove you own {short(address)}:</span>
        <pre className="wallet-message">{challenge.message}</pre>
        {ext && <button disabled={busy} onClick={() => void signWithExtension()}>Sign with wallet extension</button>}
        <span className="wallet-row">
          <input value={signature} placeholder="…or paste the base64 signature" spellCheck={false}
            onChange={ev => setSignature(ev.target.value)} aria-label="Signature" />
          <button disabled={busy || signature.trim().length < 40} onClick={() => void run(() => finishLink(signature))}>Verify</button>
          <button disabled={busy} onClick={() => setChallenge(null)}>Cancel</button>
        </span>
      </div>}
    </>}

    {wallet.link && <>
      <div className="note">
        <span>Linked <code title={wallet.link.address}>{short(wallet.link.address)}</code></span>
        <span className="notes-prefs">
          <button disabled={busy} onClick={() => void run(async () => { await api.mmoWalletUnlink(); flash('Wallet unlinked.'); await refresh(); })}>Unlink</button>
        </span>
      </div>

      <div className="note wallet-export">
        <span>Export credits from this region</span>
        <span className="wallet-row">
          <input type="number" min={L.minExportCredits} max={Math.min(L.maxExportCredits, props.credits)} step={L.creditsPerToken}
            value={amount} onChange={ev => setAmount(Math.max(0, Math.floor(Number(ev.target.value) || 0)))} aria-label="Credits to export" />
          <span>= {tokens.toLocaleString()} {wallet.asset.code}</span>
          <button disabled={busy || !amountOk} onClick={() => {
            props.command({ t: 'bridgeExport', exportId: crypto.randomUUID(), credits: amount });
            flash('Export requested. The region debits it, then the tokens are sent to your wallet.');
            window.setTimeout(() => void refresh(), 1500);
          }}>Export</button>
        </span>
        <span className="wallet-fine">
          {L.creditsPerToken} credits per token. {L.minExportCredits.toLocaleString()}–{L.maxExportCredits.toLocaleString()} credits
          per export, up to {L.playerDailyExportCredits.toLocaleString()} a day. Exported tokens sit in your wallet and cannot be spent in game until you bring them back.
        </span>
      </div>

      <div className="note wallet-import">
        <span>Bring tokens back</span>
        <span className="wallet-fine">
          From your linked wallet, send {wallet.asset.code} to the issuer <code title={wallet.asset.issuer}>{short(wallet.asset.issuer)}</code>.
          Once the network confirms it, the credits show below to claim into the region you are in.
        </span>
      </div>
    </>}

    {wallet.claimable.length > 0 && <div className="notes-subhead">Ready to claim</div>}
    {wallet.claimable.map(c => (
      <div key={c.importId} className="note">
        <span>{c.credits.toLocaleString()} credits {c.source === 'refund' ? '(refund of a failed export)' : `from ${c.tokens.toLocaleString()} ${wallet.asset.code}`}</span>
        <span className="notes-prefs">
          <button disabled={busy} onClick={() => {
            props.command({ t: 'bridgeClaim', importId: c.importId });
            flash('Claim sent. The credits arrive in this region shortly.');
            window.setTimeout(() => void refresh(), 1500);
          }}>Claim here</button>
        </span>
      </div>
    ))}

    {wallet.exports.length > 0 && <div className="notes-subhead">Recent exports</div>}
    {wallet.exports.slice(0, 8).map(e => (
      <div key={e.exportId} className="note">
        <span>{e.credits.toLocaleString()} credits → {e.tokens.toLocaleString()} {wallet.asset.code}</span>
        <span className="notes-prefs" title={e.reason ?? ''}>
          {STATE_LABEL[e.state]}
          {e.txHash && <> · <a href={`https://stellar.expert/explorer/${wallet.network === 'testnet' ? 'testnet' : 'public'}/tx/${e.txHash}`}
            target="_blank" rel="noreferrer noopener">view</a></>}
        </span>
      </div>
    ))}
  </div>;
}
