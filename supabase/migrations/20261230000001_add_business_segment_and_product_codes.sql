-- ============================================================================
--  Nicho do negócio + identificadores do produto (SKU / código de barras)
--  Execute no SQL Editor do Supabase (idempotente).
--
--  1) `public.establishments.business_segment` → ramo de atuação da loja:
--       - 'food_service' (PADRÃO) → alimentação: restaurantes, lanchonetes,
--         hamburguerias, pizzarias, açaiterias, cafeterias etc;
--       - 'retail' → outros ramos: petshop, distribuidora de bebidas,
--         semijoias, lojas de roupas, lojas em geral.
--
--     O DEFAULT 'food_service' mantém 100% do comportamento atual para todas as
--     lojas já cadastradas (salão/mesas, taxa de garçom, item meio a meio,
--     rótulo "Cardápio"). Nada é bloqueado nem apagado por causa da coluna; a
--     leitura dos módulos/rótulos por nicho fica em `lib/businessProfile.ts`,
--     que assume 'food_service' quando o valor está ausente/desconhecido.
--
--  2) `public.products.sku` e `public.products.barcode` → identificadores
--     OPCIONAIS do produto (`null` = não informado):
--       - `sku`     → código interno/SKU do lojista (ex.: "CAM-001");
--       - `barcode` → código de barras EAN/GTIN (ex.: "7891234567895").
--     Índices PARCIAIS por estabelecimento (só nas linhas preenchidas), usados
--     para localizar o produto pelo código no PDV/balcão e na importação.
--     Os índices NÃO são únicos de propósito: catálogos antigos podem repetir
--     um código e o sistema não deve recusar o cadastro por isso.
--
--  RLS inalterada: nenhuma policy nova — escrita continua exclusiva das rotas
--  de API (service role key), como nas demais colunas de `establishments` e
--  `products`.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Nicho do estabelecimento
--    ADD COLUMN com DEFAULT preenche as lojas existentes na mesma instrução.
-- ---------------------------------------------------------------------------
alter table public.establishments
  add column if not exists business_segment text not null
    default 'food_service';

-- Regulariza bases com migração parcial (coluna criada sem default/not null ou
-- com texto em branco). Qualquer loja existente vira 'food_service'.
update public.establishments
   set business_segment = 'food_service'
 where business_segment is null
    or btrim(business_segment) = '';

alter table public.establishments
  alter column business_segment set default 'food_service',
  alter column business_segment set not null;

-- Valores aceitos (idempotente: ignora constraint já existente).
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'establishments_business_segment_check'
      and conrelid = 'public.establishments'::regclass
  ) then
    alter table public.establishments
      add constraint establishments_business_segment_check
      check (business_segment in ('food_service', 'retail'));
  end if;
end $$;

comment on column public.establishments.business_segment is
  'Ramo de atuação da loja: food_service (padrão — alimentação) | retail (outros ramos). Lido por lib/businessProfile.ts.';

-- Relatórios/segmentação do Super Admin por nicho.
create index if not exists establishments_business_segment_idx
  on public.establishments (business_segment);

-- ---------------------------------------------------------------------------
-- 2) SKU e código de barras do produto
--    Ambos opcionais: `null` (ou string vazia, tratada como null pela
--    aplicação) significa "não informado" e nunca bloqueia cadastro/edição.
-- ---------------------------------------------------------------------------
alter table public.products
  add column if not exists sku text,
  add column if not exists barcode text;

comment on column public.products.sku is
  'Código interno/SKU do produto (opcional; null = não informado).';
comment on column public.products.barcode is
  'Código de barras EAN/GTIN do produto (opcional; null = não informado).';

-- Índices parciais: só as linhas com o código preenchido entram no índice.
create index if not exists products_establishment_sku_idx
  on public.products (establishment_id, sku)
  where sku is not null;

create index if not exists products_establishment_barcode_idx
  on public.products (establishment_id, barcode)
  where barcode is not null;
