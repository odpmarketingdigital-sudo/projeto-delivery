# Webhook de pedidos para o parceiro de entrega

Integração de **saída** (iPepper → parceiro). Quando o lojista liga o recurso em
`/painel/integracoes` → *Sistema de entregas* (Webhook de Entregas / Parceiros),
cada pedido de **entrega** daquele estabelecimento é enviado em JSON para a URL
HTTPS cadastrada, com assinatura HMAC-SHA256.

Código:

- configuração (URL, eventos, segredo): `establishments.webhook_*`
  (migração [`20261127000001_create_order_webhooks.sql`](../supabase/migrations/20261127000001_create_order_webhooks.sql));
- regras de envio: [`lib/integrations/webhookDispatcher.ts`](../lib/integrations/webhookDispatcher.ts);
- contrato do JSON: [`lib/integrations/orderWebhookPayload.ts`](../lib/integrations/orderWebhookPayload.ts);
- rotas autenticadas do painel: `app/api/integrations/webhooks/*`.

## 1. O que é enviado (e o que não é)

| Situação | Envio |
| --- | --- |
| Pedido com `delivery_type = 'entrega'` | enviado |
| Pedido de **retirada** (`retirada`/`pickup`/sem endereço, regra `orderDeliveryType`) | **não** enviado |
| Webhook desligado, sem URL válida ou sem segredo | não enviado |
| Evento fora da lista marcada pela loja | não enviado |

Eventos assinados pela loja (checkbox no painel):

| Evento | Quando |
| --- | --- |
| `order.created` | pedido criado no checkout |
| `order.accepted` | loja aceitou (status → `preparando`) |
| `order.ready` | saiu para entrega (status → `entrega`) |
| `order.test` | apenas `POST /api/integrations/webhooks/test` (dados fictícios, `test: true`); não depende dos checkboxes |

O disparo acontece em **background** (`after()` do Next.js) depois da resposta
ao cliente: o parceiro lento nunca atrasa o checkout nem a mudança de status.

## 2. Requisição

`POST <url cadastrada>` · `Content-Type: application/json` · corpo = JSON abaixo.

| Header | Conteúdo |
| --- | --- |
| `X-Ipepper-Event` | `order.created`, `order.accepted`, `order.ready` ou `order.test` |
| `X-Ipepper-Delivery` | UUID da tentativa (muda a cada envio/reenvio) |
| `X-Ipepper-Timestamp` | epoch em **segundos** |
| `X-Ipepper-Signature` | `sha256=<hex>` do HMAC abaixo |
| `User-Agent` | `iPepper-Webhooks/1.0` |

Resposta: qualquer **2xx** é sucesso. `3xx` é tratado como falha (o despachante
usa `redirect: "manual"` para evitar que um redirecionamento leve o POST a um
destino interno) e o timeout é de **8 s**.

## 3. Assinatura (obrigatória de validar)

```text
assinatura = HMAC-SHA256(segredo, `${X-Ipepper-Timestamp}.${corpoBruto}`)
```

O timestamp entra no cálculo para o parceiro recusar replays (`order.created`
reenviado horas depois). Compare em tempo constante e aceite uma tolerância
pequena (ex.: ±5 min).

