-- ============================================================================
--  Unidade de medida do produto (peso/volume)
--
--  Coluna:
--    - unit_type → 'un' (padrão) | 'kg' | 'g' | 'l' | 'ml'
--
--  Regras aplicadas pela aplicação (lib/units.ts):
--    - 'un' mantém o comportamento histórico: quantidade INTEIRA (1..99) e
--      `price` por unidade;
--    - 'kg'/'g'/'l'/'ml' aceitam quantidade decimal (até 3 casas) e o `price`
--      passa a ser POR unidade de medida (ex.: 69.9 + 'kg' = R$ 69,90/kg);
--    - o total da linha é sempre `round(unit_price * quantity)`;
--    - o `unit_type` é copiado (snapshot) para cada item de `orders.items[]`,
--      para pedidos antigos continuarem legíveis mesmo se o produto mudar de
--      unidade depois.
--
--  Sem essa coluna, criar/editar produtos com unidade falha
--  ("column products.unit_type does not exist"); a listagem do cardápio e o
--  checkout seguem funcionando (a unidade é lida como 'un').
-- ============================================================================

alter table public.products
  add column if not exists unit_type text not null default 'un';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'products_unit_type_check'
      and conrelid = 'public.products'::regclass
  ) then
    alter table public.products
      add constraint products_unit_type_check
      check (unit_type in ('un', 'kg', 'g', 'l', 'ml'));
  end if;
end $$;

comment on column public.products.unit_type is
  'Unidade de medida: un (padrão, quantidade inteira) | kg | g | l | ml (peso/volume, quantidade decimal e preço por unidade de medida).';
