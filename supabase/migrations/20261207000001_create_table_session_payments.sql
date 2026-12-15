-- Pagamentos parciais da comanda de mesa (por item, valor livre ou cota de
-- divisão por pessoa). O pedido só vira `pago` quando o saldo da mesa zera;
-- antes disso, cada linha desta tabela guarda quanto já foi recebido.
create table if not exists public.table_session_payments (
  id uuid primary key default gen_random_uuid(),
  establishment_id uuid not null references public.establishments(id) on delete cascade,
  table_id uuid not null references public.restaurant_tables(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  item_index integer,
  quantity integer,
  amount numeric(12,2) not null check (amount > 0),
  payment_method text not null,
  card_brand text,
  cash_received numeric(12,2),
  change_amount numeric(12,2),
  created_at timestamptz not null default now()
);

create index if not exists table_session_payments_table_id_idx
  on public.table_session_payments (table_id, created_at desc);

create index if not exists table_session_payments_order_id_idx
  on public.table_session_payments (order_id);

alter table public.table_session_payments enable row level security;

drop policy if exists "table_session_payments_select_owner" on public.table_session_payments;
create policy "table_session_payments_select_owner"
  on public.table_session_payments
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = table_session_payments.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "table_session_payments_select_super_admin"
  on public.table_session_payments;
create policy "table_session_payments_select_super_admin"
  on public.table_session_payments
  for select
  using (public.is_super_admin());
