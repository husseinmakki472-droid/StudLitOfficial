-- Run once in Supabase → SQL Editor.
-- When a row is added to auth.users (a new account), call the site's
-- signup-alert function with the new user's id. The function looks the user
-- up itself, so only the id is sent.

create extension if not exists pg_net;

create or replace function public.notify_signup_alert()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  perform net.http_post(
    url := 'https://frabjous-parfait-483cf8.netlify.app/.netlify/functions/signup-alert',
    body := jsonb_build_object('id', new.id),
    headers := '{"Content-Type": "application/json"}'::jsonb
  );
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_alert on auth.users;
create trigger on_auth_user_created_alert
  after insert on auth.users
  for each row execute function public.notify_signup_alert();
