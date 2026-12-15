-- ============================================================================
-- Configuração de impressão + fila de impressão ESC/POS (agente local)
-- ============================================================================
-- O que faz
--  - `establishments.print_settings` (jsonb): largura padrão da bobina
--    (58/80 mm), setores/impressoras (Balcão/Caixa, Cozinha e customizados)
--    com modo `escpos_tcp` (IP + porta, padrão 9100), `escpos_usb` ou
--    `browser`, e as opções de impressão automática.
--  - `public.print_jobs`: fila consumida por um agente local leve (Linux foco
--    inicial) que lê jobs `pending`, envia `payload_base64` cru para a
--    impressora e atualiza o status para `printed` (ou `error` + mensagem).
--
-- Como aplicar
--  - Supabase -> SQL Editor -> cole e execute. O script é idempotente
--    (`if not exists` / `drop policy if exists`) e pode rodar mais de uma vez.
--  - Sem esta migração o sistema continua funcionando: o painel mostra aviso
--    de migração pendente e a impressão cai no fallback do navegador
--    (`window.print()`), sem perder vendas/pedidos.
-- ============================================================================

-- 1) Configuração de impressão na loja --------------------------------------
alter table public.establishments
  add column if not exists print_settings jsonb not null default '{}'::jsonb;

comment on column public.establishments.print_settings is
  'Configuração de impressão térmica: paper_width (58/80), stations[] (station_key, label, enabled, mode, host, port), auto_print_counter e auto_print_kitchen.';

-- 2) Fila de jobs ESC/POS ----------------------------------------------------
create table if not exists public.print_jobs (
  id               uuid primary key default gen_random_uuid(),
  establishment_id uuid not null
    references public.establishments (id) on delete cascade,
  order_id         uuid references public.orders (id) on delete set null,
  station_key      text not null default 'counter',
  mode             text not null default 'escpos_tcp',
  printer_host     text,
  printer_port     integer not null default 9100,
  paper_width      integer not null default 80,
  job_type         text not null default 'order',
  payload_base64   text not null,
  payload          jsonb not null default '{}'::jsonb,
  status           text not null default 'pending',
  error_message    text,
  created_at       timestamptz not null default now(),
  printed_at       timestamptz,
  constraint print_jobs_mode_check
    check (mode in ('escpos_tcp', 'escpos_usb', 'browser')),
  constraint print_jobs_paper_width_check
    check (paper_width in (58, 80)),
  constraint print_jobs_status_check
    check (status in ('pending', 'printed', 'error')),
  constraint print_jobs_port_check
    check (printer_port between 1 and 65535)
);

-- Bases que já tinham uma versão parcial da tabela recebem as colunas novas.
alter table public.print_jobs
  add column if not exists order_id       uuid,
  add column if not exists station_key    text not null default 'counter',
  add column if not exists mode           text not null default 'escpos_tcp',
  add column if not exists printer_host   text,
  add column if not exists printer_port   integer not null default 9100,
  add column if not exists paper_width    integer not null default 80,
  add column if not exists job_type       text not null default 'order',
  add column if not exists payload_base64 text not null default '',
  add column if not exists payload        jsonb not null default '{}'::jsonb,
  add column if not exists status         text not null default 'pending',
  add column if not exists error_message  text,
  add column if not exists created_at     timestamptz not null default now(),
  add column if not exists printed_at     timestamptz;

comment on table public.print_jobs is
  'Fila de impressão ESC/POS consumida pelo agente local: cada linha é um cupom/ficha/teste pronto para envio à térmica.';
comment on column public.print_jobs.station_key is
  'Setor/estação de destino (counter, kitchen ou chave customizada de establishments.print_settings.stations[].key).';
comment on column public.print_jobs.mode is
  'Como o agente deve entregar o payload: escpos_tcp (rede), escpos_usb (dispositivo) ou browser (sem job ESC/POS).';
comment on column public.print_jobs.printer_port is
  'Porta TCP da impressora de rede (padrão RAW/JetDirect 9100).';
comment on column public.print_jobs.paper_width is
  'Largura da bobina em mm: 58 ou 80.';
comment on column public.print_jobs.job_type is
  'Tipo do job: order (cupom), kitchen (ficha de produção) ou test (teste de impressão).';
comment on column public.print_jobs.payload_base64 is
  'Bytes ESC/POS prontos (codificação CP858, comandos ESC @ / GS V etc.) em base64 para envio cru à impressora.';
comment on column public.print_jobs.payload is
  'Dados estruturados (UTF-8/jsonb) do cupom para inspeção/reimpressão sem decodificar o base64.';
comment on column public.print_jobs.status is
  'pending = aguardando agente; printed = enviado com sucesso; error = falha (ver error_message).';

create index if not exists print_jobs_establishment_created_idx
  on public.print_jobs (establishment_id, created_at desc);
create index if not exists print_jobs_pending_idx
  on public.print_jobs (status, created_at);
create index if not exists print_jobs_order_idx
  on public.print_jobs (order_id);
create index if not exists print_jobs_station_idx
  on public.print_jobs (establishment_id, station_key, status);

-- 3) RLS — leitura do dono da loja e do super admin ---------------------------
-- Escrita: feita pelas rotas de API (service role) e pelo agente local com
-- service role/credencial própria; o navegador não move a fila diretamente.
alter table public.print_jobs enable row level security;

drop policy if exists "print_jobs_select_owner" on public.print_jobs;
create policy "print_jobs_select_owner"
  on public.print_jobs
  for select
  using (
    exists (
      select 1
      from public.establishments e
      where e.id = print_jobs.establishment_id
        and e.user_id = auth.uid()
    )
  );

drop policy if exists "print_jobs_select_super_admin" on public.print_jobs;
create policy "print_jobs_select_super_admin"
  on public.print_jobs
  for select
  using (public.is_super_admin());