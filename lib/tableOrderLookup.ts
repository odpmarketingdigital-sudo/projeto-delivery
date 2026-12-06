/**
 * Resolução da MESA a partir do código público (QR Code da mesa).
 *
 * Usado em dois pontos do servidor:
 *  - `GET /api/tables/public` — valida o QR antes de o cardápio mostrar
 *    "Você está na Mesa 04" para o cliente;
 *  - `POST /api/orders` — resolve (e revalida) a mesa ao gravar o pedido do
 *    cliente. O navegador NUNCA envia `table_id`; só o código impresso.
 *
 * Regras:
 *  - a mesa precisa pertencer ao estabelecimento do cardápio (o vínculo é
 *    conferido aqui, não no cliente);
 *  - mesa com a conta pedida (`fechando`) não aceita novos pedidos;
 *  - bases sem a migração 20261203000001 (coluna `public_code`) continuam
 *    funcionando: o código do QR cai para o `id` da mesa.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  isTableIdCode,
  normalizeTableCode,
} from "@/lib/tableOrder";
import {
  normalizeRestaurantTableStatus,
  type RestaurantTableStatus,
} from "@/lib/types";

/** Linha de `restaurant_tables` usada na validação pública. */
export interface PublicTableRow {
  id: string;
  establishment_id: string;
  label: string;
  status: RestaurantTableStatus | null;
  /** Início da sessão aberta (null = mesa livre). */
  session_started_at: string | null;
  /** Código do QR Code (ausente em bases sem a migração). */
  public_code?: string | null;
}

/** Resultado da busca: mesa válida ou erro HTTP já formatado. */
export type TableLookupResult =
  | { ok: true; table: PublicTableRow }
  | { ok: false; status: number; error: string };

/** Colunas com o código público (migração 20261203000001). */
const TABLE_FIELDS = "id, establishment_id, label, status, session_started_at, public_code";

/** Colunas mínimas de bases que ainda não rodaram a migração. */
const LEGACY_TABLE_FIELDS = "id, establishment_id, label, status, session_started_at";

/** `true` quando o PostgREST acusa coluna/tabela ausente (migração pendente). */
function isMissingColumnError(message: string): boolean {
  return (
    /does not exist|could not find|schema cache/i.test(message) &&
    /public_code/i.test(message)
  );
}

/** Mensagem padrão de QR inválido (não revela se a mesa existe em outra loja). */
const TABLE_NOT_FOUND_MESSAGE =
  "Mesa não encontrada neste estabelecimento. Confira o QR Code da mesa ou peça ajuda ao atendente.";

/**
 * Busca a mesa pelo código público dentro do estabelecimento informado.
 *
 * O código pode ser o `public_code` (QR gerado pelo painel) ou o `id` (UUID) —
 * este último é o fallback de bases antigas e de mesas criadas antes da
 * migração.
 */
export async function findTableByPublicCode(
  adminClient: SupabaseClient,
  establishmentId: string,
  code: string
): Promise<TableLookupResult> {
  const normalizedCode = normalizeTableCode(code);
  if (!normalizedCode) {
    return {
      ok: false,
      status: 400,
      error: "Informe a mesa (código do QR Code).",
    };
  }

  const byId = isTableIdCode(normalizedCode);

  const load = async (
    fields: string
  ): Promise<{ data: unknown; error: { message?: string } | null }> => {
    const query = adminClient
      .from("restaurant_tables")
      .select(fields)
      .eq("establishment_id", establishmentId);
    return byId
      ? query.eq("id", normalizedCode).maybeSingle()
      : // `ilike` compara sem diferenciar maiúsculas/minúsculas — cobre códigos
        // gravados manualmente em minúsculas (o QR do painel sempre usa A-Z0-9).
        query.ilike("public_code", normalizedCode).maybeSingle();
  };

  let { data, error } = await load(TABLE_FIELDS);

  // Base sem a migração 20261203000001: só o `id` identifica a mesa.
  if (error && isMissingColumnError(error.message ?? "")) {
    if (!byId) {
      return {
        ok: false,
        status: 400,
        error:
          "QR Code em formato antigo. Execute a migração 20261203000001_add_restaurant_tables_public_code.sql no Supabase e gere os QR Codes novamente no painel.",
      };
    }
    ({ data, error } = await load(LEGACY_TABLE_FIELDS));
  }

  if (error) {
    return {
      ok: false,
      status: 400,
      error: error.message ?? "Falha ao consultar a mesa.",
    };
  }

  if (!data) {
    return { ok: false, status: 404, error: TABLE_NOT_FOUND_MESSAGE };
  }

  const row = data as {
    id?: string | null;
    establishment_id?: string | null;
    label?: string | null;
    status?: string | null;
    session_started_at?: string | null;
    public_code?: string | null;
  };

  if (
    !row.id ||
    !row.establishment_id ||
    row.establishment_id !== establishmentId
  ) {
    return { ok: false, status: 404, error: TABLE_NOT_FOUND_MESSAGE };
  }

  const status = normalizeRestaurantTableStatus(row.status);
  if (status === "fechando") {
    return {
      ok: false,
      status: 409,
      error:
        "A conta desta mesa já foi pedida. Para pedir mais alguma coisa, chame o atendente.",
    };
  }

  return {
    ok: true,
    table: {
      id: row.id,
      establishment_id: row.establishment_id,
      label: (row.label ?? "").trim() || "Mesa",
      status,
      session_started_at: row.session_started_at ?? null,
      public_code: row.public_code ?? null,
    },
  };
}
