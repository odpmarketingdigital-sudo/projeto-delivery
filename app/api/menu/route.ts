import { NextResponse } from "next/server";
import { normalizeBusinessSegment } from "@/lib/businessProfile";
import { createAdminClient } from "@/lib/supabase/server";
import { evaluateStoreEligibility } from "@/lib/storeEligibility";
import { fetchWithOrderFallback } from "@/lib/menuOrder";
import { normalizeOpeningHours } from "@/lib/openingHours";
import { normalizeDeliverySettings } from "@/lib/delivery";
import { normalizeMealVouchers } from "@/lib/mealVouchers";
import { normalizeCardBrands } from "@/lib/cardBrands";
import { isPixKeyType, normalizePixKey } from "@/lib/pix/brcode";
import { isReturnFeeConfigured, normalizeReturnFeeSettings } from "@/lib/returnFee";
import { isPartnerDeliveryActive } from "@/lib/partnerDelivery";
import { normalizeProductUnit } from "@/lib/units";
import type {
  Category,
  MenuAddon,
  MenuAddonGroup,
  MenuProduct,
  StorefrontInfo,
  StorefrontMenu,
} from "@/lib/types";

/**
 * GET /api/menu?slug=xxx  |  ?establishment_id=xxx  |  (sem parâmetro)
 *
 * Cardápio PÚBLICO da vitrine (`/demo` e `/[slug]`) e do checkout — não exige
 * sessão. Usa o cliente service role (bypass de RLS) e devolve APENAS lojas
 * `status = 'ativo'` e itens `is_active = true`.
 *
 * Sem parâmetro, resolve a primeira loja ativa (ordem: `created_at`), o que
 * mantém o comportamento da vitrine demonstrativa de página única.
 *
 * A ordenação usa `fetchWithOrderFallback` porque o schema pode trazer a
 * coluna de ordem como `position` (migrations) ou `sort_order` (bases legadas).
 */

/** Linha crua de `establishments` (colunas novas podem vir null/ausentes). */
type EstablishmentRow = Partial<StorefrontInfo> & {
  id?: string | null;
  name?: string | null;
  status?: string | null;
  /** Assinatura (migração 20261110000012): `canceled` tira a loja do ar. */
  subscription_status?: string | null;
  delivery_fee?: number | string | null;
  /**
   * Liberação do Modo catálogo pelo Super Admin (migração 20261110000025).
   * Sem ela o cardápio ignora `direct_whatsapp_checkout`.
   */
  catalog_mode_allowed?: boolean | null;
  /**
   * Pix Direto (migração 20261130000001): só é repassado ao cardápio quando a
   * loja ligou `pix_enabled` E a chave cadastrada é válida para o tipo.
   */
  pix_enabled?: boolean | null;
  pix_key_type?: string | null;
  pix_key?: string | null;
  pix_merchant_name?: string | null;
  pix_merchant_city?: string | null;
};

