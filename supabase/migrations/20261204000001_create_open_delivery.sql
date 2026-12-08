-- ============================================================================
-- Integração Open Delivery (cardápio virtual → PDV externo)
-- ============================================================================
-- O que faz
--  - `public.open_delivery_configs`: 1 linha por estabelecimento com as
--    credenciais OAuth2 do PDV (base_url/client_id/client_secret), o
--    `merchant_id`, a versão do protocolo (1.4/2.0), o ambiente
--    (sandbox/production) e o segredo usado para validar o webhook de retorno.
--  - `public.open_delivery_events`: histórico de TODOS os eventos trocados com o
--    PDV (pedidos enviados e status recebidos), com `external_event_id` único
--    por loja para idempotência (replay do PDV não reprocessa o pedido).
--
-- Como aplicar
--  - Supabase → SQL Editor → cole e execute. O script é idempotente
--    (`if not exists` / `drop policy if exists`), pode rodar mais de uma vez.
-- ============================================================================

-- 1) Configuração do PDV por loja --------------------------------------------
create table if not exists public.open_delivery_configs (
  establishment_id uuid primary key
    references public.establishments (id) on delete cascade,
  enabled           boolean not null default false,
  protocol_version  text not null default '1.4',
  environment       text not null default 'sandbox',
  base_url          text,
  client_id         text,
  client_secret     text,
  merchant_id       text,
  webhook_secret    text,
  last_sync_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint open_delivery_configs_protocol_version_check
    check (protocol_version in ('1.4', '2.0')),
  constraint open_delivery_configs_environment_check
    check (environment in ('sandbox', 'production'))
);

-- Bases que já tinham uma versão parcial da tabela recebem as colunas novas.
alter table public.open_delivery_configs
  add column if not exists enabled          boolean not null default false,
  add column if not exists protocol_version text not null default '1.4',
  add column if not exists environment      text not null default 'sandbox',
  add column if not exists base_url         text,
  add column if not exists client_id        text,
  add column if not exists client_secret    text,
  add column if not exists merchant_id      text,
  add column if not exists webhook_secret   text,
  add column if not exists last_sync_at     timestamptz,
  add column if not exists created_at       timestamptz not null default now(),
  add column if not exists updated_at       timestamptz not null default now();

comment on table public.open_delivery_configs is
  'Credenciais e preferências do PDV externo (integração Open Delivery) por estabelecimento.';
comment on column public.open_delivery_configs.base_url is
  'URL base da API do PDV (HTTPS). Validada na API com bloqueio de alvos internos (SSRF).';
comment on column public.open_delivery_configs.client_secret is
  'Segredo OAuth2 (client_credentials). Nunca é exposto em respostas públicas.';
comment on column public.open_delivery_configs.merchant_id is
  'Identificador da loja no PDV, enviado no payload do pedido.';
comment on column public.open_delivery_configs.webhook_secret is
  'Segredo (odsec_...) usado para validar assinatura/token do webhook de retorno do PDV.';
comment on column public.open_delivery_configs.last_sync_at is
  'Momento do último pedido aceito pelo PDV.';

-- 2) Histórico de eventos (enviados e recebidos) ------------------------------
create table if not exists public.open_delivery_events (
  id                uuid primary key default gen_random_uuid(),
  establishment_id  uuid not null
    references public.establishments (id) on delete cascade,
  order_id          uuid
    references public.orders (id) on delete set null,
  external_event_id text,
  external_order_id text,
  direction         text not null,
  event_type        text not null,
  protocol_version  text not null default '1.4',
  payload           jsonb not null default '{}'::jsonb,
  status            text not null default 'processed',
  error_message     text,
  created_at        timestamptz not null default now(),
  constraint open_delivery_events_direction_check
    check (direction in ('outbound', 'inbound')),
  constraint open_delivery_events_status_check
    check (status in ('processed', 'failed'))
);

alter table public.open_delivery_events
  add column if not exists order_id          uuid,
  add column if not exists external_event_id text,
  add column if not exists external_order_id text,
  add column if not exists protocol_version  text not null default '1.4',
  add column if not exists payload           jsonb not null default '{}'::jsonb,
  add column if not exists status            text not null default 'processed',
  add column if not exists error_message     text;

comment on table public.open_delivery_events is
  'Histórico de eventos trocados com o PDV (pedidos enviados e status recebidos) para auditoria.';
comment on column public.open_delivery_events.external_event_id is
  'Id do evento no PDV. Único por loja (idempotência): replay não reprocessa o pedido.';
comment on column public.open_delivery_events.external_order_id is
  'Id do pedido no PDV (hub), usado para casar os eventos de status com o pedido do iPepper.';

create index if not exists open_delivery_events_establishment_idx
  on public.open_delivery_events (establishment_id, created_at desc);
create index if not exists open_delivery_events_order_idx
  on public.open_delivery_events (order_id);
create index if not exists open_delivery_events_external_order_idx
  on public.open_delivery_events (establishment_id, external_order_id);
create index if not exists open_delivery_events_status_idx
  on public.open_delivery_events (status);

-- Idempotência do webhook: o mesmo evento do PDV só entra uma vez por loja.
create unique index if not exists open_delivery_events_external_event_key
  on public.open_delivery_events (establishment_id, external_event_id)
  where external_event_id is not null;

-- 3) updated_at automático ----------------------------------------------------
drop trigger if exists open_delivery_configs_set_updated_at
  on public.open_delivery_configs;
create trigger open_delivery_configs_set_updated_at
  before update on public.open_delivery_configs
  for each row execute function public.set_updated_at();

-- 4) RLS — leitura do dono da loja e do super admin ---------------------------
-- Escrita: exclusivamente pelas rotas de API (service role, bypass de RLS) —
-- as credenciais do PDV nunca são gravadas pelo navegador.
alter table public.open_delivery_configs enable row level security;
alter table public.open_delivery_events enable row level security;

drop policy if exists "open_delivery_configs_select_owner"
  on public.open_delivery_configs;
create policy "open_delivery_configs_select_owner"
  on public.open_delivery_configs
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = open_delivery_configs.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "open_delivery_configs_select_super_admin"
  on public.open_delivery_configs;
create policy "open_delivery_configs_select_super_admin"
  on public.open_delivery_configs
  for select
  using (public.is_super_admin());

drop policy if exists "open_delivery_events_select_owner"
  on public.open_delivery_events;
create policy "open_delivery_events_select_owner"
  on public.open_delivery_events
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = open_delivery_events.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "open_delivery_events_select_super_admin"
  on public.open_delivery_events;
create policy "open_delivery_events_select_super_admin"
  on public.open_delivery_events
  for select
  using (public.is_super_admin());
