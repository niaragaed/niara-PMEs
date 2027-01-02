# Preview environment

Every Vercel preview must use its own Supabase project, never production's. A preview runs unreviewed
code with the service role key, which ignores row level security: pointed at production, one bad branch
can read or change real accounts.

This guide builds that environment from zero. Values in `<ANGLE_BRACKETS>` are placeholders. Never
write a real key, password or email in this file: the repository is public.

| Placeholder | What it is |
|---|---|
| `<PREVIEW_REF>` | Reference ID of the preview Supabase project (20 letters, in its dashboard URL) |
| `<PRODUCTION_REF>` | Reference ID of the production project. Only used to compare |
| `<TEAM_SLUG>` | Vercel team or account slug, the end of every preview URL |
| `<PREVIEW_URL>` | A stable preview address, such as the branch URL of a long-lived branch |

You need Node 24, `npm ci` done in this repository, and access to the Supabase organization and the
Vercel project. The commands are for Bash (Git Bash on Windows).

## 1. Create the Supabase project

1. In the Supabase dashboard, create a project named `niara-pmes-preview`, in the same region as
   production (`sa-east-1`).
2. Generate a new database password and keep it in the team's password manager. Don't reuse
   production's.
3. Copy `<PREVIEW_REF>` from the project's URL and compare it with `<PRODUCTION_REF>`. They must differ.

## 2. Apply every migration, in order

```bash
npx supabase login
npx supabase link --project-ref <PREVIEW_REF>
npx supabase projects list          # the linked project must be niara-pmes-preview
npx supabase db push --linked --dry-run
```

The dry run must list all 24 files, from `0001_core.sql` to `0024_rpc_quota.sql`. If it lists
fewer, the project isn't new: stop and check which one is linked. Then apply them and remove the link,
so that a later command can't reach the project by accident:

```bash
npx supabase db push --linked
npx supabase migration list --linked   # local and remote must match on every line
npm run check:db-privileges            # must say that nothing is open (see "Check the privileges")
npx supabase unlink
```

These commands are for the CLI version in `package.json` (2.x). In version 3, `--linked` becomes
`--remote`.

Without the CLI, paste each file into the SQL Editor of the preview project, one at a time, in number
order. Most of them can only run once.

| Migration | Adds |
|---|---|
| `0001_core` | Issuers, offerings, investors, investments, payment events, and the Res. CVM 88 rules |
| `0002_settlement` | Closing an offering: `settle_offering`, `mark_offering_settled` |
| `0003_auth_link`, `0004_issuer_auth_link` | Link from investors and issuers to the login |
| `0005_confirm_investment` | `confirm_investment` |
| `0006_profile_details`, `0007_wallet_unique` | Phone, address and wallet, one account per wallet |
| `0008_offer_details`, `0009_offer_public` | Share price and public offering fields |
| `0010_issuer_logo`, `0011_issuer_banner` | Paths of the logo and the banner |
| `0012_onchain_events_cache` to `0014_onchain_events_taxa` | Cache of on-chain events |
| `0015_offering_onchain_publish`, `0016_offering_expected_emissor_wallet` | Publication on Sepolia |
| `0017_solana_devnet` | Publication on Solana Devnet |
| `0018_service_role_grants` | Table access for the server key. New Supabase projects no longer give it automatically |
| `0019_storage_buckets` | The two Storage buckets |
| `0020_no_public_logo_listing` | Removes a policy made by hand in production that let anyone list the logos. Does nothing on a new project |
| `0021_revoke_api_role_table_access` | Takes every table privilege from `anon` and `authenticated`, which older projects grant automatically. Changes nothing on a new project |
| `0022_function_and_default_privileges` | Takes EXECUTE on every function from everyone except `service_role`, and stops new tables, sequences and functions from giving the API roles anything |
| `0023_onchain_events` | Events and cursors of the Sepolia sync, one cursor per offering, and `save_onchain_window`. They replace the tables of `0012` to `0014`, which stay |
| `0024_rpc_quota` | Counters of the Sepolia reads: of each visitor, of the daily budgets and of the public reads, with `take_rpc_quota` and `take_public_read`. Without it the site reads nothing from Sepolia |

## 3. Check the tables and the buckets

