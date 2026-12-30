-- ============================================================================
-- Niara-PMEs -- 0023_onchain_events
-- New storage for the Sepolia events shown on /socios. The old tables
-- (onchain_events_cache, onchain_sync_state) could lose events:
--   - events and cursor were saved by two separate requests, so the cursor could
--     move past events that were never saved;
--   - one cursor for every offering: an offering added later never got its older
--     events;
--   - unique (tx_hash, oferta_address, tipo) kept only one of two equal events of
--     the same transaction.
--
-- onchain_cursors   one row per offering: every block from deploy_block to
--                   last_synced_block has been read and its events saved.
-- onchain_events    one row per log, keyed by (tx_hash, log_index).
-- save_onchain_window()  the only way the server writes events: it saves them and
--                   advances the cursors in one transaction, or changes nothing.
--
-- Additive: the old tables are not read, changed or deleted, and the code that uses
-- them keeps working. The new ones start empty and are filled from the chain.
-- Not idempotent: run it once.
-- ============================================================================

begin;

create table onchain_cursors (
  offering_address  text primary key check (offering_address ~ '^0x[0-9a-f]{40}$'),
  deploy_block      bigint not null check (deploy_block >= 0),
  -- deploy_block - 1 = nothing read yet.
  last_synced_block bigint not null,
  updated_at        timestamptz not null default now(),
  constraint cursor_from_deploy check (last_synced_block >= deploy_block - 1)
);

create table onchain_events (
  tx_hash          text not null check (tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index        integer not null check (log_index >= 0),
  block_number     bigint not null,
  block_hash       text not null check (block_hash ~ '^0x[0-9a-f]{64}$'),
  block_timestamp  bigint not null,
  offering_address text not null references onchain_cursors,
  -- The contract's own event names.
  event_name       text not null check (event_name in
                     ('Aporte', 'OfertaEncerrada', 'OfertaCancelada', 'CotasResgatadas', 'RecursosLiberados', 'Reembolso')),
  investor         text,
  -- Decimal strings: 18-decimal values don't fit in bigint, nor in a JSON number.
  amount_wei       text check (amount_wei ~ '^[0-9]+$'),
  shares           text check (shares ~ '^[0-9]+$'),
  fee_wei          text check (fee_wei ~ '^[0-9]+$'),
  created_at       timestamptz not null default now(),
  primary key (tx_hash, log_index),
  -- A log's position in the chain. The pages of /socios are read in this order.
  unique (block_number, log_index)
);

create index onchain_events_offering_idx on onchain_events (offering_address);

alter table onchain_cursors enable row level security;
alter table onchain_events  enable row level security;

revoke all on table onchain_cursors, onchain_events from public, anon, authenticated;
grant select, insert, update on table onchain_cursors, onchain_events to service_role;

-- Saves every event of blocks p_from..p_to for p_offerings and moves their cursors to
-- p_to. Returns how many events were new.
--
-- It only does so if every cursor is still at p_from - 1. Otherwise another run was
-- faster, and the call fails with PT409 (PostgREST answers 409) without changing
-- anything. That is what keeps two runs at once from skipping, repeating or moving
-- back a block.
create function save_onchain_window(p_from bigint, p_to bigint, p_offerings text[], p_events jsonb)
returns integer language plpgsql set search_path = public, pg_temp as $fn$
declare
  v_ready integer;
  v_new   integer;
begin
  if p_from is null or p_to is null or p_to < p_from
     or coalesce(cardinality(p_offerings), 0) = 0
     or p_events is null or jsonb_typeof(p_events) <> 'array' then
    raise exception 'save_onchain_window: invalid arguments' using errcode = '22023';
  end if;

  -- Always locked in the same order, so two runs can't block each other forever.
  perform 1 from onchain_cursors where offering_address = any (p_offerings) order by offering_address for update;

  select count(*) into v_ready from onchain_cursors
  where offering_address = any (p_offerings) and last_synced_block = p_from - 1;
  if v_ready <> cardinality(p_offerings) then
    raise exception 'save_onchain_window: a cursor is not at block %', p_from - 1 using errcode = 'PT409';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_events) as e(block_number bigint, offering_address text)
    where e.block_number is null or e.block_number not between p_from and p_to
       or e.offering_address is null or not e.offering_address = any (p_offerings)
  ) then
    raise exception 'save_onchain_window: an event is outside the window' using errcode = '22023';
  end if;

  insert into onchain_events
    (tx_hash, log_index, block_number, block_hash, block_timestamp, offering_address, event_name, investor, amount_wei, shares, fee_wei)
  select tx_hash, log_index, block_number, block_hash, block_timestamp, offering_address, event_name, investor, amount_wei, shares, fee_wei
  from jsonb_to_recordset(p_events) as e(
    tx_hash text, log_index integer, block_number bigint, block_hash text, block_timestamp bigint, offering_address text,
    event_name text, investor text, amount_wei text, shares text, fee_wei text)
  on conflict (tx_hash, log_index) do nothing;
  get diagnostics v_new = row_count;

  -- A row can only be there already if a cursor was moved back by hand to read a range
  -- again. It must then be the same event: a finalized block doesn't change.
  if exists (
    select 1
    from jsonb_to_recordset(p_events) as e(
      tx_hash text, log_index integer, block_number bigint, block_hash text, offering_address text,
      event_name text, investor text, amount_wei text, shares text, fee_wei text)
    join onchain_events s using (tx_hash, log_index)
    where (s.block_number, s.block_hash, s.offering_address, s.event_name, s.investor, s.amount_wei, s.shares, s.fee_wei)
          is distinct from
          (e.block_number, e.block_hash, e.offering_address, e.event_name, e.investor, e.amount_wei, e.shares, e.fee_wei)
  ) then
    raise exception 'save_onchain_window: a saved event differs from the chain' using errcode = '23505';
  end if;

  update onchain_cursors set last_synced_block = p_to, updated_at = now() where offering_address = any (p_offerings);
  return v_new;
end $fn$;

revoke all on function save_onchain_window(bigint, bigint, text[], jsonb) from public, anon, authenticated;
grant execute on function save_onchain_window(bigint, bigint, text[], jsonb) to service_role;

commit;
