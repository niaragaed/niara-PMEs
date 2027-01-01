-- ============================================================================
-- Niara-PMEs -- 0024_rpc_quota
-- The browser reads Sepolia through the site (/api/rpc/sepolia), with the server's RPC
-- key. This counts what each visitor asks for, so that one of them can't spend the key's
-- quota or flood the site. It has to be here because the site runs on many instances at
-- once, and each one only knows its own requests.
--
-- rpc_usage         one row per visitor and UTC day. `client` is a keyed hash of the IP
--                   that changes every day (src/lib/web3/rpcQuota.ts), never the IP.
-- take_rpc_quota()  counts p_reads (everything the visitor asks for, cached or not) and
--                   p_calls (what goes on to the RPC) and answers 'ok'. Or it answers the
--                   limit that was reached, 'reads', 'minute' or 'day', and counts nothing.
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

alter table rpc_usage enable row level security;
revoke all on table rpc_usage from public, anon, authenticated;
grant select, insert, update, delete on table rpc_usage to service_role;

create function take_rpc_quota(
  p_client text, p_reads integer, p_calls integer,
  p_reads_per_minute integer, p_calls_per_minute integer, p_calls_per_day integer
) returns text language plpgsql set search_path = public, pg_temp as $fn$
declare
  v_day    date := (clock_timestamp() at time zone 'utc')::date;
  v_minute timestamptz;
  v_row    rpc_usage;
begin
  if p_client is null or p_reads is null or p_calls is null or p_reads < 0 or p_calls < 0 or p_reads + p_calls < 1
     or p_reads_per_minute is null or p_calls_per_minute is null or p_calls_per_day is null then
    raise exception 'take_rpc_quota: invalid arguments' using errcode = '22023';
  end if;

  insert into rpc_usage (client, day, minute)
  values (p_client, v_day, date_trunc('minute', clock_timestamp()))
  on conflict (client, day) do nothing;

  -- Once per visitor and day, forget the days before. `skip locked`: two visitors arriving together
  -- must not wait for each other.
  if found then
    delete from rpc_usage where ctid in (select ctid from rpc_usage where day < v_day for update skip locked);
  end if;

  select * into strict v_row from rpc_usage where client = p_client and day = v_day for update;
  -- Read after the lock: a request that waited for another one must not go back to an older minute.
  v_minute := date_trunc('minute', clock_timestamp());
  if v_row.minute <> v_minute then
    v_row.minute_calls := 0;
    v_row.minute_reads := 0;
  end if;

  if v_row.minute_reads + p_reads > p_reads_per_minute then return 'reads'; end if;
  if p_calls > 0 and v_row.day_calls + p_calls > p_calls_per_day then return 'day'; end if;
  if p_calls > 0 and v_row.minute_calls + p_calls > p_calls_per_minute then return 'minute'; end if;

  update rpc_usage
  set day_calls = v_row.day_calls + p_calls, minute = v_minute,
      minute_calls = v_row.minute_calls + p_calls, minute_reads = v_row.minute_reads + p_reads
  where client = p_client and day = v_day;
  return 'ok';
end $fn$;

revoke all on function take_rpc_quota(text, integer, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function take_rpc_quota(text, integer, integer, integer, integer, integer) to service_role;

commit;
