-- StudLit anti-abuse: remembers which email and which card already used a
-- free allowance or a free trial.
--
-- Run once in Supabase → SQL Editor. Safe to run again.
--
-- kind 'email'       value = normalized email (Gmail dots and +tags removed)
--                    user_id = the first account with that email. Later
--                    accounts with the same email share its free generations.
-- kind 'uid'         value = an account id, user_id = whose free generations it uses
-- kind 'trial_email' value = normalized email that started a free trial
-- kind 'trial_card'  value = Stripe card fingerprint that started a free trial
--
-- Server only: row level security on, no policies.

create table if not exists public.sl_identity (
  kind       text not null,
  value      text not null,
  user_id    uuid not null,
  created_at timestamptz not null default now(),
  primary key (kind, value)
);
alter table public.sl_identity enable row level security;
grant all on public.sl_identity to service_role;

-- Record value → user once; return whoever holds it (the first to claim it).
create or replace function public.sl_claim(p_kind text, p_value text, p_user uuid)
returns uuid
language plpgsql security definer set search_path = public as $$
declare owner uuid;
begin
  insert into public.sl_identity(kind, value, user_id) values (p_kind, p_value, p_user)
  on conflict (kind, value) do nothing;
  select user_id into owner from public.sl_identity where kind = p_kind and value = p_value;
  return owner;
end $$;
revoke all on function public.sl_claim(text, text, uuid) from public, anon, authenticated;
grant execute on function public.sl_claim(text, text, uuid) to service_role;