/** Linha crua de `products` (price pode vir string). */
type ProductRow = Omit<MenuProduct, "price" | "category_name" | "unit_type"> & {
  price: number | string;
  /** Unidade de medida (migração 20261227000001); ausente em bases antigas. */
  unit_type?: string | null;
  categories?: { name?: string | null } | null;
};

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Normaliza uma linha de `establishments` para `StorefrontInfo`. */
function mapEstablishment(
  row: EstablishmentRow,
  partnerDeliveryActive = false
): StorefrontInfo {
  const delivery = normalizeDeliverySettings(row as unknown);
  // Taxa de retorno no pagamento na entrega (migração 20261226000001): o
  // checkout precisa da configuração + da rota logística (`partnerDeliveryActive`)
  // para exibir a taxa discriminada com a MESMA conta de `POST /api/orders`.
  const returnFee = normalizeReturnFeeSettings(row as unknown);
  // Pix Direto: a chave só é publicada se o tipo for conhecido e a chave passar
  // na validação (CPF/CNPJ com dígitos corretos, e-mail, telefone com DDD...).
  const pixKeyType = isPixKeyType(row.pix_key_type) ? row.pix_key_type : null;
  const pixKey = pixKeyType ? normalizePixKey(pixKeyType, row.pix_key) : null;
  const pixEnabled = row.pix_enabled === true && pixKey !== null;
  const pixMerchantName =
    (typeof row.pix_merchant_name === "string" && row.pix_merchant_name.trim()) ||
    (typeof row.name === "string" && row.name.trim()) ||
    null;
  const pixMerchantCity =
    typeof row.pix_merchant_city === "string" && row.pix_merchant_city.trim()
      ? row.pix_merchant_city.trim()
      : null;
  return {
    id: String(row.id ?? ""),
    slug: typeof row.slug === "string" && row.slug ? row.slug : null,
    /**
     * Ramo de atuação (migração 20261230000001): a vitrine deriva o perfil do
     * nicho (`getBusinessProfile`) para trocar "Cardápio" × "Catálogo" e o
     * placeholder de observações. Base legada sem a coluna cai em
     * `food_service`, igual ao comportamento anterior.
     */
    business_segment: normalizeBusinessSegment(row.business_segment),
    name: row.name?.trim() || "Estabelecimento",
    description:
      typeof row.description === "string" && row.description
        ? row.description
        : null,
    banner_url:
      typeof row.banner_url === "string" && row.banner_url
        ? row.banner_url
        : null,
    logo_url:
      typeof row.logo_url === "string" && row.logo_url ? row.logo_url : null,
    whatsapp:
      typeof row.whatsapp === "string" && row.whatsapp ? row.whatsapp : null,
    phone: typeof row.phone === "string" && row.phone ? row.phone : null,
    /**
     * Recurso "enviar resumo no WhatsApp": ativo por padrão. Só é desligado
     * quando a loja marca `false` no painel (migração 20261110000016).
     */
    whatsapp_checkout_enabled: row.whatsapp_checkout_enabled !== false,
    /**
     * Modo catálogo (migração 20261110000017): desligado por padrão. Só entra
     * em ação quando a loja marca `true` no painel E o Super Admin liberou a
     * loja (`catalog_mode_allowed`, migração 20261110000025). A liberação é a
     * última palavra: revogá-la volta a loja ao checkout tradicional mesmo que
     * o lojista tenha deixado o modo ligado.
     */
    direct_whatsapp_checkout:
      row.direct_whatsapp_checkout === true &&
      row.catalog_mode_allowed === true,
    /**
     * Pix Direto (migração 20261130000001): `pix_enabled` já sai “efetivo” —
     * `true` somente com a chave ligada e válida. A chave publicada é a
     * normalizada, exatamente a que entra no BR Code.
     */
    pix_enabled: pixEnabled,
    pix_key_type: pixEnabled ? pixKeyType : null,
    pix_key: pixEnabled ? pixKey : null,
    pix_merchant_name: pixEnabled ? pixMerchantName : null,
    pix_merchant_city: pixEnabled ? pixMerchantCity : null,
    delivery_fee: delivery.delivery_fee,
    /**
     * Pedido mínimo (migração 20261111000003). Bases legadas sem a coluna
     * devolvem `0` — a vitrine, a sacola e o checkout não bloqueiam nada.
     */
    min_order_value: toNumber(row.min_order_value),
    /**
     * Vale-Refeição / Alimentação na entrega (migração 20261111000004):
     * lista de bandeiras aceitas pela loja. Base legada sem a coluna devolve
     * `[]` — o checkout simplesmente não mostra a opção.
     */
    accepted_meal_vouchers: normalizeMealVouchers(row.accepted_meal_vouchers),
    /**
     * Cartão de Crédito/Débito na entrega (migração 20261116000001): bandeiras
     * aceitas por tipo. Base legada sem as colunas devolve `[]` — o checkout
     * aceita cartão sem exigir bandeira (comportamento anterior).
     */
    accepted_credit_brands: normalizeCardBrands(row.accepted_credit_brands),
    accepted_debit_brands: normalizeCardBrands(row.accepted_debit_brands),
    /**
     * Taxa de retorno no pagamento na entrega (migração 20261226000001).
     * `return_fee_enabled` só sai `true` quando a taxa é realmente cobrável
     * (interruptor ligado, valor > 0, uma forma e um escopo marcados) —
     * bases legadas devolvem `false`/valores neutros.
     */
    return_fee_enabled: isReturnFeeConfigured(returnFee),
    return_fee_amount: returnFee.amount,
    return_fee_apply_card: returnFee.applyCard,
    return_fee_apply_cash: returnFee.applyCash,
    return_fee_own_delivery: returnFee.ownDelivery,
    return_fee_partner_delivery: returnFee.partnerDelivery,
    partner_delivery_active: partnerDeliveryActive,
    delivery_type: delivery.delivery_type,
    distance_base_km: delivery.distance_base_km,
    distance_base_fee: delivery.distance_base_fee,
    distance_extra_km_fee: delivery.distance_extra_km_fee,
    max_delivery_radius_km: delivery.max_delivery_radius_km,
    estimated_delivery_time_min: delivery.estimated_delivery_time_min,
    estimated_delivery_time_max: delivery.estimated_delivery_time_max,
    opening_hours: normalizeOpeningHours(row.opening_hours),
  };
}

