-- ============================================================================
--  Mesas do salão + canais de atendimento "Mesa" e "Balcão"
--  Execute no SQL Editor do Supabase (idempotente).
--
--  O app nasceu 100% delivery: todo pedido vinha do checkout público, com
--  `orders.delivery_type` = 'entrega' (domicílio) ou 'retirada' (cliente busca
--  no balcão). Restaurantes com salão precisam de mais dois canais:
--
--    - Mesa   → o atendente lança o pedido na mesa (sem taxa, sem endereço);
--    - Balcão → o atendente lança o pedido de quem está no balcão (para levar
--               ou consumir no local), também sem taxa e sem endereço.
--
--  Este arquivo cria/estende:
--    1. public.restaurant_tables → cadastro das mesas de cada estabelecimento
--       (rótulo, ordem, status da sessão e início da ocupação);
--    2. public.orders            → `service_channel`, `table_id` e `table_label`
--       (snapshot do rótulo da mesa no momento do pedido).
--
--  Compatibilidade: todos os pedidos existentes continuam válidos.
--  `service_channel` nasce nulo nas bases antigas e o painel o DERIVA de
--  `delivery_type` (`entrega` → Delivery, `retirada` → Retirada) em
--  `lib/orderStatus.ts`.
--
--  Regras de acesso (RLS), espelhando categories/products:
--    - Leitura: dono do estabelecimento e super admin;
--    - Escrita: EXCLUSIVAMENTE pelas rotas de API (service role, bypass RLS).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 0) Função de updated_at (idempotente; espelha supabase/schema.sql)
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1) Mesas do salão
--    - label é o nome exibido ("Mesa 01", "Varanda 2", "VIP") e é único por
--      estabelecimento (comparação sem diferenciar maiúsculas/espaços);
--    - status da sessão: livre | ocupada (pedido lançado) | fechando (conta
--      pedida, aguardando o pagamento);
--    - session_started_at marca o início da ocupação (tempo de mesa na tela).
-- ---------------------------------------------------------------------------
create table if not exists public.restaurant_tables (
  id                 uuid primary key default gen_random_uuid(),
  establishment_id   uuid not null
                       references public.establishments (id) on delete cascade,
  label              text not null,
  sort_order         integer not null default 0,
  status             text not null default 'livre',
  session_started_at timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

comment on table public.restaurant_tables is
  'Mesas do salão de um estabelecimento (status da sessão: livre, ocupada ou fechando).';

comment on column public.restaurant_tables.label is
  'Nome exibido da mesa (ex.: "Mesa 01"). Único por estabelecimento.';

comment on column public.restaurant_tables.status is
  'livre = disponível; ocupada = com pedidos abertos; fechando = conta pedida.';

comment on column public.restaurant_tables.session_started_at is
  'Início da ocupação atual; volta a NULL quando a mesa é liberada.';

do $$
begin
  alter table public.restaurant_tables
    add constraint restaurant_tables_status_valid
    check (status in ('livre', 'ocupada', 'fechando'));
exception when duplicate_object then null;
end $$;

create index if not exists restaurant_tables_establishment_idx
  on public.restaurant_tables (establishment_id, sort_order);

-- Rótulo único por loja (sem diferenciar caixa/espaços nas pontas).
create unique index if not exists restaurant_tables_establishment_label_idx
  on public.restaurant_tables (establishment_id, lower(btrim(label)));

drop trigger if exists restaurant_tables_set_updated_at on public.restaurant_tables;
create trigger restaurant_tables_set_updated_at
  before update on public.restaurant_tables
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 2) RLS — mesas
-- ---------------------------------------------------------------------------
alter table public.restaurant_tables enable row level security;

drop policy if exists "restaurant_tables_select_owner" on public.restaurant_tables;
create policy "restaurant_tables_select_owner"
  on public.restaurant_tables
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = restaurant_tables.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "restaurant_tables_select_super_admin" on public.restaurant_tables;
create policy "restaurant_tables_select_super_admin"
  on public.restaurant_tables
  for select
  using (public.is_super_admin());

-- ---------------------------------------------------------------------------
-- 3) Canais de atendimento nos pedidos
--    - service_channel: delivery | pickup | table | counter (NULL = legado,
--      derivado de delivery_type pelo painel);
--    - table_id/table_label: mesa do pedido + snapshot do rótulo. O FK usa
--      ON DELETE SET NULL para que excluir uma mesa nunca apague o histórico
--      (o rótulo congelado continua sendo exibido no card);
--    - delivery_type continua sendo a modalidade logística (entrega x
--      retirada): pedidos de mesa/balcão são 'retirada' (sem taxa e sem
--      endereço), o que mantém checkout, WhatsApp e rastreio intactos.
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists service_channel text,
  add column if not exists table_id uuid
    references public.restaurant_tables (id) on delete set null,
  add column if not exists table_label text;

comment on column public.orders.service_channel is
  'Canal de atendimento: delivery (delivery), pickup (retirada), table (mesa) ou counter (balcão).';

comment on column public.orders.table_id is
  'Mesa do pedido (public.restaurant_tables). NULL em delivery/retirada/balcão.';

comment on column public.orders.table_label is
  'Snapshot do nome da mesa no momento do pedido (preservado se a mesa for excluída).';

do $$
begin
  alter table public.orders
    add constraint orders_service_channel_valid
    check (
      service_channel is null
      or service_channel in ('delivery', 'pickup', 'table', 'counter')
    );
exception when duplicate_object then null;
end $$;

create index if not exists orders_service_channel_idx
  on public.orders (establishment_id, service_channel);

create index if not exists orders_table_idx
  on public.orders (table_id);

-- Backfill: pedidos existentes continuam classificados pela modalidade já
-- gravada (entrega → delivery, retirada → pickup). Pedidos sem a coluna
-- `delivery_type` ficam NULL e são derivados pelo painel pela presença de
-- endereço (mesma regra histórica).
update public.orders
set service_channel = case
  when delivery_type = 'retirada' then 'pickup'
  else 'delivery'
end
where service_channel is null
  and delivery_type is not null;
