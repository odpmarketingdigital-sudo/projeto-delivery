-- Taxa de garçom OPCIONAL no recebimento da conta de mesa (salão + PDV).
--
--  1) `establishments.service_fee_percent` = percentual configurado pela loja em
--     /painel/configuracoes/salao (card "Taxa de garçom"). `0` desativa a taxa;
--     o padrão de 10% só define o valor inicial de quem ainda não configurou.
--     No recebimento o operador decide (switch "Cobrar taxa de garçom") se a
--     taxa entra NESTE pagamento — o percentual aqui é só o valor sugerido.
--
--  2) `table_session_payments` passa a registrar, em cada pagamento parcial, se
--     a taxa foi cobrada, com qual percentual e quanto foi recebido por fora do
--     consumo (`amount` continua sendo só o consumo; a taxa entra no caixa e no
--     comprovante como `service_fee_amount`).
--
--  Compatível com bases que já têm as duas tabelas: tudo é `if not exists`.
--  O código tolera as colunas ausentes (a taxa fica desabilitada e os
--  recebimentos seguem sem ela até a migração ser executada).

alter table public.establishments
  add column if not exists service_fee_percent numeric(5,2) not null default 10;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'establishments_service_fee_percent_range'
      and conrelid = 'public.establishments'::regclass
  ) then
    alter table public.establishments
      add constraint establishments_service_fee_percent_range
      check (service_fee_percent >= 0 and service_fee_percent <= 100);
  end if;
end
$$;

alter table public.table_session_payments
  add column if not exists service_fee_applied boolean not null default false,
  add column if not exists service_fee_percent numeric(5,2),
  add column if not exists service_fee_amount numeric(12,2) not null default 0;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'table_session_payments_service_fee_amount_non_negative'
      and conrelid = 'public.table_session_payments'::regclass
  ) then
    alter table public.table_session_payments
      add constraint table_session_payments_service_fee_amount_non_negative
      check (service_fee_amount >= 0);
  end if;
end
$$;

comment on column public.establishments.service_fee_percent is
  'Taxa de garçom (%) sugerida no recebimento de mesa; 0 desativa.';
comment on column public.table_session_payments.service_fee_applied is
  'true quando a taxa de garçom foi cobrada neste pagamento.';
comment on column public.table_session_payments.service_fee_percent is
  'Percentual da taxa de garçom aplicado neste pagamento (null quando não cobrada).';
comment on column public.table_session_payments.service_fee_amount is
  'Valor da taxa de garçom recebido por fora de `amount` neste pagamento.';
