import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  deleteWaiterPinHash,
  readWaiterPinHash,
  saveWaiterPinHash,
} from "@/lib/supabase/waiterPin";
import {
  normalizeWaiterPinInput,
  waiterPinValidationError,
} from "@/lib/waiterMode";

/**
 * PIN do MODO GARÇOM do estabelecimento (tabela `establishment_waiter_pins`,
 * migração 20261203000001).
 *
 * GET    /api/establishment/waiter-pin?establishment_id=… → `{ configured }`
 * PUT    /api/establishment/waiter-pin                    → cadastra/troca o PIN
 * DELETE /api/establishment/waiter-pin?establishment_id=… → remove o PIN
 *
 * Autorização: sessão válida + dono da loja (ou `super_admin`), igual ao
 * cardápio. O hash é gerado/validado em `lib/supabase/waiterPin.ts`; o PIN em
 * texto puro nunca é gravado nem devolvido por esta rota.
 *
 * O cadastro fica em `/painel/configuracoes` e é o que libera
 * `POST /api/waiter/session { action: "enter" }`.
 */

/** Corpo aceito no PUT. */
interface WaiterPinBody {
  /** Loja alvo (obrigatório apenas para `super_admin`). */
  establishment_id?: string;
  /** PIN novo (4 a 6 dígitos). */
  pin?: string;
}

/**
 * Resolve a loja alvo da requisição e confirma que o usuário pode gerenciá-la.
 * Devolve `{ establishmentId }` ou `{ response }` com o erro HTTP pronto.
 */
async function resolveTarget(
  requestedId: string | null
): Promise<{ establishmentId: string } | { response: NextResponse }> {
  const guard = await requireMenuAccess();
  if (!guard.ok) return { response: guard.response };

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    requestedId
  );
  if ("response" in resolved) return { response: resolved.response };

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id
  );
  if (!allowed) {
    return {
      response: NextResponse.json(
        { error: "Você não tem acesso a este estabelecimento." },
        { status: 403 }
      ),
    };
  }

  return { establishmentId: resolved.id };
}

/** GET — informa se a loja já tem PIN cadastrado (nunca devolve o PIN). */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const target = await resolveTarget(params.get("establishment_id"));
  if ("response" in target) return target.response;

  const stored = await readWaiterPinHash(target.establishmentId);
  if (!stored.ok) {
    return NextResponse.json({ error: stored.error }, { status: 400 });
  }

  return NextResponse.json(
    { configured: Boolean(stored.hash) },
    { status: 200 }
  );
}

/** PUT — cadastra ou troca o PIN do modo garçom. */
export async function PUT(request: Request) {
  let body: WaiterPinBody;
  try {
    body = (await request.json()) as WaiterPinBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const target = await resolveTarget(
    typeof body.establishment_id === "string" ? body.establishment_id : null
  );
  if ("response" in target) return target.response;

  const pin = normalizeWaiterPinInput(body.pin);
  const pinError = waiterPinValidationError(pin);
  if (pinError) {
    return NextResponse.json({ error: pinError }, { status: 400 });
  }

  const saved = await saveWaiterPinHash(target.establishmentId, pin);
  if (!saved.ok) {
    return NextResponse.json({ error: saved.error }, { status: 400 });
  }

  return NextResponse.json({ configured: true }, { status: 200 });
}

/** DELETE — remove o PIN (o modo garçom deixa de poder ser ativado). */
export async function DELETE(request: Request) {
  const params = new URL(request.url).searchParams;
  const target = await resolveTarget(params.get("establishment_id"));
  if ("response" in target) return target.response;

  const removed = await deleteWaiterPinHash(target.establishmentId);
  if (!removed.ok) {
    return NextResponse.json({ error: removed.error }, { status: 400 });
  }

  return NextResponse.json({ configured: false }, { status: 200 });
}
