/**
 * Regras de seleção dos grupos de opcionais.
 *
 * A vitrine (`app/components/ProductModal.tsx`, modelo `ProductOptionGroup`) e
 * o lançamento de pedidos no salão (`app/painel/mesas/InStoreProductModal.tsx`,
 * modelo `MenuAddonGroup`) usam formatos de dados diferentes, mas a mesma
 * lógica: "escolha 1", "escolha até 3", grupo obrigatório etc. As funções aqui
 * recebem apenas o mínimo necessário (`required`/`minSelect`/`maxSelect`), por
 * isso o módulo é puro e compartilhável entre client e server.
 */

import { sortByOrder } from "@/lib/menuOrder";
import type {
  MenuAddon,
  MenuAddonGroup,
  ProductOptionGroup,
} from "@/lib/types";

/** Forma mínima de um grupo para as regras de seleção. */
export interface OptionGroupRules {
  /** true = o grupo exige ao menos uma escolha. */
  required: boolean;
  /** Piso de seleções configurado (`null` = não configurado). */
  minSelect?: number | null;
  /** Teto de seleções configurado (`null`/0 = sem limite). */
  maxSelect?: number | null;
}

/**
 * Teto de seleções de um grupo. Sem `maxSelect` válido o grupo não tem limite
 * (Infinity) — usado tanto no render (radio × checkbox) quanto no bloqueio.
 */
export function groupMaxSelect(group: OptionGroupRules): number {
  const max = Number(group.maxSelect);
  return Number.isFinite(max) && max > 0 ? Math.floor(max) : Infinity;
}

/**
 * Piso de seleções de um grupo. Grupo obrigatório sempre exige ao menos 1
 * opção, mesmo quando `minSelect` não foi configurado.
 */
export function groupMinSelect(group: OptionGroupRules): number {
  const min = Number(group.minSelect);
  const parsed = Number.isFinite(min) && min > 0 ? Math.floor(min) : 0;
  return group.required ? Math.max(1, parsed) : parsed;
}

/** Grupo de escolha única (radio) — teto de 1 opção. */
export function isSingleChoiceGroup(group: OptionGroupRules): boolean {
  return groupMaxSelect(group) === 1;
}

/**
 * Instrução exibida abaixo do título do grupo (ex.: "Escolha 1 opção",
 * "Escolha até 3 opções"). É sempre mostrada — a descrição do grupo, quando
 * existir, aparece como linha de apoio adicional.
 */
export function describeGroupRequirement(min: number, max: number): string {
  if (max === 1) {
    return min > 0 ? "Escolha 1 opção" : "Escolha 1 opção (opcional)";
  }
  if (max === Infinity) {
    return min > 0
      ? `Escolha pelo menos ${min} ${min === 1 ? "opção" : "opções"}`
      : "Escolha quantas quiser";
  }
  if (min > 0 && min === max) {
    return `Escolha ${min} ${min === 1 ? "opção" : "opções"}`;
  }
  if (min > 0) return `Escolha de ${min} a ${max} opções`;
  return `Escolha até ${max} opções`;
}

/**
 * Monta os grupos de opções a partir dos grupos de opcionais (`addon_groups`)
 * e dos adicionais (`addons`) cadastrados no painel.
 *
 * - Cada grupo ATIVO do produto vira um `ProductOptionGroup` com a sua regra
 *   de seleção (obrigatório, mínimo e máximo).
 * - Opcionais avulsos (sem grupo) ou cujo grupo foi excluído caem num grupo
 *   "Adicionais" opcional de múltipla escolha (compatibilidade/legado).
 * - Itens de grupos INATIVOS são ocultados.
 * - Grupos sem nenhuma opção não são exibidos (não dá para exigir escolha
 *   impossível).
 *
 * Compartilhado entre a vitrine (`Storefront`) e o lançamento de pedidos no
 * salão (`InStoreProductModal`), para que mesa/balcão ofereçam exatamente as
 * mesmas opções que o cliente vê no cardápio online.
 *
 * Retorna `[]` quando o produto não tem opcionais — nesse caso o modal exibe
 * apenas observações e a quantidade.
 */
export function buildMenuOptionGroups(
  productId: string,
  groups: readonly MenuAddonGroup[],
  addons: readonly MenuAddon[]
): ProductOptionGroup[] {
  const productAddons = addons.filter(
    (a) => a.product_id === productId && a.is_active
  );

  // Todos os grupos do produto (para saber se um item está num grupo inativo).
  const allGroupsById = new Map(
    groups.filter((g) => g.product_id === productId).map((g) => [g.id, g])
  );

  const activeGroups = sortByOrder(
    groups.filter((g) => g.product_id === productId && g.is_active)
  );

  const result: ProductOptionGroup[] = [];

  for (const group of activeGroups) {
    const options = sortByOrder(
      productAddons.filter((a) => a.group_id === group.id)
    );

    if (options.length === 0) continue;

    const maxSelect = Math.max(1, Math.floor(Number(group.max_selectors)) || 1);
    const rawMin = Math.max(0, Math.floor(Number(group.min_selectors)) || 0);
    const minSelect = group.is_required ? Math.max(1, rawMin) : rawMin;

    result.push({
      id: group.id,
      title: group.name,
      description: group.description || undefined,
      required: group.is_required || minSelect > 0,
      // Nunca exige mais seleções do que o grupo oferece (evita bloquear o
      // produto quando `min_selectors` > nº de opções cadastradas).
      minSelect: Math.min(minSelect, maxSelect, options.length),
      maxSelect,
      options: options.map((a) => ({
        id: a.id,
        name: a.name,
        price: a.price,
      })),
    });
  }

  // Avulsos: sem grupo, com grupo inexistente (excluído). Itens de grupos
  // inativos ficam ocultos.
  const ungrouped = sortByOrder(
    productAddons.filter((a) => {
      if (a.group_id && allGroupsById.has(a.group_id)) return false;
      return true;
    })
  );

  if (ungrouped.length > 0) {
    result.push({
      id: `${productId}-optional`,
      title: "Adicionais",
      required: false,
      minSelect: 0,
      maxSelect: ungrouped.length,
      options: ungrouped.map((a) => ({
        id: a.id,
        name: a.name,
        price: a.price,
      })),
    });
  }

  return result;
}
