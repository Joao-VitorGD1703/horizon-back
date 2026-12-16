-- Simula o mínimo do Supabase para testar as migrações num Postgres local descartável.
-- NÃO aplicar em produção.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

create schema auth;
create table auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb default '{}'::jsonb
);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claims', true)::jsonb->>'sub', '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

-- public.users como está hoje no projeto (RLS desligado, permissões abertas).
create table public.users (
  id uuid primary key default gen_random_uuid(),
  name varchar not null,
  email varchar not null unique,
  password_hash varchar not null,
  hotel_name varchar,
  subscription_status varchar default 'trial',
  created_at timestamptz default current_timestamp,
  subscription_ends_at timestamp,
  cancel_at_period_end boolean default false,
  premium_until timestamptz,
  stripe_customer_id text,
  stripe_subscription_id text,
  is_active boolean not null default true
);
grant all on public.users to anon, authenticated, service_role;

-- Estado de antes da migração: 1 usuário com linha, 1 sem linha (como em produção).
insert into auth.users (id, email, raw_user_meta_data) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'a@teste.local', '{}'),
  ('cccccccc-0000-0000-0000-000000000003', 'c@teste.local', '{}');
insert into public.users (id, name, email, password_hash)
  values ('aaaaaaaa-0000-0000-0000-000000000001', 'A', 'a@teste.local', 'HASHED_BY_SUPABASE_AUTH');

-- Ajudas para os testes.
create schema test;
create function test.as_user(p uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p)::text, true);
  execute 'set local role authenticated';
end $$;
create function test.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if cond is distinct from true then raise exception 'FALHOU: %', msg; end if;
end $$;
-- Executa um comando e confirma que dá erro (ex.: permissão negada).
create function test.fails(cmd text, msg text) returns void language plpgsql as $$
begin
  begin
    execute cmd;
  exception when others then
    return;
  end;
  raise exception 'FALHOU (devia dar erro): %', msg;
end $$;
grant usage on schema test to anon, authenticated;
grant execute on all functions in schema test to anon, authenticated;
