import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";

/**
 * Autenticação e gestão do token do **agente de impressão** (server-only).
 *
 * O agente Windows/instalável chama `/api/print/agent/poll` e
 * `/api/print/agent/ack` com `Authorization: Bearer <token>` (ou o header
 * `x-print-agent-token`). O token fica em `public.print_agent_tokens`, com RLS
 * ligada e sem policies, então o navegador/anon nunca o lê. A validação e a
 * movimentação de `print_jobs` acontecem somente no servidor com a service role.
 *
 * Migração: `supabase/migrations/20261214000002_create_print_agent_tokens.sql`.
 */

type PrintAdminClient = ReturnType<typeof createAdminClient>;

export const PRINT_AGENT_TOKENS_TABLE = "print_agent_tokens";
export const PRINT_AGENT_TOKEN_PREFIX = "ipra_";
export const PRINT_AGENT_TOKEN_HEADER = "x-print-agent-token";
export const PRINT_AGENT_TOKENS_MIGRATION_FILE =
  "20261214000002_create_print_agent_tokens.sql";
export const PRINT_AGENT_TOKENS_MIGRATION_MESSAGE = `O token do agente de impressão ainda não pode ser gerenciado no banco. Execute a migração ${PRINT_AGENT_TOKENS_MIGRATION_FILE} no SQL Editor do Supabase.`;

