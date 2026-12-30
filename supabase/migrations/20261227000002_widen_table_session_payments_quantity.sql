-- ============================================================================
--  Quantidade decimal nos pagamentos por item da comanda de mesa
--
--  Produtos vendidos por peso/volume (products.unit_type em kg/g/l/ml, migração
--  20261227000001) têm quantidade decimal (até 3 casas) em `orders.items[]`.
--  A coluna `table_session_payments.quantity` nasceu `integer` (migração
--  20261207000001) e truncava esse valor ao receber a conta por item.
--
--  `numeric(12,3)` espelha a precisão usada pela aplicação (lib/units.ts):
--  registros antigos (inteiros) continuam válidos sem conversão.
-- ============================================================================

alter table public.table_session_payments
  alter column quantity type numeric(12,3)
  using quantity::numeric(12,3);

comment on column public.table_session_payments.quantity is
  'Quantidade recebida do item: inteira para unit_type = un; decimal (até 3 casas) para kg/g/l/ml.';
