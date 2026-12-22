// MMO schema migrations. Numbered, append-only — never edit a shipped version; add the
// next. Mirrors the conventions of ../db.ts (embedded SQL so it survives the container
// build, one transaction per migration).
//
// Scope per COMRADE 18 §2.2: durable records are world membership, alliances, shield
// and power-up inventories, trade offers, ladder, cross-region transfers, region
// journal and snapshots. In-region units/buildings/credits live in the Fusion sim;
// mmo.asset_ledger is the append-only audit of ownership-affecting causes.
export const MMO_MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'worlds, regions, players, alliances, compounds, inventories, journal, operations, ledger, transfers, offers, ladder, recovery, settlements',
    sql: `
    create table world (
      world_id               uuid primary key,
      ruleset_id             text not null,
      ruleset_version        integer not null check (ruleset_version > 0),
      pack_revision          text not null,
      engine_artifact_sha256 text not null,
      capabilities           jsonb not null default '{}'::jsonb,
      decisions              jsonb not null default '{}'::jsonb,
      created_at             timestamptz not null default clock_timestamp()
    );

    create table world_member (
      world_id   uuid not null references world(world_id),
      player_id  uuid not null,
      joined_at  timestamptz not null default clock_timestamp(),
      primary key (world_id, player_id)
    );

    -- Authentication identity (account_id) stays separate from the display name.
    create table player (
      player_id    uuid primary key,
      account_id   uuid not null unique,
      display_name text not null,
      created_at   timestamptz not null default clock_timestamp()
    );
    create index player_display_name_idx on player (lower(display_name));

    -- One fenced writer per region; the epoch increments on every ownership change.
    create table region (
      region_id               uuid primary key,
      world_id                uuid not null references world(world_id),
      label                   text not null default '',
      seed                    jsonb not null default '{}'::jsonb,
      authority_epoch         bigint not null default 0 check (authority_epoch >= 0),
      owner_worker_id         uuid,
      lease_expires_at        timestamptz,
      last_committed_seq      bigint not null default 0 check (last_committed_seq >= 0),
      last_committed_tick     bigint not null default 0 check (last_committed_tick >= 0),
      lifecycle               text not null default 'recovering'
        check (lifecycle in ('recovering', 'active', 'quiescent', 'failed')),
      ruleset_version         text not null,
      engine_artifact_sha256  text not null,
      created_at              timestamptz not null default clock_timestamp()
    );
    create index region_world_idx on region (world_id);

    create table alliance (
      alliance_id     uuid primary key,
      world_id        uuid not null references world(world_id),
      name            text not null,
      owner_player_id uuid not null,
      max_members     integer not null default 10 check (max_members between 1 and 50),
      created_at      timestamptz not null default clock_timestamp(),
      disbanded_at    timestamptz
    );

    create table alliance_member (
      alliance_id uuid not null references alliance(alliance_id),
      player_id   uuid not null,
      role        text not null default 'member' check (role in ('leader', 'officer', 'member')),
      joined_at   timestamptz not null default clock_timestamp(),
      left_at     timestamptz,
      primary key (alliance_id, player_id)
    );
    -- A player belongs to at most one alliance at a time.
    create unique index alliance_member_one_active on alliance_member (player_id) where left_at is null;

    -- Durable compound identity. The compound's sim state (buildings, queues) lives in
    -- the region snapshot/journal; this row only anchors who owns it and where.
    create table compound (
      compound_id uuid primary key,
      player_id   uuid not null,
      region_id   uuid not null references region(region_id),
      state       text not null default 'active'
        check (state in ('active', 'packed', 'in_transit', 'destroyed')),
      created_at  timestamptz not null default clock_timestamp(),
      updated_at  timestamptz not null default clock_timestamp()
    );
    create index compound_player_live_idx on compound (player_id) where state <> 'destroyed';

    -- Shield hours and power-ups are Postgres-authoritative inventories. The free
    -- nightly allowance and earned shields are separate rows so they can never be
    -- conflated (COMRADE 18 §3).
    create table shield_balance (
      player_id         uuid not null,
      kind              text not null check (kind in ('nightly', 'earned')),
      seconds_remaining bigint not null default 0 check (seconds_remaining >= 0),
      generation        bigint not null default 0 check (generation >= 0),
      updated_at        timestamptz not null default clock_timestamp(),
      primary key (player_id, kind)
    );

    create table powerup_balance (
      player_id uuid not null,
      kind      text not null,
      count     bigint not null default 0 check (count >= 0),
      updated_at timestamptz not null default clock_timestamp(),
      primary key (player_id, kind)
    );

    -- Durable protection record per compound, mirroring the comrade.mmo.v1 contract
    -- state machine. Times are epoch milliseconds (bigint), matching the wire counters.
    create table protection_record (
      compound_id       uuid primary key,
      player_id         uuid not null,
      kind              text not null check (kind in ('NEWCOMER', 'OFFLINE_EARNED', 'RECOVERY')),
      status            text not null check (status in ('armed', 'active', 'ended')),
      generation        bigint not null default 0 check (generation >= 0),
      armed_seconds     bigint not null default 0 check (armed_seconds >= 0),
      online_ms         bigint not null default 0 check (online_ms >= 0),
      online_since_ms   bigint check (online_since_ms >= 0),
      lapse_at_ms       bigint check (lapse_at_ms >= 0),
      started_at_ms     bigint check (started_at_ms >= 0),
      ends_at_ms        bigint check (ends_at_ms >= 0),
      milestone_power   bigint not null default 0 check (milestone_power >= 0),
      milestone_barracks bigint not null default 0 check (milestone_barracks >= 0),
      updated_at        timestamptz not null default clock_timestamp()
    );
    create index protection_player_idx on protection_record (player_id);

    -- Free-price barter offers. payload is the canonical comrade.mmo.v1 BarterOffer;
    -- acceptance is an economy_operation, never a client assertion.
    create table trade_offer (
      offer_id       uuid primary key,
      region_id      uuid not null references region(region_id),
      from_player_id uuid not null,
      to_player_id   uuid not null,
      payload        jsonb not null,
      status         text not null default 'open'
        check (status in ('open', 'accepted', 'declined', 'cancelled', 'expired', 'settled')),
      created_at     timestamptz not null default clock_timestamp(),
      expires_at     timestamptz not null,
      resolved_at    timestamptz,
      operation_id   uuid,
      check (from_player_id <> to_player_id)
    );
    create index trade_offer_inbox_idx on trade_offer (to_player_id) where status = 'open';

    create table ladder_entry (
      player_id   uuid primary key,
      rating      bigint not null default 1000 check (rating >= 0),
      wins        bigint not null default 0 check (wins >= 0),
      losses      bigint not null default 0 check (losses >= 0),
      peak_rating bigint not null default 1000 check (peak_rating >= 0),
      updated_at  timestamptz not null default clock_timestamp()
    );

    -- Cross-region asset transfer state machine. At most one live transfer may exist
    -- per stable asset identity, so two regions can never both claim it.
    create table region_transfer (
      transfer_id       uuid primary key,
      entity_id         uuid not null,
      source_region_id  uuid not null references region(region_id),
      dest_region_id    uuid not null references region(region_id),
      state             text not null default 'PREPARED' check (state in
        ('PREPARED', 'SOURCE_RELEASED', 'DESTINATION_ACCEPTED', 'COMPLETED', 'CANCELLED', 'RECOVERY_REQUIRED')),
      payload           jsonb not null default '{}'::jsonb,
      source_epoch      bigint,
      created_at        timestamptz not null default clock_timestamp(),
      updated_at        timestamptz not null default clock_timestamp(),
      completed_at      timestamptz,
      check (source_region_id <> dest_region_id)
    );
    create unique index region_transfer_one_live on region_transfer (entity_id)
      where state in ('PREPARED', 'SOURCE_RELEASED', 'DESTINATION_ACCEPTED', 'RECOVERY_REQUIRED');

    -- Every simulation-affecting input is journaled here first (journal-first). The
    -- intent row records what the client asked for; the event row is the ordered
    -- authoritative input the sim replays.
    create table command_intent (
      player_id       uuid not null,
      command_id      uuid not null,
      region_id       uuid not null references region(region_id),
      payload_sha256  text not null,
      command_kind    text not null,
      request         jsonb not null,
      status          text not null default 'received' check (status in
        ('received', 'accepted', 'committed_pending_application', 'applied', 'rejected')),
      result          jsonb,
      created_at      timestamptz not null default clock_timestamp(),
      updated_at      timestamptz not null default clock_timestamp(),
      primary key (player_id, command_id)
    );

    -- The durable cause of every committed world operation. Retries deduplicate on
    -- operation_id and must present the identical canonical action.
    create table economy_operation (
      operation_id          uuid primary key,
      region_id             uuid not null references region(region_id),
      authority_epoch       bigint not null check (authority_epoch > 0),
      simulation_tick       bigint not null check (simulation_tick >= 0),
      kind                  text not null check (kind in
        ('SELL_REFUND', 'PACK', 'UNPACK', 'DEPLOY', 'BARTER', 'SELECT_PROTECTION',
         'SHIELD_CONSUME', 'NEWCOMER_SPAWN', 'RECOVERY_GRANT', 'RECOVERY_TRANSITION',
         'SALVAGE_SPAWN', 'SITE_CAPTURE', 'LADDER_AWARD', 'DEFEAT')),
      canonical_action      jsonb not null,
      authoritative_result  jsonb,
      committed_at          timestamptz not null default clock_timestamp(),
      runner_applied_at     timestamptz,
      applied_result        jsonb
    );
    create index economy_operation_region_idx on economy_operation (region_id, committed_at);

    -- Append-only ownership ledger: one row per asset touched by an operation. This is
    -- the audit trail that makes a sale a destruction, a pack a form change and a
    -- barter an ownership change distinguishable forever.
    create table asset_ledger (
      ledger_id        bigserial primary key,
      operation_id     uuid not null references economy_operation(operation_id),
      entity_id        uuid not null,
      region_id        uuid not null references region(region_id),
      kind             text not null check (kind in
        ('SELL_REFUND', 'PACK', 'UNPACK', 'DEPLOY', 'BARTER', 'DESTROY', 'SPAWN',
         'TRANSFER_OUT', 'TRANSFER_IN', 'SALVAGE')),
      from_owner       uuid,
      to_owner         uuid,
      physical_state   text not null check (physical_state in
        ('deployed', 'packed', 'cargo', 'in_transit', 'destroyed', 'salvaged')),
      engine_entity_key text,
      detail           jsonb not null default '{}'::jsonb,
      created_at       timestamptz not null default clock_timestamp()
    );
    -- An operation records each asset at most once per kind: retries cannot duplicate.
    create unique index asset_ledger_once on asset_ledger (operation_id, entity_id, kind);
    create index asset_ledger_entity_idx on asset_ledger (entity_id, ledger_id);

    -- The ordered region journal. (region_id, event_seq) is the durable tail; the sim's
    -- last applied position is tracked separately on snapshots.
    create table region_event (
      region_id        uuid not null references region(region_id),
      event_seq        bigint not null check (event_seq > 0),
      authority_epoch  bigint not null check (authority_epoch > 0),
      simulation_tick  bigint not null check (simulation_tick >= 0),
      event_id         uuid not null unique,
      event_kind       text not null check (event_kind in
        ('command', 'scheduled', 'protection', 'operation', 'transfer', 'world')),
      operation_id     uuid,
      payload          jsonb not null,
      created_at       timestamptz not null default clock_timestamp(),
      primary key (region_id, event_seq)
    );
    create index region_event_kind_idx on region_event (region_id, event_kind, event_seq);

    -- Recovery snapshots. last_applied_seq is what the snapshot bytes actually
    -- represent; last_committed_seq is the durable journal tail at capture time. They
    -- are deliberately distinct (COMRADE 14 §6).
    create table region_snapshot (
      snapshot_id            uuid primary key,
      region_id              uuid not null references region(region_id),
      authority_epoch        bigint not null check (authority_epoch > 0),
      last_applied_seq       bigint not null check (last_applied_seq >= 0),
      last_committed_seq     bigint not null check (last_committed_seq >= last_applied_seq),
      tick                   bigint not null check (tick >= 0),
      engine_artifact_sha256 text not null,
      ruleset_version        text not null,
      format                 text not null,
      payload                bytea not null,
      payload_sha256         text not null,
      created_at             timestamptz not null default clock_timestamp()
    );
    create index region_snapshot_region_idx on region_snapshot (region_id, last_applied_seq desc);

    -- Transactional outbox: written in the same transaction as its source event.
    create table outbox (
      outbox_id     bigserial primary key,
      event_id      uuid not null unique,
      region_id     uuid not null,
      event_seq     bigint not null,
      topic         text not null,
      payload       jsonb not null,
      available_at  timestamptz not null default clock_timestamp(),
      lease_owner   uuid,
      lease_until   timestamptz,
      attempts      integer not null default 0 check (attempts >= 0),
      delivered_at  timestamptz,
      foreign key (region_id, event_seq) references region_event(region_id, event_seq)
    );
    create index outbox_pending_idx on outbox (available_at, outbox_id) where delivered_at is null;

    -- Durable scheduled jobs (shield expiry, build completion, transfer arrival). A
    -- claimed row routes to region authority; claiming alone applies nothing.
    create table scheduled_job (
      job_id           uuid primary key,
      region_id        uuid not null references region(region_id),
      kind             text not null,
      due_at_ms        bigint not null check (due_at_ms >= 0),
      generation       bigint not null default 0 check (generation >= 0),
      payload          jsonb not null default '{}'::jsonb,
      state            text not null default 'pending' check (state in ('pending', 'claimed', 'done', 'cancelled')),
      claimed_by       uuid,
      claimed_until_ms bigint,
      created_at       timestamptz not null default clock_timestamp()
    );
    create index scheduled_job_due_idx on scheduled_job (region_id, due_at_ms) where state = 'pending';

    -- At most one live recovery episode per player; the MCV grant is bound and is
    -- never re-issued while an episode is active (COMRADE 18 §3 anti-abuse).
    create table recovery_episode (
      episode_id              uuid primary key,
      player_id               uuid not null,
      world_id                uuid not null references world(world_id),
      region_id               uuid not null references region(region_id),
      compound_id             uuid,
      status                  text not null default 'active' check (status in ('active', 'completed', 'abandoned')),
      mcv_granted_operation   uuid,
      created_at              timestamptz not null default clock_timestamp(),
      ended_at                timestamptz
    );
    create unique index recovery_episode_one_active on recovery_episode (player_id) where status = 'active';

    -- Newcomer settlement: at most one per player, ever.
    create table settlement (
      settlement_id uuid primary key,
      player_id     uuid not null unique,
      world_id      uuid not null references world(world_id),
      region_id     uuid not null references region(region_id),
      faction       text not null,
      cell_x        integer not null,
      cell_y        integer not null,
      created_at    timestamptz not null default clock_timestamp()
    );

    -- Idempotency receipts for Postgres-authoritative grants (shield hours, ladder
    -- adjustments outside a region operation, recovery MCVs). A retried transaction
    -- presents the same effect_key and changes nothing.
    create table effect_receipt (
      effect_key    text primary key,
      operation_id  uuid,
      kind          text not null,
      created_at    timestamptz not null default clock_timestamp()
    );
    `,
  },
  {
    version: 2,
    name: 'journal application receipts',
    sql: `
    -- Journal-first application tracking (PW06): a committed input is marked applied
    -- exactly once, with its authoritative result, in the same transaction as any
    -- PostgreSQL-side effects. Replays see applied_at and change nothing.
    alter table region_event
      add column applied_at timestamptz,
      add column application_result jsonb;
    create index region_event_unapplied_idx on region_event (region_id, event_seq)
      where applied_at is null;
    `,
  },
  {
    version: 3,
    name: 'region scheduler durability',
    sql: `
    -- PW07: durable offline scheduling. started_at_ms anchors wall-clock to sim ticks
    -- so a restarted region can reconstruct due work without a browser. Job attempts,
    -- last error and an optional dedupe key give claiming/retry/duplicate suppression.
    alter table region add column started_at_ms bigint;
    -- PW07 lifecycle adds checkpointing/inactive alongside the PW05 set.
    alter table region drop constraint region_lifecycle_check;
    alter table region add constraint region_lifecycle_check
      check (lifecycle in ('recovering', 'active', 'quiescent', 'checkpointing', 'inactive', 'failed'));
    alter table scheduled_job
      add column attempts integer not null default 0 check (attempts >= 0),
      add column last_error text,
      add column dedupe_key text;
    create unique index scheduled_job_dedupe_idx on scheduled_job (region_id, dedupe_key)
      where dedupe_key is not null;
    `,
  },
  {
    version: 4,
    name: 'quiescent accrual journal kind',
    sql: `
    -- PW22: hibernation wake applies the quiescent interval (capped harvest accrual
    -- plus arithmetic queue completion) as one journaled 'accrual' event, so the
    -- advance is exactly-once across crash and replay like every other input.
    alter table region_event drop constraint region_event_event_kind_check;
    alter table region_event add constraint region_event_event_kind_check
      check (event_kind in
        ('command', 'scheduled', 'protection', 'operation', 'transfer', 'accrual', 'world'));
    `,
  },
  {
    version: 5,
    name: 'player power score',
    sql: `
    -- PW23: per-world-member power score, recomputed by the region runner from
    -- live asset totals at each checkpoint. Drives frontier spawn bands and the
    -- anti-snowball mismatch rule; 0 means not yet scored.
    alter table world_member
      add column power_score bigint not null default 0 check (power_score >= 0);
    `,
  },
  {
    version: 6,
    name: 'alliance permissions, presence and caretaker preference',
    sql: `
    -- PW09: registered-account presence (online count + last-seen), the owner
    -- opt-in caretaker auto-repair flag, explicit per-member alliance
    -- permissions and a stable numeric ally key the sim mirrors. The v1
    -- alliance/alliance_member tables (soft-delete via left_at, disbanded_at,
    -- owner_player_id, max_members) are extended, not replaced.
    alter table player
      add column online_count integer not null default 0 check (online_count >= 0),
      add column online_since_ms bigint,
      add column offline_since_ms bigint,
      add column last_seen_ms bigint,
      add column auto_repair boolean not null default false;

    alter table alliance add column ally_key bigint;
    create sequence alliance_ally_key_seq;
    alter table alliance alter column ally_key set default nextval('alliance_ally_key_seq');
    update alliance set ally_key = nextval('alliance_ally_key_seq') where ally_key is null;
    alter table alliance alter column ally_key set not null;
    create unique index alliance_ally_key_idx on alliance (ally_key);
    create unique index alliance_world_name_idx on alliance (world_id, lower(name))
      where disbanded_at is null;

    alter table alliance_member
      add column permissions jsonb not null default
        '{"station":false,"reinforce":false,"trade":false,"unitTransfer":false}'::jsonb;

    create table alliance_invite (
      alliance_id uuid not null references alliance(alliance_id),
      player_id   uuid not null references player(player_id),
      invited_by  uuid not null references player(player_id),
      created_at  timestamptz not null default clock_timestamp(),
      primary key (alliance_id, player_id)
    );
    create index alliance_invite_player_idx on alliance_invite (player_id);
    `,
  },
  {
    version: 7,
    name: 'shield daily accounting',
    sql: `
    -- PW10: the free nightly allowance refreshes at a fixed daily reset and never
    -- carries over; earned income is capped per day (COMRADE 18 §3.2/§3.4). The day
    -- anchors make both lazy-resettable without a cron: an absent or stale anchor
    -- means the full daily grant is available again.
    alter table shield_balance
      add column nightly_day date,
      add column earned_day date,
      add column earned_today_seconds bigint not null default 0 check (earned_today_seconds >= 0);

    -- One compound can hold a NEWCOMER record and an OFFLINE_EARNED record at
    -- once (PW10 shields + PW11 settlement protection); key on both.
    alter table protection_record drop constraint protection_record_pkey;
    alter table protection_record add primary key (compound_id, kind);

    -- Wall-clock instant the current armed selection began. A shield can only
    -- start at max(offline grace end, armed_at): a player who has been offline
    -- for hours must still get the full selected duration from when they armed.
    alter table protection_record add column armed_at_ms bigint check (armed_at_ms >= 0);
    `,
  },
  {
    version: 8,
    name: 'newcomer settlement protection state',
    sql: `
    -- PW11: the one-hour setup protection is player-scoped (it must cover the
    -- starter force before any construction yard exists), so its durable state
    -- lives on the settlement row as a serialized comrade.mmo.v1 ProtectionRecord
    -- (kind NEWCOMER). NULL means the settlement predates protection tracking.
    alter table settlement add column protection jsonb;
    `,
  },
  {
    version: 9,
    name: 'notifications and away report',
    sql: `
    -- PW25 (COMRADE 18 §3.10): opt-in, rate-limited notifications plus the
    -- offline timeline. A notification row is the durable event; delivery is
    -- per-channel and recorded separately so unsubscribing is auditable.
    create table notification (
      notification_id uuid primary key,
      player_id       uuid not null references player(player_id),
      region_id       uuid references region(region_id),
      kind            text not null,
      payload         jsonb not null default '{}'::jsonb,
      -- Producer-chosen dedupe scope (e.g. 'attack:<compound>:<window>'). The
      -- unique index makes raise idempotent: repeated damage in one window
      -- produces exactly one row.
      dedupe_key      text not null,
      deliver_after   timestamptz not null,
      created_at      timestamptz not null default clock_timestamp(),
      delivered_at    timestamptz,
      read_at         timestamptz
    );
    create unique index notification_dedupe_idx on notification (player_id, dedupe_key);
    create index notification_pending_idx on notification (deliver_after) where delivered_at is null;
    create index notification_player_idx on notification (player_id, created_at desc);

    -- One row per channel the player has an explicit preference for; a missing
    -- row means the channel default (off — nothing sends without opt-in).
    create table notification_pref (
      player_id  uuid not null references player(player_id),
      channel    text not null check (channel in ('inapp','email','push')),
      enabled    boolean not null,
      updated_at timestamptz not null default clock_timestamp(),
      primary key (player_id, channel)
    );

    -- Web-push subscriptions (PW25: sent via VAPID when COMRADE_VAPID_* is
    -- configured; rows are inert until then).
    create table push_subscription (
      subscription_id uuid primary key,
      player_id        uuid not null references player(player_id),
      endpoint         text not null unique,
      keys             jsonb not null,
      created_at       timestamptz not null default clock_timestamp()
    );
    create index push_subscription_player_idx on push_subscription (player_id);

    -- Per-channel delivery audit: one row per attempted channel delivery.
    create table notification_delivery (
      delivery_id     bigserial primary key,
      notification_id uuid not null references notification(notification_id),
      channel         text not null check (channel in ('inapp','email','push')),
      status          text not null check (status in ('sent','skipped','failed')),
      detail          text not null default '',
      attempted_at    timestamptz not null default clock_timestamp()
    );
    create index notification_delivery_idx on notification_delivery (notification_id);

    -- The start of the most recent offline stretch. offline_since_ms clears on
    -- reconnect, but the away report needs the window after the player returns.
    alter table player add column last_offline_since_ms bigint check (last_offline_since_ms >= 0);
    `,
  },
  {
    version: 10,
    name: 'ladder boards',
    sql: `
    -- PW24 (COMRADE 18 §3.9): individual and alliance ladder boards. Points are
    -- never stored by formula outside the sim — every award is a journaled
    -- LADDER_AWARD economy_operation, and this table is the materialized read
    -- model. 'all' is all-time; '30d' is the rolling window, refreshed per
    -- subject from the journal on each award so it can never drift.
    create table ladder_board (
      world_id    uuid not null references world(world_id),
      board       text not null check (board in ('player', 'alliance')),
      subject_id  uuid not null,
      period      text not null check (period in ('30d', 'all')),
      points      bigint not null default 0 check (points >= 0),
      updated_at  timestamptz not null default clock_timestamp(),
      primary key (world_id, board, subject_id, period)
    );
    create index ladder_board_rank_idx on ladder_board (world_id, board, period, points desc);
    `,
  },
  {
    version: 11,
    name: 'signup signals',
    sql: `
    -- PW26 (COMRADE 18): one persistent-world owner per registered account
    -- already holds via player.account_id unique; this table records the
    -- sign-up signals ops needs to investigate duplicate accounts — hashed
    -- client IP, user agent, and entry channel, captured once at first mmo
    -- player creation. Raw IPs are never stored.
    create table signup_signal (
      player_id   uuid primary key references player(player_id),
      account_id  uuid not null,
      kind        text not null check (kind in ('account', 'guest')),
      ip_hash     text,
      user_agent  text,
      created_at  timestamptz not null default clock_timestamp()
    );
    create index signup_signal_account_idx on signup_signal (account_id);
    create index signup_signal_ip_idx on signup_signal (ip_hash) where ip_hash is not null;
    `,
  },
  {
    version: 12,
    name: 'region transfer operations',
    sql: `
    -- PW18: cross-region asset movement is one durable protocol. A single
    -- REGION_TRANSFER economy_operation anchors the transfer; the source and
    -- destination runners each append their TRANSFER_OUT / TRANSFER_IN asset
    -- ledger rows against it (those kind values already exist in the ledger).
    alter table economy_operation drop constraint if exists economy_operation_kind_check;
    alter table economy_operation add constraint economy_operation_kind_check check (kind in
      ('SELL_REFUND', 'PACK', 'UNPACK', 'DEPLOY', 'BARTER', 'SELECT_PROTECTION',
       'SHIELD_CONSUME', 'NEWCOMER_SPAWN', 'RECOVERY_GRANT', 'RECOVERY_TRANSITION',
       'SALVAGE_SPAWN', 'SITE_CAPTURE', 'LADDER_AWARD', 'DEFEAT', 'REGION_TRANSFER'));
    `,
  },
  {
    version: 13,
    name: 'player objectives',
    sql: `
    -- PW19: daily/weekly objectives. Rows are generated lazily per player per
    -- period; progress is bumped by the journaled systems that prove the act
    -- (site capture, settled barter, completed transfer, packed-building
    -- redeploy). Claims grant earned shield seconds via effect-keyed receipts.
    create table player_objective (
      objective_id  uuid primary key,
      world_id      uuid not null references world(world_id),
      player_id     uuid not null,
      kind          text not null,
      period        text not null check (period in ('daily', 'weekly')),
      period_key    text not null,
      title         text not null,
      target        integer not null check (target > 0),
      progress      integer not null default 0 check (progress >= 0),
      status        text not null default 'active' check (status in ('active', 'claimed', 'expired')),
      reward_seconds integer not null check (reward_seconds > 0),
      created_at    timestamptz not null default clock_timestamp(),
      claimed_at    timestamptz,
      unique (player_id, period, period_key, kind)
    );
    create index player_objective_player_idx on player_objective (player_id, status);
    `,
  },
  {
    version: 14,
    name: 'settlement mashup loadout',
    sql: `
    -- PW28: universal-world settlers pick a mashup loadout (whose buildings and
    -- forces they field). Persisted on the one-ever settlement row so rejoins
    -- rebuild the same allowed-def set; NULL on faction-pack settlements.
    alter table settlement add column loadout jsonb;
    `,
  },
  {
    version: 15,
    name: 'journal resolved application plans',
    sql: `
    -- PW29: a journaled input's durable resolution (authoritative result plus the
    -- ordered sim effects it implies) commits with its ledger/inventory/outbox
    -- intents BEFORE the sim is touched. Retries and post-commit interruptions
    -- reuse this stored plan instead of re-resolving, so durable side-effects
    -- and sim effects each happen exactly once.
    alter table region_event add column resolved jsonb;
    `,
  },
  {
    version: 16,
    name: 'outbox journal-position index',
    sql: `
    -- PW30: snapshot-recovery replay reads the recorded mmo.sim fan-out per
    -- journal position; the pending-delivery index cannot serve that lookup.
    create index if not exists outbox_event_idx on outbox (region_id, event_seq, topic, outbox_id);
    `,
  },
  {
    version: 17,
    name: 'engineer capture consent',
    sql: `
    -- PW34: allied Engineer capture requires the current building owner's
    -- explicit, one-use consent for the exact engineer and building. The row is
    -- the durable decision; an accepted grant is mirrored into the region sim
    -- as a journaled consentGrant command and rechecked at physical arrival.
    create table engineer_consent (
      request_id       uuid primary key,
      world_id         uuid not null references world(world_id),
      region_id        uuid not null references region(region_id),
      requester_id     uuid not null,
      owner_id         uuid not null,
      engineer_id      uuid not null,
      building_id      uuid not null,
      engineer_sim_id  integer,
      building_sim_id  integer,
      state            text not null default 'pending' check (state in
        ('pending', 'accepted', 'declined', 'cancelled', 'expired', 'consumed', 'invalidated')),
      created_at       timestamptz not null default clock_timestamp(),
      decided_at       timestamptz,
      consumed_at      timestamptz,
      check (requester_id <> owner_id)
    );
    create index engineer_consent_region_state_idx on engineer_consent (region_id, state);
    create index engineer_consent_requester_idx on engineer_consent (requester_id, state);
    create index engineer_consent_owner_idx on engineer_consent (owner_id, state);

    -- Captures are ownership-changing operations: one CAPTURE operation anchors
    -- the audit, with CAPTURE ledger rows for the building and the consumed
    -- engineer against it.
    alter table economy_operation drop constraint if exists economy_operation_kind_check;
    alter table economy_operation add constraint economy_operation_kind_check check (kind in
      ('SELL_REFUND', 'PACK', 'UNPACK', 'DEPLOY', 'BARTER', 'SELECT_PROTECTION',
       'SHIELD_CONSUME', 'NEWCOMER_SPAWN', 'RECOVERY_GRANT', 'RECOVERY_TRANSITION',
       'SALVAGE_SPAWN', 'SITE_CAPTURE', 'LADDER_AWARD', 'DEFEAT', 'REGION_TRANSFER',
       'CAPTURE'));
    alter table asset_ledger drop constraint if exists asset_ledger_kind_check;
    alter table asset_ledger add constraint asset_ledger_kind_check check (kind in
      ('SELL_REFUND', 'PACK', 'UNPACK', 'DEPLOY', 'BARTER', 'DESTROY', 'SPAWN',
       'TRANSFER_OUT', 'TRANSFER_IN', 'SALVAGE', 'CAPTURE'));
    `,
  },
  {
    version: 18,
    name: 'region content fingerprints',
    sql: `
    -- PW33: pin the immutable content a region actually runs — engine artifact,
    -- rules profile, pack definitions and worldgen settings — as canonical
    -- hashes recorded at region creation. NULL on pre-existing regions: their
    -- content cannot be verified retroactively, so they are never stamped with
    -- a digest they did not demonstrably run.
    alter table region add column fingerprints jsonb;
    `,
  },
  {
    version: 19,
    name: 'region asset roster for world-wide recovery eligibility',
    sql: `
    -- PW12 (THU-2236 reopened scope): recovery eligibility must see qualifying
    -- assets ANYWHERE in the world, not just compounds and the evaluating
    -- region's sim. Each region publishes a read-only roster of its live
    -- anchor assets — { playerId: { s: non-site structures, m: MCVs,
    -- p: packed carriers } } — derived from its authoritative sim at eval and
    -- checkpoint cadence. It is a projection, never a second asset authority:
    -- the sim remains the only writer of asset state.
    alter table region add column asset_roster jsonb;
    `,
  },
  {
    version: 20,
    name: 'notification journal pointer for away-report replay',
    sql: `
    -- THU-2451: an away-report entry must carry an inspectable journal pointer,
    -- not just a summary. The notification row records the region journal tail
    -- (region_id, event_seq) observed when it was raised; entries replay against
    -- that position. NULL for region-less notifications.
    alter table notification add column journal_seq bigint;
    `,
  },
  {
    version: 21,
    name: 'cross-region outbox routing',
    sql: `
    -- region_id and event_seq identify the source journal. A fan-out may
    -- reach a different region whose journal has independent positions.
    alter table outbox add column delivery_region_id uuid references region(region_id);
    `,
  },
  {
    version: 22,
    name: 'bridge support-loss recovery records',
    sql: `
    -- F3D fusion-bridge-v1 rule 7: a protected entity whose reserved berth was
    -- unavailable when its bridge span collapsed is preserved in the region sim,
    -- fenced from commands, and recorded here durably until it is placed. The
    -- sim remains the only writer of the entity itself; this row is the
    -- world-authority record operators and recovery tooling act on.
    create table bridge_support_loss (
      region_id      uuid not null references region(region_id),
      entity_id      text not null,
      player_id      uuid references player(player_id),
      bridge         integer not null,
      since_tick     bigint not null,
      refuge_tx      integer not null default 0,
      state          text not null check (state in ('RECOVERY_REQUIRED', 'ESCALATED', 'RESOLVED')),
      created_at     timestamptz not null default clock_timestamp(),
      escalated_at   timestamptz,
      resolved_at    timestamptz,
      resolved_cell  integer,
      primary key (region_id, entity_id, since_tick)
    );
    create index bridge_support_loss_open_idx on bridge_support_loss (region_id) where state <> 'RESOLVED';
    `,
  },
  {
    version: 23,
    name: 'seamless world region layout',
    sql: `
    -- THU-2943: regions become an invisible partition of one continuous world.
    -- Each region owns one tile of a world-level grid; crossing an edge hands a
    -- unit to the region on the neighbouring tile. Pre-layout regions are kept
    -- unchanged and embedded as 'legacy' tiles; new regions are 'contiguous'.
    create table world_tile (
      world_id    uuid not null references world(world_id),
      region_id   uuid not null unique references region(region_id),
      tile_x      integer not null,
      tile_y      integer not null,
      kind        text not null check (kind in ('legacy', 'contiguous')),
      created_at  timestamptz not null default clock_timestamp(),
      primary key (world_id, tile_x, tile_y)
    );
    `,
  },
  {
    version: 24,
    name: 'seam combat journal kind',
    sql: `
    -- THU-2943: shots fired across a region seam are journaled on the TARGET
    -- region as one 'seam' event per planning pass, applied by its own runner.
    alter table region_event drop constraint region_event_event_kind_check;
    alter table region_event add constraint region_event_event_kind_check
      check (event_kind in
        ('command', 'scheduled', 'protection', 'operation', 'transfer', 'accrual', 'world', 'seam'));
    `,
  },
  {
    version: 25,
    name: 'rules adoption journal kind',
    sql: `
    -- THU-2944: a live region adopts a new rules section (the sect-doctrine and
    -- territory economy) through one journaled 'rules' event, so the switch
    -- happens at one exact tick on every runner and every replay.
    alter table region_event drop constraint region_event_event_kind_check;
    alter table region_event add constraint region_event_event_kind_check
      check (event_kind in
        ('command', 'scheduled', 'protection', 'operation', 'transfer', 'accrual', 'world', 'seam', 'rules'));
    `,
  },
  {
    version: 26,
    name: 'visitor roster journal kind',
    sql: `
    -- THU-2943: units crossing into a region their player has never been to
    -- need that player on the region's roster first. The destination journals
    -- one 'visitor' event (a join with no base, no units and no credits) and
    -- lands the crossing on a later pass.
    alter table region_event drop constraint region_event_event_kind_check;
    alter table region_event add constraint region_event_event_kind_check
      check (event_kind in
        ('command', 'scheduled', 'protection', 'operation', 'transfer', 'accrual', 'world', 'seam', 'rules', 'visitor'));
    `,
  },
  {
    version: 27,
    name: 'stellar wallet bridge',
    sql: `
    -- ADR 015: bring-your-own-wallet bridge. Only public addresses are stored —
    -- never a key. Rows are history: unlinking sets unlinked_at, never deletes.
    create table wallet_link (
      link_id       uuid primary key,
      player_id     uuid not null,
      address       text not null check (address ~ '^G[A-Z2-7]{55}$'),
      linked_at     timestamptz not null default clock_timestamp(),
      unlinked_at   timestamptz,
      unlink_reason text
    );
    create unique index wallet_link_one_per_player on wallet_link (player_id) where unlinked_at is null;
    create unique index wallet_link_one_per_address on wallet_link (address) where unlinked_at is null;
    create index wallet_link_address_idx on wallet_link (address, linked_at);

    -- One-time SEP-53 linking challenges; consumed exactly once.
    create table wallet_challenge (
      challenge_id uuid primary key,
      player_id    uuid not null,
      address      text not null,
      message      text not null,
      expires_at   timestamptz not null,
      consumed_at  timestamptz,
      created_at   timestamptz not null default clock_timestamp()
    );
    create index wallet_challenge_player_idx on wallet_challenge (player_id, created_at);

    -- Game -> chain. The sim debit decides PENDING_DEBIT -> DEBITED|REJECTED;
    -- the payout worker owns DEBITED -> SUBMITTING -> COMPLETED|PAYOUT_FAILED.
    create table bridge_export (
      export_id    uuid primary key,
      world_id     uuid not null references world(world_id),
      region_id    uuid not null references region(region_id),
      player_id    uuid not null,
      address      text not null,
      credits      bigint not null check (credits > 0),
      tokens       bigint not null check (tokens > 0),
      state        text not null default 'PENDING_DEBIT' check (state in
        ('PENDING_DEBIT', 'REJECTED', 'DEBITED', 'SUBMITTING', 'COMPLETED', 'PAYOUT_FAILED')),
      reason       text,
      tx_hash      text,
      tx_xdr       text,
      tx_max_time  bigint,
      attempts     integer not null default 0,
      created_at   timestamptz not null default clock_timestamp(),
      debited_at   timestamptz,
      completed_at timestamptz,
      updated_at   timestamptz not null default clock_timestamp()
    );
    create index bridge_export_player_idx on bridge_export (player_id, created_at);
    create index bridge_export_world_idx on bridge_export (world_id, created_at);
    create index bridge_export_live_idx on bridge_export (state, updated_at)
      where state in ('PENDING_DEBIT', 'DEBITED', 'SUBMITTING');

    -- Chain -> game (and in-game refunds of failed payouts). Value on a chain
    -- row is already burned (paid to the issuer) before the row exists.
    create table bridge_import (
      import_id        uuid primary key,
      source           text not null check (source in ('chain', 'refund')),
      player_id        uuid,
      from_address     text,
      tokens           bigint not null check (tokens >= 0),
      credits          bigint not null check (credits >= 0),
      -- Exact burned amount for chain rows (1 token = 10^7 stroops); dust included.
      stroops          bigint check (stroops > 0),
      tx_hash          text,
      op_id            text,
      refund_export_id uuid unique references bridge_export(export_id),
      state            text not null check (state in ('UNMATCHED', 'CONFIRMED', 'CLAIMING', 'CREDITED')),
      region_id        uuid references region(region_id),
      created_at       timestamptz not null default clock_timestamp(),
      claimed_at       timestamptz,
      credited_at      timestamptz,
      check ((source = 'chain') = (op_id is not null and stroops is not null)),
      check (state = 'UNMATCHED' or (player_id is not null and credits > 0))
    );
    create unique index bridge_import_chain_once on bridge_import (op_id) where source = 'chain';
    create index bridge_import_player_idx on bridge_import (player_id, state);

    -- Worker state: Horizon cursor, pause flag, last reconciliation.
    create table bridge_state (
      key        text primary key,
      value      jsonb not null,
      updated_at timestamptz not null default clock_timestamp()
    );

    alter table economy_operation drop constraint if exists economy_operation_kind_check;
    alter table economy_operation add constraint economy_operation_kind_check check (kind in
      ('SELL_REFUND', 'PACK', 'UNPACK', 'DEPLOY', 'BARTER', 'SELECT_PROTECTION',
       'SHIELD_CONSUME', 'NEWCOMER_SPAWN', 'RECOVERY_GRANT', 'RECOVERY_TRANSITION',
       'SALVAGE_SPAWN', 'SITE_CAPTURE', 'LADDER_AWARD', 'DEFEAT', 'REGION_TRANSFER',
       'CAPTURE', 'BRIDGE_EXPORT', 'BRIDGE_IMPORT'));
    `,
  },
];
