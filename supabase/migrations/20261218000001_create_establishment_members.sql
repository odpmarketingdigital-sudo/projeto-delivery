-- ============================================================================
--  Equipe e Permissões — membros da loja com módulos liberados individualmente
--  Execute no SQL Editor do Supabase (idempotente).
--
--  Evolui o antigo "Modo garçom" (PIN por aparelho, tabela
--  establishment_waiter_pins) para contas de equipe de verdade: o dono (ou o
--  super admin) cadastra várias pessoas em `establishment_members`, cada uma com
--  o próprio login no Supabase Auth (papel `profiles.role = 'member'`) e uma
--  lista de módulos permitidos (`permissions text[]`).
--
--  Este arquivo:
--    1. inclui o papel `member` no CHECK de `profiles.role`;
--    2. cria `public.establishment_members` (vínculo usuário ↔ loja);
--    3. cria as funções de apoio `is_establishment_owner` e
--       `is_establishment_member`;
--    4. liga a RLS: cada membro lê apenas o próprio vínculo; o dono da loja
--       (e o super admin) lê e escreve todos os vínculos da própria loja;
--    5. libera para o membro a leitura da loja à qual está vinculado
--       (RLS `establishments_select_member`).
--
--  Compatibilidade:
--    - `establishment_waiter_pins` / `WaiterModeCard` continuam funcionando
--      como antes (modo legado/opcional, restrito ao aparelho do salão);
--    - nenhuma tabela existente é alterada, exceto o CHECK de papel em
--      `profiles` e uma policy adicional de SELECT em `establishments`;
--    - pedidos, caixa e histórico não referenciam `establishment_members`:
--      desativar/remover um membro nunca apaga o histórico da loja.
--
--  Chaves de `permissions` (espelham `PERMISSION_KEYS` em `lib/permissions.ts`):
--    dashboard, pedidos, mesas, pdv, cardapio, clientes, cupons, fidelidade,
--    whatsapp, config_loja, config_horario, config_entrega, config_pagamentos,
--    config_salao, config_impressao, integracoes, assinatura, equipe
--  Ao criar uma chave nova no código, rode um ALTER para atualizar o CHECK
--  `establishment_members_permissions_check` (bloco 2.2 abaixo).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Papel `member` em profiles
--    O CHECK original aceitava apenas super_admin/admin/cliente. O bloco
--    remove qualquer constraint CHECK de `role` em `profiles` (o nome pode
--    variar entre bases) e recria com os quatro valores.
-- ---------------------------------------------------------------------------
do $$
declare
  c record;
begin
  for c in
    select con.conname
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
      join pg_namespace nsp on nsp.oid = rel.relnamespace
     where nsp.nspname = 'public'
       and rel.relname = 'profiles'
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%role%'
  loop
    execute format(
      'alter table public.profiles drop constraint if exists %I',
      c.conname
    );
  end loop;

  alter table public.profiles
    add constraint profiles_role_check
    check (role in ('super_admin', 'admin', 'cliente', 'member'));
end $$;

comment on column public.profiles.role is
  'Papel do usuário: super_admin (SaaS), admin (dono da loja), member (equipe da loja) ou cliente.';

-- ---------------------------------------------------------------------------
-- 2) Tabela de membros da equipe
--    Um vínculo por (loja, usuário). O mesmo usuário pode, em teoria, ter
--    vínculos em lojas diferentes; o painel resolve o primeiro vínculo ativo.
-- ---------------------------------------------------------------------------
create table if not exists public.establishment_members (
  id               uuid primary key default gen_random_uuid(),
  establishment_id uuid not null
                     references public.establishments (id) on delete cascade,
  user_id          uuid not null
                     references auth.users (id) on delete cascade,
  name             text not null default '',
  email            text not null default '',
  role_label       text not null default '',
  permissions      text[] not null default '{}',
  active           boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint establishment_members_establishment_user_key
    unique (establishment_id, user_id)
);

comment on table public.establishment_members is
  'Equipe da loja: vínculo usuário (auth.users) ↔ estabelecimento com cargo e módulos liberados.';
comment on column public.establishment_members.role_label is
  'Cargo exibido no painel (ex.: Garçom, Caixa, Marketing).';
comment on column public.establishment_members.permissions is
  'Chaves de módulos liberados (ver PERMISSION_KEYS em lib/permissions.ts).';
