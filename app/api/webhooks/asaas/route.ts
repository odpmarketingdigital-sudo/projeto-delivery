/**
 * POST /api/asaas/webhook — webhook das ASSINATURAS do Asaas (API V3).
 *
 * Duas rotas públicas apontam para este handler e respondem exatamente igual
 * (lista em `lib/asaasWebhookPaths.ts`):
 *  - `/api/asaas/webhook`   → `app/api/asaas/webhook/route.ts` (alias, é a URL
 *    cadastrada no painel do Asaas);
 *  - `/api/webhooks/asaas`  → `app/api/webhooks/asaas/route.ts` (caminho
 *    histórico, mantido para não quebrar webhooks já criados).
 *
 * Segurança:
 *  - o Asaas envia o token configurado no painel no header
 *    `asaas-access-token`, comparado em tempo constante com
 *    `ASAAS_WEBHOOK_TOKEN`. Header ausente/divergente → 401;
 *  - com `ASAAS_WEBHOOK_TOKEN` vazio o endpoint falha fechado: nenhum evento é
 *    processado (nenhum acesso ao banco) e a resposta é 200 com erro no log —
 *    devolver 5xx só faria o Asaas pausar a entrega sem corrigir a configuração;
 *  - a rota é **pública**: `middleware.ts` e `lib/supabase/middleware.ts`
 *    excluem os caminhos de webhook (nenhuma sessão/redirecionamento é
 *    aplicado e nenhuma chamada ao Supabase Auth é feita antes do handler).
 *
 * Vínculo com a loja (nesta ordem):
 *  1. `externalReference` — o checkout grava o id da loja na assinatura;
 *  2. `subscription_id`   — id da assinatura no Asaas;
 *  3. `customer_payment_id` — id do cliente no Asaas.
 *
 * Idempotência: o Asaas entrega eventos "at least once" (o mesmo `id` pode ser
 * reenviado e `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` chegam para a mesma
 * cobrança). Por isso o próximo estado é sempre CALCULADO a partir do evento e
 * do estado atual — nunca incrementado — e `trial_ends_at`/
 * `subscription_expires_at` só avançam quando a nova data é maior que a vigência
 * atual. Reenvios não estendem o acesso.
 *
 * Resposta: 200 `{ received: true }` em todos os casos autenticados (inclusive
 * evento desconhecido, informativo ou loja não encontrada), como o Asaas
 * espera. O Asaas **pausa o webhook** ("Interrompido") depois de entregas
 * consecutivas sem 2xx em modo sequencial, por isso o endpoint nunca deixa uma
 * exceção escapar: falhas de banco/ambiente viram log + 200 e são reconciliadas
 * pelo `GET /api/billing/status` (consultado pela tela de assinatura).
 *
 * Docs: https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook
 */

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { toDateOnly } from "@/lib/storeEligibility";
import {
  revalidatePublicStore,
  restoreStoreAfterPayment,
} from "@/lib/storeAvailability";
import { createAdminClient } from "@/lib/supabase/server";
import {
  addMonthsToDateOnly,
  getBillingCycle,
  todayDateOnly,
  type SubscriptionStatus,
} from "@/lib/subscriptions";

/**
 * Colunas de assinatura (migração 20261110000012) + ciclo/renovação
 * (20261110000019) + cobrança (20261110000023). Bases sem as migrações mais
 * recentes recuam para `BASE_ESTABLISHMENT_COLUMNS`.
 */
const ESTABLISHMENT_COLUMNS =
  "id, subscription_status, trial_ends_at, subscription_id, customer_payment_id, subscription_cycle, subscription_expires_at, payment_due_date, payment_invoice_url, last_payment_at";

/** Colunas mínimas (bases anteriores à migração 20261110000023). */
const BASE_ESTABLISHMENT_COLUMNS =
  "id, subscription_status, trial_ends_at, subscription_id, customer_payment_id";