`0019_storage_buckets` creates both buckets with the settings the code expects:

| Bucket | Public | Maximum size | File types |
|---|---|---|---|
| `issuer-logos` | yes | 2 MB (2097152 bytes) | `image/jpeg`, `image/png`, `image/webp` |
| `issuer-banners` | yes | 3 MB (3145728 bytes) | `image/jpeg`, `image/png`, `image/webp` |

They need no Storage policy: only the server writes to them. In the SQL Editor of the preview project:

```sql
select id, public, file_size_limit, allowed_mime_types from storage.buckets order by id;

-- Every row must have rls = true, server_access = true, anon = false and authenticated = false.
select relname, relrowsecurity as rls,
       has_table_privilege('service_role', oid, 'select') and has_table_privilege('service_role', oid, 'insert')
         and has_table_privilege('service_role', oid, 'update') and has_table_privilege('service_role', oid, 'delete')
         as server_access,
       has_table_privilege('anon', oid, 'select, insert, update, delete, truncate, references, trigger') as anon,
       has_table_privilege('authenticated', oid, 'select, insert, update, delete, truncate, references, trigger') as authenticated
from pg_class
where relnamespace = 'public'::regnamespace and relkind = 'r'
order by relname;

-- Must return no rows: functions that anyone but the server can run. (Extensions Supabase puts in
-- other schemas don't count.)
select oid::regprocedure as function from pg_proc
where pronamespace = 'public'::regnamespace
  and (has_function_privilege('public', oid, 'execute') or has_function_privilege('anon', oid, 'execute')
       or has_function_privilege('authenticated', oid, 'execute'));

-- Must return no rows.
select schemaname, tablename, policyname from pg_policies where schemaname in ('public', 'storage');
```

## 4. Configure Auth

In the preview project, under **Authentication**:

| Setting | Value | Why |
|---|---|---|
| Email provider | on | The only way to sign in |
| Confirm email | **off** | Sign-up goes straight to the next step, which needs the session that Supabase only returns when this is off |
| Allow new users to sign up | on | Used by `/cadastro` |
| Anonymous sign-ins, other providers | off | The site doesn't use them |
| Minimum password length | 6 | The forms check the same number |
| Site URL | `<PREVIEW_URL>` | Used in the emails Supabase sends |
| Redirect URLs | `https://*-<TEAM_SLUG>.vercel.app/**` and `http://localhost:3000/**` | Preview addresses change on every deployment |

Never add the production domain here, or a preview address to the production project.

To test `/socios`, create a user under **Authentication > Users** and put the same email in
`NIARA_SOCIOS_EMAILS` (next step). Don't reuse a partner's production password.

## 5. Set the Vercel variables

First, look at what exists:

```bash
npx vercel@latest link
npx vercel@latest env list
```

A variable listed for both Production and Preview gives previews the production value. For each one in
the table below marked "preview's own", edit it in **Project Settings > Environment Variables**, leave
only **Production** selected, then add a new one with only **Preview** selected:

```bash
npx vercel@latest env add NEXT_PUBLIC_SUPABASE_URL --environment preview
npx vercel@latest env add SUPABASE_SERVICE_ROLE_KEY --environment preview --sensitive
```

The command asks for the value, so it doesn't end up in the shell history.

| Variable | Preview value |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | **Preview's own.** `https://<PREVIEW_REF>.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | **Preview's own.** Publishable key of the preview project |
| `SUPABASE_SERVICE_ROLE_KEY` | **Preview's own**, sensitive. Secret key of the preview project |
| `NEXT_PUBLIC_SITE_URL` | **Preview's own.** `<PREVIEW_URL>`, without a trailing slash |
| `NIARA_SOCIOS_EMAILS` | **Preview's own.** Only test emails |
| `CRON_SECRET` | **Preview's own**, sensitive, a new random value. The schedule in `vercel.json` starts inactive on previews: this is for the test in step 8 |
| `NIARA_ENV` | `demo` |
| `NIARA_PAYMENT_ADAPTER`, `NIARA_KYC_ADAPTER`, `NIARA_CHAIN_ADAPTER` | `mock` |
| `SEPOLIA_RPC_URL` | **Preview's own**, sensitive. An Alchemy Sepolia URL with a key that production doesn't use, and that isn't limited to a domain. Without it no page shows anything from Sepolia and publishing there can't be confirmed |
| `SEPOLIA_PERSONAL_CU_PER_DAY` | Optional: what all visitors together may spend per day on reads about their own wallets (see "What the Sepolia reads cost"). Empty means 200,000 |
| `NEXT_PUBLIC_MOCKBRL_ADDRESS`, `NEXT_PUBLIC_OFERTAS_ONCHAIN`, `NEXT_PUBLIC_ORQUESTRADOR_ADDRESS` | Same as production: public testnet addresses |
| `DATABASE_URL`, `DIRECT_URL` | Don't set. The site doesn't read them, and production's must not be in Preview |

