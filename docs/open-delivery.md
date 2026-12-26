# Open Delivery — cardápio virtual enviando pedidos ao PDV

Integração em que o **iPepper atua como Cardápio Virtual / Canal de Vendas**
(*Ordering Application*): o cliente monta o pedido na vitrine, o iPepper envia
esse pedido ao **PDV externo** que o restaurante já usa (que atua como *Hub*) e o
PDV devolve as mudanças de status para o iPepper.

```
Cliente ──▶ Vitrine iPepper ──▶ POST /api/orders ──▶ (after) ──▶ PDV
                                       │                          │
                                       └── open_delivery_events ◀─┘
                                                     ▲
                     POST /api/open-delivery/events  │  (webhook do PDV)
```

Tudo fica versionado por contrato de protocolo, para subir da **1.4** (atual)
para a **2.0** sem reescrever pedidos, checkout ou painel.

---

## 1. Arquitetura versionada

| Arquivo | Papel |
| --- | --- |
| [`lib/openDelivery/types.ts`](../lib/openDelivery/types.ts) | Modelo interno normalizado (pedido, itens, pagamento, evento, status) + constantes de versão/ambiente. **Isomórfico** (painel + servidor). |
| [`lib/openDelivery/adapter.ts`](../lib/openDelivery/adapter.ts) | Interface `OpenDeliveryAdapter` e factory `getOpenDeliveryAdapter(version)`. |
| [`lib/openDelivery/v1_4/auth.ts`](../lib/openDelivery/v1_4/auth.ts) | OAuth2 `client_credentials` com **cache em memória**, renovação antecipada e deduplicação de chamadas concorrentes. |
| [`lib/openDelivery/v1_4/mapper.ts`](../lib/openDelivery/v1_4/mapper.ts) | `toOpenDeliveryOrderV14` (pedido → payload 1.4), `toOpenDeliveryV14Json` (serialização para o contrato) e `fromOpenDeliveryEventV14` (evento → status interno). |
| [`lib/openDelivery/v1_4/adapter.ts`](../lib/openDelivery/v1_4/adapter.ts) | Adapter 1.4: `POST /orders` com `Bearer`, retry único em `401`. |
| [`lib/openDelivery/v2_0/adapter.ts`](../lib/openDelivery/v2_0/adapter.ts) | Estrutura pronta da 2.0 (leitura de eventos já habilitada; envio recusado com mensagem clara). |
| [`lib/openDelivery/http.ts`](../lib/openDelivery/http.ts) | Cliente HTTP com timeout, `redirect: "manual"` e recorte de resposta. |
| [`lib/openDelivery/signature.ts`](../lib/openDelivery/signature.ts) | Validação do webhook de retorno (HMAC-SHA256 ou token compartilhado, comparação em tempo constante). |
| [`lib/openDelivery/config.ts`](../lib/openDelivery/config.ts) | Leitura/gravação da configuração + normalização + detecção de migration pendente. |
| [`lib/openDelivery/dispatcher.ts`](../lib/openDelivery/dispatcher.ts) | Envio do pedido, “Testar conexão”, webhook de retorno, idempotência e histórico. |

**Como evoluir para a 2.0:** implementar `buildOrderPayload`/`serializeOrderPayload`
e `authenticate`/`dispatchOrder` em `v2_0/adapter.ts` e marcar
`OPEN_DELIVERY_PROTOCOL_VERSION_META["2.0"].available = true`
(em `types.ts`). Nenhum outro arquivo precisa mudar.

---

## 2. Banco de dados

Migration: [`supabase/migrations/20261204000001_create_open_delivery.sql`](../supabase/migrations/20261204000001_create_open_delivery.sql)
(idempotente — pode rodar mais de uma vez).

### `public.open_delivery_configs` (1 linha por loja)

| Coluna | Tipo | Observação |
| --- | --- | --- |
| `establishment_id` | `uuid` PK | FK → `establishments` (`on delete cascade`). |
| `enabled` | `boolean` | Liga/desliga o envio automático. |
| `protocol_version` | `text` | `'1.4'` ou `'2.0'` (default `'1.4'`). |
| `environment` | `text` | `'sandbox'` ou `'production'` (default `'sandbox'`). |
| `base_url` | `text` | URL base da API do PDV (HTTPS). |
| `client_id` / `client_secret` | `text` | Credenciais OAuth2 do PDV. |
| `merchant_id` | `text` | Identificador da loja no PDV (vai no pedido). |
| `webhook_secret` | `text` | Segredo (`odsec_…`) do webhook de retorno. |
| `last_sync_at` | `timestamptz` | Último pedido aceito pelo PDV. |
| `created_at` / `updated_at` | `timestamptz` | `updated_at` mantido por trigger. |