/** Linha lida de `establishments`. */
interface EstablishmentRow {
  id: string;
  subscription_status: SubscriptionStatus | null;
  trial_ends_at: string | null;
  subscription_id: string | null;
  customer_payment_id: string | null;
  /** Ciclo contratado (migração 20261110000019): `monthly`|`semiannual`|`annual`. */
  subscription_cycle?: string | null;
  /** Fim do período pago (`YYYY-MM-DD`, migração 20261110000019). */
  subscription_expires_at?: string | null;
  /** Vencimento da cobrança em aberto (migração 20261110000023). */
  payment_due_date?: string | null;
  /** Link da fatura no Asaas (banner de regularização do painel). */
  payment_invoice_url?: string | null;
  /** Momento do último pagamento recebido. */
  last_payment_at?: string | null;
}

/** Cobrança embutida no payload do webhook (só os campos usados). */
interface AsaasWebhookPayment {
  id?: string;
  customer?: string;
  subscription?: string | null;
  status?: string;
  billingType?: string;
  dueDate?: string;
  externalReference?: string | null;
  /** Link da fatura no Asaas (usado pelo banner de regularização). */
  invoiceUrl?: string | null;
  /** Datas de confirmação/recebimento (podem vir só com `YYYY-MM-DD`). */
  paymentDate?: string | null;
  clientPaymentDate?: string | null;
  confirmedDate?: string | null;
}

/** Assinatura embutida no payload (eventos `SUBSCRIPTION_*`). */
interface AsaasWebhookSubscription {
  id?: string;
  customer?: string;
  status?: string;
  nextDueDate?: string;
  externalReference?: string | null;
}

/** Payload enviado pelo Asaas. Campos novos são ignorados com segurança. */
interface AsaasWebhookPayload {
  id?: string;
  event?: string;
  payment?: AsaasWebhookPayment | null;
  subscription?: AsaasWebhookSubscription | null;
}

/** Cobrança paga: Pix/boleto compensado, cartão capturado ou dinheiro. */
const PAID_EVENTS = new Set<string>([
  "PAYMENT_RECEIVED",
  "PAYMENT_CONFIRMED",
  "PAYMENT_RECEIVED_IN_CASH",
]);

/** Estorno/chargeback: o dinheiro voltou (ou está em disputa). */
const REFUND_EVENTS = new Set<string>([
  "PAYMENT_REFUNDED",
  "PAYMENT_CHARGEBACK_REQUESTED",
  "PAYMENT_CHARGEBACK_DISPUTE",
]);

/** Assinatura encerrada no painel do Asaas. */
const SUBSCRIPTION_END_EVENTS = new Set<string>([
  "SUBSCRIPTION_DELETED",
  "SUBSCRIPTION_INACTIVATED",
]);

/**
 * Eventos que mudam o estado da loja. Os demais (informativos e fora do
 * escopo) são apenas confirmados com 200 — ver `INFORMATIONAL_EVENTS`.
 */
const HANDLED_EVENTS = new Set<string>([
  ...PAID_EVENTS,
  ...REFUND_EVENTS,
  ...SUBSCRIPTION_END_EVENTS,
  "PAYMENT_OVERDUE",
  "PAYMENT_DUNNING_RECEIVED",
  "PAYMENT_DELETED",
  // Só muda a loja quando o `status` da assinatura é `INACTIVE`/`DELETED`
  // (ver `resolveNextState`); alterações de valor/ciclo são ignoradas.
  "SUBSCRIPTION_UPDATED",
]);

/**
 * Eventos apenas informativos (não alteram o banco, sempre 200).
 *
 * Estão listados de forma explícita para que o log diferencie "evento
 * conhecido, sem ação" de "evento desconhecido" — o Asaas precisa receber 200
 * nos dois casos:
 *  - `PAYMENT_CREATED`: fatura gerada (o vencimento só importa em
 *    `PAYMENT_OVERDUE`);
 *  - `PAYMENT_AUTHORIZED`, `PAYMENT_APPROVED_BY_RISK_ANALYSIS`,
 *    `PAYMENT_REPROVED_BY_RISK_ANALYSIS`: análise de risco do cartão — a
 *    confirmação chega em `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` e a recusa em
 *    `PAYMENT_OVERDUE`/`PAYMENT_DELETED`. Não punimos a loja por antecipação;
 *  - `SUBSCRIPTION_CREATED`: a assinatura já é gravada pelo `/api/billing/checkout`;
 *  - `PAYMENT_UPDATED`, `PAYMENT_RESTORED`, `PAYMENT_AWAITING_RISK_ANALYSIS`:
 *    sem efeito no acesso.
 */
