import { normalizeOrderStatus } from "@/lib/types";

/**
 * Regra da COMANDA DA MESA (sessão aberta no salão).
 *
 * A sessão começa na primeira comanda lançada na mesa (`restaurant_tables.
 * session_started_at`) e só termina em `PUT /api/tables { action: "close" }`,
 * que finaliza tudo e libera a mesa. Enquanto ela não termina, o cliente pode
 * continuar pedindo — inclusive depois que o pedido já foi servido e movido
 * para **Concluídos / Entregues** no Kanban (`status = "finalizado"`).
 *
 * Por isso a comanda (`GET /api/tables`, `GET /api/tables/session` e o
 * fechamento de conta) considera:
 *
 * - **sempre** os pedidos em produção (`pendente`, `preparando`, `entrega`);
 * - os pedidos **entregues** (`finalizado`) lançados **nesta sessão**, isto é,
 *   com `created_at >= session_started_at`. Os pedidos entregues das sessões
 *   anteriores (contas já fechadas) ficam de fora;
 * - nunca os pedidos `cancelado`.
 *
 * O marco de abertura é gravado com o `created_at` do primeiro pedido da sessão
 * (`app/api/tables/orders/route.ts`), de modo que a comparação de datas usa o
 * mesmo relógio (o do banco) e não perde o primeiro pedido por diferença de
 * horário entre a aplicação e o Postgres.
 */

/** Status que mantêm o pedido em produção (mesa em uso). */
export const IN_PROGRESS_ORDER_STATUSES = [
  "pendente",
  "preparando",
  "entrega",
] as const;

/** Campos mínimos de um pedido para decidir se ele está na comanda da sessão. */
export interface TableSessionOrderLike {
  status?: string | null;
  created_at?: string | null;
}

/** `true` quando o pedido ainda está em produção (pendente/preparando/entrega). */
export function isInProgressOrderStatus(status: unknown): boolean {
  const normalized = normalizeOrderStatus(status);
  return (
    normalized !== null &&
    (IN_PROGRESS_ORDER_STATUSES as readonly string[]).includes(normalized)
  );
}

/** Converte uma data ISO em milissegundos (null quando ausente/inválida). */
function parseTime(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * `true` quando o pedido entra na comanda da sessão aberta.
 *
 * - em produção → entra sempre (em bases antigas pode existir pedido em aberto
 *   sem `session_started_at`; esconder esse pedido faria a mesa "perder" itens);
 * - `finalizado` → entra só quando foi lançado na sessão atual
 *   (`created_at >= session_started_at`);
 * - `cancelado`/desconhecido → fica fora.
 */
export function belongsToTableSession(
  order: TableSessionOrderLike,
  sessionStartedAt: string | null | undefined
): boolean {
  if (isInProgressOrderStatus(order.status)) return true;
  if (normalizeOrderStatus(order.status) !== "finalizado") return false;

  const created = parseTime(order.created_at);
  const started = parseTime(sessionStartedAt);
  if (created === null || started === null) return false;
  return created >= started;
}
