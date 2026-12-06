-- ============================================================================
--  QR Code por mesa — código público da mesa
--  Execute no SQL Editor do Supabase (100% idempotente).
--
--  Cada mesa ganha um código curto (`public_code`) que vai impresso no QR Code
--  do salão: `https://<dominio>/<slug>?mesa=<public_code>`.
--
--  Fluxo do cliente:
--   1. escaneia o QR da mesa → cardápio público `/<slug>?mesa=CODIGO`;
--   2. o cardápio valida a mesa (`GET /api/tables/public`) e mostra
--      "Você está na Mesa 04";
--   3. o pedido é gravado com `orders.service_channel = 'table'`,
--      `orders.table_id` / `table_label` e entra na comanda/sessão da mesa
--      (`restaurant_tables.status = 'ocupada'`, `session_started_at`).
--
--  Compatibilidade:
--   - mesas existentes recebem um código no backfill abaixo;
--   - novas mesas recebem o código da API (`POST /api/tables`); o `default`
--     cobre inserts feitos direto no SQL;
--   - sem esta migração o app continua funcionando: o link/QR da mesa cai para
--     o `id` (UUID) da mesa.
--
--  O código é único POR estabelecimento (duas lojas podem ter o mesmo código).
-- ============================================================================

alter table public.restaurant_tables
  add column if not exists public_code text;

comment on column public.restaurant_tables.public_code is
  'Código público curto da mesa, usado no QR Code do salão (/<slug>?mesa=CODIGO). Único por estabelecimento; NULL = base ainda sem backfill (o app usa o id).';

-- Formato aceito: 4 a 16 caracteres alfanuméricos (hífen permitido p/ UUID).
do $$
begin
  alter table public.restaurant_tables
    add constraint restaurant_tables_public_code_format
    check (public_code is null or public_code ~ '^[A-Z0-9-]{4,16}$');
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- Backfill das mesas já cadastradas (idempotente).
-- Cada linha recebe um código novo, conferido contra as mesas da mesma loja
-- para nunca violar o índice único criado no fim do arquivo.
-- ---------------------------------------------------------------------------
do $$
declare
  mesa record;
  novo_codigo text;
begin
  for mesa in
    select id, establishment_id
    from public.restaurant_tables
    where public_code is null
  loop
    loop
      novo_codigo := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
      exit when not exists (
        select 1
        from public.restaurant_tables t
        where t.establishment_id = mesa.establishment_id
          and t.public_code = novo_codigo
      );
    end loop;

    update public.restaurant_tables
    set public_code = novo_codigo
    where id = mesa.id;
  end loop;
end $$;

-- Novas mesas criadas direto no SQL também nascem com código.
alter table public.restaurant_tables
  alter column public_code
  set default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));

-- Unicidade por loja (parcial: registros antigos sem código não conflitam).
create unique index if not exists restaurant_tables_establishment_public_code_idx
  on public.restaurant_tables (establishment_id, public_code)
  where public_code is not null;

-- ---------------------------------------------------------------------------
-- Conferência rápida (deve devolver 0 linhas sem código):
--   select count(*) from public.restaurant_tables where public_code is null;
-- ---------------------------------------------------------------------------
