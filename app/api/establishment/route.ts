import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  requireMenuAccess,
  canManageEstablishment,
  getOwnedEstablishmentId,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { deleteProductImageFromStorage } from "@/lib/supabase/storage";
import { normalizeOpeningHours, parseOpeningHours } from "@/lib/openingHours";
import {
  parseCep,
  toFiniteNumber,
  STORE_ADDRESS_MAX_LENGTH,
  STORE_ADDRESS_MIN_LENGTH,
} from "@/lib/delivery";
import {
  MAX_ESTIMATED_DELIVERY_MINUTES,
  MIN_ESTIMATED_DELIVERY_MINUTES,
} from "@/lib/deliveryEstimate";
import {
  formatWhatsAppPhoneForDisplay,
  normalizeWhatsAppNumber,
} from "@/lib/whatsappOrder";
import {
  MAX_MEAL_VOUCHER_NAME_LENGTH,
  MAX_MEAL_VOUCHERS,
  normalizeMealVouchers,
} from "@/lib/mealVouchers";
import {
  MAX_CARD_BRANDS,
  MAX_CARD_BRAND_NAME_LENGTH,
  normalizeCardBrands,
} from "@/lib/cardBrands";
import {
  PIX_MERCHANT_CITY_MAX_LENGTH,
  PIX_MERCHANT_NAME_MAX_LENGTH,
  isPixKeyType,
  normalizePixKey,
  sanitizePixText,
} from "@/lib/pix/brcode";
import { RETURN_FEE_MAX_AMOUNT } from "@/lib/returnFee";
import {
  BUSINESS_SEGMENTS,
  normalizeBusinessSegment,
  readBusinessSegment,
} from "@/lib/businessProfile";

/** Campos aceitos no body do PUT /api/establishment. */
export interface IdentityUpdate {
  establishment_id?: string;
  logo_url?: string;
  banner_url?: string;
  /** Nome público do estabelecimento (não altera o slug da URL). */
  name?: string;
  /** Texto abaixo do nome no cardápio público (string vazia limpa o campo). */
  description?: string;
  /** Horários de funcionamento por dia da semana (jsonb). */
  opening_hours?: unknown;
  /** Modelo de frete: taxa fixa ou cálculo por distância (km). */
  delivery_type?: "fixed" | "distance";
  /** Taxa fixa (e fallback do modelo por distância). */
  delivery_fee?: number;
  /** Distância inclusa na taxa base (km). */
  distance_base_km?: number;
  /** Valor cobrado até `distance_base_km`. */
  distance_base_fee?: number;
  /** Valor por km excedente. */
  distance_extra_km_fee?: number;
  /** Raio máximo de entrega (km). `null` remove o limite. */
  max_delivery_radius_km?: number | null;
  /** CEP da loja (origem do cálculo). `null`/vazio limpa. */
  store_cep?: string | null;
  /**
   * Endereço da loja por extenso (origem do cálculo do frete) — coluna
   * `store_address`. `null`/vazio limpa.
   */
  store_address?: string | null;
  store_latitude?: number | null;
  store_longitude?: number | null;
  /** Tempo mínimo estimado de entrega (minutos) — migração 20261110000015. */
  estimated_delivery_time_min?: number;
  /** Tempo máximo estimado de entrega (minutos) — migração 20261110000015. */
  estimated_delivery_time_max?: number;
  /**
   * Pedido mínimo do subtotal dos itens (sem frete) — coluna
   * `min_order_value`, migração 20261111000003. `0` = sem pedido mínimo.
   */
  min_order_value?: number;
  /**
   * Bandeiras de vale-refeição/alimentação aceitas NA ENTREGA (maquininha) —
   * coluna `accepted_meal_vouchers`, migração 20261111000004. Envie `[]` para
   * deixar de aceitar vale na entrega.
   */
  accepted_meal_vouchers?: unknown;
  /**
   * Bandeiras de cartão de CRÉDITO aceitas NA ENTREGA (maquininha) — coluna
   * `accepted_credit_brands`, migração 20261116000001. Envie `[]` para deixar
   * de aceitar crédito (ou para limpar a lista).
   */
  accepted_credit_brands?: unknown;
  /**
   * Bandeiras de cartão de DÉBITO aceitas NA ENTREGA (maquininha) — coluna
   * `accepted_debit_brands`, migração 20261116000001.
   */
  accepted_debit_brands?: unknown;
  /**
   * Liga/desliga o envio do resumo do pedido para o WhatsApp da loja no
   * checkout (migração 20261110000016).
   */
  whatsapp_checkout_enabled?: boolean;
  /**
   * Modo catálogo: envia o pedido/orçamento direto pelo WhatsApp da loja, sem
   * passar pelo checkout (migração 20261110000017).
   */
  direct_whatsapp_checkout?: boolean;
  /**
   * Telefone/WhatsApp da loja usado no resumo do pedido (coluna `whatsapp`,
   * migração 20261110000006). String vazia (ou `null`) limpa o campo.
   */
  whatsapp?: string | null;
  /**
   * Pix Direto (migração 20261130000001): liga/desliga a opção no checkout.
   * Ao ligar, a requisição precisa trazer também `pix_key_type` e `pix_key`
   * válidos — o BR Code é montado com a chave da própria loja.
   */
  pix_enabled?: boolean;
  /** Tipo da chave Pix (`cpf` | `cnpj` | `email` | `phone` | `random`). */
  pix_key_type?: string | null;
  /** Chave Pix em texto livre — o servidor normaliza antes de gravar. */
  pix_key?: string | null;
  /** Nome do recebedor no app do banco (campo 59 do BR Code). */
  pix_merchant_name?: string | null;
  /** Cidade do recebedor no app do banco (campo 60 do BR Code). */
  pix_merchant_city?: string | null;
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001):
   * "Cobrar taxa de retorno no pagamento na entrega".
   */
  return_fee_enabled?: boolean;
  /** Valor fixo da taxa em R$ (0 a 1000; obrigatório > 0 quando ativada). */
  return_fee_amount?: number;
  /** Aplica a taxa em cartão/vale na entrega (maquininha). */
  return_fee_apply_card?: boolean;
  /** Aplica a taxa em dinheiro na entrega (devolução do valor ao estabelecimento). */
  return_fee_apply_cash?: boolean;
  /** Escopo: entregador próprio da loja. */
  return_fee_own_delivery?: boolean;
  /** Escopo: pedido enviado ao sistema de entregas / parceiro externo. */
  return_fee_partner_delivery?: boolean;
  /**
   * Ramo de atuação da loja (coluna `business_segment`, migração
   * 20261230000001): `food_service` (Alimentação, padrão) ou `retail` (Outros
   * ramos). Validado com `readBusinessSegment` (`lib/businessProfile.ts`).
   */
  business_segment?: string | null;
}

