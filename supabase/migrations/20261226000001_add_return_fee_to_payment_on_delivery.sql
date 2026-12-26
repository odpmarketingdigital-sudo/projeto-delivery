--  Taxa de retorno no pagamento na entrega (cartão na maquininha / dinheiro).
--
--  `establishments.return_fee_*`: configuração feita pela loja em
--  /painel/configuracoes/pagamentos (card "Taxa de retorno (pagamento na
--  entrega)"). Default desligado e valor 0 — lojas que nunca configuraram nada
--  seguem exatamente como antes.
--
--  `orders.return_fee_amount` etc.: auditoria do pedido. Todos os campos têm
--  default (0 / false / null), então pedidos antigos continuam válidos sem
--  backfill. `cash_return_reason` grava o motivo do dinheiro que precisa voltar
--  à loja (`return_fee` | `payment_on_delivery`).
--
--  Idempotente: pode ser executada mais de uma vez no SQL Editor do Supabase.

alter table public.establishments
  add column if not exists return_fee_enabled boolean not null default false,
  add column if not exists return_fee_amount numeric(10,2) not null default 0,
  add column if not exists return_fee_apply_card boolean not null default true,
  add column if not exists return_fee_apply_cash boolean not null default true,
  add column if not exists return_fee_own_delivery boolean not null default true,
  add column if not exists return_fee_partner_delivery boolean not null default true;

alter table public.orders
  add column if not exists return_fee_amount numeric(10,2) not null default 0,
  add column if not exists requires_pos_terminal boolean not null default false,
  add column if not exists requires_cash_return boolean not null default false,
  add column if not exists cash_return_reason text;

comment on column public.establishments.return_fee_enabled is
  'Cobra taxa de retorno no pagamento na entrega (cartão na maquininha e/ou dinheiro)';
comment on column public.establishments.return_fee_amount is
  'Valor fixo da taxa de retorno em R$ (cobrado uma vez por pedido de entrega elegível)';
comment on column public.establishments.return_fee_apply_card is
  'Aplica a taxa no cartão/vale na entrega (maquininha)';
comment on column public.establishments.return_fee_apply_cash is
  'Aplica a taxa no dinheiro na entrega (devolução do valor ao estabelecimento)';
comment on column public.establishments.return_fee_own_delivery is
  'Aplica a taxa quando a entrega é feita pelo entregador próprio';
comment on column public.establishments.return_fee_partner_delivery is
  'Aplica a taxa quando o pedido é enviado ao sistema de entregas/parceiro externo';

comment on column public.orders.return_fee_amount is
  'Taxa de retorno cobrada no pedido (R$; 0 quando não aplicável)';
comment on column public.orders.requires_pos_terminal is
  'Pedido exige que o entregador leve e devolva a maquininha (cartão/vale na entrega)';
comment on column public.orders.requires_cash_return is
  'Pedido exige que o entregador devolva dinheiro à loja (pagamento em dinheiro na entrega)';
comment on column public.orders.cash_return_reason is
  'Motivo do retorno em dinheiro: return_fee | payment_on_delivery';
