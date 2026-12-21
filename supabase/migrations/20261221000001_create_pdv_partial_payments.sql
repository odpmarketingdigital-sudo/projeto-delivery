-- ============================================================================
-- Pagamento parcial do PDV de balcão (uma parcela por vez)
-- ============================================================================
-- O que faz
--  - `public.pdv_partial_payments`: cada recebimento parcial de uma venda do
--    PDV (`POST /api/pdv/payments`), com valor, forma de pagamento, tipo e
--    bandeira do cartão e o troco em dinheiro (`cash_received`/`change_amount`).
--    A venda é criada no PRIMEIRO recebimento com `orders.payment_status =
--    'parcial'` e só passa para `'pago'` quando a soma das parcelas zera o
--    total; cada parcela entra no caixa (`cash_register_movements`) com a sua
--    própria forma de pagamento — o total da venda nunca é lançado duas vezes.
--  - `orders.counter_senha`: guarda a senha do balcão gerada na criação do
--    pedido para que o cupom final (impresso só quando o saldo zera) saia com
--    a mesma senha do pedido, inclusive quando o recebimento é retomado depois.
--  - Trigger `pdv_partial_payments_guard`: recusa (no banco) qualquer parcela
--    que faça a soma passar do total da venda, travando o pedido (`for update`)
--    para dois recebimentos simultâneos não sobreporem o saldo.
--
-- Como aplicar
--  - Supabase → SQL Editor → cole e execute. O script é idempotente
--    (`if not exists` / `drop policy if exists`), pode rodar mais de uma vez.
--  - Sem esta migração o PDV continua vendendo no modo "Pagar tudo"
--    (`POST /api/pdv/checkout`), e o modo "Pagamento parcial / dividir" avisa
--    que a migração está pendente.
-- ============================================================================

-- 1) Parcelas recebidas de uma venda do PDV -----------------------------------
create table if not exists public.pdv_partial_payments (
  id                uuid primary key default gen_random_uuid(),
  establishment_id  uuid not null
    references public.establishments (id) on delete cascade,
  order_id          uuid not null
    references public.orders (id) on delete cascade,
  amount            numeric(12,2) not null check (amount > 0),
  payment_method    text not null,
  card_type         text,
  card_brand        text,
  cash_received     numeric(12,2),
  change_amount     numeric(12,2),
  created_at        timestamptz not null default now()
);

comment on table public.pdv_partial_payments is
  'Recebimentos parciais de uma venda do PDV (uma linha por parcela; a soma fecha o total do pedido).';
comment on column public.pdv_partial_payments.amount is
  'Valor efetivamente recebido nesta parcela (nunca passa do saldo restante do pedido).';
comment on column public.pdv_partial_payments.payment_method is
  'Forma de pagamento da parcela (`IN_STORE_PAYMENT_OPTIONS`).';
comment on column public.pdv_partial_payments.card_type is
  'Tipo do cartão (credito/debito) quando a parcela foi no cartão do salão.';
comment on column public.pdv_partial_payments.card_brand is
  'Bandeira informada na maquininha (ex.: Visa), quando houver.';
comment on column public.pdv_partial_payments.cash_received is
  'Dinheiro entregue pelo cliente nesta parcela (somente forma dinheiro).';
comment on column public.pdv_partial_payments.change_amount is
  'Troco devolvido nesta parcela (cash_received - amount; somente dinheiro).';

create index if not exists pdv_partial_payments_order_idx
  on public.pdv_partial_payments (order_id, created_at);
create index if not exists pdv_partial_payments_establishment_idx
  on public.pdv_partial_payments (establishment_id, created_at desc);

-- 2) Salvaguarda de saldo -----------------------------------------------------
-- A API já valida a parcela contra o saldo restante (`planPdvPartialPayment`);
-- o trigger repete a checagem no banco e traduz a linha do pedido
-- (`for update`) para que dois recebimentos simultâneos da mesma venda não
-- consigam somar mais que o total.
create or replace function public.pdv_partial_payments_guard()
returns trigger
language plpgsql
as $$
declare
  order_total numeric(12,2);
  paid_total numeric(12,2);
begin
  select o.total into order_total
  from public.orders o
  where o.id = new.order_id
  for update;

  select coalesce(sum(p.amount), 0) into paid_total
  from public.pdv_partial_payments p
  where p.order_id = new.order_id;

  if order_total is not null and paid_total + new.amount > order_total + 0.005 then
    raise exception 'Pagamento parcial excede o saldo restante desta venda.';
  end if;

  return new;
end
$$;

drop trigger if exists pdv_partial_payments_guard on public.pdv_partial_payments;
create trigger pdv_partial_payments_guard
  before insert on public.pdv_partial_payments
  for each row execute function public.pdv_partial_payments_guard();

-- 3) Senha do balcão gravada no pedido ---------------------------------------
alter table public.orders
  add column if not exists counter_senha text;

comment on column public.orders.counter_senha is
  'Senha do balcão (ex.: 007) gerada na criação do pedido do PDV para reimprimir o cupom.';

-- 4) RLS — leitura do dono da loja e do super admin ---------------------------
-- Escrita: exclusivamente pelas rotas de API (service role, bypass de RLS).
alter table public.pdv_partial_payments enable row level security;

drop policy if exists "pdv_partial_payments_select_owner" on public.pdv_partial_payments;
create policy "pdv_partial_payments_select_owner"
  on public.pdv_partial_payments
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = pdv_partial_payments.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "pdv_partial_payments_select_super_admin"
  on public.pdv_partial_payments;
create policy "pdv_partial_payments_select_super_admin"
  on public.pdv_partial_payments
  for select
  using (public.is_super_admin());
