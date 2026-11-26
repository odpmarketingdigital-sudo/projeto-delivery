import { NextResponse } from "next/server";
import {
  extractMenuFromText,
  MenuImportError,
  MENU_IMPORT_MAX_CHARS,
} from "@/lib/ai/menuImport";
import {
  canManageEstablishment,
  resolveMenuEstablishment,
  requireMenuAccess,
} from "@/lib/supabase/menuGuard";

/**
 * A chamada ao DeepSeek pode levar dezenas de segundos em cardápios grandes;
 * este limite evita que a função seja interrompida antes da resposta
 * (Vercel/Next). O timeout interno do cliente é menor (50s).
 */
export const maxDuration = 60;

/**
 * POST /api/ai/import-menu
 *
 * Recebe o TEXTO do cardápio em JSON (`{ text, establishment_id? }`), valida a
 * sessão/permissão, envia ao DeepSeek (`deepseek-chat`, JSON mode) e devolve as
 * categorias/produtos extraídos para revisão no painel — nada é gravado aqui.
 *
 * Um `admin` pode enviar apenas o próprio cardápio; `super_admin` precisa
 * informar `establishment_id` (mesmo padrão de `/api/products`).
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      {
        error:
          "Envie o cardápio em JSON com o texto no campo `text` (Content-Type: application/json).",
      },
      { status: 400 },
    );
  }

  if (!body || typeof body !== "object") {
    return NextResponse.json(
      { error: "Corpo da requisição inválido." },
      { status: 400 },
    );
  }

  const payload = body as { text?: unknown; establishment_id?: unknown };
  const text = typeof payload.text === "string" ? payload.text : "";
  if (!text.trim()) {
    return NextResponse.json(
      { error: "Cole o texto do cardápio para a IA analisar." },
      { status: 400 },
    );
  }
  if (text.length > MENU_IMPORT_MAX_CHARS) {
    return NextResponse.json(
      {
        error: `O texto é muito grande. Envie no máximo ${MENU_IMPORT_MAX_CHARS.toLocaleString("pt-BR")} caracteres.`,
      },
      { status: 413 },
    );
  }

  const requestedId =
    typeof payload.establishment_id === "string"
      ? payload.establishment_id.trim()
      : null;

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    requestedId,
  );
  if ("response" in resolved) return resolved.response;

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id,
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso ao cardápio deste estabelecimento." },
      { status: 403 },
    );
  }

  try {
    const menu = await extractMenuFromText(text);
    return NextResponse.json(
      { menu, establishment_id: resolved.id },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof MenuImportError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }

    console.error("[ai/import-menu] erro inesperado:", error);
    return NextResponse.json(
      { error: "Erro inesperado ao analisar o cardápio. Tente novamente." },
      { status: 500 },
    );
  }
}
