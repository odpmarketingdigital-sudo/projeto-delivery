-- ============================================================================
-- Caixa do PDV de balcão (não fiscal)
-- ============================================================================
-- O que faz
--  - `public.cash_registers`: uma linha por TURNO de caixa. `status = 'open'`
--    marca o caixa aberto (só pode existir UM por loja — índice único parcial),
--    com o fundo de troco (`opening_amount`); o fechamento grava
--    `closing_amount` (contado), `expected_amount` (calculado a partir dos
--    movimentos) e `difference_amount` (sobra/falta).
--  - `public.cash_register_movements`: tudo o que entra e sai da gaveta —
--    `sale` (venda recebida no balcão ou no fechamento de uma mesa), `sangria`
--    (retirada) e `suprimento` (reforço de troco). Cada venda guarda a forma de
--    pagamento do salão (`lib/paymentLabels`), o pedido de origem e o desconto
--    concedido, para o resumo do turno por forma de pagamento.
--
-- Como aplicar
--  - Supabase → SQL Editor → cole e execute. O script é idempotente
--    (`if not exists` / `drop policy if exists`), pode rodar mais de uma vez.
--  - Sem esta migração o PDV continua vendendo: `POST /api/pdv/checkout` cria o
--    pedido e apenas avisa que o caixa não foi movimentado
--    (`cash_warning`), e a tela mostra "migração pendente".
-- ============================================================================

-- 1) Turnos de caixa ----------------------------------------------------------
create table if not exists public.cash_registers (
  id                uuid primary key default gen_random_uuid(),
  establishment_id  uuid not null
    references public.establishments (id) on delete cascade,
  status            text not null default 'open',
  opened_at         timestamptz not null default now(),
  opened_by         uuid references auth.users (id) on delete set null,
  opening_amount    numeric(10,2) not null default 0,
  closed_at         timestamptz,
  closed_by         uuid references auth.users (id) on delete set null,
  closing_amount    numeric(10,2),
  expected_amount   numeric(10,2),
  difference_amount numeric(10,2),
  notes             text,
  closing_notes     text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint cash_registers_status_check
    check (status in ('open', 'closed'))
);

-- Bases que já tinham uma versão parcial da tabela recebem as colunas novas.
alter table public.cash_registers
  add column if not exists opened_at         timestamptz not null default now(),
  add column if not exists opened_by         uuid,
  add column if not exists opening_amount    numeric(10,2) not null default 0,
  add column if not exists closed_at         timestamptz,
  add column if not exists closed_by         uuid,
  add column if not exists closing_amount    numeric(10,2),
  add column if not exists expected_amount   numeric(10,2),
  add column if not exists difference_amount numeric(10,2),
  add column if not exists notes             text,
  add column if not exists closing_notes     text,
  add column if not exists created_at        timestamptz not null default now(),
  add column if not exists updated_at        timestamptz not null default now();

comment on table public.cash_registers is
  'Turnos de caixa do PDV de balcão: abertura (fundo de troco), fechamento (conferência de dinheiro) e sobra/falta.';
comment on column public.cash_registers.opening_amount is
  'Fundo de troco informado na abertura (dinheiro que já estava na gaveta).';
comment on column public.cash_registers.expected_amount is
  'Dinheiro que o sistema espera encontrar na gaveta no fechamento (fundo + vendas em dinheiro + suprimentos - sangrias).';
comment on column public.cash_registers.difference_amount is
  'closing_amount - expected_amount: positivo = sobra, negativo = falta.';
comment on column public.cash_registers.closing_notes is
  'Observação do operador no fechamento (separada da observação de abertura).';

-- Só um caixa aberto por loja: o segundo "Abrir caixa" é recusado pelo banco
-- (a API também responde 409 antes, para dar uma mensagem clara).
create unique index if not exists cash_registers_one_open_per_establishment
  on public.cash_registers (establishment_id)
  where status = 'open';

create index if not exists cash_registers_establishment_opened_idx
  on public.cash_registers (establishment_id, opened_at desc);

-- 2) Movimentos da gaveta -----------------------------------------------------
create table if not exists public.cash_register_movements (
  id               uuid primary key default gen_random_uuid(),
  cash_register_id uuid not null
    references public.cash_registers (id) on delete cascade,
  establishment_id uuid not null
    references public.establishments (id) on delete cascade,
  order_id         uuid references public.orders (id) on delete set null,
  type             text not null,
  payment_method   text,
  amount           numeric(10,2) not null default 0,
  discount         numeric(10,2) not null default 0,
  note             text,
  created_at       timestamptz not null default now(),
  constraint cash_register_movements_type_check
    check (type in ('sale', 'sangria', 'suprimento'))
);

alter table public.cash_register_movements
  add column if not exists order_id       uuid,
  add column if not exists payment_method text,
  add column if not exists amount         numeric(10,2) not null default 0,
  add column if not exists discount       numeric(10,2) not null default 0,
  add column if not exists note           text,
  add column if not exists created_at     timestamptz not null default now();

comment on table public.cash_register_movements is
  'Entradas e saídas da gaveta do PDV (vendas, sangrias e suprimentos) por turno de caixa.';
comment on column public.cash_register_movements.type is
  'sale = venda recebida no salão/balcão; sangria = retirada de dinheiro; suprimento = reforço de troco.';
comment on column public.cash_register_movements.payment_method is
  'Forma de pagamento recebida (`IN_STORE_PAYMENT_OPTIONS`). Nula em sangria/suprimento.';
comment on column public.cash_register_movements.discount is
  'Desconto concedido na venda (lançado no primeiro movimento do pedido, apenas informativo no resumo).';

create index if not exists cash_register_movements_register_idx
  on public.cash_register_movements (cash_register_id, created_at);
create index if not exists cash_register_movements_establishment_idx
  on public.cash_register_movements (establishment_id, created_at desc);
create index if not exists cash_register_movements_order_idx
  on public.cash_register_movements (order_id);

-- 3) updated_at automático ----------------------------------------------------
drop trigger if exists cash_registers_set_updated_at
  on public.cash_registers;
create trigger cash_registers_set_updated_at
  before update on public.cash_registers
  for each row execute function public.set_updated_at();

-- 4) RLS — leitura do dono da loja e do super admin ---------------------------
-- Escrita: exclusivamente pelas rotas de API (service role, bypass de RLS) —
-- o caixa nunca é aberto/fechado pelo navegador direto no Supabase.
alter table public.cash_registers enable row level security;
alter table public.cash_register_movements enable row level security;

drop policy if exists "cash_registers_select_owner" on public.cash_registers;
create policy "cash_registers_select_owner"
  on public.cash_registers
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = cash_registers.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "cash_registers_select_super_admin"
  on public.cash_registers;
create policy "cash_registers_select_super_admin"
  on public.cash_registers
  for select
  using (public.is_super_admin());

drop policy if exists "cash_register_movements_select_owner"
  on public.cash_register_movements;
create policy "cash_register_movements_select_owner"
  on public.cash_register_movements
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = cash_register_movements.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "cash_register_movements_select_super_admin"
  on public.cash_register_movements;
create policy "cash_register_movements_select_super_admin"
  on public.cash_register_movements
  for select
  using (public.is_super_admin());