Previews and production share the testnets: an offering published from a preview is a real testnet
offering, and the Solana ones also show up on the production showcase.

Variables only reach new deployments. Redeploy the branch after changing any of them. The build stops
with a message naming the variable if:

- the Supabase URL or the publishable key is missing;
- the URL isn't exactly `https://<host>`: no path, no trailing slash, no spaces or quotes;
- any `NEXT_PUBLIC_` variable holds a secret key (`sb_secret_...` or a `service_role` JWT). Those
  variables are copied into the browser code. The message never shows the value.

## 6. Load the demo data

`npm run seed:demo` reads `.env.local`, which may point to another project. Use a separate file, which
git ignores and Next.js doesn't load:

```bash
# .env.preview-seed
NEXT_PUBLIC_SUPABASE_URL=https://<PREVIEW_REF>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<SECRET_KEY_OF_THE_PREVIEW_PROJECT>
NIARA_ENV=demo
NIARA_DEMO_PASSWORD=<A_NEW_PASSWORD>
```

Check the target, then run the seed. Its values win over the ones in `.env.local`:

```bash
node --env-file=.env.preview-seed -p "process.env.NEXT_PUBLIC_SUPABASE_URL"   # must contain <PREVIEW_REF>
node --env-file=.env.preview-seed --import tsx scripts/seed-demo.ts
```

All four lines must be filled in: anything left out is taken from `.env.local`. The script creates one
issuer, one investor and an active offering, and prints both logins. Each run adds another offering.
Delete the file when you're done.

## 7. Check that a preview doesn't point to production

Do this after the first deployment and whenever a Supabase variable changes.

1. **Variables.** `npx vercel@latest env list --environment preview` must list the Supabase variables,
   and none of them may also be set for Production.
2. **The deployed code.** Open `/entrar` on the preview and run this in the browser console:

   ```js
   const refs = new Set();
   for (const { src } of document.scripts) {
     if (!src.startsWith(location.origin)) continue;
     const code = await (await fetch(src)).text();
     for (const [, ref] of code.matchAll(/https:\/\/([a-z0-9]+)\.supabase\.co/g)) refs.add(ref);
   }
   console.log([...refs]);
   ```

   It must print only `<PREVIEW_REF>`. The server uses the same URL, copied into the code by the same
   build. A production secret key left behind wouldn't open production either: the preview project
   refuses it, and reads fail.
3. **The data.** Create a throwaway account at `/cadastro` on the preview. It must appear under
   **Authentication > Users** in the preview project, and not in production.
4. **The pages.** Sign in with the demo issuer, upload a logo at `/perfil` and open
   `/negociar/token-pmes`: the image address must contain `<PREVIEW_REF>`.

If any check shows `<PRODUCTION_REF>`, delete that deployment, fix the variable and redeploy. An old
deployment keeps the values it was built with.

## 8. Test the Sepolia sync

Not before **2027-01-01 00:00 UTC**: nothing may read the real Sepolia before that.

The schedule in `vercel.json` runs every hour in production only. On a preview it starts inactive, and one
run can be started by hand without activating it. The preview needs its own database with every migration,
its own `SEPOLIA_RPC_URL` and its own `CRON_SECRET` (steps 2 and 5), and a deployment made after they
were set. `<BRANCH>` is the branch of the preview:

```bash
npx vercel@latest schedules list --git-branch <BRANCH>                  # sync-onchain, inactive
npx vercel@latest schedules invoke sync-onchain --git-branch <BRANCH>   # one run
npx vercel@latest schedules executions list sync-onchain --git-branch <BRANCH>
```