const INFORMATIONAL_EVENTS = new Set<string>([
  "PAYMENT_CREATED",
  "PAYMENT_UPDATED",
  "PAYMENT_AUTHORIZED",
  "PAYMENT_AWAITING_RISK_ANALYSIS",
  "PAYMENT_APPROVED_BY_RISK_ANALYSIS",
  "PAYMENT_REPROVED_BY_RISK_ANALYSIS",
  "PAYMENT_RESTORED",
  "SUBSCRIPTION_CREATED",
]);

/** Coluna usada para localizar a loja a partir do evento. */
type LookupColumn = "id" | "subscription_id" | "customer_payment_id";

interface EstablishmentLookup {
  column: LookupColumn;
  value: string;
}

/** Resultado da busca da loja (evita lançar erro para o Asaas). */
type LookupResult =
  | { status: "found"; row: EstablishmentRow }
  | { status: "missing" }
  | { status: "schema-pending" }
  | { status: "error"; message: string };

/** Estado a persistir depois do evento. */
interface NextState {
  subscriptionStatus: SubscriptionStatus;
  /** Nova data de renovação (ISO), quando o evento é de pagamento. */
  trialEndsAt?: string;
  /**
   * Fim do período pago (`YYYY-MM-DD`, coluna `subscription_expires_at`).
   * Calculado com os meses do ciclo contratado (1, 6 ou 12).
   */
  subscriptionExpiresAt?: string;
  /**
   * Vencimento da fatura em aberto (`YYYY-MM-DD`).
   * `null` limpa o campo (pagamento recebido).
   */
  paymentDueDate?: string | null;
  /** Link da fatura no Asaas; `null` limpa quando o pagamento é confirmado. */
  invoiceUrl?: string | null;
  /** Momento (ISO) do último pagamento recebido. */
  lastPaymentAt?: string;
}

/**
 * Momento do pagamento informado pelo Asaas.
 *
 * O payload pode trazer só a data (`YYYY-MM-DD`) ou o timestamp completo;
 * quando nenhuma vem, usamos o instante do evento. Assim `PAYMENT_CONFIRMED` e
 * `PAYMENT_RECEIVED` da mesma cobrança convergem para o mesmo valor.
 */
function paymentTimestamp(
  payment: AsaasWebhookPayment | null,
  now: Date
): string {
  return (
    payment?.confirmedDate ??
    payment?.clientPaymentDate ??
    payment?.paymentDate ??
    now.toISOString()
  );
}

/**
 * Compara duas datas aceitando formatos diferentes (`ISO` x `YYYY-MM-DD`).
 * `dateOnly` ignora a hora — usado no vencimento da fatura (coluna `date`).
 */
function sameDate(
  next: string | null | undefined,
  current: string | null | undefined,
  dateOnly = false
): boolean {
  if (!next && !current) return true;
  if (!next || !current) return false;

  if (dateOnly) return toDateOnly(next) === toDateOnly(current);

  const nextMs = Date.parse(next);
  const currentMs = Date.parse(current);
  if (Number.isFinite(nextMs) && Number.isFinite(currentMs)) {
    return nextMs === currentMs;
  }

  return next === current;
}

/** Formato do `id` de `establishments` (uuid) — `externalReference` é livre. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Erro do PostgREST quando a migração de assinaturas ainda não rodou. */
const MISSING_COLUMN_PATTERN =
  /subscription_status|trial_ends_at|subscription_id|customer_payment_id/i;

/**
 * Erro do PostgREST quando as migrações de ciclo (20261110000019) ou de
 * cobrança (20261110000023) não rodaram. Nesse caso a loja é relida com
 * `BASE_ESTABLISHMENT_COLUMNS` e os campos ausentes são ignorados — o webhook
 * continua sincronizando o status da assinatura.
 */
