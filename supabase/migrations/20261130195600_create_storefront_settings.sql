-- AASHABI storefront identity settings
-- Public visitors may read the single published settings record.
-- Only authenticated users listed as store_admin in public.admin_profiles may write it.

create table if not exists public.storefront_settings (
  id text primary key default 'main' check (id = 'main'),
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);

alter table public.storefront_settings enable row level security;

drop policy if exists "Public can read storefront settings" on public.storefront_settings;
create policy "Public can read storefront settings"
on public.storefront_settings
for select to anon, authenticated
using (id = 'main');

drop policy if exists "Store admins can insert storefront settings" on public.storefront_settings;
create policy "Store admins can insert storefront settings"
on public.storefront_settings
for insert to authenticated
with check (
  id = 'main'
  and exists (
    select 1 from public.admin_profiles ap
    where ap.user_id = auth.uid() and ap.role = 'store_admin'
  )
);

drop policy if exists "Store admins can update storefront settings" on public.storefront_settings;
create policy "Store admins can update storefront settings"
on public.storefront_settings
for update to authenticated
using (
  id = 'main'
  and exists (
    select 1 from public.admin_profiles ap
    where ap.user_id = auth.uid() and ap.role = 'store_admin'
  )
)
with check (
  id = 'main'
  and exists (
    select 1 from public.admin_profiles ap
    where ap.user_id = auth.uid() and ap.role = 'store_admin'
  )
);

insert into public.storefront_settings (id, settings)
values ('main', '{}'::jsonb)
on conflict (id) do nothing;
