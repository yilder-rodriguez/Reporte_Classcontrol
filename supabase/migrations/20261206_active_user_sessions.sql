-- Registro de la última sesión activa por cuenta. Solo la Edge Function con service role accede.
create table if not exists public.active_user_sessions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_key text not null,
  updated_at timestamptz not null default now()
);
alter table public.active_user_sessions enable row level security;
revoke all on public.active_user_sessions from anon, authenticated;