const OPTIONAL_COLUMN_PATTERN =
  /subscription_cycle|subscription_expires_at|payment_due_date|payment_invoice_url|last_payment_at/i;

/** Resposta padrão esperada pelo Asaas. */
function ack() {
  return NextResponse.json({ received: true });
}

/** Erro HTTP padronizado (`{ error }`). */
function fail(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Normaliza um token vindo do ambiente/header.
 *
 * `trim()` cobre espaço/quebra de linha acidental no `.env` e o `replace`
 * remove aspas que alguns gerenciadores de segredo mantêm no valor. Sem isso um
 * token configurado corretamente ainda seria recusado com 401 — e o Asaas
 * pausa o webhook depois de falhas consecutivas.
 */
function normalizeToken(value: string | null | undefined): string {
  if (!value) return "";
  return value.trim().replace(/^["']+/, "").replace(/["']+$/, "").trim();
}

/**
 * Compara o token recebido com o esperado em tempo constante.
 * O tamanho é checado antes porque `timingSafeEqual` exige buffers iguais.
 */
function isValidToken(received: string, expected: string): boolean {
  if (!received) return false;

  const receivedBuffer = Buffer.from(received, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");

  if (receivedBuffer.length !== expectedBuffer.length) return false;

  return timingSafeEqual(receivedBuffer, expectedBuffer);
}

/** Lê o JSON do corpo; payload inválido vira `null` (não derruba o endpoint). */
async function readPayload(
  request: Request
): Promise<AsaasWebhookPayload | null> {
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object") return null;
    return body as AsaasWebhookPayload;
  } catch {
    return null;
  }
}

/** Monta as tentativas de busca da loja, sem repetir coluna+valor. */
function buildCandidates(payload: AsaasWebhookPayload): EstablishmentLookup[] {
  const payment = payload.payment ?? null;
  const subscription = payload.subscription ?? null;
  const candidates: EstablishmentLookup[] = [];

  const add = (column: LookupColumn, value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    if (
      candidates.some((item) => item.column === column && item.value === trimmed)
    ) {
      return;
    }
    candidates.push({ column, value: trimmed });
  };

  // O checkout cria a assinatura com `externalReference = establishments.id`.
  const externalReference =
    payment?.externalReference ?? subscription?.externalReference ?? null;
  if (externalReference && UUID_PATTERN.test(externalReference.trim())) {
    add("id", externalReference);
  }

  // Cobranças geradas pela assinatura trazem `subscription`.
  add("subscription_id", subscription?.id ?? payment?.subscription);

  // Fallback: loja localizada pelo cliente do Asaas (cobrança avulsa).
  add("customer_payment_id", payment?.customer ?? subscription?.customer);

  return candidates;
}

/**
 * Localiza a loja no Supabase.
 *
 * Cada candidato é consultado com as colunas completas e, quando o PostgREST
 * acusa que a migração de ciclo (20261110000019) ou de cobrança
 * (20261110000023) não rodou, recua para as colunas base — o webhook nunca
 * deixa de sincronizar o status por causa de uma migração pendente.
 *
 * Erro de coluna de assinatura ausente interrompe a busca (todas as tentativas
 * falhariam); qualquer outro erro apenas passa para a próxima tentativa.
 *
 * `maybeSingle()` (e não `single()`) é obrigatório: evento de teste, cobrança de
 * outro produto ou evento fora de ordem simplesmente não têm loja vinculada, e
 * `single()` devolveria erro 500-ish (`PGRST116`) para o Asaas reenfileirar.
 */
async function findEstablishment(
  admin: ReturnType<typeof createAdminClient>,
  candidates: EstablishmentLookup[]
): Promise<LookupResult> {
  let lastError: string | null = null;

  for (const { column, value } of candidates) {
    for (const columns of [ESTABLISHMENT_COLUMNS, BASE_ESTABLISHMENT_COLUMNS]) {
      let data: unknown = null;
      let error: { message?: string | null } | null = null;

      try {
        const result = await admin
          .from("establishments")
          .select(columns)
          .eq(column, value)
          .limit(1)
          .maybeSingle();

        data = result.data;
        error = result.error;
      } catch (thrown) {
        // Falha de rede/timeout do Supabase: não deixa a exceção escapar
        // (viraria 500 e o Asaas retentaria a entrega).
        lastError = thrown instanceof Error ? thrown.message : "fetch failed";
        console.error(
          `[webhook/asaas] falha de rede ao consultar establishments por ${column}`,
          thrown
        );
        break;
      }

      if (!error) {
        // Achou a loja (ou não existe com esse candidato) → próximo candidato.
        if (data) {
          return { status: "found", row: data as EstablishmentRow };
        }
        break;
      }

      if (MISSING_COLUMN_PATTERN.test(error.message ?? "")) {
        return { status: "schema-pending" };
      }

      // Migração de ciclo/cobrança pendente: tenta de novo com as colunas base.
      if (
        columns === ESTABLISHMENT_COLUMNS &&
        OPTIONAL_COLUMN_PATTERN.test(error.message ?? "")
      ) {
        continue;
      }

      lastError = error.message ?? "erro desconhecido";
      console.error(
        `[webhook/asaas] falha ao consultar establishments por ${column}`,
        error
      );
      break;
    }
  }

  return lastError
    ? { status: "error", message: lastError }
    : { status: "missing" };
}

/**
 * Fim do período pago a partir de uma cobrança recebida.
 *
 * A base é o vencimento da cobrança (ou hoje, quando o pagamento chega
 * atrasado) normalizado para 00:00 UTC de propósito: `PAYMENT_CONFIRMED` e
 * `PAYMENT_RECEIVED` da mesma cobrança chegam com segundos de diferença e
 * precisam produzir exatamente a mesma data — do contrário cada notificação
 * esticaria o acesso.
 *
 * Os meses vêm do ciclo contratado (`establishments.subscription_cycle`):
 * o Asaas gera UMA cobrança por período, então uma fatura de plano semestral
 * libera 6 meses e a de plano anual libera 12 — antes o webhook somava sempre
 * 30 dias (regra herdada do Pix avulso mensal) e a loja anual voltava para a
 * carência no 2º mês.
 */
function nextPaidUntil(
  dueDate: string | null | undefined,
  months: number,
  now: Date
): string {
  const todayMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  );
  const parsedDue = dueDate
    ? Date.parse(`${dueDate.slice(0, 10)}T00:00:00.000Z`)
    : Number.NaN;
  const baseMs = Number.isFinite(parsedDue)
    ? Math.max(parsedDue, todayMs)
    : todayMs;
  const baseDate = new Date(baseMs).toISOString().slice(0, 10);
  const periodMonths = Number.isFinite(months) && months > 0 ? months : 1;

  return `${addMonthsToDateOnly(baseDate, periodMonths)}T00:00:00.000Z`;
}

/**
 * Meses do período pago conforme o ciclo gravado pela contratação.
 *
 * Bases sem a coluna `subscription_cycle` (migração 20261110000019) ou com
 * valor inesperado caem no mensal — `getBillingCycle` devolve o ciclo padrão.
 */
function paidPeriodMonths(row: EstablishmentRow): number {
  return getBillingCycle(row.subscription_cycle).months;
}

/**
 * Fim do período já coberto, em ms (`null` quando não há data válida).
 *
 * Considera as DUAS colunas de vigência, porque quem escreve é diferente:
 * `trial_ends_at` é do webhook/trial e `subscription_expires_at` vem do
 * checkout e do `GET /api/billing/status`. Ler só uma delas marcaria como
 * vencida uma loja com o período pago ainda em vigor.
 */
function coverageEndMs(row: EstablishmentRow): number | null {
  const timestamps = [row.trial_ends_at, row.subscription_expires_at]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));

  return timestamps.length > 0 ? Math.max(...timestamps) : null;
}

