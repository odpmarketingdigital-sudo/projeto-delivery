# Webhook do Asaas — sincronização automática da assinatura

Endpoints (os dois executam o **mesmo** handler):

| URL | Arquivo | Uso |
| --- | --- | --- |
| `POST /api/asaas/webhook` | `app/api/asaas/webhook/route.ts` | **URL cadastrada no painel do Asaas** |
| `POST /api/webhooks/asaas` | `app/api/webhooks/asaas/route.ts` | caminho histórico, mantido para webhooks já criados |

A lista canônica vive em [`lib/asaasWebhookPaths.ts`](../lib/asaasWebhookPaths.ts),
importada também pelo `middleware` — que **ignora** esses caminhos (nenhuma
sessão, nenhum redirect). Sem isso o `POST` do Asaas poderia receber um `307`
(redirecionamento de rota protegida) ou um `5xx` do middleware e a entrega seria
contada como falha.

O webhook recebe as notificações do Asaas e atualiza `establishments.subscription_status`,
`establishments.trial_ends_at` (data de renovação) e as colunas de cobrança sem
depender de o lojista abrir o painel. Complementa o `GET /api/billing/status`,
que reconcilia o estado pelo polling da tela de assinatura.

## Regras aplicadas por evento

| Evento recebido | Ação no banco |
| --- | --- |
| `PAYMENT_RECEIVED`, `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED_IN_CASH` | `subscription_status = 'active'`, `trial_ends_at`/`subscription_expires_at` = vencimento da cobrança (ou hoje) **+ meses do ciclo contratado** (1/6/12) — a data só avança, nunca retrocede —, `last_payment_at` = data do recebimento e `payment_due_date`/`payment_invoice_url` limpos (a loja sai da carência de 15 dias) |
| `PAYMENT_OVERDUE` | Registra `payment_due_date` (vencimento da fatura) e `payment_invoice_url` (link no Asaas). Se o período pago/trial já venceu (maior data entre `trial_ends_at` e `subscription_expires_at` <= agora) → `past_due`; caso contrário o status não muda |
| `PAYMENT_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_CHARGEBACK_DISPUTE` | `canceled` (o chargeback vencido pelo lojista volta a `active` no próximo `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED`) |
| `PAYMENT_DUNNING_RECEIVED` | `past_due` (negativação em andamento) + vencimento/link da fatura, quando vierem no payload |
| `SUBSCRIPTION_DELETED`, `SUBSCRIPTION_INACTIVATED` | `canceled` |
| `SUBSCRIPTION_UPDATED` | Só age quando `subscription.status` é `INACTIVE`/`DELETED` → `canceled`. Mudança de valor/forma de pagamento não altera o acesso |
| `PAYMENT_DELETED` | Limpa `payment_due_date`/`payment_invoice_url` **quando** a cobrança removida é a fatura em aberto registrada (mesmo `dueDate`). O status não muda: a carência continua contando a partir do fim do período pago |
| `PAYMENT_CREATED`, `PAYMENT_UPDATED`, `PAYMENT_AUTHORIZED`, `PAYMENT_AWAITING_RISK_ANALYSIS`, `PAYMENT_APPROVED_BY_RISK_ANALYSIS`, `PAYMENT_REPROVED_BY_RISK_ANALYSIS`, `PAYMENT_RESTORED`, `SUBSCRIPTION_CREATED` | Informativos: nenhuma alteração, evento apenas confirmado (a confirmação chega em `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` e a recusa em `PAYMENT_OVERDUE`/`PAYMENT_DELETED`) |
| Qualquer outro (transferências, outros produtos, …) | Nenhuma alteração; o evento é apenas confirmado |

> A renovação usa os **meses do ciclo** (`establishments.subscription_cycle`):
> mensal = 1, semestral = 6, anual = 12. O Asaas gera **uma** cobrança por
> período, então somar sempre 30 dias devolvia a loja anual/semestral para a
> carência antes do fim do período contratado.


