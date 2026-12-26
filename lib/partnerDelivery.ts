/**
 * Rota logística da entrega (server-only).
 *
 * `isPartnerDeliveryActive()` responde se a loja envia os pedidos de entrega ao
 * **sistema de entregas / parceiro externo** — ou seja, se existe integração de
 * entrega ativa:
 *  - webhook de pedidos pronto (`webhook_enabled` + URL válida + segredo); ou
 *  - Open Delivery ativo (`open_delivery_configs.enabled` + credenciais).
 *
 * Sem integração ativa, a entrega é feita pelo **entregador próprio** da loja.
 * É esse booleano que decide qual escopo da taxa de retorno vale
 * (`return_fee_partner_delivery` × `return_fee_own_delivery`), tanto em
 * `POST /api/orders` quanto em `/api/menu` (para o checkout mostrar a mesma
 * conta do servidor).
 *
 * Nenhuma função lança: bases sem as migrações de webhook/Open Delivery
 * respondem `false` (entregador próprio).
 */

import { createAdminClient } from "@/lib/supabase/server";
import { normalizeWebhookUrl } from "@/lib/integrations/webhookEvents";
import { loadOpenDeliveryConfig } from "@/lib/openDelivery/config";

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * A loja tem o webhook de pedidos pronto (ligado, URL válida e segredo)?
 *
 * Lê direto da linha de `establishments` já carregada pela rota — as colunas
 * `webhook_*` podem não existir em bases legadas e, nesse caso, o webhook não
 * está ativo.
 */
export function isWebhookDeliveryReady(establishment: unknown): boolean {
  if (!establishment || typeof establishment !== "object") return false;
  const row = establishment as Record<string, unknown>;
  if (row.webhook_enabled !== true) return false;
  const url = normalizeWebhookUrl(row.webhook_url);
  if (!url.ok) return false;
  const secret =
    typeof row.webhook_secret === "string" ? row.webhook_secret.trim() : "";
  return secret !== "";
}

/** A loja tem o Open Delivery ativo com credenciais completas? */
export async function hasActiveOpenDelivery(
  admin: AdminClient,
  establishmentId: string
): Promise<boolean> {
  try {
    const loaded = await loadOpenDeliveryConfig(admin, establishmentId);
    return (
      loaded.status === "ok" && loaded.config.enabled && loaded.config.ready
    );
  } catch {
    return false;
  }
}

/**
 * `true` quando o pedido de entrega desta loja vai para o sistema de
 * entregas/parceiro externo (webhook ou Open Delivery ativos).
 */
export async function isPartnerDeliveryActive(
  admin: AdminClient,
  establishmentId: string,
  establishment?: unknown
): Promise<boolean> {
  if (isWebhookDeliveryReady(establishment)) return true;
  return hasActiveOpenDelivery(admin, establishmentId);
}
