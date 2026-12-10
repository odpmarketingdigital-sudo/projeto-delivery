-- ============================================================================
-- Cartão do salão no caixa: tipo (crédito/débito) + bandeira
-- ============================================================================
-- O que faz
--  - `cash_register_movements.card_type`  → 'credito' | 'debito' da venda no
--    cartão (NULL em dinheiro/Pix/vale e em sangria/suprimento);
--  - `cash_register_movements.card_brand` → bandeira informada na maquininha
--    ("Visa", "Mastercard"...), opcional.
--  Com isso o histórico de caixa mostra as vendas em cartão separadas por tipo
--  e por bandeira (`CashRegisterSummary.by_card_brand`) e cada movimento pode
--  ser conferido contra o extrato da maquininha.
--
--  Também garante, para bases muito antigas, `orders.card_type`/`card_brand`
--  (criadas na migração 20261116000001_add_card_brands.sql) — o PDV grava o
--  tipo/bandeira do cartão no pedido.
--
-- Como aplicar
--  Supabase → SQL Editor → cole e execute. Script idempotente
--  (`add column if not exists` / `do $$ ... exception when duplicate_object`),
--  pode rodar mais de uma vez.
--
-- Compatibilidade
--  Sem esta migração o caixa continua funcionando: a API tenta gravar
--  tipo/bandeira e, se a coluna não existir, regrava o movimento sem elas
--  (`recordCashSaleMovements` em `lib/cashRegister.ts`).
-- ============================================================================

-- 1) Tipo e bandeira do cartão nos movimentos da gaveta ------------------------
alter table public.cash_register_movements
  add column if not exists card_type  text,
  add column if not exists card_brand text;

do $$
begin
  alter table public.cash_register_movements
    add constraint cash_register_movements_card_type_check
    check (card_type is null or card_type in ('credito', 'debito'));
exception when duplicate_object then null;
end
$$;

comment on column public.cash_register_movements.card_type is
  'Tipo do cartão da venda no salão: credito | debito. NULL em dinheiro/Pix/vale e em sangria/suprimento.';

comment on column public.cash_register_movements.card_brand is
  'Bandeira do cartão informada na maquininha (ex.: Visa). Opcional; NULL quando não informada.';

-- Índice parcial: o histórico/resumo consulta só os movimentos de cartão.
create index if not exists cash_register_movements_card_idx
  on public.cash_register_movements (establishment_id, card_type, card_brand)
  where card_type is not null;

-- 2) Pedidos: garante as colunas usadas pelo PDV ------------------------------
alter table public.orders
  add column if not exists card_type  text,
  add column if not exists card_brand text;

do $$
begin
  alter table public.orders
    add constraint orders_card_type_check
    check (card_type is null or card_type in ('credito', 'debito'));
exception when duplicate_object then null;
end
$$;

-- 3) Movimentos antigos ------------------------------------------------------
-- Antes da separação crédito/débito, o cartão do salão era gravado como
-- `cartao_salao` (sem tipo). Não há como saber o tipo real, então NADA é
-- reescrito: `normalizeInStorePaymentMethod` (lib/paymentLabels) converte o
-- código legado em `credito_salao` apenas na LEITURA, e `card_type`/`card_brand`
-- ficam NULL nesses movimentos.
comment on table public.cash_register_movements is
  'Entradas e saídas da gaveta do PDV (vendas, sangrias e suprimentos) por turno de caixa. `card_type`/`card_brand` identificam o cartão do salão (migração 20261206000001).';