comment on column public.establishment_members.active is
  'false = acesso suspenso (o membro continua existindo, mas sem permissões).';

create index if not exists establishment_members_establishment_idx
  on public.establishment_members (establishment_id);
create index if not exists establishment_members_user_idx
  on public.establishment_members (user_id);

-- ---------------------------------------------------------------------------
-- 2.1) updated_at automático (função criada no schema base)
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'set_updated_at'
  ) then
    drop trigger if exists establishment_members_set_updated_at
      on public.establishment_members;
    create trigger establishment_members_set_updated_at
      before update on public.establishment_members
      for each row execute function public.set_updated_at();
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2.2) CHECK das chaves de permissão
--      Mantém o banco alinhado a `lib/permissions.ts` (nenhuma chave inventada
--      por chamada direta à API REST).
-- ---------------------------------------------------------------------------
alter table public.establishment_members
  drop constraint if exists establishment_members_permissions_check;

alter table public.establishment_members
  add constraint establishment_members_permissions_check
  check (
    permissions <@ array[
      'dashboard',
      'pedidos',
      'mesas',
      'pdv',
      'cardapio',
      'clientes',
      'cupons',
      'fidelidade',
      'whatsapp',
      'config_loja',
      'config_horario',
      'config_entrega',
      'config_pagamentos',
      'config_salao',
      'config_impressao',
      'integracoes',
      'assinatura',
      'equipe'
    ]::text[]
  );

-- ---------------------------------------------------------------------------
-- 3) Funções de apoio (security definer: consultam tabelas protegidas por RLS
--    sem depender da policy do chamador — mesmo padrão de `is_super_admin`).
-- ---------------------------------------------------------------------------

-- Super admin (recriada por garantia; já existe no schema base).
create or replace function public.is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'super_admin'
  );
$$;

-- Dono da loja (establishments.user_id = usuário da sessão).
create or replace function public.is_establishment_owner(p_establishment_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.establishments e
    where e.id = p_establishment_id
      and e.user_id = auth.uid()
  );
$$;

-- Membro ativo da loja (usado pela policy de leitura de `establishments`).
create or replace function public.is_establishment_member(p_establishment_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.establishment_members m
    where m.establishment_id = p_establishment_id
      and m.user_id = auth.uid()
      and m.active
  );
$$;

-- ---------------------------------------------------------------------------
-- 4) RLS de `establishment_members`
--    - membro lê apenas o próprio vínculo (o painel precisa disso para montar
--      o menu e as permissões no cliente);
--    - dono da loja e super admin leem e escrevem todos os vínculos;
--    - nenhuma outra escrita direta: a API `/api/team*` roda com service role
--      (bypass de RLS) e repete a verificação de papel no servidor.
-- ---------------------------------------------------------------------------
alter table public.establishment_members enable row level security;

drop policy if exists "establishment_members_select_self"
  on public.establishment_members;
create policy "establishment_members_select_self"
  on public.establishment_members
  for select
  using (auth.uid() = user_id);

drop policy if exists "establishment_members_select_owner"
  on public.establishment_members;
create policy "establishment_members_select_owner"
  on public.establishment_members
  for select
  using (
    public.is_establishment_owner(establishment_id)
    or public.is_super_admin()
  );

drop policy if exists "establishment_members_write_owner"
  on public.establishment_members;
create policy "establishment_members_write_owner"
  on public.establishment_members
  for all
  using (
    public.is_establishment_owner(establishment_id)
    or public.is_super_admin()
  )
  with check (
    public.is_establishment_owner(establishment_id)
    or public.is_super_admin()
  );

-- ---------------------------------------------------------------------------
-- 5) Leitura da loja pelo membro
--    `establishments_select_own` só libera o dono (`user_id = auth.uid()`).
--    A policy abaixo deixa o membro enxergar a loja à qual está vinculado —
--    necessária para o seletor de estabelecimento (`useEstablishment`) e para
--    o nome da loja no cartão da sidebar. Escrita continua exclusiva do dono
--    (as rotas de API usam service role depois de validar a permissão).
-- ---------------------------------------------------------------------------
drop policy if exists "establishments_select_member" on public.establishments;
create policy "establishments_select_member"
  on public.establishments
  for select
  using (public.is_establishment_member(id));