Or in the dashboard: **Observability > Schedules**, environment **Preview**, the branch, **Run Schedule**.

1. **The run.** It must answer 200. The function's log has one line, `[cron/sync-onchain] {...}`, with
   `"ok":true` and `"blocksBehind":0`. A 503 with `The time budget ended` saved what it read: start another
   run. A 401 with `{"error":"unauthorized"}` means `CRON_SECRET` is missing in that deployment. If the
   answer is a Vercel login page instead, Deployment Protection stopped the request: Vercel's
   documentation doesn't say whether it does.
2. **The cursors.** Every offering must be there, up to the `finalized` of the log:

   ```sql
   select offering_address, deploy_block, last_synced_block from onchain_cursors order by 1;
   ```

3. **Every event.** Compare each offering's count with the **Events** tab of its contract on
   sepolia.etherscan.io, for these six events only:

   ```sql
   select offering_address, event_name, count(*), min(block_number) as first, max(block_number) as last
   from onchain_events group by 1, 2 order by 1, 2;

   -- Must return 4 rows: investments that the old sync had lost.
   select block_number, offering_address, event_name, tx_hash from onchain_events
   where (block_number, offering_address) in (
     (11787734, '0xe4e7c347823f648abba73b31855e2fc1d7fe2fb1'),
     (11802772, '0xaef8c045caabe0f283bd92893031f4f2644d534f'),
     (11803464, '0x4378e93588603385b1a51b74c06c0a9fcfc66a16'),
     (11864857, '0xdd9a14c221c6d9e2cf33c56d8a4bf7c8bdfaf938'));
   ```

4. **The page.** `/socios` shows the same events and no warning about missing blocks.
5. **Leave it inactive.** Run the `list` command again: `sync-onchain` must still be inactive. If someone
   enabled it: `npx vercel@latest schedules disable sync-onchain --git-branch <BRANCH>`.

## Keeping it up to date

- Apply each new migration to the preview project before opening a pull request that needs it.
- After each migration, on each project, run `npm run check:db-privileges` (next section).
- A migration that creates a table, or a function the server calls, must also grant it to
  `service_role` (see `0018`). Since `0022`, `anon` and `authenticated` get nothing by default.
- To start over, delete the preview project and repeat this guide.

## Check the privileges

Required on every project after each migration, and on production before each release:

```bash
npx supabase link --project-ref <REF>
npm run check:db-privileges
npx supabase unlink
```

It only reads. It fails, and names each one, if `public`, `anon` or `authenticated` has any privilege on a
table, column, view, sequence or function of schema `public`. It also fails if it can't connect, or finds
nothing to check: only the line `none open to PUBLIC, anon or authenticated` is a pass.

It exists because the migrations can't prevent every case. What role `supabase_admin` creates (some
actions of the dashboard and some extensions) gets that role's own default privileges, which `postgres`
can't change. Close what it names with
`revoke all on <kind> <name> from public, anon, authenticated;`, as the role that owns the object.

## What the Sepolia reads cost

