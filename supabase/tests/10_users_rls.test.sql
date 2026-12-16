-- P1/P2: public.users fechada por RLS e linha criada pelo trigger.
begin;

-- Backfill: o usuário C (sem linha antes) ganhou linha com nome do e-mail.
select test.ok((select name from public.users where id = 'cccccccc-0000-0000-0000-000000000003') = 'c',
               'backfill cria linha para quem só estava no auth');

-- Trigger: novo cadastro com metadados.
insert into auth.users (id, email, raw_user_meta_data)
  values ('bbbbbbbb-0000-0000-0000-000000000002', 'b@teste.local', '{"name":"Bia","hotel_name":"Pousada B"}');
select test.ok((select name = 'Bia' and hotel_name = 'Pousada B' and subscription_status = 'trial'
                  from public.users where id = 'bbbbbbbb-0000-0000-0000-000000000002'),
               'trigger cria linha com name e hotel_name do signUp');

-- Trigger não trava cadastro com e-mail já existente em users.
insert into auth.users (id, email) values ('dddddddd-0000-0000-0000-000000000004', 'a@teste.local');
select test.ok(not exists (select 1 from public.users where id = 'dddddddd-0000-0000-0000-000000000004'),
               'conflito de e-mail não derruba o cadastro');

-- Como A.
select test.as_user('aaaaaaaa-0000-0000-0000-000000000001');
select test.ok((select count(*) from public.users) = 1, 'A vê só a própria linha');
select test.ok((select email from public.users) = 'a@teste.local', 'a linha vista é a de A');
update public.users set name = 'A novo' where id = 'aaaaaaaa-0000-0000-0000-000000000001';
select test.ok((select name from public.users) = 'A novo', 'A edita o próprio nome');
update public.users set name = 'hack' where id = 'bbbbbbbb-0000-0000-0000-000000000002';
select test.fails($$update public.users set premium_until = now() + interval '1 year'$$, 'A não se dá Premium');
select test.fails($$update public.users set subscription_status = 'premium'$$, 'A não muda o status');
select test.fails($$insert into public.users (id, name, email, password_hash) values (gen_random_uuid(), 'x', 'x@x', 'x')$$, 'A não insere linha');
select test.fails($$delete from public.users$$, 'A não apaga');
select test.fails($$truncate public.users$$, 'A não trunca');
reset role;
select test.ok((select name from public.users where id = 'bbbbbbbb-0000-0000-0000-000000000002') = 'Bia',
               'A não altera a linha de B');

-- Anônimo: nada.
set local role anon;
select test.fails($$select count(*) from public.users$$, 'anon não lê users');
select test.fails($$update public.users set subscription_status = 'premium'$$, 'anon não grava users');
reset role;

rollback;