/** Normaliza uma linha de `products` para `MenuProduct` (price → number). */
function mapProduct(row: ProductRow): MenuProduct {
  const { categories, unit_type, ...rest } = row;
  return {
    ...rest,
    category_name: categories?.name ?? null,
    price: toNumber(row.price),
    // Produto sem a coluna (base antiga) ou com valor desconhecido vira `un`.
    unit_type: normalizeProductUnit(unit_type),
  };
}

/** Responde com erro JSON padronizado. */
function errorResponse(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const requestedId = params.get("establishment_id")?.trim() || null;
  const requestedSlug = params.get("slug")?.trim() || null;

  if (requestedId && requestedSlug) {
    return errorResponse(
      "Informe apenas um identificador: establishment_id OU slug.",
      400
    );
  }

  const adminClient = createAdminClient();

  // 1) Resolve a loja alvo (id → slug → primeira ativa).
  // NOTA: `delivery_fee` pode não existir em bases legadas — por isso o
  // select usa `*` (tolerante) e `mapEstablishment` aplica fallback `?? 0`.
  // O `*` também é o que garante que `accepted_credit_brands` e
  // `accepted_debit_brands` (migração 20261116000001) cheguem em
  // `mapEstablishment`: lá elas viram `StorefrontInfo.accepted_credit_brands`/
  // `accepted_debit_brands` (sempre array de strings, `[]` em base legada), que
  // é o que o `CheckoutForm` lê para montar os seletores de tipo/bandeira.
  let establishmentQuery = adminClient
    .from("establishments")
    .select("*")
    .eq("status", "ativo");

  if (requestedId) {
    establishmentQuery = establishmentQuery.eq("id", requestedId);
  } else if (requestedSlug) {
    establishmentQuery = establishmentQuery.eq("slug", requestedSlug);
  } else {
    establishmentQuery = establishmentQuery.order("created_at", {
      ascending: true,
    });
  }

  const { data: establishmentRows, error: establishmentError } =
    await establishmentQuery.limit(1);

  if (establishmentError) {
    return errorResponse(
      establishmentError.message ?? "Falha ao carregar o estabelecimento.",
      400
    );
  }

  const establishmentRow = Array.isArray(establishmentRows)
    ? (establishmentRows[0] as EstablishmentRow | undefined)
    : undefined;

  if (!establishmentRow?.id) {
    const message =
      requestedId || requestedSlug
        ? "Estabelecimento não encontrado ou indisponível."
        : "Nenhum estabelecimento ativo cadastrado.";
    return errorResponse(message, 404);
  }

  /**
   * Mesma regra da vitrine (`lib/storeEligibility.ts`): loja inativa,
   * assinatura cancelada ou atraso acima de 15 dias não servem o cardápio.
   * A checagem de `status` acima não basta: ele continua `ativo` quando quem
   * encerrou a assinatura foi o Asaas (webhook) ou quando a loja entrou em
   * inadimplência.
   */
  if (!evaluateStoreEligibility(establishmentRow).isEligible) {
    return errorResponse("Esta loja não está online no momento.", 403);
  }

  const establishmentId = String(establishmentRow.id);
  // Rota logística da entrega: webhook de pedidos pronto ou Open Delivery ativo
  // → o pedido vai para o sistema de entregas/parceiro externo (escopo
  // `return_fee_partner_delivery`); caso contrário, entregador próprio.
  const partnerDeliveryActive = await isPartnerDeliveryActive(
    adminClient,
    establishmentId,
    establishmentRow as unknown
  );
  const establishment = mapEstablishment(
    establishmentRow,
    partnerDeliveryActive
  );

  // 2) Categorias + adicionais + grupos de opcionais (ativos) da loja.
  const [categoriesRes, addonsRes, addonGroupsRes] = await Promise.all([
    fetchWithOrderFallback<Category>((column) =>
      adminClient
        .from("categories")
        .select("*")
        .eq("establishment_id", establishmentId)
        .eq("is_active", true)
        .order(column, { ascending: true })
        .order("name", { ascending: true })
    ),
    fetchWithOrderFallback<MenuAddon>((column) =>
      adminClient
        .from("addons")
        .select("*")
        .eq("establishment_id", establishmentId)
        .eq("is_active", true)
        .order(column, { ascending: true })
        .order("name", { ascending: true })
    ),
    fetchWithOrderFallback<MenuAddonGroup>((column) =>
      adminClient
        .from("addon_groups")
        .select("*")
        .eq("establishment_id", establishmentId)
        .eq("is_active", true)
        .order(column, { ascending: true })
        .order("name", { ascending: true })
    ),
  ]);

  if (categoriesRes.error) {
    return errorResponse(
      categoriesRes.error.message ?? "Falha ao carregar as categorias.",
      400
    );
  }

  // 3) Produtos ativos, com o nome da categoria via join (fallback sem join).
  const fetchProducts = (withJoin: boolean) =>
    fetchWithOrderFallback<ProductRow>((column) =>
      adminClient
        .from("products")
        .select(withJoin ? "*, categories ( name )" : "*")
        .eq("establishment_id", establishmentId)
        .eq("is_active", true)
        .order(column, { ascending: true })
        .order("name", { ascending: true })
    );

  let productsRes = await fetchProducts(true);
  if (productsRes.error) {
    const message = String(productsRes.error.message ?? "").toLowerCase();
    const isJoinError =
      message.includes("categories") &&
      (message.includes("relationship") ||
        message.includes("foreign") ||
        message.includes("could not find") ||
        message.includes("does not exist"));
    if (isJoinError) productsRes = await fetchProducts(false);
  }

  if (productsRes.error) {
    return errorResponse(
      productsRes.error.message ?? "Falha ao carregar os produtos.",
      400
    );
  }

  const payload: StorefrontMenu = {
    establishment,
    categories: (categoriesRes.data ?? []) as Category[],
    products: ((productsRes.data ?? []) as ProductRow[]).map(mapProduct),
    addons: (addonsRes.data ?? []) as MenuAddon[],
    // Grupos de opcionais ativos (a tabela pode não existir em bases antigas;
    // o fallback do fetchWithOrderFallback devolve lista vazia sem quebrar).
    addon_groups: (addonGroupsRes.error
      ? []
      : (addonGroupsRes.data ?? [])) as MenuAddonGroup[],
  };

  return NextResponse.json(payload, {
    status: 200,
    /**
     * O lojista altera bandeiras de cartão/vale, taxa, horário e demais dados
     * no painel a qualquer momento: a vitrine e o checkout precisam sempre da
     * versão vigente. Sem cache de navegador/CDN para o cardápio público.
     */
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}