/** Token exibido no painel/entregue ao instalador (sem dados de criação). */
export interface PrintAgentTokenState {
  token: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** Resultado de leitura do token (inclui estado de migração/erro). */
export interface PrintAgentTokenLoad extends PrintAgentTokenState {
  migrationPending: boolean;
  warning: string | null;
}

export type PrintAgentTokenMutation =
  | { ok: true; state: PrintAgentTokenState }
  | { ok: false; error: string; migrationPending: boolean };

export type PrintAgentAuthResult =
  | { ok: true; establishmentId: string; source: "env" | "database" }
  | { ok: false; response: NextResponse };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Gera um token novo (48 hex + prefixo) para o agente de uma loja. */
export function createPrintAgentToken(): string {
  return `${PRINT_AGENT_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
}

function isMissingSchemaMessage(message: string): boolean {
  return /does not exist|could not find|schema cache/i.test(message);
}

export function isMissingPrintAgentSchemaError(
  error: { message?: string | null } | null | undefined
): boolean {
  const message = error?.message ?? "";
  return (
    /print_agent_tokens/i.test(message) && isMissingSchemaMessage(message)
  );
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function emptyTokenState(
  migrationPending = false,
  warning: string | null = null
): PrintAgentTokenLoad {
  return {
    token: null,
    createdAt: null,
    updatedAt: null,
    migrationPending,
    warning,
  };
}

function toTokenState(data: unknown): PrintAgentTokenState {
  const row =
    data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : null;
  return {
    token: readText(row?.token),
    createdAt: readText(row?.created_at),
    updatedAt: readText(row?.updated_at),
  };
}

/** Lê o token atual da loja sem quebrar quando a migração ainda não rodou. */
export async function loadPrintAgentToken(
  admin: PrintAdminClient,
  establishmentId: string
): Promise<PrintAgentTokenLoad> {
  const { data, error } = await admin
    .from(PRINT_AGENT_TOKENS_TABLE)
    .select("token, created_at, updated_at")
    .eq("establishment_id", establishmentId)
    .maybeSingle();

  if (error) {
    if (isMissingPrintAgentSchemaError(error)) {
      return emptyTokenState(true, PRINT_AGENT_TOKENS_MIGRATION_MESSAGE);
    }
    return emptyTokenState(
      false,
      error.message ?? "Falha ao carregar o token do agente de impressão."
    );
  }

  const state = toTokenState(data);
  return {
    ...state,
    migrationPending: false,
    warning: null,
  };
}

/** Gera um novo token e invalida o anterior (upsert por estabelecimento). */
export async function savePrintAgentToken(
  admin: PrintAdminClient,
  establishmentId: string
): Promise<PrintAgentTokenMutation> {
  const token = createPrintAgentToken();
  const now = new Date().toISOString();

  const { data, error } = await admin
    .from(PRINT_AGENT_TOKENS_TABLE)
    .upsert(
      { establishment_id: establishmentId, token, updated_at: now },
      { onConflict: "establishment_id" }
    )
    .select("token, created_at, updated_at")
    .single();

  if (error) {
    const missing = isMissingPrintAgentSchemaError(error);
    return {
      ok: false,
      migrationPending: missing,
      error: missing
        ? PRINT_AGENT_TOKENS_MIGRATION_MESSAGE
        : (error.message ?? "Falha ao gerar o token do agente de impressão."),
    };
  }

  const state = toTokenState(data);
  return {
    ok: true,
    state: {
      token: state.token ?? token,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt ?? now,
    },
  };
}

/** Revoga o token da loja (o agente passa a receber 401 até gerar outro). */
export async function revokePrintAgentToken(
  admin: PrintAdminClient,
  establishmentId: string
): Promise<PrintAgentTokenMutation> {
  const { error } = await admin
    .from(PRINT_AGENT_TOKENS_TABLE)
    .delete()
    .eq("establishment_id", establishmentId);

  if (error) {
    const missing = isMissingPrintAgentSchemaError(error);
    return {
      ok: false,
      migrationPending: missing,
      error: missing
        ? PRINT_AGENT_TOKENS_MIGRATION_MESSAGE
        : (error.message ?? "Falha ao revogar o token do agente de impressão."),
    };
  }

  return {
    ok: true,
    state: { token: null, createdAt: null, updatedAt: null },
  };
}

/** Comparação em tempo constante (hash de tamanho fixo para timingSafeEqual). */
function safeTokenEquals(candidate: string, expected: string): boolean {
  const candidateHash = createHash("sha256").update(candidate, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

function readRequestToken(request: Request): string | null {
  const authorization = request.headers.get("authorization")?.trim() ?? "";
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (match?.[1]) return match[1].trim();
  }
  const dedicated = request.headers.get(PRINT_AGENT_TOKEN_HEADER)?.trim() ?? "";
  return dedicated || null;
}

function unauthorized(message: string): PrintAgentAuthResult {
  return {
    ok: false,
    response: NextResponse.json(
      { error: message },
      {
        status: 401,
        headers: {
          "Cache-Control": "no-store",
          "WWW-Authenticate": "Bearer",
        },
      }
    ),
  };
}

/**
 * Autentica o agente pelo header Bearer.
 *
 * Ordem:
 *  1. fallback de ambiente (`PRINT_AGENT_TOKEN` + `PRINT_AGENT_ESTABLISHMENT_ID`)
 *     para testes locais/legado, usando comparação em tempo constante;
 *  2. token persistido em `print_agent_tokens` (gerado/revogado pelo painel).
 *
 * A rota chamadora só usa o `establishmentId` retornado; o token nunca é
 * devolvido em respostas de erro.
 */
export async function authenticatePrintAgent(
  request: Request
): Promise<PrintAgentAuthResult> {
  const token = readRequestToken(request);
  if (!token) {
    return unauthorized(
      "Token do agente ausente. Envie Authorization: Bearer <token>."
    );
  }
  if (token.length > 512) {
    return unauthorized("Token do agente inválido.");
  }

  const envToken = process.env.PRINT_AGENT_TOKEN?.trim() ?? "";
  if (envToken && safeTokenEquals(token, envToken)) {
    const envEstablishmentId =
      (process.env.PRINT_AGENT_ESTABLISHMENT_ID ??
        process.env.ESTABLISHMENT_ID ??
        "").trim();
    if (!UUID_PATTERN.test(envEstablishmentId)) {
      console.error(
        "[print-agent] PRINT_AGENT_TOKEN configurado sem PRINT_AGENT_ESTABLISHMENT_ID válido."
      );
      return {
        ok: false,
        response: NextResponse.json(
          {
            error:
              "Fallback de ambiente do agente mal configurado: defina PRINT_AGENT_ESTABLISHMENT_ID com o UUID da loja.",
          },
          { status: 500, headers: { "Cache-Control": "no-store" } }
        ),
      };
    }
    return {
      ok: true,
      establishmentId: envEstablishmentId,
      source: "env",
    };
  }

  const admin = createAdminClient();
  const { data, error } = await admin
    .from(PRINT_AGENT_TOKENS_TABLE)
    .select("establishment_id")
    .eq("token", token)
    .maybeSingle();

  if (error) {
    if (isMissingPrintAgentSchemaError(error)) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: PRINT_AGENT_TOKENS_MIGRATION_MESSAGE,
            migration_required: true,
          },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        ),
      };
    }
    console.error("[print-agent] Falha ao autenticar token:", error.message);
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Falha ao validar o token do agente." },
        { status: 500, headers: { "Cache-Control": "no-store" } }
      ),
    };
  }

  const row =
    data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : null;
  const establishmentId = readText(row?.establishment_id);
  if (!establishmentId || !UUID_PATTERN.test(establishmentId)) {
    return unauthorized("Token do agente inválido ou revogado.");
  }

  return {
    ok: true,
    establishmentId,
    source: "database",
  };
}