Node/TypeScript:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody: string, headers: Headers, secret: string) {
  const timestamp = headers.get("x-ipepper-timestamp") ?? "";
  const received = (headers.get("x-ipepper-signature") ?? "").replace(/^sha256=/, "");
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
```

PHP:

```php
$rawBody   = file_get_contents('php://input');
$timestamp = $_SERVER['HTTP_X_IPEPPER_TIMESTAMP'] ?? '';
$received  = preg_replace('/^sha256=/', '', $_SERVER['HTTP_X_IPEPPER_SIGNATURE'] ?? '');
$expected  = hash_hmac('sha256', $timestamp . '.' . $rawBody, $secret);
if (!hash_equals($expected, $received)) {
    http_response_code(401);
    exit;
}
```

O segredo (`whsec_…`, 24 bytes em hex) é gerado no painel — botão **Copiar
segredo** — e pode ser trocado em **Gerar novo segredo** (o antigo deixa de
valer imediatamente). Ele fica em `establishments.webhook_secret` e só é exposto
ao dono da loja/super admin autenticado.

## 4. Idempotência

- `payload.id` — UUID **do evento**: use como chave única (o reenvio repete o
  mesmo `payload.id`, mesmo conteúdo, só muda `X-Ipepper-Delivery`).
- `X-Ipepper-Delivery` — UUID da **tentativa**: útil para log/diagnóstico.
- `payload.order.id` também é estável; `payload.event` diz o marco.
- `payload.test === true` → descarte (dados fictícios do botão de teste).

## 5. Payload

Valores monetários são `number` com 2 casas; campos ausentes viram `null`
(contrato estável, sem `undefined`). `version` é incrementado em mudanças
incompatíveis.

```json
{
  "id": "5f0c8a4e-9c8c-4f1a-9d57-0c9f0b2a7d11",
  "event": "order.created",
  "test": false,
  "version": 1,
  "sent_at": "2026-11-27T18:42:10.512Z",
  "establishment": {
    "id": "1d3f7c0a-2f8b-4d0f-9a2c-5f7f1e1b9a10",
    "name": "iPepper Pizzaria",
    "slug": "ipepper-pizzaria",
    "whatsapp": "5511999998888",
    "phone": "1133334444"
  },
  "order": {
    "id": "b2a1f5d0-7c44-4a5c-9f3e-0d5a1c9e7b22",
    "code": "#B2A1F5",
    "status": "pendente",
    "delivery_type": "entrega",
    "created_at": "2026-11-27T18:42:10.120Z",
    "updated_at": "2026-11-27T18:42:10.120Z",
    "estimated_delivery_time": "30-45 min",
    "estimated_delivery_at": null,
    "subtotal": 33.9,
    "delivery_fee": 7.9,
    "return_fee_cents": 250,
    "requires_pos_terminal": false,
    "requires_cash_return": true,
    "cash_return_reason": "return_fee",
    "delivery_instructions": "PAGAMENTO EM DINHEIRO — retornar valor à loja (troco para R$ 50,00)",
    "discount_amount": 0,
    "total": 44.3,
    "payment_method": "dinheiro",
    "payment_status": "pendente",
    "change_for": 50,
    "notes": "Sem cebola no pedido inteiro",
    "coupon_code": null,
    "customer": {
      "name": "Maria Silva",
      "phone": "11988887777",
      "address": {
        "street": "Rua das Flores",
        "number": "120",
        "neighborhood": "Centro",
        "city": "São Paulo",
        "complement": "Apto 42",
        "reference": "Portão azul",
        "cep": "01001000",
        "latitude": -23.55052,
        "longitude": -46.633308
      }
    },
    "delivery": {
      "distance_km": 3.2,
      "duration_minutes": 18,
      "distance_source": "google"
    },
    "items": [
      {
        "product_id": "c9f1e2d3-1111-4222-8333-444455556666",
        "name": "Pizza Marguerita",
        "quantity": 1,
        "unit_price": 29.9,
        "line_total": 33.9,
        "notes": "Bem assada",
        "addons": [
          { "id": "aa11bb22-3333-4444-8555-666677778888", "name": "Borda catupiry", "price": 4 }
        ],
        "half_half": {
          "flavors": [
            { "id": null, "name": "Calabresa", "price": 0 },
            { "id": null, "name": "Marguerita", "price": 0 }
          ],
          "price_rule": "highest"
        }
      }
    ]
  }
}
```

Observações de contrato:

- `order.code` é o código curto exibido no painel (derivado do UUID).
- `customer.address` é `null` para retirada — que, por definição, não é enviada;
  aparece assim apenas em payloads montados manualmente.
- `items` traz no máximo 200 linhas; adicionais e meia-meia vêm aninhados.
- `establishment.whatsapp`/`phone` são os contatos públicos da loja.

### Taxa de retorno no pagamento na entrega (campos opcionais)

A loja pode cobrar uma **taxa de retorno** nos pedidos de entrega pagos na
porta (cartão/vale na maquininha ou dinheiro). Quando isso acontece, o valor
já vem somado em `order.total` e os campos abaixo detalham a cobrança:

| Campo | Tipo | Descrição |
| --- | --- | --- |
| `order.return_fee_cents` | `number` (inteiro) | Taxa de retorno em **centavos**. `0` quando o pedido não tem a taxa. |
| `order.requires_pos_terminal` | `boolean` | `true` no cartão/vale na entrega: o entregador leva a maquininha e precisa devolvê-la à loja. |
| `order.requires_cash_return` | `boolean` | `true` no dinheiro na entrega: o entregador recebe o valor e precisa devolvê-lo à loja. |
| `order.cash_return_reason` | `string \| null` | `return_fee` (a taxa de retorno foi cobrada em dinheiro) ou `payment_on_delivery` (apenas o valor do pedido). `null` quando não há dinheiro a devolver. |
| `order.delivery_instructions` | `string \| null` | **Texto pronto para o entregador** (não precisa interpretar as flags). `null` quando o pedido não tem nada a devolver à loja. |

- `subtotal + delivery_fee + return_fee_cents / 100 - discount_amount = total`;
- Os campos são **não-destrutivos**: pedidos sem a taxa (e pedidos antigos)
  enviam `return_fee_cents: 0`, `requires_pos_terminal: false`,
  `requires_cash_return: false`, `cash_return_reason: null` e
  `delivery_instructions: null`;
- A taxa nunca é cobrada em retirada, mesa, Pix Direto/Pix Online nem Pix na
  entrega.

#### `order.delivery_instructions`

É o mesmo aviso que aparece no painel, no cupom e no WhatsApp da loja, em
**texto único pronto para exibir na tela do entregador**:

| Situação | Texto enviado |
| --- | --- |
| Cartão/vale na entrega (maquininha) | `LEVAR MAQUININHA DE CARTÃO (e retornar à loja)` |
| Dinheiro na entrega, sem troco | `PAGAMENTO EM DINHEIRO — retornar valor à loja` |
| Dinheiro na entrega, com troco | `PAGAMENTO EM DINHEIRO — retornar valor à loja (troco para R$ 50,00)` |

Se as duas obrigações existirem no mesmo pedido (não é o caso hoje, já que a
forma de pagamento é única), as linhas são unidas por `" · "`.

#### Exemplo — cartão na entrega (maquininha), taxa de R$ 5,00

```json
"order": {
  "id": "b2a1f5d0-7c44-4a5c-9f3e-0d5a1c9e7b22",
  "code": "#B2A1F5",
  "status": "pendente",
  "delivery_type": "entrega",
  "subtotal": 33.9,
  "delivery_fee": 7.9,
  "return_fee_cents": 500,
  "requires_pos_terminal": true,
  "requires_cash_return": false,
  "cash_return_reason": null,
  "delivery_instructions": "LEVAR MAQUININHA DE CARTÃO (e retornar à loja)",
  "discount_amount": 0,
  "total": 46.8,
  "payment_method": "cartao",
  "payment_status": "pendente",
  "change_for": null,
  "notes": "Sem cebola no pedido inteiro"
}
```

#### Exemplo — dinheiro na entrega com troco, taxa de R$ 5,00

```json
"order": {
  "id": "b2a1f5d0-7c44-4a5c-9f3e-0d5a1c9e7b22",
  "code": "#B2A1F5",
  "status": "pendente",
  "delivery_type": "entrega",
  "subtotal": 33.9,
  "delivery_fee": 7.9,
  "return_fee_cents": 500,
  "requires_pos_terminal": false,
  "requires_cash_return": true,
  "cash_return_reason": "return_fee",
  "delivery_instructions": "PAGAMENTO EM DINHEIRO — retornar valor à loja (troco para R$ 50,00)",
  "discount_amount": 0,
  "total": 46.8,
  "payment_method": "dinheiro",
  "payment_status": "pendente",
  "change_for": 50,
  "notes": "Sem cebola no pedido inteiro"
}
```

> Os trechos acima mostram só o bloco `order` (os demais campos do envelope
> seguem o exemplo do início do §5). Os exemplos são gerados pela mesma função
> do disparo real (`lib/integrations/orderWebhookPayload.ts`).


## 6. Reenvio e histórico

Cada tentativa (real, teste ou reenvio) é registrada em
`public.webhook_deliveries` (status, HTTP, duração, erro, payload) e aparece em
**Últimas entregas** no painel:

- **Enviar teste** → `POST /api/integrations/webhooks/test` (evento `order.test`);
- **Reenviar** → `POST /api/integrations/webhooks/deliveries` com
  `{ delivery_id }`: reusa o payload salvo, gera novo `X-Ipepper-Delivery`/nova
  assinatura e incrementa `attempt`;
- **Atualizar** → `GET /api/integrations/webhooks/deliveries?limit=10`.

Não há retentativa automática: falha fica registrada e o lojista decide reenviar.

### 6.1 Desconectar integração

O botão **Desconectar integração** (ao lado de **Salvar** / **Testar**) aparece
quando a loja já tem URL salva ou o webhook está ligado. Ele abre um modal de
confirmação (`DisconnectIntegrationModal`) e chama
`DELETE /api/integrations/webhooks?establishment_id=…`, que:

- grava `webhook_enabled = false`, `webhook_url = null`, `webhook_secret = null`
  e `webhook_updated_at = now()` em `public.establishments`;
- mantém `webhook_events` (a lista de eventos marcada pela loja) e o histórico
  `webhook_deliveries`;
- registra a desconexão no histórico como `event = "integration.disconnected"`,
  `status = "skipped"`, `order_id = null` — aparece em **Últimas entregas** como
  *Integração desconectada* / badge **Registro**, sem botão de reenvio.

O segredo anterior deixa de valer imediatamente (o parceiro precisa receber URL e
segredo novos ao reconectar) e nenhum pedido é enviado enquanto a integração não
for salva de novo. Pedidos já existentes não são alterados.

## 7. Segurança

- Somente `https://` (HTTP em texto claro exporia pedido, endereço e segredo).
- URL sem usuário/senha embutidos, máximo 2048 caracteres.
- Destinos internos bloqueados (SSRF): `localhost`/`.local`, faixas privadas,
  CGNAT, link-local, IPv6 ULA/link-local e IPv4 mapeado.
- Redirecionamentos não são seguidos; timeout de 8 s; payload limitado a 256 KB.
- As rotas do painel exigem sessão autenticada e checam se o usuário pode gerir
  o estabelecimento (`requireMenuAccess` + `canManageEstablishment`).

## 8. Migração

Sem a migração o painel mostra o aviso com o SQL pronto:

```bash
supabase/migrations/20261127000001_create_order_webhooks.sql
```

Ela adiciona `webhook_enabled`, `webhook_url`, `webhook_secret`,
`webhook_events`, `webhook_updated_at` em `public.establishments` e cria
`public.webhook_deliveries` (leitura pelo dono e pelo super admin; escrita apenas
pela service role).