### `public.open_delivery_events` (histórico)

| Coluna | Tipo | Observação |
| --- | --- | --- |
| `id` | `uuid` PK | |
| `establishment_id` | `uuid` | FK → `establishments`. |
| `order_id` | `uuid` | FK opcional → `orders` (`on delete set null`). |
| `external_event_id` | `text` | Id do evento no PDV — **único por loja** (índice parcial) para idempotência. |
| `external_order_id` | `text` | Id do pedido no PDV (usado para casar eventos com o pedido). |
| `direction` | `text` | `'outbound'` (iPepper → PDV) ou `'inbound'` (PDV → iPepper). |
| `event_type` | `text` | `ORDER_CREATED`, `CONNECTION_TEST`, `CONFIRMED`, `DISPATCHED`, … |
| `protocol_version` | `text` | Versão usada no evento. |
| `payload` | `jsonb` | Corpo enviado/recebido (auditoria). |
| `status` | `text` | `'processed'` ou `'failed'`. |
| `error_message` | `text` | Motivo da falha. |
| `created_at` | `timestamptz` | |

**RLS:** leitura para o dono da loja (`establishments.user_id = auth.uid()`) e
para o super admin (`public.is_super_admin()`). Escrita apenas pelas rotas de API
(service role) — as credenciais nunca são gravadas pelo navegador.

### SQL para o Supabase

Rode o arquivo inteiro no **SQL Editor**. Resumo do DDL:

```sql
create table if not exists public.open_delivery_configs (
  establishment_id uuid primary key
    references public.establishments (id) on delete cascade,
  enabled           boolean not null default false,
  protocol_version  text not null default '1.4',
  environment       text not null default 'sandbox',
  base_url          text,
  client_id         text,
  client_secret     text,
  merchant_id       text,
  webhook_secret    text,
  last_sync_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint open_delivery_configs_protocol_version_check
    check (protocol_version in ('1.4', '2.0')),
  constraint open_delivery_configs_environment_check
    check (environment in ('sandbox', 'production'))
);

create table if not exists public.open_delivery_events (
  id                uuid primary key default gen_random_uuid(),
  establishment_id  uuid not null
    references public.establishments (id) on delete cascade,
  order_id          uuid references public.orders (id) on delete set null,
  external_event_id text,
  external_order_id text,
  direction         text not null,
  event_type        text not null,
  protocol_version  text not null default '1.4',
  payload           jsonb not null default '{}'::jsonb,
  status            text not null default 'processed',
  error_message     text,
  created_at        timestamptz not null default now(),
  constraint open_delivery_events_direction_check
    check (direction in ('outbound', 'inbound')),
  constraint open_delivery_events_status_check
    check (status in ('processed', 'failed'))
);

create unique index if not exists open_delivery_events_external_event_key
  on public.open_delivery_events (establishment_id, external_event_id)
  where external_event_id is not null;
```

O arquivo da migration também cria índices de consulta, o trigger de
`updated_at` e as quatro policies de RLS.

---

## 3. Rotas de API

| Método | Rota | Autenticação | Função |
| --- | --- | --- | --- |
| `GET` | `/api/open-delivery/config?establishment_id=…` | sessão + dono/super admin | Configuração atual (`configured: false` quando a loja nunca salvou). |
| `PUT` | `/api/open-delivery/config` | sessão + dono/super admin | Salva credenciais, versão, ambiente e liga/desliga. |
| `POST` | `/api/open-delivery/config` | sessão + dono/super admin | **Testar conexão** (força `access_token` novo no PDV). |
| `DELETE` | `/api/open-delivery/config?establishment_id=…` | sessão + dono/super admin | **Desconectar integração** (idempotente): `enabled = false`, apaga `base_url`, `client_id`, `client_secret`, `merchant_id` e `webhook_secret`; mantém `protocol_version`, `environment`, `last_sync_at`, o histórico e os pedidos. |
| `POST` | `/api/open-delivery/dispatch` | sessão + dono/super admin | Reenvia um pedido específico ao PDV. |
| `GET` | `/api/open-delivery/events?establishment_id=…&limit=10` | sessão | Últimos eventos (tabela do card). |
| `POST` | `/api/open-delivery/events?establishment_id=<uuid>` | **segredo da loja** | Webhook do PDV (status). |

