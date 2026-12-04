import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { readWaiterPinHash, verifyWaiterPin } from "@/lib/supabase/waiterPin";
import {
  normalizeWaiterPinInput,
  waiterPinValidationError,
  WAITER_MODE_COOKIE,
  WAITER_MODE_COOKIE_VALUE,
  WAITER_MODE_MAX_AGE_SECONDS,
} from "@/lib/waiterMode";

/**
 * Entrada/saída do MODO GARÇOM (`POST /api/waiter/session`).
 *
 * Corpo: `{ action: "enter" | "exit", pin: "1234", establishment_id?: "…" }`
 *
 * - `enter` → valida o PIN cadastrado em `/painel/configuracoes` e grava o
 *   cookie httpOnly que restringe o painel ao salão (`lib/waiterMode.ts`);
 * - `exit`  → mesmo PIN, apaga o cookie e devolve o painel completo.
 *
 * O PIN é conferido contra o hash da loja (`establishment_waiter_pins`) e a
 * rota aplica uma trava simples de tentativas (5 erros → 60 s bloqueado) para
 * não permitir varredura de um PIN de 4 dígitos. A trava é por processo: ela
 * protege o uso normal e não substitui rate limit de infraestrutura.
 */

/** Corpo aceito pela rota. */
interface WaiterSessionBody {
  /** `enter` (padrão) | `exit`. */
  action?: string;
  /** PIN do modo garçom (4 a 6 dígitos). */
  pin?: string;
  /** Loja alvo (obrigatório apenas para `super_admin`). */
  establishment_id?: string;
}

/** Erros aceitos antes do bloqueio temporário. */
const MAX_PIN_ATTEMPTS = 5;

/** Janela de bloqueio depois de estourar as tentativas (1 minuto). */
const ATTEMPT_BLOCK_MS = 60 * 1000;

/** Tentativas por loja (memória do processo). */
const attempts = new Map<string, { failures: number; blockedUntil: number }>();

/** `true` quando a loja está temporariamente bloqueada por excesso de erros. */
function isAttemptBlocked(key: string): boolean {
  const state = attempts.get(key);
  return Boolean(state && state.blockedUntil > Date.now());
}

/** Contabiliza um PIN errado e, se necessário, arma o bloqueio. */
function registerAttemptFailure(key: string): void {
  const previous = attempts.get(key);
  const failures = (previous?.failures ?? 0) + 1;
  attempts.set(key, {
    failures,
    blockedUntil:
      failures >= MAX_PIN_ATTEMPTS ? Date.now() + ATTEMPT_BLOCK_MS : 0,
  });
}

/** Zera o contador depois de um PIN correto. */
function resetAttempts(key: string): void {
  attempts.delete(key);
}

/** Opções do cookie do modo garçom (httpOnly: nem o JS do painel o edita). */
function waiterCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
  };
}

export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  // O modo garçom é uma restrição de operação de LOJA: o super admin não tem
  // salão para operar e continuaria com as telas de gestão do SaaS.
  if (guard.isSuperAdmin) {
    return NextResponse.json(
      { error: "O modo garçom é exclusivo das lojas." },
      { status: 403 }
    );
  }

  let body: WaiterSessionBody;
  try {
    body = (await request.json()) as WaiterSessionBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const action =
    typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  if (action !== "enter" && action !== "exit") {
    return NextResponse.json(
      { error: 'Ação inválida: use "enter" ou "exit".' },
      { status: 400 }
    );
  }

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    typeof body.establishment_id === "string" ? body.establishment_id : null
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

  const attemptKey = `${resolved.id}:${guard.user.id}`;
  if (isAttemptBlocked(attemptKey)) {
    return NextResponse.json(
      {
        error:
          "Muitas tentativas de PIN incorretas. Aguarde 1 minuto e tente novamente.",
      },
      { status: 429 }
    );
  }

  const stored = await readWaiterPinHash(resolved.id);
  if (!stored.ok) {
    return NextResponse.json({ error: stored.error }, { status: 400 });
  }

  // Sem PIN cadastrado não existe modo garçom — e a saída precisa continuar
  // possível (o dono pode ter removido o PIN enquanto o salão operava).
  if (!stored.hash) {
    if (action === "exit") {
      const response = NextResponse.json(
        { waiter_mode: false, message: "Modo garçom encerrado." },
        { status: 200 }
      );
      response.cookies.delete(WAITER_MODE_COOKIE);
      return response;
    }

    return NextResponse.json(
      {
        error:
          "Nenhum PIN de garçom cadastrado. Peça ao responsável para definir o PIN em Configurações › Modo garçom.",
      },
      { status: 400 }
    );
  }

  const pin = normalizeWaiterPinInput(body.pin);
  const pinError = waiterPinValidationError(pin);
  if (pinError) {
    return NextResponse.json({ error: pinError }, { status: 400 });
  }

  if (!verifyWaiterPin(pin, stored.hash)) {
    registerAttemptFailure(attemptKey);
    return NextResponse.json({ error: "PIN incorreto." }, { status: 401 });
  }

  resetAttempts(attemptKey);

  if (action === "exit") {
    const response = NextResponse.json(
      { waiter_mode: false, message: "Modo garçom encerrado." },
      { status: 200 }
    );
    response.cookies.delete(WAITER_MODE_COOKIE);
    return response;
  }

  const response = NextResponse.json(
    {
      waiter_mode: true,
      message: "Modo garçom ativado: apenas mesas e balcão ficam disponíveis.",
    },
    { status: 200 }
  );
  response.cookies.set(WAITER_MODE_COOKIE, WAITER_MODE_COOKIE_VALUE, {
    ...waiterCookieOptions(),
    maxAge: WAITER_MODE_MAX_AGE_SECONDS,
  });
  return response;
}
