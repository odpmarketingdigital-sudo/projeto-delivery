-- ============================================================================
-- Webhook de pedidos para parceiros de entrega (integração externa)
-- ============================================================================
-- O que faz
--  - Cada estabelecimento pode cadastrar uma URL HTTPS que recebe o JSON
--    completo do pedido nos marcos `order.created`, `order.accepted`
--    (foi para "Preparando") e `order.ready` (saiu para entrega).
--  - Apenas pedidos de ENTREGA são enviados; retirada no balcão
--    (`delivery_type = 'retirada'`) é ignorada.
--  - Cada requisição é assinada com HMAC-SHA256 do segredo da loja no
--    cabeçalho `X-Ipepper-Signature: sha256=<hex>`, calculado sobre
--    `<timestamp>.<corpo-json>` (`X-Ipepper-Timestamp`).
--
-- Como aplicar
--  - Supabase -> SQL Editor -> cole e execute. O script é idempotente.
-- ============================================================================

-- 1) Configuração do webhook na loja -----------------------------------------
alter table public.establishments
  add column if not exists webhook_enabled boolean not null default false,
  add column if not exists webhook_url text,
  add column if not exists webhook_secret text,
  add column if not exists webhook_events text[] not null
    default array['order.created', 'order.accepted', 'order.ready']::text[],
  add column if not exists webhook_updated_at timestamptz;

comment on column public.establishments.webhook_enabled is
  'Liga/desliga o envio de pedidos de entrega para o parceiro (webhook).';
comment on column public.establishments.webhook_url is
  'URL HTTPS de destino do parceiro. Validada na API (HTTPS + bloqueio de alvos internos).';
comment on column public.establishments.webhook_secret is
  'Segredo (whsec_...) usado para assinar o payload com HMAC-SHA256.';
comment on column public.establishments.webhook_events is
  'Eventos assinados pela loja: order.created, order.accepted, order.ready.';
comment on column public.establishments.webhook_updated_at is
  'Momento da última alteração da configuração de webhook.';

-- 2) Histórico de entregas (auditoria / reenvio) ------------------------------
create table if not exists public.webhook_deliveries (
  id               uuid primary key default gen_random_uuid(),
  establishment_id uuid not null
    references public.establishments (id) on delete cascade,
  order_id         uuid
    references public.orders (id) on delete set null,
  event            text not null,
  target_url       text not null,
  status           text not null default 'failed',
  http_status      integer,
  duration_ms      integer,
  attempt          integer not null default 1,
  is_test          boolean not null default false,
  payload          jsonb not null default '{}'::jsonb,
  response_body    text,
  error_message    text,
  created_at       timestamptz not null default now(),
  constraint webhook_deliveries_status_check
    check (status in ('success', 'failed', 'skipped'))
);

comment on table public.webhook_deliveries is
  'Tentativas de entrega do webhook de pedidos (sucesso/falha) para auditoria e reenvio.';
comment on column public.webhook_deliveries.payload is
  'Payload exato enviado ao parceiro (permite reenvio idêntico).';

create index if not exists webhook_deliveries_establishment_idx
  on public.webhook_deliveries (establishment_id, created_at desc);
create index if not exists webhook_deliveries_order_idx
  on public.webhook_deliveries (order_id);
create index if not exists webhook_deliveries_status_idx
  on public.webhook_deliveries (status);

-- 3) RLS — leitura do dono e do super admin (escrita via service role) --------
alter table public.webhook_deliveries enable row level security;

drop policy if exists "webhook_deliveries_select_owner" on public.webhook_deliveries;
create policy "webhook_deliveries_select_owner"
  on public.webhook_deliveries
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = webhook_deliveries.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "webhook_deliveries_select_super_admin" on public.webhook_deliveries;
create policy "webhook_deliveries_select_super_admin"
  on public.webhook_deliveries
  for select
  using (public.is_super_admin());