### Envio automático

`POST /api/orders` agenda `dispatchOrderToOpenDelivery` com `after()` — a
resposta ao cliente não espera o PDV e falha de integração nunca desfaz o pedido.
O despachante ignora loja desligada, configuração incompleta, migration pendente
ou versão sem envio, e registra tudo em `open_delivery_events`.

### Payload enviado (contrato 1.4)

```
POST {base_url}/orders
Authorization: Bearer <access_token>
Content-Type: application/json
```

```json
{
  "id": "<uuid do pedido no iPepper>",
  "type": "DELIVERY",
  "displayId": "#A1B2C3",
  "merchantId": "<merchant_id da loja>",
  "createdAt": "2026-12-04T18:42:10.120Z",
  "orderTiming": "IMMEDIATE",
  "customer": {
    "id": null,
    "name": "Maria Silva",
    "phone": { "countryCode": "55", "areaCode": "11", "number": "987654321" },
    "documentNumber": "12345678909"
  },
  "items": [
    {
      "id": "<product_id>",
      "name": "Pizza Calabresa",
      "externalCode": "<product_id>",
      "quantity": 1,
      "unitPrice": 45.9,
      "totalPrice": 52.9,
      "observations": null,
      "options": [
        {
          "id": "<addon_id>",
          "name": "Borda catupiry",
          "quantity": 1,
          "unitPrice": 7,
          "totalPrice": 7,
          "type": "ADDON",
          "observations": null
        }
      ]
    }
  ],
  "otherFees": [{ "type": "DELIVERY_FEE", "price": 7.9 }],
  "discounts": [],
  "delivery": {
    "deliveryAddress": {
      "country": "BR",
      "state": null,
      "city": "São Paulo",
      "district": "Centro",
      "street": "Rua de Exemplo",
      "number": "100",
      "complement": "Apto 12",
      "reference": null,
      "postalCode": "01001000",
      "latitude": null,
      "longitude": null
    }
  },
  "schedule": null,
  "observations": null,
  "total": { "itemsPrice": 52.9, "otherFees": 7.9, "discount": 0, "orderAmount": 60.8 },
  "payments": {
    "prepaid": 0,
    "pending": 60.8,
    "methods": [
      { "method": "CASH", "currency": "BRL", "type": "OFFLINE", "value": 60.8, "changeFor": 100 }
    ]
  }
}
```

Regras de mapeamento:

- **Entrega** → `DELIVERY` com `delivery.deliveryAddress`; **retirada/mesa/balcão**
  → `TAKEOUT` com `delivery: null` (a taxa `otherFees` só entra quando
  `orders.delivery_fee > 0`, e retirada não cobra taxa).
- `items[].unitPrice` é o preço do produto **sem** adicionais; cada adicional vira
  uma `option` com preço. Sabores do meio a meio vão como `option` de tipo
  `FLAVOR` com preço **zero** (o nome do item já traz "½ sabor A / ½ sabor B" e o
  preço combinado está no `unitPrice`) — assim o PDV não soma duas vezes.
- Pagamento sempre **presencial** (`prepaid: 0`, `pending: total`):
  `dinheiro` → `CASH` (+ `changeFor`), `cartao` → `CREDIT`/`DEBIT` conforme
  `card_type`, `pix`/`pix_direto` → `PIX`, `vale_refeicao` → `MEAL_VOUCHER`.
- `discounts` só aparece quando `orders.discount_amount > 0`
  (`[{ "type": "COUPON", "amount": … }]`); o total enviado é `orders.total`
  (com fallback `itens + taxa − desconto`).
- **Taxa de retorno no pagamento na entrega** (migração 20261226000001): quando
  a loja cobra a taxa, ela já vem somada em `orders.total` → `orderAmount` e
  `payments.pending`/`methods[].value`. O contrato 1.4 não tem um tipo de taxa
  próprio para ela, então `otherFees` continua só com `DELIVERY_FEE` — o
  parceiro recebe o valor total correto e o detalhamento (`return_fee_cents`,
  `requires_pos_terminal`, `requires_cash_return`, `cash_return_reason`) vai no
  payload do **webhook de pedidos** ([`docs/parceiro-webhook.md`](parceiro-webhook.md) §5).
  O **aviso textual para o entregador do PDV** vai em `observations`
  (ver bullet abaixo).
