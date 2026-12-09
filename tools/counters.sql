-- StudLit counters: generation usage and leaderboard rows.
--
-- Run once in Supabase → SQL Editor. Safe to run again.
--
-- Why: these counters used to live in Netlify Blobs, where a read can lag a
-- few seconds behind the last write. Two quick requests could both read the
-- old number, so a fast-clicking student could go past their limit, and a
-- leaderboard row could be dropped. Postgres updates each row atomically.
--
-- Only the server (service role) can touch these tables. Row level security
-- is on with no policies, so the public anon key gets nothing.

-- ── Generation usage ───────────────────────────────────────────────────────
create table if not exists public.sl_usage (
  user_id     uuid primary key,
  lifetime    numeric not null default 0,   -- free accounts: total ever used
  month       text    not null default '',  -- 'YYYY-MM' (UTC) of month_units
  month_units numeric not null default 0,   -- Pro accounts: used this month
  pod_month   text    not null default '',
  pod_count   integer not null default 0,   -- podcasts made in pod_month
  updated_at  timestamptz not null default now()
);

-- One row per charge or refund key, so a retried request never bills twice.
create table if not exists public.sl_charges (
  key        text primary key,
  units      numeric not null,
  created_at timestamptz not null default now()
);

alter table public.sl_usage   enable row level security;
alter table public.sl_charges enable row level security;

-- Charge p_units if the user is under their limit. One transaction, row lock.
-- Returns {allowed, reason, remaining, limit, repeat, needs_seed}.
-- needs_seed: no row yet; the server copies the old Blobs count in with
-- sl_seed_usage and calls again.
create or replace function public.sl_consume(
  p_user uuid, p_units numeric, p_is_pro boolean,
  p_free_limit numeric, p_pro_limit numeric, p_month text, p_key text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.sl_usage%rowtype;
begin
  if p_key is not null and exists (select 1 from public.sl_charges where key = p_key) then
    return jsonb_build_object('allowed', true, 'repeat', true);
  end if;
  select * into r from public.sl_usage where user_id = p_user for update;
  if not found then
    return jsonb_build_object('needs_seed', true);
  end if;
  if r.month <> p_month then r.month := p_month; r.month_units := 0; end if;
  if p_is_pro then
    if r.month_units + p_units > p_pro_limit then
      return jsonb_build_object('allowed', false, 'reason', 'pro_cap', 'remaining', 0, 'limit', p_pro_limit);
    end if;
  elsif r.lifetime + p_units > p_free_limit then
    return jsonb_build_object('allowed', false, 'reason', 'free_cap',
      'remaining', greatest(0, p_free_limit - r.lifetime), 'limit', p_free_limit);
  end if;
  update public.sl_usage
     set lifetime = round(r.lifetime + p_units, 2), month = r.month,
         month_units = round(r.month_units + p_units, 2), updated_at = now()
   where user_id = p_user;
  if p_key is not null then
    insert into public.sl_charges(key, units) values (p_key, p_units) on conflict do nothing;
  end if;
  return jsonb_build_object('allowed', true,
    'remaining', case when p_is_pro then round(p_pro_limit - (r.month_units + p_units), 2)
                      else round(p_free_limit - (r.lifetime + p_units), 2) end,
    'limit', case when p_is_pro then p_pro_limit else p_free_limit end);
end $$;

-- First use: carry the count over from the old store. Never overwrites.
create or replace function public.sl_seed_usage(
  p_user uuid, p_lifetime numeric, p_month text, p_month_units numeric, p_pod_month text, p_pod_count integer
) returns void
language sql security definer set search_path = public as $$
  insert into public.sl_usage(user_id, lifetime, month, month_units, pod_month, pod_count)
  values (p_user, coalesce(p_lifetime, 0), coalesce(p_month, ''), coalesce(p_month_units, 0),
          coalesce(p_pod_month, ''), coalesce(p_pod_count, 0))
  on conflict (user_id) do nothing;
$$;

-- Give back units for a run that produced nothing. Once per key, never below zero.
create or replace function public.sl_refund(p_user uuid, p_units numeric, p_month text, p_key text)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if p_key is not null then
    insert into public.sl_charges(key, units) values ('refund:' || p_key, -p_units) on conflict do nothing;
    if not found then return false; end if;
  end if;
  update public.sl_usage
     set lifetime = greatest(0, round(lifetime - p_units, 2)),
         month_units = case when month = p_month then greatest(0, round(month_units - p_units, 2)) else month_units end,
         updated_at = now()
   where user_id = p_user;
  return found;
end $$;

-- Count a finished podcast for the month.
create or replace function public.sl_record_podcast(p_user uuid, p_month text)
returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  insert into public.sl_usage(user_id) values (p_user) on conflict do nothing;
  update public.sl_usage
     set pod_count = case when pod_month = p_month then pod_count + 1 else 1 end,
         pod_month = p_month, updated_at = now()
   where user_id = p_user
  returning pod_count into n;
  return n;
end $$;

-- ── Leaderboard ────────────────────────────────────────────────────────────
-- One row per student, written only by the server. Reads go through the
-- server too, which returns names and points but never user ids or emails.
create table if not exists public.sl_board (
  user_id    uuid primary key,
  name       text    not null,
  avatar     text    not null default '',
  school     text    not null default '',
  hidden     boolean not null default false,
  total      integer not null default 0,
  week_key   text    not null default '',
  week       integer not null default 0,
  month_key  text    not null default '',
  month      integer not null default 0,
  streak     integer not null default 0,
  sets       integer not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.sl_board enable row level security;
create index if not exists sl_board_week  on public.sl_board (week_key, week desc);
create index if not exists sl_board_month on public.sl_board (month_key, month desc);
create index if not exists sl_board_total on public.sl_board (total desc);

-- Only the service role may call these.
revoke all on function public.sl_consume(uuid, numeric, boolean, numeric, numeric, text, text) from public, anon, authenticated;
revoke all on function public.sl_seed_usage(uuid, numeric, text, numeric, text, integer) from public, anon, authenticated;
revoke all on function public.sl_refund(uuid, numeric, text, text) from public, anon, authenticated;
revoke all on function public.sl_record_podcast(uuid, text) from public, anon, authenticated;
grant execute on function public.sl_consume(uuid, numeric, boolean, numeric, numeric, text, text) to service_role;
grant execute on function public.sl_seed_usage(uuid, numeric, text, numeric, text, integer) to service_role;
grant execute on function public.sl_refund(uuid, numeric, text, text) to service_role;
grant execute on function public.sl_record_podcast(uuid, text) to service_role;
grant all on public.sl_usage, public.sl_charges, public.sl_board to service_role;
