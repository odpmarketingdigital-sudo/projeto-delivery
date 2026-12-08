/**
 * POST /api/asaas/webhook — URL cadastrada no painel do Asaas.
 *
 * O painel aponta para este caminho, então ele precisa existir de verdade: era
 * exatamente essa rota que faltava (`/api/asaas/webhook` respondia 404), o que
 * fazia o Asaas registrar falhas consecutivas e **pausar** ("Interrompido") a
 * entrega das notificações de assinatura.
 *
 * A implementação é única e vive em `app/api/webhooks/asaas/route.ts`
 * (histórico). As duas rotas respondem exatamente igual — mesma validação de
 * `asaas-access-token` e mesmo `200 { received: true }`.
 *
 * Caminhos públicos: ver `lib/asaasWebhookPaths.ts` (usado também pelo
 * `middleware`, que ignora estes caminhos).
 */

export { POST } from "../../webhooks/asaas/route";