- `observations` junta, nesta ordem e só quando existirem: as observações do
  pedido (`orders.notes`), as **instruções de retorno** da taxa de retorno e o
  código do cupom (`Cupom: XYZ`), separados por `" | "`. As instruções são o
  mesmo texto do webhook de pedidos
  (`order.delivery_instructions`):
  `LEVAR MAQUININHA DE CARTÃO (e retornar à loja)` ou
  `PAGAMENTO EM DINHEIRO — retornar valor à loja` (com `(troco para R$ 50,00)`
  quando o cliente informou troco). Exemplo:
  `"Sem cebola | PAGAMENTO EM DINHEIRO — retornar valor à loja (troco para R$ 50,00)"`.
- Pedido com `estimated_delivery_at` sai como `orderTiming: "SCHEDULED"` e
  `schedule.deliveryDateTimeStart/End`; sem horário, `IMMEDIATE` e `schedule: null`.

---

## 4. Webhook de retorno do PDV

```
POST {APP_URL}/api/open-delivery/events?establishment_id=<uuid da loja>
Content-Type: application/json
X-Open-Delivery-Signature: sha256=<hmac do corpo>   (ou)
X-Open-Delivery-Token: <webhook_secret>             (ou) Authorization: Bearer <webhook_secret>
```

```json
{
  "id": "evt_123",
  "eventType": "DISPATCHED",
  "orderId": "<id do pedido no PDV>",
  "orderExternalId": "<uuid do pedido no iPepper>",
  "createdAt": "2026-12-04T19:10:00.000Z"
}
```

### Autenticação

1. **HMAC-SHA256** (preferido): `X-Open-Delivery-Signature: sha256=<hex>` sobre o
   corpo bruto — ou sobre `<timestamp>.<corpo>` quando o PDV envia
   `X-Open-Delivery-Timestamp` (proteção contra replay). Aceita também
   `X-Open-Delivery-Signature: <hex>` sem o prefixo.
2. **Token compartilhado**: `X-Open-Delivery-Token`, `Authorization: Bearer` ou
   `?token=` na URL.

A comparação é em tempo constante (`timingSafeEqual`). Sem `webhook_secret`
configurado o evento **não é processado** (fail closed) e a resposta é
`200 { processed: false, reason: "webhook_secret_not_configured" }`.

### Mapa de status (PDV → iPepper)

| Evento do PDV | Aliases aceitos | Status no iPepper |
| --- | --- | --- |
| `CONFIRMED` | `ORDER_CONFIRMED`, `ACCEPTED`, `ORDER_ACCEPTED` | `preparando` |
| `PREPARATION_STARTED` | `PREPARING`, `IN_PREPARATION` | `preparando` |
| `READY_FOR_PICKUP` | `READY`, `READY_TO_PICKUP`, `READY_FOR_DELIVERY` | `entrega` |
| `DISPATCHED` | `SHIPPED`, `OUT_FOR_DELIVERY` | `entrega` |
| `CONCLUDED` | `COMPLETED`, `DELIVERED`, `FINISHED` | `finalizado` |
| `CANCELLED` | `CANCELED`, `ORDER_CANCELLED`, `REJECTED` | `cancelado` |

Regras aplicadas ao atualizar o pedido:

- **idempotência** por `(establishment_id, external_event_id)` — replay responde
  `200 { duplicate: true }` e não reprocessa;
- pedido `finalizado`/`cancelado` **não volta atrás**; evento de etapa anterior
  (ex.: `CONFIRMED` depois de `DISPATCHED`) é ignorado
  (`shouldApplyInboundStatus`);
- cancelamento grava `orders.cancellation_reason = "Cancelado pelo PDV (Open Delivery)"`
  (se a base tiver a coluna);
- o pedido é localizado por `orderExternalId` (nosso UUID), por `orderId` (quando
  o PDV devolve o nosso id) ou pelo `external_order_id` registrado no envio.

### Códigos de resposta

