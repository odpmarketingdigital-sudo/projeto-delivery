/**
 * Identidade PÚBLICA da mesa no cardápio (QR Code impresso na mesa).
 *
 * Cada mesa do salão pode ser aberta pelo cliente final com o QR Code da
 * própria mesa: `https://loja.exemplo/<slug>?mesa=<codigo>`. O código é curto e
 * fica impresso/adesivado na mesa (`restaurant_tables.public_code`, migração
 * 20261203000001). Em bases sem a migração o código cai para o `id` da mesa
 * (UUID), então o recurso continua funcionando — só o link fica mais longo.
 *
 * Este módulo é isomórfico (cliente + servidor): só monta strings e lê o
 * `sessionStorage` quando existe `window`. Nada de segredo aqui — nome, código
 * e status da mesa são dados públicos da loja.
 */

import type { RestaurantTableStatus } from "@/lib/types";

/** Parâmetro da URL do cardápio que carrega o código da mesa (`?mesa=CODIGO`). */
export const TABLE_QUERY_PARAM = "mesa";

/** Alias aceito para links já impressos/antigos (`?table=CODIGO`). */
const TABLE_QUERY_PARAM_ALIAS = "table";

/**
 * Chave do `sessionStorage` que memoriza a mesa entre a vitrine e o checkout.
 *
 * `sessionStorage` (e não `localStorage`) de propósito: a mesa vale para a
 * visita atual — fechar a aba/celular encerra o vínculo, como acontece na
 * mesa física. Serve só para o checkout aberto pela sacola não perder a mesa.
 */
const TABLE_SESSION_STORAGE_KEY = "fuego_table_session";

/** Limite defensivo do código (UUID é o maior valor possível: 36 chars). */
const TABLE_CODE_MAX_LENGTH = 64;

/** UUID canônico (aceito em maiúsculas por causa da normalização). */
const TABLE_UUID_REGEX =
  /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

/** Mesa pronta para uso na vitrine/checkout (dados públicos). */
export interface PublicTable {
  /** `restaurant_tables.id` — usado pela API ao gravar o pedido. */
  id: string;
  /** Código do QR Code (`public_code`); sem a migração, o próprio `id`. */
  code: string;
  /** Nome exibido da mesa (ex.: "Mesa 04"). */
  label: string;
  /** Status da sessão no momento da validação. */
  status: RestaurantTableStatus | null;
}

/** Mesa memorizada no navegador entre a vitrine e o checkout. */
export interface StoredTableSession {
  /** Slug da loja dona da mesa (evita reaproveitar a mesa em outra loja). */
  slug: string;
  id: string;
  code: string;
  label: string;
}


/**
 * Normaliza o código recebido pela URL/corpo da requisição.
 *
 * Mantém apenas `A-Z`, `0-9` e `-` (o hífen preserva o formato do UUID quando a
 * base ainda não tem `public_code`). Devolve `""` para valores inúteis, o que
 * simplifica as validações de borda.
 */
export function normalizeTableCode(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, TABLE_CODE_MAX_LENGTH);
}

/** `true` quando o código é um UUID (mesa de base sem `public_code`). */
export function isTableIdCode(code: string): boolean {
  return TABLE_UUID_REGEX.test(code);
}

/**
 * Lê o código da mesa da query string do cardápio.
 *
 * Aceita `?mesa=` (padrão dos QR Codes gerados pelo painel) e `?table=`
 * (compatibilidade com links antigos).
 */
export function readTableCodeFromSearch(search: string): string {
  const params = new URLSearchParams(search);
  return normalizeTableCode(
    params.get(TABLE_QUERY_PARAM) ?? params.get(TABLE_QUERY_PARAM_ALIAS) ?? ""
  );
}

/** Caminho do cardápio já vinculado à mesa (`/<slug>?mesa=CODIGO`). */
export function buildTableMenuPath(slug: string, code: string): string {
  const normalizedSlug = slug.trim().replace(/^\/+|\/+$/g, "");
  const query = new URLSearchParams({
    [TABLE_QUERY_PARAM]: normalizeTableCode(code),
  });
  return `/${normalizedSlug}?${query.toString()}`;
}

/** URL absoluta do cardápio da mesa (usada no QR Code e no "copiar link"). */
export function buildTableMenuUrl(
  origin: string,
  slug: string,
  code: string
): string {
  const base = origin.trim().replace(/\/+$/g, "");
  return `${base}${buildTableMenuPath(slug, code)}`;
}

/** Caminho do checkout mantendo a mesa (`/<slug>/checkout?mesa=CODIGO`). */
export function buildTableCheckoutPath(slug: string, code: string): string {
  const normalizedSlug = slug.trim().replace(/^\/+|\/+$/g, "");
  const query = new URLSearchParams({
    [TABLE_QUERY_PARAM]: normalizeTableCode(code),
  });
  return `/${normalizedSlug}/checkout?${query.toString()}`;
}

/**
 * Mesa memorizada para a loja informada.
 *
 * Retorna `null` no servidor, sem sessão salva ou quando a mesa é de outra loja
 * (o cliente pode ter escaneado o QR de um estabelecimento e voltado para
 * outro cardápio na mesma aba).
 */
export function readStoredTable(
  slug: string | null | undefined
): StoredTableSession | null {
  if (typeof window === "undefined") return null;
  const normalizedSlug = slug?.trim() ?? "";
  if (!normalizedSlug) return null;

  try {
    const raw = window.sessionStorage.getItem(TABLE_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredTableSession> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.slug !== normalizedSlug) return null;
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.code !== "string" ||
      typeof parsed.label !== "string"
    ) {
      return null;
    }
    return {
      slug: normalizedSlug,
      id: parsed.id,
      code: normalizeTableCode(parsed.code),
      label: parsed.label,
    };
  } catch {
    // JSON inválido ou storage bloqueado (modo privado): segue sem a mesa.
    return null;
  }
}

/** Memoriza a mesa na sessão do navegador (best-effort, ignora falhas). */
export function saveStoredTable(session: StoredTableSession): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      TABLE_SESSION_STORAGE_KEY,
      JSON.stringify(session)
    );
  } catch {
    // Quota/permissão: o checkout continua sem a memória da mesa.
  }
}

/** Esquece a mesa memorizada (QR inválido ou mesa liberada). */
export function clearStoredTable(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(TABLE_SESSION_STORAGE_KEY);
  } catch {
    // Silencioso.
  }
}

/**
 * Código público novo para uma mesa recém-criada.
 *
 * 8 caracteres alfanuméricos (UUID sem hífens) — curto o bastante para o link
 * impresso e longo o bastante para não ser adivinhado. A unicidade é garantida
 * pelo índice `(establishment_id, public_code)` criado na migração; em bases sem
 * a coluna o `POST /api/tables` grava a mesa sem código (fallback para o `id`).
 */
export function generateTablePublicCode(): string {
  const cryptoApi = globalThis.crypto;
  const raw =
    typeof cryptoApi?.randomUUID === "function"
      ? cryptoApi.randomUUID()
      : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const code = normalizeTableCode(raw).replace(/-/g, "").slice(0, 8);
  return code || "MESA";
}