/** Limite de caracteres espelhado no formulário do painel. */
const MAX_NAME_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 200;

/** Colunas da migração 20261110000014 (entrega por distância). */
const DELIVERY_FIELDS = [
  "delivery_type",
  "delivery_fee",
  "distance_base_km",
  "distance_base_fee",
  "distance_extra_km_fee",
  "max_delivery_radius_km",
  "store_cep",
  "store_address",
  "store_latitude",
  "store_longitude",
] as const;

const DELIVERY_SQL =
  "alter table public.establishments add column if not exists delivery_type text not null default 'fixed', add column if not exists distance_base_km numeric(6,2) not null default 3, add column if not exists distance_base_fee numeric(10,2) not null default 0, add column if not exists distance_extra_km_fee numeric(10,2) not null default 0, add column if not exists max_delivery_radius_km numeric(6,2), add column if not exists store_cep text, add column if not exists store_address text, add column if not exists store_latitude double precision, add column if not exists store_longitude double precision;";

/** Colunas da migração 20261110000015 (previsão de entrega). */
const ESTIMATE_FIELDS = [
  "estimated_delivery_time_min",
  "estimated_delivery_time_max",
] as const;

const ESTIMATE_SQL =
  "alter table public.establishments add column if not exists estimated_delivery_time_min integer not null default 30, add column if not exists estimated_delivery_time_max integer not null default 50;";

/** Colunas da migração 20261110000016 (resumo do pedido no WhatsApp). */
const WHATSAPP_CHECKOUT_FIELDS = ["whatsapp_checkout_enabled"] as const;

const WHATSAPP_CHECKOUT_SQL =
  "alter table public.establishments add column if not exists whatsapp_checkout_enabled boolean not null default true;";

/** Colunas da migração 20261110000017 (modo catálogo no WhatsApp). */
const DIRECT_CHECKOUT_FIELDS = ["direct_whatsapp_checkout"] as const;

const DIRECT_CHECKOUT_SQL =
  "alter table public.establishments add column if not exists direct_whatsapp_checkout boolean not null default false;";

/** Colunas da migração 20261130000001 (Pix Direto com a chave da loja). */
const PIX_DIRECT_FIELDS = [
  "pix_enabled",
  "pix_key_type",
  "pix_key",
  "pix_merchant_name",
  "pix_merchant_city",
] as const;

const PIX_DIRECT_SQL =
  "alter table public.establishments add column if not exists pix_enabled boolean not null default false, add column if not exists pix_key_type text, add column if not exists pix_key text, add column if not exists pix_merchant_name text, add column if not exists pix_merchant_city text;";

/** Colunas da migração 20261226000001 (taxa de retorno no pagamento na entrega). */
const RETURN_FEE_FIELDS = [
  "return_fee_enabled",
  "return_fee_amount",
  "return_fee_apply_card",
  "return_fee_apply_cash",
  "return_fee_own_delivery",
  "return_fee_partner_delivery",
] as const;

const RETURN_FEE_SQL =
  "alter table public.establishments add column if not exists return_fee_enabled boolean not null default false, add column if not exists return_fee_amount numeric(10,2) not null default 0, add column if not exists return_fee_apply_card boolean not null default true, add column if not exists return_fee_apply_cash boolean not null default true, add column if not exists return_fee_own_delivery boolean not null default true, add column if not exists return_fee_partner_delivery boolean not null default true;";

function isMissingEstimateColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  const mentionsColumn = ESTIMATE_FIELDS.some((field) =>
    new RegExp(field, "i").test(message)
  );
  return (
    mentionsColumn &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

function isMissingDeliveryColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  const mentionsColumn = DELIVERY_FIELDS.some((field) =>
    new RegExp(field, "i").test(message)
  );
  return (
    mentionsColumn &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Coluna `whatsapp_checkout_enabled` ainda não migrada? */
function isMissingWhatsAppCheckoutColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  const mentionsColumn = WHATSAPP_CHECKOUT_FIELDS.some((field) =>
    new RegExp(field, "i").test(message)
  );
  return (
    mentionsColumn &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Coluna `direct_whatsapp_checkout` ainda não migrada? */
function isMissingDirectCheckoutColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  const mentionsColumn = DIRECT_CHECKOUT_FIELDS.some((field) =>
    new RegExp(field, "i").test(message)
  );
  return (
    mentionsColumn &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Coluna `whatsapp` ainda não migrada? (não casa com `whatsapp_checkout_enabled`) */
function isMissingWhatsAppNumberColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /\bwhatsapp\b/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Número finito >= 0 (aceita string numérica vinda de formulários). */
function nonNegativeNumber(value: unknown): number | null {
  const parsed = toFiniteNumber(value);
  return parsed != null && parsed >= 0 ? parsed : null;
}

/**
 * A loja está liberada para o Modo catálogo?
 *
 * A liberação (`catalog_mode_allowed`, migração 20261110000025) é exclusiva do
 * Super Admin. Lida com a service role porque o lojista não recebe permissão de
 * escrita no próprio registro. Base sem a coluna = **não liberada** (o recurso
 * simplesmente continua bloqueado).
 */
async function isCatalogModeAllowed(
  establishmentId: string
): Promise<boolean> {
  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("establishments")
    .select("catalog_mode_allowed")
    .eq("id", establishmentId)
    .maybeSingle();

  if (error) return false;
  const row = data as { catalog_mode_allowed?: boolean | null } | null;
  return row?.catalog_mode_allowed === true;
}

function isMissingDescriptionColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /description/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

function isMissingOpeningHoursColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /opening_hours/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Coluna `min_order_value` ainda não migrada (20261111000003)? */
function isMissingMinOrderValueColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /min_order_value/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Coluna `accepted_meal_vouchers` ainda não migrada (20261111000004)? */
function isMissingAcceptedMealVouchersColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /accepted_meal_vouchers/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Colunas `accepted_credit_brands`/`accepted_debit_brands` ainda não migradas? */
function isMissingAcceptedCardBrandsColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /accepted_credit_brands|accepted_debit_brands/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Colunas do Pix Direto ainda não migradas (migração 20261130000001)? */
function isMissingPixDirectColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /pix_enabled|pix_key_type|pix_merchant_name|pix_merchant_city/i.test(
      message
    ) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Colunas da taxa de retorno ainda não migradas (migração 20261226000001)? */
function isMissingReturnFeeColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /return_fee_/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Coluna do ramo de atuação (migração 20261230000001). */
const BUSINESS_SEGMENT_SQL =
  "alter table public.establishments add column if not exists business_segment text not null default 'food_service';";

/** Coluna `business_segment` ainda não migrada? */
function isMissingBusinessSegmentColumn(
  error: { code?: string | null; message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /\bbusiness_segment\b/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Mensagem única de nicho inválido (`readBusinessSegment` devolveu `null`). */
const INVALID_BUSINESS_SEGMENT_ERROR =
  `Ramo de atuação inválido. Use ${BUSINESS_SEGMENTS.map(
    (segment) => `"${segment}"`
  ).join(" ou ")}.`;

/**
 * Valida/normaliza uma lista de bandeiras de cartão vinda do painel.
 *
 * Devolve `{ value }` quando ok ou `{ error }` com a mensagem exibida ao
 * lojista. `label` entra no texto ("crédito"/"débito").
 */
function parseCardBrandList(
  raw: unknown,
  label: "crédito" | "débito"
): { value: string[] } | { error: string } {
  if (!Array.isArray(raw)) {
    return {
      error: `A lista de bandeiras de ${label} deve ser um array (ex.: ["Visa"]).`,
    };
  }
  // Rejeita itens que não sejam texto (o painel sempre envia strings).
  if (raw.some((entry) => typeof entry !== "string")) {
    return { error: `Cada bandeira de ${label} deve ser informada como texto.` };
  }
  if (raw.length > MAX_CARD_BRANDS) {
    return { error: `Cadastre no máximo ${MAX_CARD_BRANDS} bandeiras por tipo.` };
  }
  if (
    raw.some(
      (entry) => (entry as string).trim().length > MAX_CARD_BRAND_NAME_LENGTH
    )
  ) {
    return {
      error: `O nome de cada bandeira deve ter até ${MAX_CARD_BRAND_NAME_LENGTH} caracteres.`,
    };
  }
  return { value: normalizeCardBrands(raw) };
}

/**
 * GET /api/establishment?establishment_id=xxx
 *
 * Lê as configurações da loja (incluindo `opening_hours`). Para `admin`, o
 * estabelecimento é resolvido pela sessão; `super_admin` informa o id.
 */
export async function GET(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const requestedId = new URL(request.url).searchParams.get(
    "establishment_id"
  );
  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    requestedId
  );
  if ("response" in resolved) return resolved.response;

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso a este estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("establishments")
    .select("*")
    .eq("id", resolved.id)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: error.message ?? "Falha ao carregar as configurações da loja." },
      { status: 400 }
    );
  }
  if (!data) {
    return NextResponse.json(
      { error: "Estabelecimento não encontrado." },
      { status: 404 }
    );
  }

  const row = data as unknown as {
    opening_hours?: unknown;
    business_segment?: unknown;
  };
  return NextResponse.json(
    {
      establishment: {
        ...data,
        opening_hours: normalizeOpeningHours(row.opening_hours),
        // Base sem a coluna (ou valor desconhecido) cai em `food_service` —
        // mesmo fallback do painel/vitrine (`lib/businessProfile.ts`).
        business_segment: normalizeBusinessSegment(row.business_segment),
      },
    },
    { status: 200 }
  );
}

export async function PUT(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  // 1) Lê o corpo da requisição uma única vez.
  let body: IdentityUpdate;
  try {
    body = (await request.json()) as IdentityUpdate;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  // 1) Resolve o estabelecimento alvo.
  let establishmentId: string;
  if (guard.isSuperAdmin) {
    const bodyId = body?.establishment_id?.trim() || "";
    const queryId = new URL(request.url).searchParams.get("establishment_id")?.trim() || "";

    if (!bodyId && !queryId) {
      return NextResponse.json(
        { error: "establishment_id é obrigatório para super admin." },
        { status: 400 }
      );
    }
    establishmentId = bodyId || queryId;
    if (!(await canManageEstablishment(guard.user.id, true, establishmentId))) {
      return NextResponse.json(
        { error: "Você não tem acesso a este estabelecimento." },
        { status: 403 }
      );
    }
  } else {
    const ownedId = await getOwnedEstablishmentId(guard.user.id);
    if (!ownedId) {
      return NextResponse.json(
        { error: "Sua conta não possui um estabelecimento associado." },
        { status: 403 }
      );
    }
    establishmentId = ownedId;
  }

  // 2) Valida os campos no corpo já lido.
  const updateFields: Record<string, unknown> = {};
  if (body.logo_url !== undefined) {
    const url = body.logo_url.trim();
    if (url === "") {
      return NextResponse.json(
        { error: "logo_url não pode ser vazio." },
        { status: 400 }
      );
    }
    updateFields.logo_url = url;
  }
  if (body.banner_url !== undefined) {
    const url = body.banner_url.trim();
    if (url === "") {
      return NextResponse.json(
        { error: "banner_url não pode ser vazio." },
        { status: 400 }
      );
    }
    updateFields.banner_url = url;
  }
  if (body.name !== undefined) {
    if (typeof body.name !== "string") {
      return NextResponse.json(
        { error: "name deve ser uma string." },
        { status: 400 }
      );
    }
    const name = body.name.trim();
    if (name === "") {
      return NextResponse.json(
        { error: "O nome do estabelecimento não pode ser vazio." },
        { status: 400 }
      );
    }
    if (name.length > MAX_NAME_LENGTH) {
      return NextResponse.json(
        { error: `O nome deve ter no máximo ${MAX_NAME_LENGTH} caracteres.` },
        { status: 400 }
      );
    }
    updateFields.name = name;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string") {
      return NextResponse.json(
        { error: "description deve ser uma string." },
        { status: 400 }
      );
    }
    const description = body.description.trim();
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      return NextResponse.json(
        {
          error: `A descrição deve ter no máximo ${MAX_DESCRIPTION_LENGTH} caracteres.`,
        },
        { status: 400 }
      );
    }
    updateFields.description = description === "" ? null : description;
  }
  if (body.opening_hours !== undefined) {
    const parsed = parseOpeningHours(body.opening_hours);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    updateFields.opening_hours = parsed.value;
  }

  // ---- Ramo de atuação / nicho da loja (migração 20261230000001) ----------
  if (body.business_segment !== undefined) {
    const segment = readBusinessSegment(body.business_segment);
    if (!segment) {
      return NextResponse.json(
        { error: INVALID_BUSINESS_SEGMENT_ERROR },
        { status: 400 }
      );
    }
    updateFields.business_segment = segment;
  }

  // ---- Pedido mínimo (migração 20261111000003) ----------------------------
  if (body.min_order_value !== undefined) {
    const minOrderValue = nonNegativeNumber(body.min_order_value);
    if (minOrderValue == null) {
      return NextResponse.json(
        {
          error:
            "O valor mínimo do pedido deve ser um número maior ou igual a zero (use 0 para desativar).",
        },
        { status: 400 }
      );
    }
    updateFields.min_order_value = minOrderValue;
  }

  // ---- Vale-Refeição / Alimentação na entrega (migração 20261111000004) ----
  if (body.accepted_meal_vouchers !== undefined) {
    if (!Array.isArray(body.accepted_meal_vouchers)) {
      return NextResponse.json(
        {
          error:
            "accepted_meal_vouchers deve ser uma lista de bandeiras (ex.: [\"Alelo\"]).",
        },
        { status: 400 }
      );
    }
    const rawEntries = body.accepted_meal_vouchers;
    // Rejeita itens que não sejam texto (o painel sempre envia strings).
    if (rawEntries.some((entry) => typeof entry !== "string")) {
      return NextResponse.json(
        { error: "Cada bandeira de vale deve ser informada como texto." },
        { status: 400 }
      );
    }
    if (rawEntries.length > MAX_MEAL_VOUCHERS) {
      return NextResponse.json(
        {
          error: `Cadastre no máximo ${MAX_MEAL_VOUCHERS} bandeiras de vale.`,
        },
        { status: 400 }
      );
    }
    if (
      rawEntries.some(
        (entry) =>
          (entry as string).trim().length > MAX_MEAL_VOUCHER_NAME_LENGTH
      )
    ) {
      return NextResponse.json(
        {
          error: `O nome de cada bandeira deve ter até ${MAX_MEAL_VOUCHER_NAME_LENGTH} caracteres.`,
        },
        { status: 400 }
      );
    }
    // Normaliza (apara, remove vazios/duplicados) antes de gravar.
    updateFields.accepted_meal_vouchers = normalizeMealVouchers(rawEntries);
  }

  // ---- Cartão de Crédito / Débito na entrega (migração 20261116000001) ----
  if (body.accepted_credit_brands !== undefined) {
    const parsed = parseCardBrandList(body.accepted_credit_brands, "crédito");
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    updateFields.accepted_credit_brands = parsed.value;
  }
  if (body.accepted_debit_brands !== undefined) {
    const parsed = parseCardBrandList(body.accepted_debit_brands, "débito");
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    updateFields.accepted_debit_brands = parsed.value;
  }

  // ---- Pix Direto (migração 20261130000001) --------------------------------
  // A loja recebe na própria chave Pix: nada de subconta/gateway. A chave é
  // normalizada aqui (CPF/CNPJ só dígitos, telefone com +55, e-mail minúsculo,
  // aleatória em UUID) para que o BR Code montado no checkout seja idêntico ao
  // que o banco valida.
  if (body.pix_key_type !== undefined) {
    if (body.pix_key_type === null || body.pix_key_type === "") {
      updateFields.pix_key_type = null;
    } else if (isPixKeyType(body.pix_key_type)) {
      updateFields.pix_key_type = body.pix_key_type;
    } else {
      return NextResponse.json(
        {
          error:
            "Tipo de chave Pix inválido. Use cpf, cnpj, email, phone ou random.",
        },
        { status: 400 }
      );
    }
  }
  if (body.pix_key !== undefined) {
    if (body.pix_key !== null && typeof body.pix_key !== "string") {
      return NextResponse.json(
        { error: "A chave Pix deve ser informada como texto." },
        { status: 400 }
      );
    }
    const rawKey = typeof body.pix_key === "string" ? body.pix_key.trim() : "";
    updateFields.pix_key = rawKey === "" ? null : rawKey;
  }
  if (body.pix_merchant_name !== undefined) {
    if (
      body.pix_merchant_name !== null &&
      typeof body.pix_merchant_name !== "string"
    ) {
      return NextResponse.json(
        { error: "O nome do recebedor deve ser informado como texto." },
        { status: 400 }
      );
    }
    // Mesma normalização aplicada ao campo 59 do BR Code (sem acentos, caixa
    // alta) — o que o lojista vê salvo é o que aparece no app do banco.
    updateFields.pix_merchant_name =
      sanitizePixText(body.pix_merchant_name, PIX_MERCHANT_NAME_MAX_LENGTH) ||
      null;
  }
  if (body.pix_merchant_city !== undefined) {
    if (
      body.pix_merchant_city !== null &&
      typeof body.pix_merchant_city !== "string"
    ) {
      return NextResponse.json(
        { error: "A cidade do recebedor deve ser informada como texto." },
        { status: 400 }
      );
    }
    updateFields.pix_merchant_city =
      sanitizePixText(body.pix_merchant_city, PIX_MERCHANT_CITY_MAX_LENGTH) ||
      null;
  }
  if (body.pix_enabled !== undefined) {
    if (typeof body.pix_enabled !== "boolean") {
      return NextResponse.json(
        { error: "pix_enabled deve ser true ou false." },
        { status: 400 }
      );
    }
    updateFields.pix_enabled = body.pix_enabled;
  }
  if ("pix_key" in updateFields || "pix_enabled" in updateFields) {
    const payloadKey = updateFields.pix_key;
    const payloadKeyType = updateFields.pix_key_type;
    if (updateFields.pix_enabled === true) {
      // Ativar sem chave deixaria o checkout mostrando uma opção inutilizável.
      if (
        !isPixKeyType(payloadKeyType) ||
        typeof payloadKey !== "string" ||
        !normalizePixKey(payloadKeyType, payloadKey)
      ) {
        return NextResponse.json(
          {
            error:
              "Para ativar o Pix Direto informe o tipo e uma chave Pix válida.",
          },
          { status: 400 }
        );
      }
      updateFields.pix_key = normalizePixKey(payloadKeyType, payloadKey);
    } else if (
      isPixKeyType(payloadKeyType) &&
      typeof payloadKey === "string" &&
      payloadKey !== ""
    ) {
      const normalizedKey = normalizePixKey(payloadKeyType, payloadKey);
      if (!normalizedKey) {
        return NextResponse.json(
          { error: "Chave Pix inválida para o tipo escolhido." },
          { status: 400 }
        );
      }
      updateFields.pix_key = normalizedKey;
    }
  }

  // ---- Taxa de retorno no pagamento na entrega (migração 20261226000001) ----
  // A taxa só é cobrada em pedidos de ENTREGA com cartão (maquininha) ou
  // dinheiro na entrega — ver `lib/returnFee.ts` (`computeReturnFee`), que é a
  // mesma regra usada por `POST /api/orders`.
  if (RETURN_FEE_FIELDS.some((field) => body[field] !== undefined)) {
    const booleanFields = [
      "return_fee_enabled",
      "return_fee_apply_card",
      "return_fee_apply_cash",
      "return_fee_own_delivery",
      "return_fee_partner_delivery",
    ] as const;
    for (const field of booleanFields) {
      const value = body[field];
      if (value === undefined) continue;
      if (typeof value !== "boolean") {
        return NextResponse.json(
          { error: `${field} deve ser true ou false.` },
          { status: 400 }
        );
      }
      updateFields[field] = value;
    }

    if (body.return_fee_amount !== undefined) {
      const amount = nonNegativeNumber(body.return_fee_amount);
      if (amount == null || amount > RETURN_FEE_MAX_AMOUNT) {
        return NextResponse.json(
          {
            error: `Informe um valor de taxa de retorno entre 0 e ${RETURN_FEE_MAX_AMOUNT} reais.`,
          },
          { status: 400 }
        );
      }
      updateFields.return_fee_amount = Math.round(amount * 100) / 100;
    }

    // Consistência do que veio no request: ligar a taxa sem valor (ou sem
    // forma/escopo) deixaria o checkout sem saber o que cobrar.
    if (
      updateFields.return_fee_enabled === true &&
      "return_fee_amount" in updateFields &&
      (updateFields.return_fee_amount as number) <= 0
    ) {
      return NextResponse.json(
        {
          error:
            "Informe um valor maior que zero para cobrar a taxa de retorno no pagamento na entrega.",
        },
        { status: 400 }
      );
    }
    if (
      updateFields.return_fee_apply_card === false &&
      updateFields.return_fee_apply_cash === false
    ) {
      return NextResponse.json(
        {
          error:
            "Marque ao menos uma forma de pagamento na entrega (cartão na maquininha ou dinheiro) para a taxa de retorno.",
        },
        { status: 400 }
      );
    }
    if (
      updateFields.return_fee_own_delivery === false &&
      updateFields.return_fee_partner_delivery === false
    ) {
      return NextResponse.json(
        {
          error:
            "Marque ao menos um escopo para a taxa de retorno (entregador próprio ou sistema de entregas/parceiro externo).",
        },
        { status: 400 }
      );
    }
  }

  // ---- Entrega e frete (migração 20261110000014) --------------------------
  if (body.delivery_type !== undefined) {
    if (body.delivery_type !== "fixed" && body.delivery_type !== "distance") {
      return NextResponse.json(
        { error: 'delivery_type deve ser "fixed" ou "distance".' },
        { status: 400 }
      );
    }
    updateFields.delivery_type = body.delivery_type;
  }

  const moneyFields: Array<[keyof IdentityUpdate, string]> = [
    ["delivery_fee", "taxa fixa de entrega"],
    ["distance_base_km", "distância base (km)"],
    ["distance_base_fee", "taxa base por distância"],
    ["distance_extra_km_fee", "taxa por km excedente"],
  ];
  for (const [field, label] of moneyFields) {
    if (body[field] === undefined) continue;
    const parsed = nonNegativeNumber(body[field]);
    if (parsed == null) {
      return NextResponse.json(
        { error: `A ${label} deve ser um número maior ou igual a zero.` },
        { status: 400 }
      );
    }
    updateFields[field] = parsed;
  }

  if (body.max_delivery_radius_km !== undefined) {
    if (body.max_delivery_radius_km === null) {
      updateFields.max_delivery_radius_km = null;
    } else {
      const radius = toFiniteNumber(body.max_delivery_radius_km);
      if (radius == null || radius <= 0) {
        return NextResponse.json(
          {
            error:
              "O raio máximo de entrega deve ser maior que zero ou vazio (sem limite).",
          },
          { status: 400 }
        );
      }
      updateFields.max_delivery_radius_km = radius;
    }
  }

  if (body.store_cep !== undefined) {
    if (body.store_cep === null || body.store_cep === "") {
      updateFields.store_cep = null;
    } else {
      const cep = parseCep(body.store_cep);
      if (!cep) {
        return NextResponse.json(
          { error: "O CEP da loja deve ter 8 dígitos." },
          { status: 400 }
        );
      }
      updateFields.store_cep = cep;
    }
  }

  if (body.store_address !== undefined) {
    if (body.store_address !== null && typeof body.store_address !== "string") {
      return NextResponse.json(
        { error: "O endereço da loja deve ser um texto." },
        { status: 400 }
      );
    }
    const rawAddress =
      typeof body.store_address === "string"
        ? body.store_address.replace(/\s+/g, " ").trim()
        : "";
    if (rawAddress.length > STORE_ADDRESS_MAX_LENGTH) {
      return NextResponse.json(
        {
          error: `O endereço da loja deve ter até ${STORE_ADDRESS_MAX_LENGTH} caracteres.`,
        },
        { status: 400 }
      );
    }
    if (rawAddress !== "" && rawAddress.length < STORE_ADDRESS_MIN_LENGTH) {
      return NextResponse.json(
        {
          error: `Informe o endereço da loja com rua e número (mínimo ${STORE_ADDRESS_MIN_LENGTH} caracteres).`,
        },
        { status: 400 }
      );
    }
    updateFields.store_address = rawAddress === "" ? null : rawAddress;
  }

  const latitudeProvided = body.store_latitude !== undefined;
  const longitudeProvided = body.store_longitude !== undefined;
  if (latitudeProvided !== longitudeProvided) {
    return NextResponse.json(
      { error: "Informe latitude e longitude da loja juntas." },
      { status: 400 }
    );
  }
  if (latitudeProvided && longitudeProvided) {
    if (body.store_latitude === null || body.store_longitude === null) {
      updateFields.store_latitude = null;
      updateFields.store_longitude = null;
    } else {
      const latitude = toFiniteNumber(body.store_latitude);
      const longitude = toFiniteNumber(body.store_longitude);
      if (
        latitude == null ||
        longitude == null ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
      ) {
        return NextResponse.json(
          { error: "Coordenadas da loja inválidas." },
          { status: 400 }
        );
      }
      updateFields.store_latitude = latitude;
      updateFields.store_longitude = longitude;
    }
  }

  // ---- Previsão de entrega (migração 20261110000015) ----------------------
  const estimateMinProvided = body.estimated_delivery_time_min !== undefined;
  const estimateMaxProvided = body.estimated_delivery_time_max !== undefined;
  if (estimateMinProvided !== estimateMaxProvided) {
    return NextResponse.json(
      {
        error:
          "Informe o tempo mínimo e o tempo máximo da previsão de entrega juntos.",
      },
      { status: 400 }
    );
  }
  if (estimateMinProvided && estimateMaxProvided) {
    const min = toFiniteNumber(body.estimated_delivery_time_min);
    const max = toFiniteNumber(body.estimated_delivery_time_max);
    if (
      min == null ||
      max == null ||
      !Number.isInteger(min) ||
      !Number.isInteger(max) ||
      min < MIN_ESTIMATED_DELIVERY_MINUTES ||
      max > MAX_ESTIMATED_DELIVERY_MINUTES ||
      max < min
    ) {
      return NextResponse.json(
        {
          error:
            `A previsão de entrega deve usar minutos inteiros entre ${MIN_ESTIMATED_DELIVERY_MINUTES} e ${MAX_ESTIMATED_DELIVERY_MINUTES}, ` +
            "com o máximo maior ou igual ao mínimo.",
        },
        { status: 400 }
      );
    }
    updateFields.estimated_delivery_time_min = min;
    updateFields.estimated_delivery_time_max = max;
  }

  // ---- Telefone/WhatsApp da loja (contato usado no checkout) --------------
  if (body.whatsapp !== undefined) {
    const raw = typeof body.whatsapp === "string" ? body.whatsapp.trim() : "";
    if (raw === "") {
      // Sem número o checkout esconde o botão do WhatsApp e segue normal.
      updateFields.whatsapp = null;
    } else {
      const normalized = normalizeWhatsAppNumber(raw);
      if (!normalized) {
        return NextResponse.json(
          {
            error:
              "Informe um WhatsApp válido com DDD (ex.: (17) 99999-9999).",
          },
          { status: 400 }
        );
      }
      // Guarda no formato exibido; os helpers normalizam os dígitos na leitura.
      updateFields.whatsapp = formatWhatsAppPhoneForDisplay(normalized);
    }
  }

  // ---- Resumo do pedido no WhatsApp (migração 20261110000016) -------------
  if (body.whatsapp_checkout_enabled !== undefined) {
    if (typeof body.whatsapp_checkout_enabled !== "boolean") {
      return NextResponse.json(
        { error: "whatsapp_checkout_enabled deve ser true ou false." },
        { status: 400 }
      );
    }
    updateFields.whatsapp_checkout_enabled = body.whatsapp_checkout_enabled;
  }

  // ---- Modo catálogo: pedido direto no WhatsApp (migração 20261110000017) --
  if (body.direct_whatsapp_checkout !== undefined) {
    if (typeof body.direct_whatsapp_checkout !== "boolean") {
      return NextResponse.json(
        { error: "direct_whatsapp_checkout deve ser true ou false." },
        { status: 400 }
      );
    }
    // Liberação exclusiva do Super Admin (migração 20261110000025): o painel da
    // loja já bloqueia a chave, mas a API revalida para impedir chamadas
    // diretas que ligassem o recurso sem permissão.
    if (
      body.direct_whatsapp_checkout &&
      !(await isCatalogModeAllowed(establishmentId))
    ) {
      return NextResponse.json(
        {
          error:
            "O Modo catálogo é exclusivo para lojas liberadas pelo Super Admin. " +
            "Fale com o suporte para ativar o recurso.",
        },
        { status: 403 }
      );
    }
    updateFields.direct_whatsapp_checkout = body.direct_whatsapp_checkout;
  }

  if (Object.keys(updateFields).length === 0) {
    return NextResponse.json(
      {
        error:
          "Informe ao menos um campo: `name`, `description`, `business_segment`, `whatsapp`, `whatsapp_checkout_enabled`, `direct_whatsapp_checkout`, `opening_hours`, `min_order_value`, `accepted_meal_vouchers`, `accepted_credit_brands`, `accepted_debit_brands`, `pix_enabled`, `pix_key_type`, `pix_key`, `pix_merchant_name`, `pix_merchant_city`, `return_fee_enabled`, `return_fee_amount`, `return_fee_apply_card`, `return_fee_apply_cash`, `return_fee_own_delivery`, `return_fee_partner_delivery`, `logo_url`, `banner_url` ou configurações de entrega.",
      },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  // 2.1) Busca os dados atuais do estabelecimento antes da atualização
  // para podermos identificar e remover a logo ou banner antigos do Storage.
  const { data: existingEstablishment } = await adminClient
    .from("establishments")
    .select("logo_url, banner_url")
    .eq("id", establishmentId)
    .single();

  const BASE_SELECT =
    "id, user_id, name, owner_name, email, phone, status, slug, logo_url, banner_url, updated_at";
  const DESCRIPTION_SQL =
    "alter table public.establishments add column if not exists description text;";
  const OPENING_HOURS_SQL =
    "alter table public.establishments add column if not exists opening_hours jsonb not null default '{}'::jsonb;";
  const MIN_ORDER_VALUE_SQL =
    "alter table public.establishments add column if not exists min_order_value numeric(10,2) not null default 0;";
  const ACCEPTED_MEAL_VOUCHERS_SQL =
    "alter table public.establishments add column if not exists accepted_meal_vouchers jsonb not null default '[]'::jsonb;";
  const ACCEPTED_CARD_BRANDS_SQL =
    "alter table public.establishments " +
    "add column if not exists accepted_credit_brands jsonb not null default '[]'::jsonb, " +
    "add column if not exists accepted_debit_brands jsonb not null default '[]'::jsonb;";

  const buildSelect = (
    withDescription: boolean,
    withOpeningHours: boolean
  ) =>
    [
      BASE_SELECT,
      withDescription ? "description" : null,
      withOpeningHours ? "opening_hours" : null,
    ]
      .filter(Boolean)
      .join(", ");

  const runUpdate = (
    fields: Record<string, unknown>,
    withDescription: boolean,
    withOpeningHours: boolean
  ) =>
    adminClient
      .from("establishments")
      .update(fields)
      .eq("id", establishmentId)
      .select(buildSelect(withDescription, withOpeningHours))
      .single();

  const hasDescription = "description" in updateFields;
  const hasOpeningHours = "opening_hours" in updateFields;
  const hasDelivery = DELIVERY_FIELDS.some((field) => field in updateFields);
  const hasEstimate = ESTIMATE_FIELDS.some((field) => field in updateFields);
  const hasWhatsAppCheckout = WHATSAPP_CHECKOUT_FIELDS.some(
    (field) => field in updateFields
  );
  const hasDirectCheckout = DIRECT_CHECKOUT_FIELDS.some(
    (field) => field in updateFields
  );
  // Pedido mínimo (migração 20261111000003) — mesma tolerância das demais
  // colunas novas: base legada sem ela salva o restante e avisa via `warning`.
  const hasMinOrderValue = "min_order_value" in updateFields;
  // Vale-Refeição/Alimentação na entrega (migração 20261111000004) — mesma
  // tolerância: base legada sem a coluna salva o restante e avisa via `warning`.
  const hasAcceptedMealVouchers = "accepted_meal_vouchers" in updateFields;
  // Cartão de Crédito/Débito na entrega (migração 20261116000001) — mesma
  // tolerância: base legada sem as colunas salva o restante e avisa via
  // `warning` (a loja continua vendendo no cartão sem exigir bandeira).
  const hasAcceptedCardBrands =
    "accepted_credit_brands" in updateFields ||
    "accepted_debit_brands" in updateFields;
  // Pix Direto (migração 20261130000001) — mesma tolerância: base legada sem as
  // colunas salva o restante do formulário e avisa via `warning`.
  const hasPixDirect = PIX_DIRECT_FIELDS.some((field) => field in updateFields);
  // Taxa de retorno no pagamento na entrega (migração 20261226000001) — mesma
  // tolerância: base legada sem as colunas salva o restante e avisa.
  const hasReturnFee = RETURN_FEE_FIELDS.some((field) => field in updateFields);
  // Número da loja (coluna `whatsapp`, migração 20261110000006) — base legada
  // sem a coluna não pode derrubar o restante do formulário.
  const hasWhatsAppNumber = "whatsapp" in updateFields;
  // Ramo de atuação (migração 20261230000001) — mesma tolerância: base legada
  // salva o restante e avisa via `warning`.
  const hasBusinessSegment = "business_segment" in updateFields;

  // Campos efetivamente enviados no UPDATE. Bases legadas podem não ter a
  // coluna `description`; nesse caso seguimos com o restante dos campos e os
  // fallbacks abaixo precisam partir desse subconjunto (e não do body original).
  let currentFields: Record<string, unknown> = updateFields;

  let { data: updated, error: updateError } = await runUpdate(
    currentFields,
    hasDescription,
    hasOpeningHours
  );

  let warning: string | null = null;
  if (
    updateError &&
    hasDescription &&
    isMissingDescriptionColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    delete rest.description;
    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        false,
        hasOpeningHours
      ));
      warning =
        'A coluna "description" ainda não existe na tabela establishments. ' +
        `Execute no SQL Editor do Supabase: ${DESCRIPTION_SQL}`;
    } else {
      return NextResponse.json(
        {
          error:
            'A coluna "description" ainda não existe no banco. ' +
            `Execute no SQL Editor do Supabase: ${DESCRIPTION_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasOpeningHours &&
    isMissingOpeningHoursColumn(updateError)
  ) {
    return NextResponse.json(
      {
        error:
          'A coluna "opening_hours" ainda não existe no banco. ' +
          `Execute no SQL Editor do Supabase: ${OPENING_HOURS_SQL}`,
      },
      { status: 400 }
    );
  }

  if (
    updateError &&
    hasMinOrderValue &&
    isMissingMinOrderValueColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    delete rest.min_order_value;

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const minOrderWarning =
        "O pedido mínimo ainda não foi gravado: a coluna da migração " +
        "20261111000003_add_min_order_value_to_establishments.sql não existe. " +
        `Execute no SQL Editor do Supabase: ${MIN_ORDER_VALUE_SQL}`;
      warning = warning ? `${warning} ${minOrderWarning}` : minOrderWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "A coluna de pedido mínimo ainda não existe no banco. Execute a " +
            "migração 20261111000003_add_min_order_value_to_establishments.sql no SQL Editor do Supabase. " +
            `SQL: ${MIN_ORDER_VALUE_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasAcceptedMealVouchers &&
    isMissingAcceptedMealVouchersColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    delete rest.accepted_meal_vouchers;

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const mealVoucherWarning =
        "As bandeiras de vale-refeição/alimentação ainda não foram gravadas: a coluna da migração " +
        "20261111000004_add_meal_vouchers.sql não existe. " +
        `Execute no SQL Editor do Supabase: ${ACCEPTED_MEAL_VOUCHERS_SQL}`;
      warning = warning
        ? `${warning} ${mealVoucherWarning}`
        : mealVoucherWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "A coluna de vale-refeição/alimentação ainda não existe no banco. Execute a " +
            "migração 20261111000004_add_meal_vouchers.sql no SQL Editor do Supabase. " +
            `SQL: ${ACCEPTED_MEAL_VOUCHERS_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasAcceptedCardBrands &&
    isMissingAcceptedCardBrandsColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    delete rest.accepted_credit_brands;
    delete rest.accepted_debit_brands;

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const cardBrandWarning =
        "As bandeiras de cartão (crédito/débito) ainda não foram gravadas: as colunas da migração " +
        "20261116000001_add_card_brands.sql não existem. " +
        `Execute no SQL Editor do Supabase: ${ACCEPTED_CARD_BRANDS_SQL}`;
      warning = warning
        ? `${warning} ${cardBrandWarning}`
        : cardBrandWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "As colunas de bandeiras de cartão ainda não existem no banco. Execute a " +
            "migração 20261116000001_add_card_brands.sql no SQL Editor do Supabase. " +
            `SQL: ${ACCEPTED_CARD_BRANDS_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (updateError && hasPixDirect && isMissingPixDirectColumn(updateError)) {
    const rest: Record<string, unknown> = { ...currentFields };
    for (const field of PIX_DIRECT_FIELDS) delete rest[field];

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const pixDirectWarning =
        "O Pix Direto ainda não foi gravado: as colunas da migração " +
        "20261130000001_add_pix_direct_to_establishments.sql não existem. " +
        `Execute no SQL Editor do Supabase: ${PIX_DIRECT_SQL}`;
      warning = warning ? `${warning} ${pixDirectWarning}` : pixDirectWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "As colunas do Pix Direto ainda não existem no banco. Execute a " +
            "migração 20261130000001_add_pix_direct_to_establishments.sql no SQL Editor do Supabase. " +
            `SQL: ${PIX_DIRECT_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasReturnFee &&
    isMissingReturnFeeColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    for (const field of RETURN_FEE_FIELDS) delete rest[field];

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const returnFeeWarning =
        "A taxa de retorno no pagamento na entrega ainda não foi gravada: as colunas da " +
        "migração 20261226000001_add_return_fee_to_payment_on_delivery.sql não existem. " +
        `Execute no SQL Editor do Supabase: ${RETURN_FEE_SQL}`;
      warning = warning ? `${warning} ${returnFeeWarning}` : returnFeeWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "As colunas da taxa de retorno ainda não existem no banco. Execute a " +
            "migração 20261226000001_add_return_fee_to_payment_on_delivery.sql no SQL Editor do Supabase. " +
            `SQL: ${RETURN_FEE_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasBusinessSegment &&
    isMissingBusinessSegmentColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    delete rest.business_segment;

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const segmentWarning =
        "O ramo de atuação ainda não foi gravado: a coluna `business_segment` não existe. " +
        "Execute a migração 20261230000001_add_business_segment_and_product_codes.sql " +
        `no SQL Editor do Supabase: ${BUSINESS_SEGMENT_SQL}`;
      warning = warning ? `${warning} ${segmentWarning}` : segmentWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "A coluna do ramo de atuação ainda não existe no banco. Execute a " +
            "migração 20261230000001_add_business_segment_and_product_codes.sql no SQL Editor do Supabase. " +
            `SQL: ${BUSINESS_SEGMENT_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasDelivery &&
    isMissingDeliveryColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    for (const field of DELIVERY_FIELDS) delete rest[field];

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const deliveryWarning =
        "As configurações de entrega ainda não foram gravadas: as colunas da " +
        "migração 20261110000014_add_delivery_distance_settings.sql não existem. " +
        `Execute no SQL Editor do Supabase: ${DELIVERY_SQL}`;
      warning = warning ? `${warning} ${deliveryWarning}` : deliveryWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "As colunas de entrega ainda não existem no banco. Execute a " +
            "migração 20261110000014_add_delivery_distance_settings.sql no SQL Editor do Supabase. " +
            `SQL: ${DELIVERY_SQL}`,
        },
        { status: 400 }
      );
    }
  }
  if (
    updateError &&
    hasEstimate &&
    isMissingEstimateColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    for (const field of ESTIMATE_FIELDS) delete rest[field];

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const estimateWarning =
        "A previsão de entrega ainda não foi gravada: as colunas da " +
        "migração 20261110000015_add_estimated_delivery_time.sql não existem. " +
        `Execute no SQL Editor do Supabase: ${ESTIMATE_SQL}`;
      warning = warning ? `${warning} ${estimateWarning}` : estimateWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "As colunas de previsão de entrega ainda não existem no banco. " +
            "Execute a migração 20261110000015_add_estimated_delivery_time.sql no SQL Editor do Supabase. " +
            `SQL: ${ESTIMATE_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasWhatsAppNumber &&
    isMissingWhatsAppNumberColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    delete rest.whatsapp;

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const numberWarning =
        "O telefone/WhatsApp da loja ainda não foi gravado: a coluna `whatsapp` não existe. " +
        "Execute a migração 20261110000006_public_menu_and_orders.sql no SQL Editor do Supabase.";
      warning = warning ? `${warning} ${numberWarning}` : numberWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "A coluna `whatsapp` ainda não existe no banco. Execute a migração " +
            "20261110000006_public_menu_and_orders.sql no SQL Editor do Supabase.",
        },
        { status: 400 }
      );
    }
  }

  if (
    updateError &&
    hasWhatsAppCheckout &&
    isMissingWhatsAppCheckoutColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    for (const field of WHATSAPP_CHECKOUT_FIELDS) delete rest[field];

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const whatsappWarning =
        "A opção de envio do pedido pelo WhatsApp ainda não foi gravada: a coluna da " +
        "migração 20261110000016_add_whatsapp_checkout_setting.sql não existe. " +
        `Execute no SQL Editor do Supabase: ${WHATSAPP_CHECKOUT_SQL}`;
      warning = warning ? `${warning} ${whatsappWarning}` : whatsappWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "A coluna de envio do pedido pelo WhatsApp ainda não existe no banco. " +
            "Execute a migração 20261110000016_add_whatsapp_checkout_setting.sql no SQL Editor do Supabase. " +
            `SQL: ${WHATSAPP_CHECKOUT_SQL}`,
        },
        { status: 400 }
      );
    }
  }



  if (
    updateError &&
    hasDirectCheckout &&
    isMissingDirectCheckoutColumn(updateError)
  ) {
    const rest: Record<string, unknown> = { ...currentFields };
    for (const field of DIRECT_CHECKOUT_FIELDS) delete rest[field];

    if (Object.keys(rest).length > 0) {
      currentFields = rest;
      ({ data: updated, error: updateError } = await runUpdate(
        rest,
        "description" in rest,
        "opening_hours" in rest
      ));
      const directWarning =
        "O modo catálogo (pedido direto no WhatsApp) ainda não foi gravado: a coluna da " +
        "migração 20261110000017_add_direct_whatsapp_checkout.sql não existe. " +
        `Execute no SQL Editor do Supabase: ${DIRECT_CHECKOUT_SQL}`;
      warning = warning ? `${warning} ${directWarning}` : directWarning;
    } else {
      return NextResponse.json(
        {
          error:
            "A coluna do modo catálogo ainda não existe no banco. " +
            "Execute a migração 20261110000017_add_direct_whatsapp_checkout.sql no SQL Editor do Supabase. " +
            `SQL: ${DIRECT_CHECKOUT_SQL}`,
        },
        { status: 400 }
      );
    }
  }

  if (updateError || !updated) {
    const notFound = updateError?.code === "PGRST116";
    return NextResponse.json(
      {
        error: notFound
          ? "Estabelecimento não encontrado."
          : updateError?.message ?? "Falha ao atualizar as configurações visuais.",
      },
      { status: notFound ? 404 : 400 }
    );
  }

  // 3) Se o UPDATE deu certo, remove as imagens antigas do Storage (se tiverem mudado)
  if (existingEstablishment) {
    const oldLogo = existingEstablishment.logo_url;
    const newLogo = updateFields.logo_url;
    if (newLogo && oldLogo && oldLogo !== newLogo) {
      await deleteProductImageFromStorage(oldLogo);
    }

    const oldBanner = existingEstablishment.banner_url;
    const newBanner = updateFields.banner_url;
    if (newBanner && oldBanner && oldBanner !== newBanner) {
      await deleteProductImageFromStorage(oldBanner);
    }
  }

  // As colunas de entrega não entram no `.select()` para não quebrar bases
  // legadas; devolvemos os valores recém-validados junto do registro.
  const deliveryUpdates: Record<string, unknown> = {};
  for (const field of [
    ...DELIVERY_FIELDS,
    ...ESTIMATE_FIELDS,
    ...WHATSAPP_CHECKOUT_FIELDS,
    ...DIRECT_CHECKOUT_FIELDS,
    // Telefone/WhatsApp da loja: fora do `select` base para não quebrar bases
    // legadas, então devolvemos o valor recém-validado junto do registro.
    "whatsapp",
    // Pedido mínimo: mesma razão (migração 20261111000003 pode estar pendente
    // e o campo não entra no `select` base).
    "min_order_value",
    // Bandeiras de vale-refeição/alimentação na entrega (migração
    // 20261111000004) — mesmo tratamento.
    "accepted_meal_vouchers",
    // Bandeiras de cartão de crédito/débito aceitas na maquininha (migração
    // 20261116000001) — mesmo tratamento.
    "accepted_credit_brands",
    "accepted_debit_brands",
    // Pix Direto (migração 20261130000001) — mesmo tratamento.
    ...PIX_DIRECT_FIELDS,
    // Taxa de retorno no pagamento na entrega (migração 20261226000001) —
    // mesmo tratamento (fora do `select` base para tolerar bases legadas).
    ...RETURN_FEE_FIELDS,
    // Ramo de atuação (migração 20261230000001) — mesmo tratamento.
    "business_segment",
  ]) {
    if (field in currentFields) {
      deliveryUpdates[field] = currentFields[field];
    }
  }
  // O select é montado dinamicamente (string), então o Supabase não infere o
  // formato da linha; tratamos como objeto genérico para mesclar a entrega.
  const updatedRecord = (updated ?? {}) as unknown as Record<string, unknown>;

  return NextResponse.json(
    {
      establishment: { ...updatedRecord, ...deliveryUpdates },
      ...(warning ? { warning } : {}),
    },
    { status: 200 }
  );
}