| Situação | Status | Corpo |
| --- | --- | --- |
| Evento processado | `200` | `{ ok: true, processed: true, order_id, status, event, event_label }` |
| Replay (`external_event_id` repetido) | `200` | `{ ok: true, duplicate: true }` |
| Sem mudança de status (`status_unchanged`) | `200` | `{ ok: true, processed: false, reason, status }` |
| Evento desconhecido (`unsupported_event`) | `200` | `{ ok: true, processed: false, reason }` |
| Integração desligada (`integration_disabled`) | `200` | `{ ok: true, processed: false, reason }` |
| Segredo de retorno não configurado | `200` | `{ ok: true, processed: false, reason: "webhook_secret_not_configured" }` |
| Migração/tabelas ausentes (`migration_required`) | `200` | `{ ok: true, processed: false, reason }` |
| Falha interna (`order_lookup_failed`, `order_update_failed`, `unexpected_error`) | `200` | `{ ok: true, processed: false, reason }` |
| Assinatura/token inválido | `401` | `{ ok: false, error }` |
| `establishment_id` ausente/inválido · JSON inválido | `400` | `{ ok: false, error }` |
| Corpo acima de 256 KB | `413` | `{ ok: false, error }` |
| Loja sem configuração | `404` | `{ ok: false, error }` |
| Pedido ainda não encontrado | `404` | `{ ok: false, error, event }` |

Nenhuma situação devolve `5xx`: se o banco estiver indisponível ou a tabela
ainda não existir, a resposta é `200` com `processed: false` e o `reason`
técnico — o PDV não entra em retry infinito e a loja continua vendendo.

---

## 5. Painel (`/painel/integracoes`)

O card **Open Delivery** deixou de ser “Em breve”. Ao abrir
**Configurar integração**, o lojista vê:

- liga/desliga do envio automático + **último pedido aceito pelo PDV**;
- seletor de **versão do protocolo** (1.4 disponível; 2.0 marcada como em breve);
- seletor de **ambiente** (Sandbox / Produção);
- **URL da API do PDV**, **Client ID**, **Client Secret** (com botão mostrar),
  **Merchant ID**;
- **URL de retorno** e **segredo de retorno** (com botão copiar) para cadastrar
  no PDV;
- botões **Salvar configuração**, **Testar conexão**, **Desconectar integração**
  e **Atualizar eventos**;
- tabela com os **últimos eventos** (enviados e recebidos) com status e detalhe.

**Desconectar integração** só aparece quando já existe credencial salva
(`ready`) ou o envio está ligado. Pede confirmação em um modal
(`DisconnectIntegrationModal`), chama `DELETE /api/open-delivery/config` e limpa
o formulário na hora; o histórico ganha a linha *Integração desconectada*
(`INTEGRATION_DISCONNECTED`, status “Registro”) e o card volta ao badge
**Disponível**. Pedidos já criados e o histórico de eventos não são afetados.

Sem a migration aplicada, o card mostra um aviso com o nome do arquivo SQL em vez
de quebrar.

---

## 6. Configuração e teste manual

1. Rode a migration `20261204000001_create_open_delivery.sql` no Supabase.
2. No PDV: crie um aplicativo/cliente OAuth2 (`client_credentials`) e obtenha
   `client_id`, `client_secret`, `merchant_id` e a URL base da API.
3. No iPepper: `/painel/integracoes` → **Open Delivery** → preencha, salve e use
   **Testar conexão** (o token é pedido em `{base_url}/oauth/token`).
4. Copie a **URL de retorno** + **segredo de retorno** e cadastre no PDV.
5. Ative o envio automático, faça um pedido de teste no cardápio e confira a
   tabela de eventos.

Teste do webhook por linha de comando (sandbox):

```bash
BODY='{"id":"evt_1","eventType":"CONFIRMED","orderExternalId":"<uuid-do-pedido>"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -r | cut -d' ' -f1)
curl -i -X POST "https://<dominio>/api/open-delivery/events?establishment_id=<uuid-da-loja>" \
  -H "Content-Type: application/json" \
  -H "X-Open-Delivery-Signature: sha256=$SIG" \
  --data "$BODY"
```

O mesmo `POST` repetido deve responder `{"ok":true,"duplicate":true}`.

### Verificação rápida das rotas (sem sessão)

```bash
# webhook sem establishment_id → 400
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<dominio>/api/open-delivery/events -d '{}'

# webhook com loja sem configuração/migration → 200 {"ok":true,"processed":false,...}
curl -s -X POST 'https://<dominio>/api/open-delivery/events?establishment_id=<uuid>' -d '{}'

# rotas autenticadas sem sessão → 401
curl -s -o /dev/null -w '%{http_code}\n' https://<dominio>/api/open-delivery/config
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<dominio>/api/open-delivery/dispatch -d '{}'
```

---

## 7. Segurança e limites

