-- Read by scripts/check-db-privileges.ts. One row: how many objects of schema public were checked, and
-- every privilege on them that PUBLIC, anon or authenticated has, directly or through a role they
-- belong to. A null privilege list means Postgres' built-in default (acldefault), which for a function
-- lets everyone run it. A missing role is an error on purpose: the check would find nothing.
with recursive api(role, oid) as (
  values ('PUBLIC', 0::oid), ('anon', 'anon'::regrole::oid), ('authenticated', 'authenticated'::regrole::oid)
  union
  select api.role, m.roleid from api join pg_auth_members m on m.member = api.oid
),
object(kind, name, acl) as (
  select case c.relkind when 'S' then 'sequence' when 'v' then 'view' when 'm' then 'materialized view' when 'f' then 'foreign table' else 'table' end,
         c.oid::regclass::text, coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's' else 'r' end::"char", c.relowner))
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
  union all
  select 'column', c.oid::regclass || '.' || quote_ident(a.attname), a.attacl
  from pg_class c join pg_attribute a on a.attrelid = c.oid
  where c.relnamespace = 'public'::regnamespace and a.attacl is not null and not a.attisdropped
  union all
  select 'function', p.oid::regprocedure::text, coalesce(p.proacl, acldefault('f', p.proowner))
  from pg_proc p where p.pronamespace = 'public'::regnamespace
),
opened(line) as (
  select distinct o.kind || ' ' || o.name || ': ' || api.role || ' has ' || string_agg(distinct g.privilege_type, ', ')
  from object o cross join lateral aclexplode(o.acl) g join api on api.oid = g.grantee
  group by o.kind, o.name, api.role
)
select (select count(*) from object)::int as checked, coalesce((select json_agg(line order by line) from opened), '[]') as opened;
