alter table public.products
  add column if not exists priority boolean not null default false;
