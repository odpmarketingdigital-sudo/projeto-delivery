/**
 * Caminhos públicos do webhook de assinaturas do Asaas.
 *
 * Módulo **isomórfico e sem dependências** (nenhum `node:*`, nenhum cliente do
 * Supabase) porque é importado pelo `middleware` — que roda antes de qualquer
 * sessão e precisa responder rápido a um `POST` sem cookies.
 *
 * Por que uma lista compartilhada:
 *  - o painel do Asaas é configurado com `/api/asaas/webhook`
 *    (`app/api/asaas/webhook/route.ts`), enquanto o caminho histórico é
 *    `/api/webhooks/asaas` (`app/api/webhooks/asaas/route.ts`). As duas rotas
 *    executam o MESMO handler;
 *  - o middleware tem de excluir exatamente esses caminhos: qualquer
 *    redirecionamento/erro antes do handler devolve 3xx/5xx e o Asaas **pausa o
 *    webhook** ("Interrompido") depois de entregas consecutivas sem 2xx.
 */

/** Caminho cadastrado no painel do Asaas (canônico). */
export const ASAAS_WEBHOOK_PANEL_PATH = "/api/asaas/webhook";

/** Caminho histórico, mantido para não quebrar webhooks já criados. */
export const ASAAS_WEBHOOK_LEGACY_PATH = "/api/webhooks/asaas";

/** Todas as rotas atendidas pelo handler do webhook. */
export const ASAAS_WEBHOOK_PATHS = [
  ASAAS_WEBHOOK_PANEL_PATH,
  ASAAS_WEBHOOK_LEGACY_PATH,
] as const;

/**
 * Remove a barra final para comparar caminhos.
 * `/api/asaas/webhook/` e `/api/asaas/webhook` são o mesmo endpoint.
 */
function normalizePathname(pathname: string): string {
  const withoutTrailing = pathname.replace(/\/+$/, "");
  return withoutTrailing.length > 0 ? withoutTrailing : "/";
}

/** `true` quando o caminho é uma das rotas do webhook do Asaas. */
export function isAsaasWebhookPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;

  const normalized = normalizePathname(pathname);
  return ASAAS_WEBHOOK_PATHS.some((path) => path === normalized);
}
