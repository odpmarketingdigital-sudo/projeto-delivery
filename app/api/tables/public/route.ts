import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { evaluateStoreEligibility } from "@/lib/storeEligibility";
import { TABLE_QUERY_PARAM, normalizeTableCode } from "@/lib/tableOrder";
import { findTableByPublicCode } from "@/lib/tableOrderLookup";

/**
 * GET /api/tables/public?slug=<slug>&code=<codigo>
 * (aceita também `?establishment_id=<uuid>&code=…` e `?mesa=` como alias)
 *
 * Validação PÚBLICA do QR Code da mesa — sem sessão, sem dados do painel.
 *
 * O cliente escaneia o adesivo da mesa e o cardápio confirma:
 *  - a loja existe e está no ar (`evaluateStoreEligibility`, a mesma regra da
 *    vitrine e do `POST /api/orders`);
 *  - a mesa pertence a essa loja;
 *  - a mesa está aceitando pedidos (conta já pedida = `fechando` recusa).
 *
 * Devolve apenas o necessário para a vitrine: id, código, rótulo e status.
 * Nada de consumo, comanda, telefones ou qualquer dado do salão.
 *
 * Erros: 400 (parâmetros), 403 (loja fora do ar), 404 (loja/mesa inexistente),
 * 409 (conta da mesa já pedida).
 */

/** UUID canônico — valida o `establishment_id` opcional. */
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Colunas da loja necessárias para a regra de visibilidade pública. */
const STORE_FIELDS = "id, name, slug, status, subscription_status";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const code = normalizeTableCode(
    params.get("code") ?? params.get(TABLE_QUERY_PARAM) ?? ""
  );
  const slug = (params.get("slug") ?? "").trim();
  const establishmentIdParam = (params.get("establishment_id") ?? "").trim();

  if (!code) {
    return NextResponse.json(
      { error: "Informe o código da mesa (parâmetro code)." },
      { status: 400 }
    );
  }
  if (!slug && !UUID_REGEX.test(establishmentIdParam)) {
    return NextResponse.json(
      { error: "Informe a loja (slug) para consultar a mesa." },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  const { data: store, error: storeError } = slug
    ? await adminClient
        .from("establishments")
        .select(STORE_FIELDS)
        .ilike("slug", slug)
        .maybeSingle()
    : await adminClient
        .from("establishments")
        .select(STORE_FIELDS)
        .eq("id", establishmentIdParam)
        .maybeSingle();

  if (storeError) {
    return NextResponse.json(
      { error: "Falha ao consultar o estabelecimento." },
      { status: 400 }
    );
  }
  if (!store || !(store as { id?: string | null }).id) {
    return NextResponse.json(
      { error: "Estabelecimento não encontrado." },
      { status: 404 }
    );
  }

  const storeRow = store as {
    id: string;
    status?: string | null;
    subscription_status?: string | null;
    trial_ends_at?: string | null;
    subscription_expires_at?: string | null;
    payment_due_date?: string | null;
  };

  if (!evaluateStoreEligibility(storeRow).isEligible) {
    return NextResponse.json(
      { error: "Esta loja não está aceitando pedidos no momento." },
      { status: 403 }
    );
  }

  const found = await findTableByPublicCode(adminClient, storeRow.id, code);
  if (!found.ok) {
    return NextResponse.json({ error: found.error }, { status: found.status });
  }

  return NextResponse.json(
    {
      table: {
        id: found.table.id,
        // Código estável para o link (o mesmo que está no QR Code).
        code: found.table.public_code?.trim() || code,
        label: found.table.label,
        status: found.table.status,
      },
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