> `PAYMENT_DELETED` não é tratado como atraso: a cobrança deixou de existir e
> não pode mais ser paga, então suspendê-la puniria o lojista por um erro de
> faturamento. O vencimento é apenas limpo para a loja não ser suspensa por uma
> fatura fantasma.

### Suspensão por atraso (15 dias)

A regra vive em [`lib/storeEligibility.ts`](../lib/storeEligibility.ts)
(`OVERDUE_GRACE_DAYS`, `evaluateStoreEligibility`):

1. atraso = dias corridos entre o vencimento da fatura em aberto (ou o fim do
   período pago/trial, se posterior) e hoje;
2. atraso **maior que 15 dias** → `/[slug]` responde com a página
   `StoreUnavailable` e `resolvePublicStore` grava `status = 'inativo'` +
   `overdue_suspended_at` (fallback para eventos de webhook perdidos);
3. pagamento aprovado limpa `payment_due_date`/`overdue_suspended_at` e devolve
   a loja ao ar (`restoreStoreAfterPayment`).

## 1. Variável de ambiente

Em `.env.local` (e no provedor de deploy):

```bash
ASAAS_WEBHOOK_TOKEN=<token gerado no painel do Asaas>
```

- O valor precisa ser **igual** ao campo **Auth Token** do webhook no Asaas.
- Regras do Asaas: 32–255 caracteres, sem espaços, sem sequências simples e
  **nunca** a API Key da conta.
- Vazio/ausente → nenhum evento é processado (falha fechada, sem acesso ao
  banco) e a resposta é **200** com erro no log. Um `5xx` aqui só faria o Asaas
  pausar a entrega sem corrigir a configuração.

O Asaas envia o token no header `asaas-access-token`. O endpoint compara o valor
com `ASAAS_WEBHOOK_TOKEN` em tempo constante (após `trim()`/remoção de aspas, para
tolerar espaços e aspas acidentais no `.env`) e devolve **401** quando o header
está ausente ou divergente.

## 2. Configurar no Sandbox

1. Acesse <https://sandbox.asaas.com> com a conta de testes.
2. Menu do usuário → **Integrações** → **Webhooks** → **Criar Webhook**.
3. Preencha:

| Campo | Valor |
| --- | --- |
| **Nome** | `Delivery — Assinaturas (sandbox)` |
| **URL** | `https://seu-dominio.com.br/api/asaas/webhook` |
| **E-mail** | e-mail que deve receber alertas de falha de entrega |
| **API Version** | `v3` |
| **Auth Token** | clique em **Gerar token** e copie para `ASAAS_WEBHOOK_TOKEN` |
| **Enabled** | ativado |
| **Send Type** | envio sequencial (mantém a ordem dos eventos) |

4. Em **Eventos**, marque:

- `PAYMENT_RECEIVED`
- `PAYMENT_CONFIRMED`
- `PAYMENT_RECEIVED_IN_CASH`
- `PAYMENT_OVERDUE`
- `PAYMENT_REFUNDED`
- `PAYMENT_CHARGEBACK_REQUESTED`
- `PAYMENT_CHARGEBACK_DISPUTE`
- `PAYMENT_DUNNING_RECEIVED`
- `PAYMENT_DELETED`
- `SUBSCRIPTION_DELETED`
- `SUBSCRIPTION_INACTIVATED`
- `SUBSCRIPTION_UPDATED`

5. Salve e confirme o webhook na lista.

> A URL é o domínio público da aplicação, **não** `localhost`. Cada conta pode ter
> até 10 webhooks; o Asaas envia `POST` com JSON e considera entregue ao receber
> **HTTP 200**.

## 3. Configurar em Produção

Repita os mesmos passos em <https://www.asaas.com> (menu do usuário →
**Integrações** → **Webhooks**) usando:

