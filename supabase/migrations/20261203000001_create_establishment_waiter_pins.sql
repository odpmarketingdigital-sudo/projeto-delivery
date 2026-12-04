-- ============================================================================
--  Modo Garçom — PIN de acesso restrito ao salão (/painel/mesas)
--  Execute no SQL Editor do Supabase (idempotente).
--
--  O garçom usa o MESMO login da loja. Para que ele não abra cardápio,
--  configurações, assinatura ou dados da loja, o painel entra em "modo garçom"
--  depois que o dono digita um PIN curto (4 a 6 dígitos) cadastrado em
--  /painel/configuracoes. O modo fica marcado por um cookie httpOnly e é
--  validado pelo middleware (`lib/supabase/middleware.ts`).
--
--  Este arquivo cria:
--    1. public.establishment_waiter_pins → um PIN (hash scrypt) por loja.
--
--  Segurança:
--    - o PIN é gravado como `scrypt$<salt>$<hash>` por
--      `lib/supabase/waiterPin.ts` (nunca em texto puro);
--    - RLS LIGADA e NENHUMA policy: anon/authenticated não leem nem escrevem;
--      somente as rotas de API (service role, bypass RLS) tocam nestes dados.
--
--  Compatibilidade: não altera nenhuma tabela existente. Sem o cadastro do PIN
--  o modo garçom simplesmente não pode ser ativado (a tela avisa o dono).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) PIN do modo garçom (1 linha por estabelecimento)
-- ---------------------------------------------------------------------------
create table if not exists public.establishment_waiter_pins (
  establishment_id uuid primary key
                     references public.establishments (id) on delete cascade,
  pin_hash         text not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

comment on table public.establishment_waiter_pins is
  'PIN (hash scrypt) do modo garçom — restringe o painel ao salão (/painel/mesas).';

comment on column public.establishment_waiter_pins.pin_hash is
  'Hash no formato scrypt$salt$hash (hex). Nunca grave o PIN em texto puro.';

-- `updated_at` automático (função criada na migração 20261202000001).
do $$
begin
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'set_updated_at'
  ) then
    drop trigger if exists establishment_waiter_pins_set_updated_at
      on public.establishment_waiter_pins;
    create trigger establishment_waiter_pins_set_updated_at
      before update on public.establishment_waiter_pins
      for each row execute function public.set_updated_at();
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2) RLS — nenhuma policy de propósito
--    Sem policy, `anon` e `authenticated` não leem nem escrevem: o PIN só é
--    acessível pelas rotas de API, que usam a service role.
-- ---------------------------------------------------------------------------
alter table public.establishment_waiter_pins enable row level security;

-- Garante que nenhuma policy antiga (de tentativas anteriores) fique ativa.
drop policy if exists "establishment_waiter_pins_select_owner"
  on public.establishment_waiter_pins;
drop policy if exists "establishment_waiter_pins_write_owner"
  on public.establishment_waiter_pins;
