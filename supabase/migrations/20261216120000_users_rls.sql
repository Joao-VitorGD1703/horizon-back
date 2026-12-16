-- P1/P2: fecha a tabela public.users (RLS) e cria a linha do usuário no banco.
-- Antes: RLS desligado e anon/authenticated com SELECT/INSERT/UPDATE/DELETE/TRUNCATE.
-- Depois: cada usuário logado lê só a própria linha e edita só name e hotel_name.
-- Assinatura (subscription_status, premium_until, cancel_at_period_end, stripe_*)
-- passa a ser gravada apenas pelo server (service role, que ignora o RLS).
--
-- Ordem segura de publicação: 1) front sem o insert do cadastro e sem o update
-- do CheckoutSuccess; 2) esta migração; 3) teste com conta nova.

-- 1) Liga a linha de users ao usuário do Auth (apagar no Auth apaga aqui).
alter table public.users
  add constraint users_id_fkey foreign key (id) references auth.users(id) on delete cascade;

-- 2) Permissões e RLS.
alter table public.users enable row level security;

revoke all on public.users from anon;
revoke all on public.users from authenticated;
grant select on public.users to authenticated;
grant update (name, hotel_name) on public.users to authenticated;

create policy users_select_own on public.users
  for select to authenticated
  using (id = (select auth.uid()));

create policy users_update_own on public.users
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- 3) A linha em users nasce no banco quando o usuário é criado no Auth.
--    name e hotel_name vêm de signUp({ options: { data: { name, hotel_name } } }).
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.users (id, email, name, hotel_name, password_hash, subscription_status)
  values (
    new.id,
    new.email,
    coalesce(nullif(new.raw_user_meta_data->>'name', ''), split_part(new.email, '@', 1)),
    nullif(new.raw_user_meta_data->>'hotel_name', ''),
    'MANAGED_BY_SUPABASE_AUTH',
    'trial'
  )
  on conflict do nothing;   -- id ou e-mail já existentes não podem travar o cadastro
  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 4) Cria a linha de quem já está no Auth e ainda não tem linha em users.
insert into public.users (id, email, name, hotel_name, password_hash, subscription_status)
select a.id,
       a.email,
       coalesce(nullif(a.raw_user_meta_data->>'name', ''), split_part(a.email, '@', 1)),
       nullif(a.raw_user_meta_data->>'hotel_name', ''),
       'MANAGED_BY_SUPABASE_AUTH',
       'trial'
  from auth.users a
 where a.email is not null
   and not exists (select 1 from public.users u where u.id = a.id)
on conflict do nothing;