/**
 * Calcula o próximo estado da loja para o evento.
 *
 * Retorna `null` quando o evento não muda nada (já está no estado desejado,
 * período pago ainda vigente em uma cobrança vencida, loja já cancelada etc.).
 */
function resolveNextState(
  event: string,
  row: EstablishmentRow,
  payment: AsaasWebhookPayment | null,
  subscription: AsaasWebhookSubscription | null,
  now: Date
): NextState | null {
  if (PAID_EVENTS.has(event)) {
    const paidUntil = nextPaidUntil(
      payment?.dueDate,
      paidPeriodMonths(row),
      now
    );
    const coverageMs = coverageEndMs(row);
    const alreadyCovered =
      coverageMs !== null && coverageMs >= Date.parse(paidUntil);

    // Pagamento confirmado libera o acesso na hora; a renovação só avança.
    // A cobrança em aberto é zerada, encerrando a carência de 15 dias.
    return {
      subscriptionStatus: "active",
      ...(alreadyCovered
        ? {}
        : {
            trialEndsAt: paidUntil,
            subscriptionExpiresAt: toDateOnly(paidUntil) ?? undefined,
          }),
      paymentDueDate: null,
      invoiceUrl: null,
      lastPaymentAt: paymentTimestamp(payment, now),
    };
  }

  if (event === "PAYMENT_OVERDUE") {
    if (row.subscription_status === "canceled") return null;

    /**
     * O vencimento é registrado MESMO com o período pago ainda vigente: é dele
     * que sai a contagem dos 15 dias de carência quando o acesso expirar.
     * (`lib/storeEligibility.ts` nunca conta antes do fim do período pago.)
     */
    const overdueState: Pick<NextState, "paymentDueDate" | "invoiceUrl"> = {
      paymentDueDate: toDateOnly(payment?.dueDate) ?? todayDateOnly(now),
      invoiceUrl:
        payment?.invoiceUrl ?? row.payment_invoice_url ?? null,
    };

    // Enquanto o período pago (ou o trial) está vigente, a loja continua
    // ativa: o aviso de pagamento pendente só aparece quando o acesso venceu.
    const coverageMs = coverageEndMs(row);
    const covered = coverageMs !== null && coverageMs > now.getTime();

    return {
      subscriptionStatus: covered
        ? row.subscription_status ?? "active"
        : "past_due",
      ...overdueState,
    };
  }

  /**
   * Cobrança removida no Asaas (`PAYMENT_DELETED`): a fatura deixa de existir,
   * então o vencimento registrado é limpo para não suspender a loja por uma
   * cobrança que não pode mais ser paga. O status NÃO muda — a carência segue
   * contando a partir do fim do período pago (`trial_ends_at`).
   */
  if (event === "PAYMENT_DELETED") {
    const deletedDue = toDateOnly(payment?.dueDate);
    if (!deletedDue) return null;
    if (deletedDue !== toDateOnly(row.payment_due_date)) return null;

    return {
      subscriptionStatus: row.subscription_status ?? "active",
      paymentDueDate: null,
      invoiceUrl: null,
    };
  }

  /**
   * Assinatura alterada no painel do Asaas (`SUBSCRIPTION_UPDATED`).
   *
   * O evento também dispara em mudança de valor/forma de pagamento, por isso só
   * mexemos na loja quando o `status` virou `INACTIVE` (assinatura desativada) ou
   * `DELETED` (removida). Qualquer outro status é ignorado: renovação e
   * inadimplência chegam pelos eventos de cobrança.
   */
  if (event === "SUBSCRIPTION_UPDATED") {
    const subscriptionStatus = (subscription?.status ?? "").trim().toUpperCase();
    const ended =
      subscriptionStatus === "INACTIVE" || subscriptionStatus === "DELETED";

    if (!ended) return null;

    return row.subscription_status === "canceled"
      ? null
      : { subscriptionStatus: "canceled" };
  }

  if (REFUND_EVENTS.has(event) || SUBSCRIPTION_END_EVENTS.has(event)) {
    return row.subscription_status === "canceled"
      ? null
      : { subscriptionStatus: "canceled" };
  }

  // Negativação: cobrança em cobrança administrativa — acesso retido até a
  // conciliação (uma cobrança recebida depois reativa a loja).
  if (event === "PAYMENT_DUNNING_RECEIVED") {
    const dueDate = toDateOnly(payment?.dueDate);

    return {
      subscriptionStatus: "past_due",
      ...(dueDate
        ? {
            paymentDueDate: dueDate,
            invoiceUrl: payment?.invoiceUrl ?? row.payment_invoice_url ?? null,
          }
        : {}),
    };
  }

  return null;
}

