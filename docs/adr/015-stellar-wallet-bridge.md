# ADR 015 — Stellar wallet bridge: bring-your-own-wallet export and import of persistent-world credits

Status: Proposed (beta/testnet only; mainnet gated by §10)
Date: 2026-12-04
Builds on ADR 011 (paid platform), ADR 013 (persistent world), DECISIONS.md DEC-2.2/DEC-2.6/DEC-OPEN-1

## Context

The owner wants the persistent-world economy to have a real on-chain backbone on the Stellar
network: players should be able to take what they have earned in their claimed area out of
the game as a digital asset, trade it with each other, and bring it back. Two first
proposals were rejected during design review because each one alone would pull the
platform into licensing:

- **Platform-created wallets, with the platform able to hand a user their private key.**
  If the platform can share a key, it holds that key. That is custody of client crypto-assets,
  which needs FCA cryptoasset registration in the UK, CASP authorisation under MiCA in the EU,
  and money-transmitter licensing in parts of the US. It also creates one breach that empties
  every wallet, and once a key has been exported nobody can prove who moved the funds.
- **Buying XLM for every sign-up and topping it up on subscription renewal.** This is the
  platform exchanging fiat for crypto on the user's behalf, and it turns a subscription into
  something that pays out tradeable value. That reads as an investment product, and if top-ups
  were ever funded by new subscribers it would look like a Ponzi structure.

The owner's direction after review: **stay as far from regulatory requirements as possible,
bring-your-own-wallet only, no per-player wallet unless it is the player's own.**

Two properties of the existing world make this tractable:

1. **Credits already live in exactly one authority.** In-region credits exist only in the
   Fusion sim (ADR 013 §2, DEC-2.2). Every change to them is a journaled input applied in
   journal order, exactly once, and reproduced by snapshot + journal replay.
2. **Barter already moves credits between players through that path** (`adjustCredits`,
   PW13), with the anti-laundering gate that an account must first harvest its starter
   grant (DEC-2.6/PW26).

## Decision

### 1. Non-custodial, bring-your-own-wallet only

- The platform **never creates, generates, stores, receives or shares a player's key**. A
  player links a Stellar account they already control (Freighter, LOBSTR, xBull, any SEP-53
  capable wallet). The service stores the public address only.
- Players **without** a linked wallet play exactly as today. Nothing on-chain exists for them.
- The platform **never exchanges fiat for crypto**, never buys XLM for anyone and never pays
  out XLM. Players pay their own network fees and fund their own trustline reserve.
- **Subscriptions buy gameplay, never tokens.** No subscription tier mints, grants or tops up
  the bridged asset. A paid-tier in-game allowance remains the owner's open decision
  DEC-OPEN-1 and, if granted, is in-game credits, which become exportable only through the
  normal harvest gate. This ADR adds DEC-OPEN-5 for that question.
- Players trade with each other **on Stellar directly** (the built-in DEX, path payments, or
  any wallet), signing their own transactions. The platform runs no order book and holds no
  escrow for player-to-player trades.

### 2. One platform asset, three platform accounts

| Account | Temperature | Holds | Signs |
|---|---|---|---|
| **Issuer** | Cold: multisig, hardware-backed keys held by separate people | nothing (an issuer cannot hold its own asset) | Minting to the distribution account only: a manual, multi-party ceremony |
| **Distribution** | Hot: service secret | The export float: about one day of expected exports, never more than the global daily cap | Export payments (the only routine signing) |
| **Authorizer** | Hot signer **on the issuer**, weight ≥ low threshold and < medium threshold | n/a | Trustline authorization only. It cannot mint, because payments need medium threshold |

- Asset: one fungible code (default `CMRD`, configurable), issued with `AUTH_REQUIRED`,
  `AUTH_REVOCABLE` and `AUTH_CLAWBACK_ENABLED`. Only trustlines the platform authorizes can
  hold it. That gives a sanctions/fraud control point, and exploit proceeds can be clawed
  back.
- **Imports are payments back to the issuer**, which on Stellar **burns** the asset. The cold
  key never signs routine traffic, and a returned token can never be re-spent.
- **Blast radius of a hot-key compromise** = the distribution float. The authorizer key alone
  cannot create value. Float top-ups are a manual cold-issuer ceremony, so a drained float
  stops exports, not the game.
- Any revenue the platform ever takes in crypto goes to a separate cold treasury account.
  Platform funds and player-facing float are never the same account.

### 3. Exchange rate and units