Alchemy counts compute units (CU), per account and month, whichever key is used. Its prices for the
methods the site calls, as published on 2026-12-31
([current list](https://www.alchemy.com/docs/reference/compute-unit-costs)):

| Method | CU |
|---|---|
| `eth_getLogs` | 60 |
| `eth_call`, however many reads the multicall inside it holds | 26 |
| `eth_getCode`, `eth_gasPrice`, `eth_getBlockByNumber`, `eth_getTransactionByHash`, `eth_getTransactionReceipt` | 20 |
| `eth_blockNumber` | 10 |

A batch costs the sum of its calls. The site pays for every request in the database before sending it
(migration `0024`), and each part of it has its own budget per UTC day, so no part can stop another. The prices and the budgets are in `src/lib/web3/rpcBudget.ts`: change the prices there when
Alchemy changes them.

| Part | CU per day | When it is used up |
|---|---|---|
| Public reads: what is the same for every visitor | 852,644, the most they can cost | It can't be |
| Personal reads: wallets, amounts and transactions of all visitors together | 200,000, or `SEPOLIA_PERSONAL_CU_PER_DAY`. One IP: 100,000 | The browser reads through the visitor's own wallet |
| `/socios` | 400,000 | It shows what is saved, and which blocks are missing |
| Publication checks | 100,000 | The offering stays pending; the next visit checks it again |
| Hourly sync | 200,000 | It answers 503, and continues the next day from where it stopped |

**Public reads.** The state of every offering, the decimals and symbols of the payment tokens, the block number
and the gas price. Nothing in them comes from a visitor, so there are exactly four, and one answer serves
everybody for 12 s, 1 min (1 day once complete), 6 s and 30 s. The state of all offerings is a single call,
so more offerings cost nothing more, and a page that asks for a part of it, or in another order, is answered
from it (`src/lib/web3/publicState.ts`). The database allows each of the four twice per period: once is normal,
and the second is for a failure of the RPC or two server instances asking at the same moment. So a day has
a maximum, whatever visitors do, and the budget is that maximum.

**Personal reads.** Everything that carries something the visitor chose: an address, an amount, a transaction,
a block. They can be used up, by one IP for itself or by several IPs for everybody. Then the browser of somebody
with a connected wallet sends the same read to that wallet (`src/lib/web3/siteTransport.ts`), which must say that it
is on Sepolia before and after it answers. Somebody without a wallet has no personal reads.

What that means in practice, measured by `tests/rpc-load.test.ts` and `tests/rpc-demo.test.ts` with the real
route, counters and budgets against a local RPC and a simulated clock:

| Situation | Refused | Personal CU | Public CU |
|---|---|---|---|
| 30 people with connected wallets on one IP for 3 hours, on five offerings, each investing twice | 0 of 23,506 reads | 42,040, which is 42% of what one IP has | 23,726 |
| One investment, with its two transactions | 0 | 252 | |
| One IP attacking all day | Everything personal after 9 min | 99,984 | No new visitor was refused, at any hour |
| 20 IPs attacking all day | Everything personal after 12 min | 199,988 | No new visitor was refused, at any hour |
| An hour of visitors asking for the public reads in every order and group | 0 | 0 | 16,226, with 4 different calls |
| A whole day of that, without RPC failures | 0 | 0 | 388,826 at most |

| Situation | Calls to the RPC | CU |
|---|---|---|
| One hourly sync | 3 | 100, so 2,400 a day |
| `/socios`, one visit | 4 | 116 |
| `/socios`, reloaded every 30 s all day | 11,520 | 334,080 a day, some 10M a month |

- `/socios` doesn't poll: a page left open costs nothing until somebody reloads it, and all visits in the
  same 30 seconds cost one.
- A demo with more than 30 wallets on one IP, or longer than a few hours, can reach that IP's limit. Nothing
  stops: the wallets answer. To raise it, change `CU_PER_DAY` in `src/lib/web3/rpcQuota.ts`.
- An attacker on the same IP as a visitor can still use up that IP's requests (3,000 reads a minute).
- All budgets used up every day is 1,752,644 CU a day, 52.6M in 30 days. The public part only gets there if the
  RPC fails all day long; without failures it is 1,288,826 a day, 38.7M in 30 days. `/socios` is most of
  the rest. Leave room above that in Alchemy's usage limit, which stops everything at once.
- A long sync pays for twenty `eth_getLogs` at a time after its first five calls, so `spent_cu` of a catch-up
  can be up to 1,200 CU per run above what it used.

The first refusal of the day is logged once: `[rpc budget] "<part>" used up its <number> CU of today`.
How much was spent (`scope` is `public`, `personal`, `partners`, `publication` or `sync`):

```sql
select day, scope, spent_cu, refused from rpc_budget order by day desc, scope;
```

**What is stored.** `rpc_usage` has one row per visitor and UTC day: three counters, the minute two of them
belong to, and an HMAC-SHA256 of the IP address (of the /64 network, for IPv6) whose key only the server has and
which changes every day. It never holds the address. The first visitor or hourly sync of each UTC day
deletes the rows of the days before, so in production they last 25 hours at most. `rpc_budget` has one row
per day and part, with nothing about visitors, and is deleted after 30 days. `rpc_public_reads` has four rows,
one per public read, with nothing about visitors either.

## Release order

The new code needs the database and the variables first, and the code in production works with them.

1. `npm run audit:prod` and `npm run audit:all` report 0, and step 8 passed on a preview.
2. **Migrations.** Apply `0018` to `0024` to production, with the checks in the next section.
3. **Variables.** In Vercel, for Production only: `SEPOLIA_RPC_URL`, with a new Alchemy key that no other
   environment uses and that isn't limited to a domain (the server's requests don't come from one), and
   `CRON_SECRET`, if it isn't there yet. In Alchemy's Billing settings, set a usage limit. It counts every
   key of the account, and when it is reached all of them stop, so leave room above the normal use.
4. **Deploy.**
5. **Catch-up.** The hourly schedule starts active in production, and its first run reads everything that
   is missing by itself. To start one at once: `npx vercel@latest schedules invoke sync-onchain`.
   It answers 503 while it hasn't reached the finalized block. That is expected during the catch-up, and
   the next run continues. Then check it as in step 8, points 1 to 4.
6. **The old public key.** Once the new deployment is live, remove `NEXT_PUBLIC_SEPOLIA_RPC_URL` from every
   environment in Vercel and from each `.env.local`, and delete its key in Alchemy: every visitor could
   copy it. Tabs still open on the old version can't read Sepolia until they are reloaded.

Never put production's keys in a local file, and never run `npm run backfill:onchain` against production:
the schedule does the same work.

How long the catch-up takes, for 735,594 blocks and 13 offerings, simulated in
`tests/onchain-recovery.test.ts` with the windows of 10,000 blocks of the Pay As You Go plan. The time per
request is an assumption, not a measurement:

| `eth_getLogs` | `eth_getCode` | Hourly runs |
|---|---|---|
| 0.6 s | 0.2 s | 1 (146 s) |
| 2 s | 0.5 s | 2 |
| 8 s | 1 s | 5 |

On the Free plan, `eth_getLogs` reads only 10 blocks at a time, so the catch-up would take days: don't
release on it.

## Apply to production

For `0018` to `0024`. Run each file in the SQL Editor of the production project, in number order.
`0018` to `0022` can run again, so run one you aren't sure about. `0023` and `0024` run once: a second
time they stop at `relation "onchain_cursors" already exists` or `relation "rpc_usage" already exists`
and change nothing. Don't use `db push` there unless
`migration list` shows `0001` to `0017` as applied: otherwise it runs old migrations again. None of the
seven changes or deletes rows or files of the site, and the deployed code works before and after them.

### Before: run these and save the results

```sql
-- 0018: access the server key has now
select relname,
       has_table_privilege('service_role', oid, 'select') as s, has_table_privilege('service_role', oid, 'insert') as i,
       has_table_privilege('service_role', oid, 'update') as u, has_table_privilege('service_role', oid, 'delete') as d
from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname;

-- 0019: the bucket settings it will overwrite
select id, public, file_size_limit, allowed_mime_types from storage.buckets order by id;

-- 0020: the Storage policies, with everything needed to recreate one
select policyname, permissive, roles, cmd, qual, with_check from pg_policies
where schemaname = 'storage' and tablename = 'objects';

-- 0021: what the two public API roles hold now, on tables and on single columns
select grantee, table_name, string_agg(privilege_type, ', ' order by privilege_type) as privileges
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated')
group by grantee, table_name order by grantee, table_name;

-- 0022: who can run each function, and what new objects give (the last two columns of the second one)
select oid::regprocedure as function, has_function_privilege('public', oid, 'execute') as everyone,
       has_function_privilege('anon', oid, 'execute') as anon,
       has_function_privilege('authenticated', oid, 'execute') as authenticated,
       has_function_privilege('service_role', oid, 'execute') as server
from pg_proc where pronamespace = 'public'::regnamespace order by 1;
select defaclrole::regrole as created_by, coalesce(nullif(defaclnamespace, 0)::regnamespace::text, 'any schema') as schema,
       defaclobjtype as kind, defaclacl as privileges
from pg_default_acl where defaclnamespace in (0, 'public'::regnamespace) order by 1, 2, 3;

-- 0023: must return three nulls before, and three names after
select to_regclass('public.onchain_cursors') as cursors, to_regclass('public.onchain_events') as events,
       to_regprocedure('public.save_onchain_window(bigint, bigint, text[], jsonb)') as save_function;

-- 0024: must return five nulls before, and five names after
select to_regclass('public.rpc_usage') as usage, to_regclass('public.rpc_budget') as budget, to_regclass('public.rpc_public_reads') as public_reads,
       to_regprocedure('public.take_rpc_quota(text, integer, integer, text, integer, integer, integer, integer)') as quota_function,
       to_regprocedure('public.take_public_read(text, integer, integer, integer, integer)') as public_function;
```

Any other policy in the last result that reads `issuer-logos` or `issuer-banners` also allows listing,
and `0020` doesn't remove it.

### After: check

| Migration | Check | Expected |
|---|---|---|
| `0018` | First query above | Every value `true` |
| `0019` | Second query above | The table in step 3 |
| `0020` | Third query above | No row named `Leitura publica das logos` |
| `0021` | Fourth query above | No rows. A row that remains was granted by another role: run `0021` as that role |
| `0022` | Fifth query above | `everyone`, `anon` and `authenticated` are `false` on every row; `server` is `true` for `settle_offering`, `mark_offering_settled` and `confirm_investment` |
| `0022` | Sixth query above | For `created_by = postgres`: no `anon=` or `authenticated=`, and one row `any schema`, kind `f`, with only `postgres=X/postgres`. Rows of `supabase_admin` don't change: `postgres` has no permission to. They only affect objects that Supabase itself creates |
| `0023` | Seventh query above | Three names. The first query then shows both tables with every value `true`, the fourth still returns no rows, and the fifth shows `save_onchain_window` with only `server` = `true` |
| `0024` | Eighth query above | Five names. The first query then shows `rpc_usage`, `rpc_budget` and `rpc_public_reads` with every value `true`, the fourth still returns no rows, and the fifth shows `take_rpc_quota` and `take_public_read` with only `server` = `true` |

Then run `npm run check:db-privileges` (above) against production. It must pass.

Open `/negociar/token-pmes` and `/perfil` as an issuer: the images still show, and uploading a
logo works. After `0021`, also sign in, open `/investir` as an investor and sign out.

### Rollback

No rollback here gives anything to `public`, `anon` or `authenticated`: the site uses none of the three, so
no failure of the site can be fixed that way. `tests/db-rollback.test.ts` runs this SQL.

- **`0018`:** nothing to undo if the first query already showed `true` everywhere, and don't revoke:
  that would remove access the site had before and take it down. Only for a table or action that showed
  `false`: `revoke <action> on public.<table> from service_role;`
- **`0019`:** put back the saved values, one bucket at a time:
  `update storage.buckets set public = <PUBLIC>, file_size_limit = <BYTES_OR_NULL>, allowed_mime_types = <ARRAY_OR_NULL> where id = '<BUCKET>';`
- **`0020`:** nothing to undo. A public bucket serves its files by URL without a policy; the one removed
  only let anyone list them.
- **`0021`:** only if the site gets `permission denied for table`. Give that one table back to the server,
  and to nobody else:
  `grant select, insert, update, delete on table public.<table> to service_role;`
- **`0022`:** only if the site gets `permission denied for function`. Give that one function back to the
  server, and to nobody else:
  `grant execute on function public.<name>(<types>) to service_role;`
  Then put the same line in a new migration, so that the next environment has it too.
- **`0023`:** go back to a deployment from before the new sync first: the current one needs these
  tables. Then, in this order:
  `drop function public.save_onchain_window(bigint, bigint, text[], jsonb);`
  `drop table public.onchain_events, public.onchain_cursors;`
  Nothing is lost for good: everything in them is read again from the chain. The old tables were never
  touched.
- **`0024`:** leave it in place: older deployments don't use it. Going back to one of them also puts the
  old public RPC key back in the browser code, and once that key is revoked they show nothing from
  Sepolia there, so fix the current one instead. To remove it anyway, only while no deployment with
  `/api/rpc/sepolia` is in use, because that route, the sync, `/socios` and the publication checks read
  nothing without the functions:
  `drop function public.take_public_read(text, integer, integer, integer, integer);`
  `drop function public.take_rpc_quota(text, integer, integer, text, integer, integer, integer, integer);`
  `drop table public.rpc_usage, public.rpc_budget, public.rpc_public_reads;`