/**
 * POST /api/asaas/webhook (e `/api/webhooks/asaas`).
 *
 * O corpo é isolado em `handleWebhook` e envolvido por um `try/catch` que
 * responde 200: o Asaas pausa o webhook ("Interrompido") depois de entregas
 * seguidas sem 2xx, então NADA pode escapar daqui. Uma falha inesperada vira
 * log + `{ received: true }` e o pagamento é reconciliado pelo
 * `GET /api/billing/status`.
 */
export async function POST(request: Request) {
  try {
    return await handleWebhook(request);
  } catch (error) {
    console.error(
      "[webhook/asaas] erro inesperado ao processar o evento — respondendo 200 para não pausar o webhook.",
      error
    );
    return ack();
  }
}

async function handleWebhook(request: Request) {
  const expectedToken = normalizeToken(process.env.ASAAS_WEBHOOK_TOKEN);

  /**
   * Sem `ASAAS_WEBHOOK_TOKEN` não há o que comparar: não processamos o evento
   * (nenhum acesso ao banco acontece), mas respondemos 200 — um 500 aqui apenas
   * faria o Asaas pausar a entrega sem que nada fosse corrigido.
   */
  if (!expectedToken) {
    console.error(
      "[webhook/asaas] ASAAS_WEBHOOK_TOKEN não configurado — evento confirmado e ignorado. Defina a variável com o mesmo token do painel do Asaas."
    );
    return ack();
  }

  if (
    !isValidToken(
      normalizeToken(request.headers.get("asaas-access-token")),
      expectedToken
    )
  ) {
    console.warn("[webhook/asaas] token ausente ou inválido — evento recusado.");
    return fail("Token do webhook inválido.", 401);
  }

  const payload = await readPayload(request);
  if (!payload) {
    console.warn("[webhook/asaas] corpo inválido (JSON esperado) — ignorado.");
    return ack();
  }

  const event = (payload.event ?? "").trim();
  if (!event) {
    console.warn("[webhook/asaas] payload sem `event` — ignorado.");
    return ack();
  }

  // Eventos conhecidos que não alteram o acesso: só confirma a entrega.
  if (INFORMATIONAL_EVENTS.has(event)) {
    console.info(`[webhook/asaas] ${event}: evento informativo — nada a fazer.`);
    return ack();
  }

  // Eventos fora do escopo (transferências, cobranças de outros produtos etc.)
  // também são confirmados sem tocar no banco.
  if (!HANDLED_EVENTS.has(event)) {
    console.info(
      `[webhook/asaas] ${event}: evento fora do escopo — confirmado sem ação.`
    );
    return ack();
  }

  const admin = createAdminClient();
  const lookup = await findEstablishment(admin, buildCandidates(payload));

  if (lookup.status === "schema-pending") {
    console.error(
      "[webhook/asaas] colunas de assinatura ausentes — aplique a migração 20261110000012."
    );
    return ack();
  }

  if (lookup.status === "error") {
    console.error(
      `[webhook/asaas] ${event}: falha ao localizar a loja`,
      lookup.message
    );
    return ack();
  }

  if (lookup.status === "missing") {
    console.warn(
      `[webhook/asaas] ${event}: nenhuma loja vinculada (evento ${payload.id ?? "sem id"}).`
    );
    return ack();
  }

  const next = resolveNextState(
    event,
    lookup.row,
    payload.payment ?? null,
    payload.subscription ?? null,
    new Date()
  );

  if (!next) return ack();

  // Só grava o que realmente muda — reenvios do Asaas não geram UPDATE.
  const update: Record<string, string | null> = {};
  if (next.subscriptionStatus !== lookup.row.subscription_status) {
    update.subscription_status = next.subscriptionStatus;
  }
  if (next.trialEndsAt && !sameDate(next.trialEndsAt, lookup.row.trial_ends_at)) {
    update.trial_ends_at = next.trialEndsAt;
  }
  if (
    next.subscriptionExpiresAt &&
    !sameDate(
      next.subscriptionExpiresAt,
      lookup.row.subscription_expires_at,
      true
    )
  ) {
    update.subscription_expires_at = next.subscriptionExpiresAt;
  }
  if (
    next.paymentDueDate !== undefined &&
    !sameDate(next.paymentDueDate, lookup.row.payment_due_date, true)
  ) {
    update.payment_due_date = next.paymentDueDate;
  }
  if (
    next.invoiceUrl !== undefined &&
    (lookup.row.payment_invoice_url ?? null) !== next.invoiceUrl
  ) {
    update.payment_invoice_url = next.invoiceUrl;
  }
  if (
    next.lastPaymentAt &&
    !sameDate(next.lastPaymentAt, lookup.row.last_payment_at)
  ) {
    update.last_payment_at = next.lastPaymentAt;
  }

  if (Object.keys(update).length === 0) return ack();

  const { error } = await admin
    .from("establishments")
    .update(update)
    .eq("id", lookup.row.id);

  if (error) {
    /**
     * Migração 20261110000019 (ciclo/renovação) ou 20261110000023 (cobrança)
     * pendente: regrava só o essencial (status e renovação) para não perder a
     * sincronização da assinatura.
     */
    if (OPTIONAL_COLUMN_PATTERN.test(error.message ?? "")) {
      const legacyUpdate: Record<string, string> = {};
      if (typeof update.subscription_status === "string") {
        legacyUpdate.subscription_status = update.subscription_status;
      }
      if (typeof update.trial_ends_at === "string") {
        legacyUpdate.trial_ends_at = update.trial_ends_at;
      }

      if (Object.keys(legacyUpdate).length > 0) {
        const retry = await admin
          .from("establishments")
          .update(legacyUpdate)
          .eq("id", lookup.row.id);

        if (!retry.error) {
          console.warn(
            "[webhook/asaas] migração 20261110000019/20261110000023 pendente — evento aplicado sem os campos de ciclo/inadimplência."
          );
          return ack();
        }
      } else {
        return ack();
      }
    }

    // Respondemos 200 mesmo assim (o Asaas não deve reenfileirar por um erro
    // nosso); o polling de `/api/billing/status` reconcilia pagamentos pagos.
    console.error(
      `[webhook/asaas] ${event}: falha ao atualizar a loja ${lookup.row.id}`,
      error
    );
    return ack();
  }

  console.info(
    `[webhook/asaas] ${event}: loja ${lookup.row.id} → ${next.subscriptionStatus}` +
      (next.trialEndsAt ? ` (renovação em ${next.trialEndsAt})` : "") +
      (next.paymentDueDate === null
        ? " (fatura quitada)"
        : next.paymentDueDate
          ? ` (fatura vencendo em ${next.paymentDueDate})`
          : "")
  );

  // Pagamento aprovado de uma loja que havia sido desativada no cancelamento:
  // volta para o ar (lojas desligadas manualmente pelo Super Admin não são
  // afetadas — ver `restoreStoreAfterPayment`).
  if (next.subscriptionStatus === "active") {
    await restoreStoreAfterPayment(admin, lookup.row.id);
  }

  // O status da assinatura controla a vitrine pública (`/[slug]`): descarta o
  // cache da loja para a mudança valer imediatamente no link do cliente.
  const { data: slugRow } = await admin
    .from("establishments")
    .select("slug")
    .eq("id", lookup.row.id)
    .maybeSingle();

  revalidatePublicStore((slugRow as { slug?: string | null } | null)?.slug);

  return ack();
}