- **URL**: `https://seu-dominio.com.br/api/asaas/webhook` (HTTPS obrigatório);
- **Auth Token**: um token **diferente** do Sandbox, também no `ASAAS_WEBHOOK_TOKEN`
  do ambiente de produção;
- os mesmos eventos da lista acima.

As configurações de Sandbox e Produção são independentes: um webhook criado no
Sandbox não recebe eventos reais e vice-versa.

## 4. Testar localmente

O Asaas só entrega em URL pública. Para testar com `npm run dev`:

```bash
# expõe a porta 3000 em uma URL https temporária
ngrok http 3000
```

Use a URL gerada (`https://<subdominio>.ngrok-free.app/api/asaas/webhook`) no
webhook do Sandbox. Depois:

1. gere uma cobrança Pix/boleto em `/painel/assinatura` e pague no Sandbox;
2. acompanhe o `POST` no terminal do `next dev` (log `[webhook/asaas] …`);
3. confirme em `establishments` (`subscription_status`, `trial_ends_at`);
4. valide a entrega em **Integrações → Logs de Webhooks** no painel do Asaas.

## 5. Testar o endpoint sem o Asaas

```bash
TOKEN="<valor de ASAAS_WEBHOOK_TOKEN>"

# 401: header ausente
curl -i -X POST http://localhost:3000/api/asaas/webhook \
  -H "Content-Type: application/json" \
  -d '{"event":"PAYMENT_RECEIVED"}'

# 200: evento de pagamento confirmado (troque o id por uma loja real)
curl -i -X POST http://localhost:3000/api/asaas/webhook \
  -H "Content-Type: application/json" \
  -H "asaas-access-token: $TOKEN" \
  -d '{
    "id": "evt_teste_1",
    "event": "PAYMENT_RECEIVED",
    "payment": {
      "id": "pay_teste_1",
      "customer": "cus_000000000001",
      "subscription": "sub_teste_1",
      "status": "RECEIVED",
      "dueDate": "2026-11-10",
      "invoiceUrl": "https://sandbox.asaas.com/i/123456789",
      "externalReference": "<id-da-loja>"
    }
  }'
```

Resposta esperada: `200 {"received":true}`. Reenviar o mesmo payload não altera
`trial_ends_at` (ver seção 7).

Para simular a inadimplência (loja fora do ar após 15 dias), envie
`PAYMENT_OVERDUE` com um `dueDate` anterior a 15 dias: o próximo acesso a
`/[slug]` já mostra a página "loja indisponível" e persiste
`status = 'inativo'` + `overdue_suspended_at`.

```bash
curl -i -X POST http://localhost:3000/api/asaas/webhook \
  -H "Content-Type: application/json" \
  -H "asaas-access-token: $TOKEN" \
  -d '{
    "id": "evt_teste_2",
    "event": "PAYMENT_OVERDUE",
    "payment": {
      "id": "pay_teste_2",
      "subscription": "sub_teste_1",
      "status": "OVERDUE",
      "dueDate": "2026-01-10",
      "invoiceUrl": "https://sandbox.asaas.com/i/123456789",
      "externalReference": "<id-da-loja>"
    }
  }'
```

## 6. Como a loja é localizada

O endpoint tenta, nesta ordem, até encontrar uma loja:

1. `payment.externalReference` / `subscription.externalReference` → `establishments.id`
   (o checkout grava o id da loja como `externalReference` na assinatura);
2. `payment.subscription` / `subscription.id` → `establishments.subscription_id`;
3. `payment.customer` / `subscription.customer` → `establishments.customer_payment_id`.

Se nenhuma coluna corresponder, o evento é registrado no log
(`nenhuma loja vinculada`) e respondido com 200 — o Asaas não deve reenviar
indefinidamente um evento que não pertence a esta base.

## 7. Idempotência

O Asaas trabalha com entrega **at least once**: o mesmo `id` de evento pode ser
reenviado e `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` chegam para a mesma cobrança.

O endpoint é seguro para reenvios porque:

- o próximo estado é sempre **calculado** a partir do evento + estado atual;
- `trial_ends_at`/`subscription_expires_at` são derivados do vencimento da
  cobrança com base em `00:00 UTC` (as duas notificações da mesma cobrança geram
  exatamente a mesma data);
- a data só é gravada quando é **maior** que a vigência atual (a maior entre
  `trial_ends_at` e `subscription_expires_at`) — reenvios não estendem o acesso;
- transições já aplicadas (ex.: `past_due` → `past_due`) não geram `UPDATE`.

## 8. Respostas HTTP

| Situação | Status | Corpo |
| --- | --- | --- |
| Evento processado, ignorado, informativo ou loja não encontrada | `200` | `{ "received": true }` |
| Falha inesperada (banco/rede/exceção) | `200` | `{ "received": true }` — erro no log do servidor |
| Header `asaas-access-token` ausente/divergente | `401` | `{ "error": "Token do webhook inválido." }` |
| `ASAAS_WEBHOOK_TOKEN` não configurado | `200` | `{ "received": true }` — evento **não** processado, erro no log |

O endpoint nunca responde `5xx`: o Asaas **pausa** o webhook ("Interrompido")
depois de entregas consecutivas sem 2xx em modo sequencial. Erros de banco ficam
no log do servidor e são reconciliados pelo `GET /api/billing/status` quando a
loja abre a tela de assinatura.

## 9. Checklist de validação

- [ ] `ASAAS_WEBHOOK_TOKEN` preenchido no ambiente (nunca commitado).
- [ ] Migração `20261110000012_add_subscriptions_to_establishments.sql` aplicada.
- [ ] Migração `20261110000023_add_overdue_tracking_to_establishments.sql` aplicada
      (sem ela o webhook funciona, mas não grava vencimento/link da fatura).
- [ ] Webhook criado no Sandbox com a URL `/api/asaas/webhook` e os 12 eventos.
- [ ] Token do painel igual ao da variável de ambiente.
- [ ] `curl` sem header retorna 401; com header retorna `{"received":true}`.
- [ ] Pagamento Pix confirmado muda `subscription_status` para `active` e o
      painel libera o acesso sem recarregar manualmente.
- [ ] Logs de Webhooks no Asaas mostram `200` para as entregas e o webhook segue
      com status **Ativo** (nunca **Interrompido**).

## 10. Problemas comuns

| Sintoma | Causa provável |
| --- | --- |
| Asaas mostra `404` nos logs e o webhook fica **Interrompido** | URL cadastrada aponta para um caminho que não existe (`/api/asaas/webhook` faltava antes do alias) — use `/api/asaas/webhook` ou `/api/webhooks/asaas` |
| Asaas mostra `401` nos logs | `Auth Token` do painel diferente de `ASAAS_WEBHOOK_TOKEN` |
| Asaas mostra `5xx`/`307` e o webhook fica **Interrompido** | deploy desatualizado ou proxy/CDN na frente do domínio (verifique também se a rota está sendo redirecionada de `www` para o domínio raiz) |
| Asaas mostra `404`/`403` | URL errada, deploy ausente ou WAF/firewall bloqueando |
| `200` mas a loja não muda | `nenhuma loja vinculada` no log (loja criada fora do checkout) ou migração pendente |
| `200` mas nenhum evento é processado | `ASAAS_WEBHOOK_TOKEN` vazio no ambiente: o evento é confirmado e ignorado (erro no log) |
| Loja muda para `canceled` sem motivo | evento de estorno/chargeback ou assinatura removida no Asaas |

Referências: [Receba eventos do Asaas](https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook),
[Idempotência em Webhooks](https://docs.asaas.com/docs/como-implementar-idempotencia-em-webhooks),
[Eventos para cobranças](https://docs.asaas.com/docs/webhook-para-cobrancas),
[Eventos para assinaturas](https://docs.asaas.com/docs/eventos-para-assinaturas).
