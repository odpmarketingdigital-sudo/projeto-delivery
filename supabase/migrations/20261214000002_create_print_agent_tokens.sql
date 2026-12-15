-- ============================================================================
-- Token de autenticação do agente de impressão (Windows / estação local)
-- ============================================================================
-- O que faz
--  - Cria `public.print_agent_tokens`: um token por estabelecimento, usado pelo
--    executável/instalável do agente para chamar as rotas
--    `/api/print/agent/poll` e `/api/print/agent/ack` com
--    `Authorization: Bearer <token>`.
--  - O token é gerado pelo painel (`POST /api/print/settings/agent-token`) e
--    revogado pelo mesmo endpoint (`DELETE`). O agente NUNCA recebe
--    SUPABASE_SERVICE_ROLE_KEY nem acessa o Supabase diretamente.
--
-- Segurança
--  - RLS LIGADA e NENHUMA policy: `anon` e `authenticated` não leem nem
--    escrevem. Somente as rotas de API no servidor (service role, bypass RLS)
--    tocam nesta tabela.
--  - O token NÃO fica em `establishments.print_settings` porque
--    `establishments` possui leitura pública para lojas ativas e vazaria para o
--    cardápio público.
--  - Guardamos o token em texto apenas para exibição/uso pelo dono no painel e
--    validação por igualdade no servidor; a tabela não tem acesso público.
--
-- Como aplicar
--  - Supabase -> SQL Editor -> cole e execute. O script é idempotente.
--  - Sem esta migração o resto do sistema continua funcionando; o card de
--    impressão mostra aviso de migração pendente na seção do token do agente.
-- ============================================================================

-- 1) Token do agente por estabelecimento (1 linha por loja) ------------------
create table if not exists public.print_agent_tokens (
  establishment_id uuid primary key
                     references public.establishments (id) on delete cascade,
  token            text not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint print_agent_tokens_token_check
    check (char_length(token) between 16 and 512)
);

comment on table public.print_agent_tokens is
  'Token Bearer do agente de impressão local (Windows/.exe) por estabelecimento. Acesso apenas via rotas de API com service role.';
comment on column public.print_agent_tokens.token is
  'Token secreto do agente (prefixo ipra_). Não expor em colunas públicas/RLS; substituído ao gerar um novo token no painel.';

-- Índice para a busca feita na autenticação (`where token = $1`).
create unique index if not exists print_agent_tokens_token_idx
  on public.print_agent_tokens (token);

-- `updated_at` automático (função criada no schema base).
do $$
begin
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'set_updated_at'
  ) then
    drop trigger if exists print_agent_tokens_set_updated_at
      on public.print_agent_tokens;
    create trigger print_agent_tokens_set_updated_at
      before update on public.print_agent_tokens
      for each row execute function public.set_updated_at();
  end if;
end $$;

-- 2) RLS — nenhuma policy de propósito --------------------------------------
-- Sem policy, `anon` e `authenticated` não leem nem escrevem: o token só é
-- acessível pelas rotas de API no servidor, que usam a service role.
alter table public.print_agent_tokens enable row level security;

-- Garante que nenhuma policy antiga (de tentativas anteriores) fique ativa.
drop policy if exists "print_agent_tokens_select_owner"
  on public.print_agent_tokens;
drop policy if exists "print_agent_tokens_write_owner"
  on public.print_agent_tokens;
