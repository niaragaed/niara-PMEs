-- ============================================================================
-- Niara-PMEs -- 0024_rpc_quota
-- Counts what the site asks of its Sepolia RPC, so that nobody can spend the key's quota:
-- not one visitor, and not all of them together. It has to be here because the site runs
-- on many instances at once, and each one only knows its own requests.
--
-- rpc_usage         one row per visitor and UTC day, with three counters and the minute of
--                   the last two. `client` is a keyed hash of the IP that changes every day
--                   (src/lib/web3/rpcQuota.ts), never the IP. Yesterday's rows are deleted
--                   by the first visitor or scheduled sync of the day.
-- rpc_budget        one row per UTC day and part of the site, with the compute units (CU)
--                   it spent. Nothing about visitors. Deleted after 30 days.
-- take_rpc_quota()  the only way to count. Answers 'ok', or the limit that was reached, and
--                   then it counts nothing:
--                     'reads', 'minute', 'day'   the visitor's own limits
--                     'budget'                   the daily CU of that part of the site
--                     'budget_first'             the same, for the first refusal of the day
--
-- p_reads is everything a visitor asks for, cached or not; p_calls is what goes on to the
-- RPC, and p_cu what that costs. Without p_client only the budget counts.
--
-- Additive. Not idempotent: run it once.
-- ============================================================================

begin;

create table rpc_usage (
  client       text not null check (client ~ '^[0-9a-f]{64}$'),
  day          date not null,
  day_calls    integer not null default 0,
  minute       timestamptz not null,
  minute_calls integer not null default 0,
  minute_reads integer not null default 0,
  primary key (client, day)
);

create index rpc_usage_day_idx on rpc_usage (day);

create table rpc_budget (
  day      date not null,
  scope    text not null check (scope in ('browser', 'partners', 'publication', 'sync')),
  spent_cu integer not null default 0,
  refused  boolean not null default false,
  primary key (day, scope)
);

alter table rpc_usage enable row level security;
alter table rpc_budget enable row level security;
revoke all on table rpc_usage, rpc_budget from public, anon, authenticated;
grant select, insert, update, delete on table rpc_usage, rpc_budget to service_role;

create function take_rpc_quota(
  p_scope text, p_cu integer, p_budget integer,
  p_client text default null, p_reads integer default 0, p_calls integer default 0,
  p_reads_per_minute integer default 0, p_calls_per_minute integer default 0, p_calls_per_day integer default 0
) returns text language plpgsql set search_path = public, pg_temp as $fn$
declare
  v_day    date := (clock_timestamp() at time zone 'utc')::date;
  v_minute timestamptz;
  v_new    boolean := false;
  v_usage  rpc_usage;
  v_budget rpc_budget;
begin
  if p_scope is null or p_cu is null or p_budget is null or p_reads is null or p_calls is null
     or p_reads_per_minute is null or p_calls_per_minute is null or p_calls_per_day is null
     or p_cu < 0 or p_reads < 0 or p_calls < 0 or p_cu + p_reads < 1
     or (p_calls > 0) is distinct from (p_cu > 0 and p_client is not null)
     or (p_reads > 0 and p_client is null) then
    raise exception 'take_rpc_quota: invalid arguments' using errcode = '22023';
  end if;

  -- Always the visitor's row first and the budget's second, so two requests never wait for each other.
  if p_client is not null then
    insert into rpc_usage (client, day, minute)
    values (p_client, v_day, date_trunc('minute', clock_timestamp()))
    on conflict (client, day) do nothing;
    v_new := found;

    select * into strict v_usage from rpc_usage where client = p_client and day = v_day for update;
    -- Read after the lock: a request that waited for another one must not go back to an older minute.
    v_minute := date_trunc('minute', clock_timestamp());
    if v_usage.minute <> v_minute then
      v_usage.minute_calls := 0;
      v_usage.minute_reads := 0;
    end if;
  end if;

  if p_cu > 0 then
    insert into rpc_budget (day, scope) values (v_day, p_scope) on conflict (day, scope) do nothing;
    v_new := v_new or found;
    select * into strict v_budget from rpc_budget where day = v_day and scope = p_scope for update;
  end if;

  -- The first of its kind today forgets the days before. `skip locked`: two that arrive together must
  -- not wait for each other.
  if v_new then
    delete from rpc_usage where ctid in (select ctid from rpc_usage where day < v_day for update skip locked);
    delete from rpc_budget where ctid in (select ctid from rpc_budget where day < v_day - 30 for update skip locked);
  end if;

  if p_reads > 0 and v_usage.minute_reads + p_reads > p_reads_per_minute then return 'reads'; end if;
  if p_calls > 0 and v_usage.day_calls + p_calls > p_calls_per_day then return 'day'; end if;
  if p_calls > 0 and v_usage.minute_calls + p_calls > p_calls_per_minute then return 'minute'; end if;
  if p_cu > 0 and v_budget.spent_cu + p_cu > p_budget then
    if v_budget.refused then return 'budget'; end if;
    update rpc_budget set refused = true where day = v_day and scope = p_scope;
    return 'budget_first';
  end if;

  if p_client is not null then
    update rpc_usage
    set day_calls = v_usage.day_calls + p_calls, minute = v_minute,
        minute_calls = v_usage.minute_calls + p_calls, minute_reads = v_usage.minute_reads + p_reads
    where client = p_client and day = v_day;
  end if;
  if p_cu > 0 then
    update rpc_budget set spent_cu = v_budget.spent_cu + p_cu where day = v_day and scope = p_scope;
  end if;
  return 'ok';
end $fn$;

revoke all on function take_rpc_quota(text, integer, integer, text, integer, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function take_rpc_quota(text, integer, integer, text, integer, integer, integer, integer, integer) to service_role;

commit;