| Item | Como é tratado |
| --- | --- |
| Credenciais do PDV | Ficam só no banco, gravadas pelas rotas server-side com **service role**. O `GET` da config devolve o segredo apenas para o dono/super admin da loja. |
| Acesso ao painel | `requireMenuAccess` + `canManageEstablishment` em **todas** as rotas autenticadas; a loja é resolvida por `establishment_id` da query/sessão. |
| Webhook | `?establishment_id` obrigatório (UUID) + **HMAC-SHA256** ou token compartilhado, comparados com `timingSafeEqual`. Sem segredo configurado → não processa. |
| Replay de webhook | Índice único parcial `(establishment_id, external_event_id)`; replay responde `duplicate: true` sem tocar no pedido. |
| Fora de ordem | `shouldApplyInboundStatus` impede regressão do Kanban e reabertura de pedido finalizado/cancelado. |
| SSRF | `normalizeOpenDeliveryBaseUrl` reutiliza `normalizeWebhookUrl`: **só HTTPS**, sem usuário/senha na URL e com bloqueio de `localhost`/hosts internos (faixas privadas, `.local`, IPs reservados). |
| Timeout do PDV | 12 s por chamada (`lib/openDelivery/http.ts`); o despacho roda em `after()`, fora do caminho crítico do checkout. |
| Redirect malicioso | `redirect: "manual"` — a resposta de um `3xx` é tratada como falha, não seguida. |
| Tamanho | Webhook recusa corpo acima de **256 KB** (`413`); respostas do PDV são recortadas em 64 KB antes de ir para o log. |
| Segredos em log | `client_secret`/`webhook_secret` e o `access_token` nunca são gravados em `open_delivery_events` nem em `console`. |
| Falha do PDV | Nunca desfaz o pedido, nunca lança: o pedido fica no iPepper e pode ser reenviado pelo botão/rota de dispatch. |

Limites conhecidos desta entrega:

- **protocolo 1.4** — a 2.0 tem estrutura e leitura de eventos, mas envio
  desabilitado (`available: false`);
- **token em memória** — cada instância do servidor pede seu próprio
  `access_token` (sem Redis nesta stack); renovação antecipada de 60 s + retry
  único em `401` cobrem a rotação;
- **sem catálogo sincronizado** — o PDV recebe `id`/`externalCode` do produto do
  iPepper; o de-para com o cadastro do PDV é feito pelo `merchant_id` + código
  externo;
- **reenvio é manual** — não há fila com retry automático; o histórico mostra o
  que falhou e o botão de dispatch reenvia o pedido escolhido.

---

## 8. Solução de problemas

| Sintoma | Causa provável | O que fazer |
| --- | --- | --- |
| Card mostra “migração pendente” / API responde `migration_required: true` | A migration não foi aplicada | Rode `supabase/migrations/20261204000001_create_open_delivery.sql` no SQL Editor. |
| “Testar conexão” falha com `401`/`invalid_client` | `client_id`/`client_secret` errados ou ambiente trocado | Confira as credenciais e se o **sandbox** está selecionado; salve novamente. |
| “Testar conexão” falha com erro de rede/`ENOTFOUND` | URL base errada ou PDV fora do ar | Use a URL exata informada pelo PDV (sem `/orders` no final). |
| Pedido não aparece no PDV | Integração desligada, configuração incompleta ou pedido anterior ao cadastro | Veja a tabela de eventos (motivo `disabled`, `not_configured`, `incomplete_configuration`) e use **reenviar**. |
| Webhook responde `401` | Assinatura/token diferente do segredo da loja | Copie o segredo novamente do painel e atualize no PDV; confira se o HMAC é do **corpo cru**. |
| Webhook responde `404` “Pedido não encontrado” | O PDV envia um id de pedido que não é o do iPepper | Garanta que o PDV devolva `orderExternalId` (nosso UUID) ou que o pedido já tenha sido enviado com sucesso. |
| Webhook responde `{ duplicate: true }` sempre | O PDV repete o mesmo `external_event_id` | Se o status não mudou no pedido, verifique se o PDV gera um id novo por evento. |
| Status do pedido não muda | Evento de etapa anterior (`status_unchanged`) ou pedido finalizado/cancelado | Comportamento esperado; confira `event_label` no histórico. |
| `discounts` vazio no PDV | `orders.discount_amount` está zerado (cupom/fidelidade não registrados) | Confira `discount_amount` do pedido — o mapper envia `discounts: [{ type: "COUPON", amount }]` apenas quando há desconto > 0. |

