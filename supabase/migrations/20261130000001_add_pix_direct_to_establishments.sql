-- ============================================================================
--  Migração: Pix Direto (recebimento na chave Pix da própria loja)
--  Execute no SQL Editor do Supabase. Arquivo 100% idempotente.
--
--  Substitui o recebimento por subconta de gateway: o checkout monta o BR Code
--  (EMV) com a chave Pix da loja e o cliente paga direto para ela. A loja
--  confere o recebimento no extrato do próprio banco.
--
--  Colunas em `public.establishments`:
--    pix_enabled       → liga/desliga o Pix Direto no checkout. Default false.
--    pix_key_type      → cpf | cnpj | email | phone | random (tipo da chave).
--    pix_key           → chave normalizada (só dígitos em CPF/CNPJ, +55 em
--                        telefone, minúsculas em e-mail, UUID em aleatória).
--                        A coluna já existe desde 20261110000027 — o
--                        `if not exists` mantém esta migração segura.
--    pix_merchant_name → nome do recebedor exibido no app do banco (até 25
--                        caracteres, sem acentos).
--    pix_merchant_city → cidade do recebedor (até 15 caracteres, sem acentos).
-- ============================================================================

alter table public.establishments
  add column if not exists pix_enabled boolean not null default false,
  add column if not exists pix_key_type text,
  add column if not exists pix_key text,
  add column if not exists pix_merchant_name text,
  add column if not exists pix_merchant_city text;

comment on column public.establishments.pix_enabled is
  'Quando true, o checkout oferece Pix Direto (BR Code com a chave da própria loja).';

comment on column public.establishments.pix_key_type is
  'Tipo da chave Pix: cpf, cnpj, email, phone ou random.';

comment on column public.establishments.pix_key is
  'Chave Pix do recebedor, já normalizada pelo painel (CPF/CNPJ só dígitos, telefone com +55, e-mail minúsculo, aleatória em UUID).';

comment on column public.establishments.pix_merchant_name is
  'Nome do recebedor no BR Code (campo 59, até 25 caracteres sem acentos).';

comment on column public.establishments.pix_merchant_city is
  'Cidade do recebedor no BR Code (campo 60, até 15 caracteres sem acentos).';

-- Consulta da vitrine/checkout: lojas com Pix Direto ativo.
create index if not exists establishments_pix_enabled_idx
  on public.establishments (pix_enabled)
  where pix_enabled;
