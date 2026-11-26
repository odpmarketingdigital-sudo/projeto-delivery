import { NextResponse } from "next/server";
import {
  extractMenu,
  MenuImportError,
  MENU_IMPORT_MAX_CHARS,
  validateMenuImages,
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
 * Recebe o cardápio em JSON (`{ text?, images?, establishment_id? }`), valida a
 * sessão/permissão, envia ao DeepSeek (JSON mode) e devolve as
 * categorias/produtos extraídos para revisão no painel — nada é gravado aqui.
 *
 * `text` é o cardápio colado; `images` são data URLs JPEG já compactadas no
 * navegador (fotos ou páginas de PDF). Pelo menos um dos dois é obrigatório e o
 * PDF nunca é enviado como arquivo: o navegador o rasteriza localmente.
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
          "Envie o cardápio em JSON com o texto em `text` e/ou as imagens em `images` (Content-Type: application/json).",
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

  const payload = body as {
    text?: unknown;
    images?: unknown;
    establishment_id?: unknown;
  };

  if (payload.text !== undefined && typeof payload.text !== "string") {
    return NextResponse.json(
      { error: "O campo `text` deve ser uma string." },
      { status: 400 },
    );
  }
  const text = typeof payload.text === "string" ? payload.text : "";

  let images: string[];
  try {
    images = validateMenuImages(payload.images);
  } catch (error) {
    if (error instanceof MenuImportError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    throw error;
  }

  if (!text.trim() && images.length === 0) {
    return NextResponse.json(
      {
        error:
          "Envie fotos/PDF do cardápio ou cole o texto para a IA analisar.",
      },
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
    const menu = await extractMenu({ text, images });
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