`rules.bridge.creditsPerToken` (tunable, default 100) fixes the rate. The bridge moves whole
tokens only: an export amount in credits must be a multiple of the rate. The token is
displayed as a whole-unit amount (Stellar's 7 decimal places are unused). The rate is
platform policy, not a market price. Players set prices among themselves on-chain.

### 4. The one-place rule (no double spend)

**A unit of value is either in the game (sim credits) or on-chain (tokens), never both.** The
wallet balance is **not** mirrored live into the game. If it were, a player could spend
credits in the game and sell the same value on the DEX. Crossing is an explicit, journaled move:

- **Export**: the sim debits first (all-or-nothing). The token is paid only after the debit
  is durable.
- **Import**: the chain burns first (payment to issuer, confirmed). The credit is claimable in
  the game only after the burn is observed.

Displaying the wallet's on-chain balance in the UI is fine. It is labelled as on-chain and
never counted as spendable.

### 5. Export state machine (game to chain)

```
                 world action bridgeExport (journaled, in-region)
                              │
                       PENDING_DEBIT ──sim rejects (insufficient)──▶ REJECTED
                              │ sim bridgeDebit succeeded (sim-authoritative receipt)
                           DEBITED ◀───────────── timebound expired, not on ledger
                              │ worker builds + stores signed tx (hash, maxTime)
                          SUBMITTING
                    ┌─────────┴──────────┐
        on ledger, success          on ledger, failed / permanent error
               │                         │
           COMPLETED                PAYOUT_FAILED ──▶ refund credit claim (import row, source=refund)
```

- **The debit is decided by the sim, not by the request handler.** The handler validates
  (linked wallet, caps, harvest gate, not newcomer or recovering, available credits) and
  journals a Fusion `bridgeDebit {slot, amount, ref}`. The sim applies it **all-or-nothing**
  at the tick boundary and queues a receipt (`walletEvents`). The runner drains receipts into
  `bridge_export` (`PENDING_DEBIT → DEBITED | REJECTED`). Receipts are **serialized in
  snapshots**, exactly like PW34 capture receipts, so a crash between the tick and the drain
  cannot lose them. Replay regenerates the same receipt deterministically, and the transition
  is guarded on `state = 'PENDING_DEBIT'`, so redelivery is a no-op. A production tick that
  spends credits between the request and the debit can therefore only cause a clean
  `REJECTED`, never a partial debit.
- **Exactly-once payout uses timebounds, not memo scanning.** Before submitting, the worker
  stores the signed transaction's hash and `maxTime` (≈2 min) on the row (`SUBMITTING`).
  On retry or restart it asks Horizon for that hash:
  - found and successful → `COMPLETED`;
  - found and failed → classified: transient goes back to `DEBITED`, permanent goes to
    `PAYOUT_FAILED`;
  - not found and the ledger close time is past `maxTime` → the transaction can never land,
    so the row returns to `DEBITED` and a new transaction is built;
  - not found and still inside `maxTime` → wait.

  No path can pay twice. The memo is `MEMO_HASH(sha256(exportId))` so any payment is
  traceable to its row.
- **PAYOUT_FAILED never strands value.** It writes a refund row into `bridge_import`
  (`source = 'refund'`, `CONFIRMED`), which the player claims back into any region like an
  import.

### 6. Import state machine (chain to game)

```
issuer payment observed (Horizon cursor) ──from linked address──▶ CONFIRMED ──bridgeClaim──▶ CLAIMING ──sim receipt──▶ CREDITED
                                          └─from unknown address─▶ UNMATCHED (ops review; value is burned)
```

- The watcher reads payments **into the issuer** for our asset from a persisted Horizon
  cursor. Each `(tx_hash, op_index)` is unique, so re-reading is harmless. The cursor advances
  in the same transaction as the rows it covers.
- The sender address identifies the player (their linked wallet), so no memo is needed.
  Payments from an address not linked at the time become `UNMATCHED`. They are not
  auto-credited: the value is already burned, and ops resolve them manually.
- The player chooses which region (compound) receives the credits by issuing the world action
  `bridgeClaim {importId}` there. The handler moves the row `CONFIRMED → CLAIMING` in the
  journal transaction, so two claims cannot both win. It then journals the Fusion
  `bridgeCredit {slot, amount, ref}`. The drained receipt moves the row to `CREDITED`.
- Credits from an import **do not count as harvested**. Without that rule, buying tokens on
  the DEX and importing them would open the outbound harvest gate and let a fresh account
  launder value.

### 7. Wallet linking (SEP-53)

1. `POST /api/mmo/wallet/challenge {address}` returns a one-time message naming the site,
   the player, the address, a nonce and a 5-minute expiry. It is stored server-side.
2. The wallet signs it (`signMessage`, SEP-53: ed25519 over
   `sha256("Stellar Signed Message:\n" + message)`).
3. `POST /api/mmo/wallet/verify {challengeId, signature}` verifies the signature against the
   address with Node's own ed25519 (no third-party crypto), consumes the challenge, screens
   the address, and links it.

Rules:

- One active wallet per player, and one active player per address.
- **Unlink or relink is refused while any export is between `PENDING_DEBIT` and
  `SUBMITTING`.**
- A new link starts a **24-hour export cooldown**, so a hijacked account cannot be pointed at
  a fresh wallet and emptied at once.
- Registered accounts only: guests can't own a persistent base, so they can't link either
  (DEC-IMPL-14).

### 8. Limits (rules profile `bridge`, all tunable)

| Limit | Default |
|---|---|
| `creditsPerToken` | 100 |
| `minExportCredits` | 1,000 |
| `maxExportCredits` (per request) | 50,000 |
| `playerDailyExportCredits` (rolling 24 h, all non-rejected exports) | 100,000 |
| `globalDailyExportCredits` (rolling 24 h, whole world) | 5,000,000 |
| `linkCooldownMs` | 24 h |

The export gate also requires:

- the starter grant harvested (the PW26 rule, reused);
- not newcomer-protected and not recovering, because recovery credits are a hardship grant
  (DEC-2.6), not earnings;
- an authorized trustline when the payout runs. A missing trustline becomes `PAYOUT_FAILED`
  and an automatic refund.

### 9. Screening

Every address is screened at link time and again before each payout through an
`AddressScreen` interface. The beta ships a static deny list (`STELLAR_DENYLIST`). **A real
sanctions-screening provider must be wired in before mainnet** (§10). A screened-out address
is unlinked, its pending payouts are refunded in-game, and its trustline authorization is
revoked.

### 10. Rollout and the mainnet gate

- `MMO_STELLAR_BRIDGE=1` enables the bridge, which needs the MMO database. It is **off by
  default and off in production** (ADR 013 §4).
- `STELLAR_NETWORK=testnet` is the default. `public` additionally needs
  `MMO_STELLAR_ALLOW_PUBLIC=1`, and the service refuses to start otherwise.
- **Mainnet is blocked until all of the following are true:**
  1. A crypto-specialist legal opinion on this exact model: asset classification, MiCA/UK
     financial promotions, gambling (chance-based yields), and consumer terms.
  2. A real screening provider is behind `AddressScreen`.
  3. Terms, privacy notice and in-product risk wording are reviewed.
  4. The app-store posture is decided. Export, import and linking may need to be web-only.
  5. The cold issuer ceremony is rehearsed (key holders, recovery, float top-up runbook).
  6. Reconciliation (§11) has run clean on testnet for at least two weeks.

### 11. Reconciliation invariant

At any time, in exact stroops (10⁷ per token, so DEX trading in fractions can't skew it):

`Σ completed exports − Σ observed burns (matched, unmatched and dust)`
`= asset held outside platform accounts`
`= outstanding supply (accounts, claimable balances, pools, contracts) − distribution float`.

The worker computes the left-hand side from Postgres and the right-hand side from Horizon,
and records the result in `bridge_state.reconcile`. It only compares when no payout is
`SUBMITTING`, because a landed-but-unrecorded payout would show as a false difference. A
non-zero difference on three consecutive runs pauses new payouts and new exports
(`bridge_state.paused`) until ops clear it. The extra runs absorb watcher cursor lag.

Imports credit whole tokens only. A fractional remainder is burned dust, recorded exactly
for reconciliation. A burn smaller than one token is recorded `UNMATCHED`.

## Out of scope for this ADR (deliberately)

- Per-player wallets of any kind, key export or recovery services.
- Fiat on-ramps and off-ramps, XLM purchase, and any conversion by the platform.
- Subscription-funded token grants (DEC-OPEN-5).
- Unique-asset deeds for buildings and vehicles in a claimed area. A natural phase 2, as
  non-fungible ownership records rather than value tokens, with their own ADR.
- A platform-run order book or escrow for player trades.
- Putting resource accrual on-chain. The sim ticks at 15 Hz and hibernates; the chain is only
  ever touched at the two crossing points.

## Consequences

- New `mmo` migration v27 (v21 on main before the beta merge): `wallet_link`, `wallet_challenge`, `bridge_export`,
  `bridge_import`, `bridge_state`, plus operation kinds `BRIDGE_EXPORT` and `BRIDGE_IMPORT`.
- New Fusion commands `bridgeDebit` and `bridgeCredit` (persistent profile only, inert in
  classic) and a `walletEvents` receipt feed serialized in snapshots. Classic determinism is
  untouched.
- New world actions `bridgeExport` and `bridgeClaim` on `comrade.mmo.v1`.
- New background worker (payout + import watcher + reconciliation) that runs only when the
  bridge is enabled.
- Optional dependency `@stellar/stellar-sdk`, loaded lazily only when the bridge is enabled,
  for transaction building and Horizon access. Wallet-link verification uses `node:crypto`.
- Hot secrets (`STELLAR_DISTRIBUTION_SECRET`, `STELLAR_AUTHORIZER_SECRET`) are beta-scoped
  secrets like every other beta credential. The issuer's keys never touch a server.
