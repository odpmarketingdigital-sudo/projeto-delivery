This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Assinatura (Asaas)

- `POST /api/billing/checkout` — cria (ou reaproveita) a cobrança da assinatura;
- `GET /api/billing/status` — reconcilia o estado pelo polling da tela de assinatura;
- `POST /api/billing/cancel` — cancela a assinatura do próprio lojista: remove a
  recorrência no Asaas (`DELETE /subscriptions/{id}`) e só depois marca a loja
  como `subscription_status = 'canceled'`, `canceled_at = now()` e
  `status = 'inativo'`. Se o gateway falhar, nada muda no banco e a rota devolve
  erro (a tela mostra a mensagem no próprio modal);
- `POST /api/asaas/webhook` (e o histórico `/api/webhooks/asaas`) — recebe as
  notificações do Asaas e atualiza a loja (token validado via
  `ASAAS_WEBHOOK_TOKEN`).

Migrações relacionadas: `20261110000012_add_subscriptions_to_establishments.sql`,
`20261110000019_add_subscription_cycle_to_establishments.sql`,
`20261110000022_add_canceled_at_to_establishments.sql` (coluna `canceled_at`)
e `20261110000023_add_overdue_tracking_to_establishments.sql` (colunas
`payment_due_date`, `payment_invoice_url`, `last_payment_at` e
`overdue_suspended_at`; sem elas o restante continua funcionando, apenas sem a
suspensão automática por data).

### Inadimplência — suspensão após 15 dias

- Regra única em [`lib/storeEligibility.ts`](lib/storeEligibility.ts)
  (`evaluateStoreEligibility` / `getDaysOverdue`): atraso **maior que**
  `OVERDUE_GRACE_DAYS` (15 dias) tira a loja do ar. A contagem parte do
  vencimento da fatura em aberto (`payment_due_date`) — ou do fim do período
  pago/trial, quando for posterior — então quem ainda tem o mês quitado nunca é
  suspenso;
- Webhook (`POST /api/asaas/webhook`, mesmo handler em `/api/webhooks/asaas`):
  `PAYMENT_OVERDUE` e
  `PAYMENT_DUNNING_RECEIVED` gravam o vencimento/link da fatura;
  `PAYMENT_RECEIVED`/`PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED_IN_CASH` limpam esses
  campos e gravam `last_payment_at`. `GET /api/billing/status` faz a mesma
  reconciliação durante o polling da tela de assinatura;
- Fallback dinâmico em `/[slug]`: `resolvePublicStore` recalcula o atraso a cada
  acesso e, se passou da carência, grava `status = 'inativo'` +
  `overdue_suspended_at` (service role) antes de exibir a página
  `StoreUnavailable` — cobre eventos de webhook perdidos;
- Pagamento aprovado reativa a loja suspensa (`restoreStoreAfterPayment` limpa
  `overdue_suspended_at` e `payment_due_date`);
- No painel, `OverdueBanner` mostra um aviso em destaque quando o atraso passa de
  15 dias, com botão direto para a fatura no Asaas
  (`establishments.payment_invoice_url`) e link para `/painel/assinatura`.

### Liberação manual pelo Super Admin (`/painel/admin/assinantes`)

`PATCH /api/admin/subscriptions` (`requireSuperAdmin`) atende os pagamentos fora
do Asaas (Pix direto, dinheiro ou cortesia):

- `activate` (+ `days`) — ativa o plano (`subscription_status = 'active'`) e
  estende `trial_ends_at`. A tela oferece **30 dias**, **6 meses** (180 dias) e
  **1 ano** (365 dias), cada opção já com a nova data de vencimento. Sem `days` a
  rota mantém os 30 dias (compatibilidade com chamadas antigas);
- `unblock` — devolve o acesso de uma loja bloqueada **mantendo** o vencimento
  atual; só é aceito quando essa data ainda está no futuro (do contrário use
  `activate` para escolher um novo período). Na tabela, o botão aparece como
  **Desbloquear** quando a loja está `canceled`;
- `extend_trial` — `trialing` + `+15 dias` de trial;
- `cancel` — `canceled`, derrubando painel e vitrine. É a única ação de bloqueio
  da tela: não existe um "Cancelar" duplicado.

O cálculo das datas vem de `extendSubscriptionDate`
([`lib/subscriptions.ts`](lib/subscriptions.ts)): a base é o **maior** valor
entre o vencimento atual e agora — nunca encurta um período já pago e nunca
conta a partir de uma data vencida.

A lixeira da linha exclui a loja definitivamente via
`DELETE /api/admin/delete-establishment` (apaga a conta de acesso e, pelo
`on delete cascade`, pedidos, cardápio, clientes, cupons, fidelidade e
integrações). O botão só habilita depois de digitar o **nome exato** do
estabelecimento.

Para o suporte, cada linha mostra o `establishment_id` completo abaixo do
e-mail da loja, com botão **Copiar** (feedback "Copiado!" por 2s). O mesmo ID
completo pode ser copiado pelo selo `Loja: …` do cabeçalho do painel
(`app/painel/components/AdminHeader.tsx`): o `title` traz o UUID inteiro e um
clique copia — a cópia usa `copyTextToClipboard`
([`lib/clipboard.ts`](lib/clipboard.ts)), com fallback para navegadores sem a
Clipboard API.

Passo a passo de configuração do webhook (Sandbox e Produção):
[`docs/asaas-webhook.md`](docs/asaas-webhook.md).

## Configurações do estabelecimento (`/painel/configuracoes/*`)

O antigo `/painel/configuracoes` monolítico foi dividido em uma página por
seção, agrupadas em **Configurações** na sidebar (`app/painel/configuracoes/`):

| Rota | Seção | Endpoint de gravação |
| --- | --- | --- |
| `/painel/configuracoes/loja` | Dados da Loja (nome, descrição, link) + Identidade visual (logo/banner) | `PUT /api/establishment` + Supabase Storage |
| `/painel/configuracoes/horario` | Horário de funcionamento (7 dias) | `PUT /api/establishment` (`opening_hours`) |
| `/painel/configuracoes/entrega` | Entrega e Frete + Pedido mínimo + endereço/origem do frete + Taxa de retorno (pagamento na entrega) | `PUT /api/establishment` (+ `GET /api/geocode`) |
| `/painel/configuracoes/pagamentos` | Pix Direto, Vale-Refeição, Cartão na entrega e **Taxa de garçom** (percentual sugerido no recebimento de mesa) | `PUT /api/establishment` e `PUT /api/establishment/service-fee` |
| `/painel/configuracoes/impressao` | Impressão térmica e agente local | `/api/print/*` |
| `/painel/configuracoes/equipe` | Equipe e Permissões (membros + módulos liberados) | `/api/team*` |
| `/painel/integracoes` | Sistema de entregas (webhook) e Open Delivery | próprio card |

- A raiz `/painel/configuracoes` **redireciona** para
  `/painel/configuracoes/loja` (preservando a query string), então favoritos,
  e-mails e deep-links antigos continuam funcionando;
- A antiga `/painel/configuracoes/salao` foi **removida**: a Taxa de garçom
  passou para `/painel/configuracoes/pagamentos`, o cadastro de mesas/QR
  Codes/comanda vive em `/painel/mesas` e a gestão de acessos em
  `/painel/configuracoes/equipe`. A rota **redireciona** para Pagamentos
  (preservando a query string) em vez de devolver 404;
- O prefixo `/painel/configuracoes` segue liberado pelo paywall
  (`PAYWALL_BYPASS_PREFIXES` em [`lib/subscriptions.ts`](lib/subscriptions.ts));
- Componentes compartilhados em `app/painel/configuracoes/components/`:
  `SettingsPageHeader`, `SettingsCard`, `SettingsSwitchRow`,
  `SettingsSaveBar` (barra sticky com o botão de salvar), `SettingsToast`,
  `useEstablishmentSettings` (leitura de `establishments`) e
  `useUnsavedChangesGuard` (aviso de alterações não salvas ao sair).

## Perfil do usuário (`/painel/perfil`)

Tela **Meu perfil** (`app/painel/perfil/`), aberta pelo card do usuário no
rodapé da sidebar (avatar + nome, logo acima de "Sair" — o botão "Sair"
continua independente e não navega para a rota). No modo recolhido (`w-20`) o
avatar é o link, com `title`/`aria-label`.

| Item | Detalhe |
| --- | --- |
| Rota | `/painel/perfil` (`PROFILE_NAV_ITEM` em `app/painel/components/panelNav.tsx`; `resolvePanelPage` mapeia para a página `"perfil"`) |
| Leitura | `GET /api/profile` — perfil do usuário da sessão (`profiles` com fallback para `user_metadata`) |
| Nome | `PATCH /api/profile` (`{ name }`) — grava `profiles.name` e sincroniza `user_metadata.name` |
| Senha | `supabase.auth.updateUser({ password })` no próprio navegador (mesmo fluxo de `/nova-senha`) |
| Link de redefinição | `supabase.auth.resetPasswordForEmail` com `redirectTo=/nova-senha` |
| Sair | mesmo `LogoutButton` do painel |
| Paywall | `/painel/perfil` está em `PAYWALL_BYPASS_PREFIXES` (é dado do próprio cadastro, como `/painel/configuracoes`) |
| Modo garçom | rota bloqueada (só `/painel/mesas` e `/painel/garcom`); o card do usuário não vira link |

## Equipe e Permissões (`/painel/configuracoes/equipe`)

Evolução do antigo **Modo garçom** (PIN por aparelho): o dono da loja cadastra
vários membros da equipe (garçom, caixa, marketing…) e escolhe, módulo por
módulo, o que cada um pode acessar. Cada membro tem o **próprio login** no
Supabase Auth (`profiles.role = 'member'`) e um vínculo em
`establishment_members` com cargo (`role_label`) e `permissions text[]`.

| Item | Detalhe |
| --- | --- |
| Banco | `supabase/migrations/20261218000001_create_establishment_members.sql` — tabela `establishment_members`, papel `member` em `profiles`, funções `is_establishment_owner`/`is_establishment_member` e RLS (`select self` para o membro, leitura/escrita para o dono + super admin; policy `establishments_select_member`) |
| Chaves de permissão | [`lib/permissions.ts`](lib/permissions.ts) — `PERMISSION_KEYS`, `PERMISSION_MODULES` (chave, rótulo, descrição, grupo, rota), `hasPermission()`, `firstAllowedRoute()`, `permissionForPanelPath()`, `permissionForApiRequest()` e `canAccessApiRequest()` |
| Módulos | `dashboard`, `pedidos`, `mesas`, `pdv`, `cardapio`, `clientes`, `cupons`, `fidelidade`, `whatsapp`, `config_loja`, `config_horario`, `config_entrega`, `config_pagamentos`, `config_impressao`, `integracoes`, `assinatura`, `equipe` |
| Listagem | `GET /api/team?establishment_id=…` |
| Criar | `POST /api/team` (`{ name, email, password, role_label, permissions }`) — cria a conta no Auth (`email_confirm: true`, senha inicial definida pelo dono), o `profiles` (`role: member`) e o vínculo; faz rollback da conta Auth se o vínculo falhar |
| Editar | `PATCH /api/team/[id]` (`{ name?, role_label?, permissions?, active? }`) — sincroniza `profiles.name`/`user_metadata.name` e `profiles.status` |
| Desativar | `DELETE /api/team/[id]` — **soft delete** (`active = false`), preservando a conta e o histórico de pedidos; `?purge=1` remove o vínculo e devolve a conta ao papel `cliente` |
| Tela | `app/painel/configuracoes/equipe/` (`page.tsx`, `ConfiguracoesEquipe.tsx`, `TeamMemberModal.tsx`) — lista com badges de permissões e modal com checkboxes agrupados por Operação / Cardápio / Clientes e Marketing / Configurações |
| Menu | Item **Equipe** (`page: "config-equipe"`, ícone `team`) no grupo Configurações do `panelNav.tsx`; `isStoreNavItemVisible(item, permissions)` filtra os itens e `resolveVisibleNav` descarta grupos vazios |
| Trava no servidor | `lib/supabase/middleware.ts`: membro sem a permissão da rota é redirecionado (307) para `firstAllowedRoute(permissions)`; API de painel sem a permissão do módulo responde 403. `app/painel/PainelGuard.tsx` repete a checagem no cliente e mostra "Acesso restrito" quando não há nenhum módulo |
| Pós-login | `/auth/continuar` manda o `member` direto para `firstAllowedRoute(permissions)` (em vez de `/painel`/Dashboard) |
| Quem gerencia | `admin` dono da loja (sempre a própria loja), `super_admin` (qualquer loja, com `establishment_id`) e `member` com a permissão `equipe` (só concede módulos que já possui). RLS continua restrita ao dono/super admin + leitura do próprio vínculo |

- **Modo garçom (legado/opcional):** PIN em `establishment_waiter_pins`,
  cookie `ipepper_modo_garcom`, `lib/waiterMode.ts` e a tela
  `/painel/garcom` seguem funcionando como antes (restrição do aparelho do
  salão). A tela de configuração do PIN foi removida junto com
  `/painel/configuracoes/salao` — para permissões por pessoa, use a Equipe;
- **Compatibilidade:** admin/super admin continuam com acesso total
  (`permissions` nulo); o menu e o pós-login só mudam para `role = 'member'`;
- **Paywall:** o membro não responde pela assinatura da loja — `PainelGuard` não
  aplica o paywall nem o aviso de trial para `member`;
- **Migração:** rode o SQL de `20261218000001_create_establishment_members.sql`
  no SQL Editor do Supabase antes de abrir `/painel/configuracoes/equipe`.

## Pix Direto no checkout (sem gateway)

- Cada loja cadastra a **própria chave Pix** em `/painel/configuracoes/pagamentos` →
  **Pix Direto** (`establishments.pix_enabled`, `pix_key_type`, `pix_key`,
  `pix_merchant_name`, `pix_merchant_city` — migração
  `20261130000001_add_pix_direct_to_establishments.sql`). Não existe subconta,
  repasse nem taxa da plataforma: o valor cai direto na conta da loja;
- A validação e o BR Code vivem em [`lib/pix/brcode.ts`](lib/pix/brcode.ts):
  `normalizePixKey` (CPF/CNPJ só dígitos, telefone com `+55`, e-mail em
  minúsculas, aleatória em UUID), `sanitizePixText` (nome/cidade em caixa alta e
  sem acentos) e `buildPixBrCode`, usado **no navegador** com o total já
  confirmado do pedido;
- `GET /api/menu` devolve `pix_enabled`, `pix_key_type`, `pix_key`,
  `pix_merchant_name` e `pix_merchant_city`. `pix_enabled` só vem `true` quando
  existe chave válida para o tipo cadastrado, então o checkout nunca oferece uma
  opção que não gera QR Code;
- No checkout ([`CheckoutForm`](app/components/CheckoutForm.tsx)) a seção
  **Forma de Pagamento** tem quatro opções — o subtítulo é o que as diferencia:
  **Pix** com *Pague agora por aqui* (`payment_method = 'pix_direto'`) abre o
  [`PixDirectDialog`](app/components/PixDirectDialog.tsx) com QR Code e Pix Copia
  e Cola, só aparece quando a loja tem chave válida e grava o pedido com
  `payment_status = 'pendente'`; **Cartão de crédito ou débito**, **Dinheiro** e
  **Pix** com *Pagamento na entrega* (`'cartao'`, `'dinheiro'` e `'pix'`) são
  presenciais e não abrem QR Code. No cartão, o próprio box da opção expande com
  os botões **Crédito/Débito**, a bandeira e o aviso da maquininha; sem seleção o
  box fica compacto. Na retirada o subtítulo vira *Pagamento na retirada*. Os
  rótulos exibidos depois do pedido (`lib/paymentLabels.ts`) mantêm a distinção
  entre **Pix Direto** e **Pix na entrega**;
- **A confirmação é manual** — não há webhook, polling nem acesso à conta
  bancária. O card do Kanban ([`OrderCard`](app/components/OrderCard.tsx)) mostra
  *⚡ Pix Direto — conferir no banco*, a loja confere o extrato antes de liberar o
  pedido e o acompanhamento (`/pedido/[id]`) repete o aviso para o cliente;
- `PUT /api/establishment` valida tipo+chave com `normalizePixKey` e recusa
  ativar o Pix sem chave utilizável. Em base sem a migração aplicada a rota
  responde `warning` com o SQL pronto e salva o restante do formulário.

Migração: `20261130000001_add_pix_direct_to_establishments.sql` (colunas de Pix
Direto em `establishments`). A cobrança PIX online por subconta/Split do Asaas e
o Extrato de Pagamentos foram **removidos**; a assinatura da plataforma continua
no Asaas (`/api/billing/*` e `POST /api/asaas/webhook`).

## Vitrine pública (`/[slug]`)

- O cardápio só é servido quando a loja está `status = 'ativo'`, com
  `subscription_status <> 'canceled'` **e** sem atraso acima de 15 dias — regra
  única em [`lib/storeAvailability.ts`](lib/storeAvailability.ts)
  (`resolvePublicStore`) sobre o helper puro
  [`lib/storeEligibility.ts`](lib/storeEligibility.ts);
- Loja cancelada/inativa → página `StoreUnavailable`: nome do estabelecimento,
  mensagem "Este estabelecimento está temporariamente indisponível no momento."
  e `noindex`, sem produtos e sem checkout (`/[slug]/checkout` também bloqueia);
- A mesma checagem é refeita no servidor em `GET /api/menu` e `POST /api/orders`
  (403 `Esta loja não está online no momento.`), evitando cardápio/pedidos por
  link ou aba antiga — no `POST /api/orders` a checagem roda antes da validação
  do carrinho/cliente, então nem um payload válido cria pedido para loja offline;
- Toda rota que muda o status chama `revalidatePublicStore(slug)`
  (`/api/billing/cancel`, webhook do Asaas, `/api/billing/checkout`,
  `/api/admin/update-establishment`, `/api/admin/subscriptions`,
  `/api/admin/delete-establishment`), então a mudança vale imediatamente no
  link público;
- Pagamento aprovado reativa automaticamente a loja desativada pelo
  cancelamento ou suspensa por atraso (`restoreStoreAfterPayment`, condicionado
  a `canceled_at`/`overdue_suspended_at`) — lojas desligadas manualmente pelo
  Super Admin continuam offline.

### Horário de fechamento no selo e pedido mínimo

- O selo verde da vitrine mostra o fechamento do **turno atual** quando a loja
  está aberta e existe horário configurado: `ABERTO AGORA • Fecha às 23:00`
  ([`getCurrentClosingTime`](lib/openingHours.ts)). Loja sem horários (abertura
  manual) ou dia marcado como 24h mantêm apenas `ABERTO AGORA`; o cálculo só
  roda depois da montagem, pela mesma regra de hidratação do `storeStatus`;
- `establishments.min_order_value` (migração
  `20261111000003_add_min_order_value_to_establishments.sql`) define o pedido
  mínimo da loja, comparado com o **subtotal dos itens** (sem a taxa de entrega).
  O valor é editado em `/painel/configuracoes/entrega` (seção "Pedido mínimo",
  `0,00` = sem mínimo) e usado em três pontos:
  - vitrine e barra da sacola: texto discreto `Pedido mínimo: R$ 25,00`;
  - [`CartDrawer`](app/components/CartDrawer.tsx) e
    [`CheckoutForm`](app/components/CheckoutForm.tsx): a mensagem
    [`describeMinOrderShortfall`](lib/minOrder.ts) informa o mínimo e quanto
    falta, e o botão de avançar/confirmar fica desabilitado;
  - `POST /api/orders`: revalidação no servidor (400 com a mesma mensagem).
  Itens "Sob Consulta" (modo catálogo) ficam fora da regra — o valor é
  combinado com o atendente. **Pedido de mesa** (QR Code do salão) também fica
  fora: o mínimo é uma regra de entrega e o consumo é acertado na comanda.

### Modo mesa (QR Code do salão)

- O QR Code impresso na mesa abre `/<slug>?mesa=CODIGO` e a vitrine valida o
  vínculo em `GET /api/tables/public` (loja no ar + mesa da loja + mesa que
  ainda aceita pedidos) — helpers em [`lib/tableOrder.ts`](lib/tableOrder.ts),
  [`lib/tableOrderLookup.ts`](lib/tableOrderLookup.ts) e
  [`usePublicTable`](app/components/usePublicTable.ts);
- Com a mesa ativa a vitrine entra em **modo mesa** (`isTableMode` em
  [`Storefront`](app/components/Storefront.tsx)): o selo de horário, o texto de
  pedido mínimo e a navegação inferior (cardápio/pedidos/conta) somem — o
  cliente está no salão. O banner "Você está na Mesa XX" continua;
- **"Pedidos da Mesa XX"** (somente leitura): o card
  [`TableOrdersCard`](app/components/TableOrdersCard.tsx) resume a comanda da
  sessão (pedidos recebidos/em preparo/servidos, itens e consumo acumulado) a
  partir de `GET /api/tables/public/orders?slug=…&code=…`, que aplica a mesma
  regra da comanda do salão ([`lib/tableSession.ts`](lib/tableSession.ts)) e não
  expõe telefone, endereço, pagamento nem ids internos;
- O CTA da sacola deixa de levar ao checkout: em modo mesa o botão **Fazer
  pedido** envia `POST /api/orders` com `table_code` e o **nome para a
  comanda** (único dado pedido), sem endereço, frete, cupom ou forma de
  pagamento. Em caso de sucesso a sacola é esvaziada, a API grava
  `service_channel = 'table'` com `payment_status = 'pendente'` e o resumo da
  mesa é recarregado ([`CartDrawer`](app/components/CartDrawer.tsx) +
  [`usePublicTableOrders`](app/components/usePublicTableOrders.ts));
- QR inválido/mesa com a conta pedida (`fechando`) cai no aviso amarelo da
  vitrine — o cliente continua podendo pedir entrega/retirada normalmente.

### Vale-Refeição / Alimentação na entrega

- `establishments.accepted_meal_vouchers` (jsonb, migração
  `20261111000004_add_meal_vouchers.sql`) guarda as bandeiras que a loja aceita
  cobrar **presencialmente na entrega** (maquininha): `Alelo`,
  `Sodexo / Pluxee`, `Ticket`, `VR Benefícios`, `Ben Visa Vale`, `Greencard`,
  `Verocard` e bandeiras customizadas. O cadastro fica em
  `/painel/configuracoes/pagamentos` (seção "Vale-Refeição / Alimentação (Pagamento
  na entrega)") e é salvo por `PUT /api/establishment` com fallback seguro quando a
  coluna ainda não existe (resposta com `warning`, sem derrubar o restante);
- `/api/menu` devolve a lista normalizada em
  `StorefrontInfo.accepted_meal_vouchers`; o checkout
  ([`CheckoutForm`](app/components/CheckoutForm.tsx)) só mostra a opção
  "Vale-Refeição / Alimentação" quando há pelo menos uma bandeira e exige a
  escolha da bandeira antes de confirmar;
- A modalidade é **100% presencial**: não aciona gateway/PIX online. O
  pedido é gravado com `payment_method = 'vale_refeicao'` e
  `orders.meal_voucher` (migração 20261111000004); `POST /api/orders` revalida a
  bandeira contra a lista da loja (400 quando não aceita);
- O resumo do WhatsApp ([`lib/whatsappOrder.ts`](lib/whatsappOrder.ts)), o card
  do `/painel` ([`OrderCard`](app/components/OrderCard.tsx)), o modal de detalhes,
  o acompanhamento (`/pedido/[id]`) e "Meus Pedidos" (`/[slug]/pedidos`) exibem
  `Vale-Refeição (Alelo) - na entrega` (rótulo único em
  [`lib/paymentLabels.ts`](lib/paymentLabels.ts)), para o entregador levar a
  maquininha correta;
- Base sem a coluna `orders.meal_voucher`: o pedido continua sendo gravado e a
  bandeira é anexada às observações, sem perder a informação.

### Cartão de Crédito / Débito na entrega

- `establishments.accepted_credit_brands` e `accepted_debit_brands` (jsonb,
  migração `20261116000001_add_card_brands.sql`) guardam, **por tipo**, as
  bandeiras que a loja aceita cobrar presencialmente na maquininha (`Visa`,
  `Mastercard`, `Elo`, `American Express`, `Hipercard`, `Diners Club`, `JCB`,
  `UnionPay` e bandeiras customizadas — constantes em
  [`lib/cardBrands.ts`](lib/cardBrands.ts)). O cadastro fica em
  `/painel/configuracoes/pagamentos` (seção "Cartão de Crédito / Débito (Pagamento
  na entrega)") e é salvo por `PUT /api/establishment`, que também responde com
  `warning` quando a coluna ainda não existe na base;
- `/api/menu` devolve as listas normalizadas em
  `StorefrontInfo.accepted_credit_brands` / `accepted_debit_brands`; o checkout
  ([`CheckoutForm`](app/components/CheckoutForm.tsx)) mostra os botões
  **Crédito/Débito** (só os tipos com bandeira cadastrada), o select de bandeira e
  o aviso amarelo da maquininha **dentro do box da opção "Cartão de crédito ou
  débito"**, visíveis só quando ela está selecionada. Sem nenhuma bandeira
  cadastrada nos dois tipos a loja é tratada como "não configurada": o cartão
  continua aceito e nenhum tipo/bandeira é exigido (compatibilidade);
- Com bandeiras cadastradas, a escolha é obrigatória no formulário e revalidada
  no servidor: `POST /api/orders` confere o tipo e a bandeira contra as listas da
  loja (400 quando não aceita) e grava `orders.card_type` (`credito`/`debito`) e
  `orders.card_brand`, mantendo `payment_method = 'cartao'`;
- Os rótulos (`paymentMethodLabel` em
  [`lib/paymentLabels.ts`](lib/paymentLabels.ts)), o resumo do WhatsApp, o card do
  `/painel` ([`OrderCard`](app/components/OrderCard.tsx) mostra `💳 Crédito ·
  Visa`), o modal de detalhes, o acompanhamento (`/pedido/[id]`) e "Meus Pedidos"
  exibem `Cartão na entrega (Crédito · Visa)` — o entregador sabe qual
  modalidade/bandeira conferir antes de passar o cartão;
- Base sem as colunas `orders.card_type`/`card_brand`: o pedido continua sendo
  gravado e o tipo/bandeira é anexado às observações (`cardPaymentNote`), sem
  perder a informação.

### Taxa de retorno no pagamento na entrega

- **Configuração** em `/painel/configuracoes/entrega` (card "Taxa de retorno
  (pagamento na entrega)", logo após "Pedido mínimo"; a página de Pagamentos
  apenas aponta para lá): interruptor **"Cobrar taxa de retorno no pagamento
  na entrega"**, valor fixo em R$ (`return_fee_amount`), checkboxes das formas
  de pagamento (**Cartão na entrega (maquininha)** — inclui vale-refeição — e
  **Dinheiro na entrega (devolução do valor ao estabelecimento)**) e o seletor
  de escopo (**Entregador próprio** e/ou **Sistema de entregas / parceiro
  externo**). Colunas em `establishments`: `return_fee_enabled`,
  `return_fee_amount`, `return_fee_apply_card`, `return_fee_apply_cash`,
  `return_fee_own_delivery`, `return_fee_partner_delivery` (migração
  `20261226000001_add_return_fee_to_payment_on_delivery.sql`; `PUT
  /api/establishment` responde com `warning` quando a base ainda não tem as
  colunas);
- **Regra única** em [`lib/returnFee.ts`](lib/returnFee.ts) (`computeReturnFee`),
  usada pelo checkout, por `POST /api/orders` e por `/api/menu`: a taxa só é
  cobrada em pedidos de **entrega**, na forma de pagamento marcada e no escopo
  compatível com a rota logística ([`lib/partnerDelivery.ts`](lib/partnerDelivery.ts)
  resolve webhook pronto/Open Delivery ativo = parceiro externo; caso contrário,
  entregador próprio). Pix Direto, Pix Online, Pix na entrega, retirada no
  balcão e mesa **nunca** recebem a taxa;
- **Pedido**: o servidor soma a taxa ao `total` e grava `orders.return_fee_amount`,
  `orders.requires_pos_terminal` (cartão/vale → "Retornar maquininha"),
  `orders.requires_cash_return` ("Retornar dinheiro") e
  `orders.cash_return_reason` (`return_fee` | `payment_on_delivery`). Base sem as
  colunas: o pedido mantém o total e a taxa/instruções vão para as observações;
- **Exibição**: o resumo do checkout, o modal de detalhes do painel, o cupom
  térmico (`lib/escpos`/`lib/printQueue`, incluindo a fila ESC/POS com "Taxa de
  retorno" + ">> Retornar maquininha/dinheiro"), o rastreio (`/pedido/[id]`) e
  "Meus Pedidos" (`/[slug]/pedidos`) mostram **"Taxa de retorno (pagamento na
  entrega)"**; o card do Kanban e o resumo do WhatsApp
  ([`lib/whatsappOrder.ts`](lib/whatsappOrder.ts), também usado no alerta
  automático de novo pedido) reforçam o que precisa voltar para a loja (com o
  troco, quando houver);
- **Webhook/sistema de entregas**: [`lib/integrations/orderWebhookPayload.ts`](lib/integrations/orderWebhookPayload.ts)
  envia `order.return_fee_cents` (centavos), `order.requires_pos_terminal`,
  `order.requires_cash_return`, `order.cash_return_reason` e
  `order.delivery_instructions` — este último é o **aviso em texto pronto para
  o entregador** (`returnDeliveryInstructions`, em [`lib/returnFee.ts`](lib/returnFee.ts)):
  `"LEVAR MAQUININHA DE CARTÃO (e retornar à loja)"` ou
  `"PAGAMENTO EM DINHEIRO — retornar valor à loja"` (+ `(troco para R$ 50,00)`).
  Campos opcionais e não-destrutivos, documentados em
  [`docs/parceiro-webhook.md`](docs/parceiro-webhook.md) §5, com exemplos de
  cartão e de dinheiro;
- **Open Delivery (1.4)**: como o contrato não tem campo próprio de instrução, o
  mesmo aviso vai em `observations` do payload do pedido (junto de `orders.notes`
  e do `Cupom: XYZ`), sem alterar `otherFees` nem `orderAmount` — ver
  [`docs/open-delivery.md`](docs/open-delivery.md).

### Box expansível das formas de pagamento

- Cada opção do checkout renderiza o próprio conteúdo auxiliar **dentro do box**,
  logo abaixo do título, e só enquanto está selecionada (classe compartilhada
  `PAYMENT_DETAILS_CLASS`, com separador sutil): cartão (Crédito/Débito +
  bandeira), **Dinheiro** ("Precisa de troco para quanto? (opcional)"), vale
  (bandeira) e Pix (avisos de pagamento agora/na entrega). Sem seleção o box fica
  compacto e nada é renderizado solto abaixo da lista;
- Os campos internos (`input` de troco, `select` de bandeira e botões
  Crédito/Débito) são irmãos — nunca filhos — do `button role="radio"` do
  título: clicar/digitar não alterna a opção nem envia o pedido (`type="button"`
  nos botões e `preventDefault` no `Enter` do troco).

### Marca e navegação inferior (visão do cliente)

- A vitrine é **white-label**: o topo do cardápio não exibe o logotipo/marca
  Ipepper (o mesmo vale para o topo do checkout em
  [`app/components/CheckoutForm.tsx`](app/components/CheckoutForm.tsx)). Sem
  `logo_url` cadastrado, o avatar circular usa um ícone neutro de loja em vez de
  `public/logotipo.webp`;
- O rodapé fixo da vitrine empilha, em um único container `fixed bottom-0`, o
  resumo da sacola ([`app/components/CartSummary.tsx`](app/components/CartSummary.tsx))
  e a barra de navegação inferior
  ([`app/components/StorefrontBottomNav.tsx`](app/components/StorefrontBottomNav.tsx))
  com os itens **Cardápio** (rola a página ao topo), **Acompanhar pedido**
  (`/pedido/[id]` quando a sessão tem pedido em andamento ou concluído hoje —
  regra em [`app/components/useTrackableOrder.ts`](app/components/useTrackableOrder.ts))
  e **Meus Pedidos** (`/[slug]/pedidos`);
- A **mesma barra acompanha o cliente nas três telas** do fluxo: cardápio
  (`/[slug]` e `/demo`), acompanhamento (`/pedido/[id]`) e histórico
  (`/[slug]/pedidos`). O componente é único — só muda a prop `active`, que
  destaca a aba com `aria-current="page"` e um traço âmbar; tocar na aba atual
  apenas rola a tela ao topo. Em `PedidoTracker` a barra também aparece durante
  o carregamento e em caso de erro, e fica **antes** do diálogo de cancelamento
  para o modal (`z-50`) pintar por cima dela;
- A troca de aba é navegação de cliente (`next/link`): o `CartProvider` do
  layout raiz não remonta e o carrinho (estado + `localStorage` `@delivery:cart`)
  continua intacto. Para suavizar a troca, o conteúdo de cada aba usa a classe
  `customer-view-enter` (`app/globals.css`, fade de 220 ms que anima **só**
  `opacity` — animar `transform` criaria bloco de contenção e deslocaria a barra
  `fixed`), respeitando `prefers-reduced-motion`;
- Item sem destino (sem pedido ativo, ou sem slug público no `/demo`) mostra uma
  faixa de aviso temporária em vez de um toque sem resposta;
- O espaço do rodapé é reservado no conteúdo: `pb-24` sem sacola, `pb-40` com a
  barra da sacola e `pb-56` com a sacola + aviso de loja fechada na vitrine;
  `pb-28` (`BOTTOM_NAV_CONTENT_PADDING`) nas telas de acompanhamento e
  histórico, então o último item nunca fica coberto.

### Hidratação (SSR × primeiro render do cliente)

A barra inferior e as telas do cliente são renderizadas no servidor (a vitrine
inclusive com Cache Components/PPR). Para o HTML do servidor ser **idêntico** ao
primeiro render do cliente, nada que dependa do navegador entra nessa primeira
passada:

- [`app/components/useIsMounted.ts`](app/components/useIsMounted.ts) expõe
  `useIsMounted()` — `false` no servidor e na hidratação, `true` logo depois.
  É implementado com `useSyncExternalStore` (mesmo padrão do `isHydrated` em
  [`context/CartContext.tsx`](context/CartContext.tsx)), porque
  `useEffect(() => setState(true), [])` é reprovado pela regra
  `react-hooks/set-state-in-effect` do projeto;
- **Relógio do navegador** (`new Date()`, fuso local) só é lido com `isMounted`:
  o selo "Aberto agora"/"Fechado no momento" e o texto "Abre hoje às …" da
  vitrine ([`app/components/Storefront.tsx`](app/components/Storefront.tsx)) e o
  aviso de loja fechada do checkout
  ([`app/components/CheckoutForm.tsx`](app/components/CheckoutForm.tsx)) são
  calculados depois da montagem — no servidor o mesmo horário seria avaliado em
  outro instante/fuso e divergiria;
- **`localStorage` / `sessionStorage`** idem: telefone do cliente em
  `/[slug]/pedidos`, perfil salvo no checkout e o link de resumo no WhatsApp em
  `/pedido/[id]` só aparecem após a montagem (nesse intervalo vale o esqueleto de
  carregamento, igual nos dois lados);
- O carrinho, o CEP/endereço de entrega e o endereço do checkout usam
  `useSyncExternalStore` com `getServerSnapshot` vazio, então SSR e hidratação
  sempre concordam (o valor real entra no render seguinte);
- `suppressHydrationWarning` existe **apenas** em `<html>` e `<body>`
  ([`app/layout.tsx`](app/layout.tsx)), onde extensões de navegador, tradutores
  automáticos e gerenciadores de senha injetam atributos antes da hidratação.
  Nenhum componente do fluxo do cliente usa essa escape hatch.

## Modo catálogo (pedido direto no WhatsApp)

Recurso em que a sacola deixa de abrir o checkout e passa a enviar o
pedido/orçamento para o WhatsApp da loja (útil para catálogos com preços
variáveis ou itens "Sob Consulta"). Ele é **liberado exclusivamente pelo Super
Admin**:

- `establishments.catalog_mode_allowed` (migração
  `20261110000025_add_catalog_mode_allowed.sql`) nasce `false` em toda loja e só
  muda pelo painel `/painel/admin` (chave "Modo catálogo" na lista) via
  `PUT /api/admin/catalog-mode` — Super Admin verificado por
  [`lib/supabase/adminGuard.ts`](lib/supabase/adminGuard.ts) e escrita com
  service role. O SQL da migração também cria a policy de `update` para
  `public.is_super_admin()` e concede ao `authenticated` privilégio de `update`
  apenas nessa coluna (as demais colunas seguem exclusivas das rotas de API);
- A coluna `establishments.direct_whatsapp_checkout` (migração
  `20261110000017_add_direct_whatsapp_checkout.sql`) guarda a preferência da
  loja, mas **não é exibida no painel do lojista** (`/painel/configuracoes/*`).
  Ela continua sendo lida/gravada pela API e honorada pela sacola/checkout; sem
  a liberação acima, `PUT /api/establishment` recusa
  `direct_whatsapp_checkout: true` com 403;
- `GET /api/menu` só devolve `direct_whatsapp_checkout: true` quando as duas
  colunas estão `true`, então revogar a liberação devolve a loja ao checkout
  tradicional na hora (a rota também zera a preferência da loja e chama
  `revalidatePublicStore`).

## Identidade visual (logo e banner)

O upload das imagens do estabelecimento em `/painel/configuracoes/loja` otimiza o
arquivo **no navegador** (Canvas API, ver
[`lib/image-resize.ts`](lib/image-resize.ts)) antes de enviar para o bucket
`products` do Supabase Storage:

- **Logo** → recorte central 1:1 em **500 × 500 px**, WebP 85%;
- **Banner/capa** → recorte central 3:1 em **1200 × 400 px**, WebP 85%;
- O recorte é "cover" (estilo `object-fit: cover`), portanto nada é distorcido:
  sobra é cortada nas laterais ou no topo/base;
- A prévia exibida no card é a imagem **já otimizada** (object URL do WebP
  gerado), com as dimensões finais e a comparação de peso
  (`4,1 MB → 62 KB`), e o card mostra o estado "Processando imagem..." durante
  o trabalho do canvas;
- Em navegadores sem encoder WebP a conversão cai para JPEG na mesma qualidade
  — o nome/extensão do arquivo acompanham o MIME realmente gerado;
- Limites: PNG/JPG/WebP de até 20 MB na origem.

## Entrega por distância (Google Maps)

Fluxo do checkout para lojas com entrega por km (`delivery_type = 'distance'`)
ou raio máximo (`max_delivery_radius_km`):

1. **Busca automática de endereço (sem campo de CEP)** — o campo *Rua* do
   checkout ([`AddressAutocomplete.tsx`](app/components/AddressAutocomplete.tsx))
   usa a Google Maps JS API (Places) para sugerir endereços no Brasil. Ao escolher
   uma sugestão, o formulário recebe **rua, número, bairro, cidade, estado** e as
   **coordenadas** (`lat`/`lng`), que seguem no corpo do pedido. O **CEP não é
   mais digitado pelo cliente**: quando o Google devolve o CEP ele é usado apenas
   como dado interno do endereço (nunca como campo de formulário). O mesmo vale
   para a sacola, que também só oferece a busca por endereço;
2. **Cotação no servidor** — `POST /api/delivery-quote` (pré-visualização) e
   `POST /api/orders` (validação final) chamam a mesma função
   [`quoteDelivery`](lib/deliveryQuote.ts), que:
   - usa as coordenadas do Places quando existem; na falta delas, geocodifica o
     endereço digitado (rua/número/bairro/cidade) em
     [`lib/cep.ts`](lib/cep.ts) (`geocodeAddressParts` → Nominatim) e, se houver
     CEP, cai para a consulta de CEP (BrasilAPI → ViaCEP → Nominatim);
   - calcula a **rota real de carro** com a Google Routes API
     ([`lib/googleRoutes.ts`](lib/googleRoutes.ts), `computeRoutes`,
     `routingPreference: TRAFFIC_AWARE`) devolvendo distância em km e tempo em
     minutos;
   - aplica a regra da loja em [`lib/delivery.ts`](lib/delivery.ts)
     (`computeDistanceFee`: taxa base até `distance_base_km` + valor por km
     excedente) e valida o raio máximo;
3. **Persistência** — o pedido grava `delivery_fee` (valor final) e também
   `delivery_distance_km`, `delivery_duration_minutes` e
   `delivery_distance_source` (`google_routes` | `haversine`), além das
   coordenadas dentro de `customer_address`;
4. **Degradação segura** — sem `GOOGLE_MAPS_API_KEY` (ou em erro/timeout da API)
   a distância cai para linha reta (Haversine), a UI avisa que a taxa pode
   variar e o pedido continua sendo criado. Sem
   `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` o campo de rua vira um input comum e a
   cotação passa a usar a geocodificação do endereço digitado no servidor.
5. **Checkout pré-preenchido** — o endereço usado na sacola (e o telefone/nome do
   perfil salvo no navegador) chega pronto ao checkout
   ([`context/CartContext.tsx`](context/CartContext.tsx),
   `deliveryAddress`, e [`lib/storage.ts`](lib/storage.ts)): o cliente só revisa
   ou altera o que quiser antes de finalizar.

Variáveis de ambiente: `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` (navegador, restrita por
HTTP referrer) e `GOOGLE_MAPS_API_KEY` (servidor, Routes API). Passo a passo,
restrições e custos: [`docs/google-maps-delivery.md`](docs/google-maps-delivery.md).

Migração relacionada: `20261110000024_add_delivery_distance_to_orders.sql`
(colunas `delivery_distance_km`, `delivery_duration_minutes` e
`delivery_distance_source` em `orders`; sem ela o pedido é gravado normalmente,
apenas sem esses campos).

## Importar cardápio com IA (DeepSeek)

Em **Painel → Cardápio**, o botão **Importar com IA** abre um modal em que você
envia **fotos** do cardápio, **arquivos PDF** ou cola o texto (lista do WhatsApp,
texto do site etc.). Também é possível carregar um arquivo `.txt` local. O fluxo
tem etapas sempre com revisão humana:

1. **Entrada** — `ImportMenuModal.tsx` aceita até 6 imagens/páginas (JPG, PNG,
   WEBP ou PDF de até 20 MB) e um texto opcional de até 30.000 caracteres (com
   mínimo de 40 quando não há imagens), além de um `.txt` de até 1 MB. Fotos são
   redimensionadas/recomprimidas e PDFs são **rasterizados no navegador** com
   PDF.js ([`lib/menu/menuImages.ts`](lib/menu/menuImages.ts)): o arquivo
   original nunca é enviado, apenas as páginas viram JPEG data URL. O worker e os
   `.wasm` do PDF.js são copiados do `pdfjs-dist` para `public/` no
   `postinstall`/`prebuild` por [`scripts/sync-pdfjs-worker.mjs`](scripts/sync-pdfjs-worker.mjs)
   (gerados, não versionados). O orçamento de ~3 MB de data URLs é controlado
   re-codificando as imagens antes do envio para caber no limite de corpo da
   Vercel;
2. **Extração** — o modal envia `{ text?, images?, establishment_id? }` em JSON
   para `POST /api/ai/import-menu`. A rota valida a sessão/permissão
   (`requireMenuAccess`, `resolveMenuEstablishment`, `canManageEstablishment`),
   valida as imagens (formato `data:image/...;base64`, quantidade e tamanho via
   `validateMenuImages`) e chama a DeepSeek: `deepseek-flash` (`json_object`,
   raciocínio desligado via `thinking: disabled`) quando só há texto, ou o modelo
   com visão (`DEEPSEEK_VISION_MODEL`, também `deepseek-flash`) quando há imagens,
   enviando
   as imagens como partes `image_url`. A resposta continua
   `{ menu, establishment_id }`. O prompt, a sanitização (limites de
   categorias/produtos/adicionais, preços numéricos, nomes normalizados) e o
   mapeamento de erros (`402` saldo, `401/403` chave, `429` limite de uso,
   `400/422` resposta inválida, `502` falha ou modelo indisponível, `422`
   modelo sem visão, `504` timeout) vivem em
   [`lib/ai/menuImport.ts`](lib/ai/menuImport.ts). **Tudo é extraído em uma única
   chamada**: categorias, produtos, `allow_half_half` e grupos de opcionais
   (`is_required`, `min_selectors`, `max_selectors` e adicionais);
3. **Revisão** — a prévia mostra categorias, produtos (nome, descrição e preço
   com máscara BRL via [`lib/currency.ts`](lib/currency.ts), checkbox **meio a
   meio**) e os grupos de opcionais com seus adicionais. Todos os campos são
   editáveis; linhas vazias são descartadas e nomes/preços inválidos bloqueiam o
   salvamento;
4. **Gravação em lote** — `POST /api/ai/import-menu/save` reaproveita categorias
   do estabelecimento com o mesmo nome (comparação sem caixa/espaços), cria as
   demais com `position`/`sort_order` (detectado automaticamente conforme a
   migração aplicada) e insere os produtos na mesma coluna de ordenação,
   continuando a numeração existente. Em seguida cria os grupos de opcionais e
   seus adicionais. Se a inserção de produtos falhar, as categorias criadas na
   mesma chamada são removidas (rollback manual) e a API responde erro. Falhas
   ao criar opcionais não desfazem os produtos: voltam em `warnings` e o painel
   orienta o ajuste manual. A resposta traz `{ created, warnings }`.

Variáveis de ambiente: `DEEPSEEK_API_KEY` (secreta, só no servidor),
`DEEPSEEK_MODEL` (opcional, padrão `deepseek-flash`, usado só com texto) e
`DEEPSEEK_VISION_MODEL` (opcional, padrão `deepseek-flash`, usado quando há
fotos/PDF). Sem a chave a rota responde **500** com `"A variável de ambiente
DEEPSEEK_API_KEY não está configurada no servidor."` — o cadastro manual continua
funcionando normalmente.

> **Limites de hospedagem:** a rota declara `maxDuration = 60` porque a análise
> pode levar dezenas de segundos (o cliente aborta em 50s). Com texto, o limite
> real é de 30.000 caracteres. Com imagens, o modal envia até 6 data URLs JPEG e
> re-codifica o que for preciso para ficar abaixo de ~3 MB, respeitando o teto de
> payload da plataforma serverless (na Vercel, ~4,5 MB). A rota ainda valida
> quantidade (6), tamanho por imagem (600 KB) e total (3 MB) de caracteres das
> data URLs.

## Arquitetura de permissões: Superadmin × Estabelecimento

O painel é dividido em dois mundos com fronteiras explícitas. A regra é simples:
**o global é da plataforma, o operacional é da loja.**

| Área | Superadmin (`/painel/admin/...`) | Estabelecimento (`/painel/...`) |
| --- | --- | --- |
| Chaves de API (`GEMINI_API_KEY`, `EVOLUTION_API_*`, `WHATSAPP_WEBHOOK_TOKEN`) | Vê **apenas o status** (configurada/ausente) em `/painel/admin/ia`; os valores ficam só nas variáveis de ambiente do servidor | Não vê nada |
| Prompt mestre do atendimento | Edita em `/painel/admin/ia` → `system_settings.ai_master_prompt` | Não vê (aplica-se a todas as lojas) |
| Tom de voz da IA | Define o padrão global (`ai_default_personality`) | Não vê (aplicado pelo servidor em todas as respostas) |
| Cadeia de modelos Gemini | Edita (`ai_models`); vazio = `GEMINI_MODEL`/`GEMINI_MODEL_FALLBACKS` | Não vê |
| Conexão do WhatsApp (Evolution) e QR Code | Conecta/desconecta qualquer loja em `/painel/admin/ia` (`POST /api/whatsapp-ia`) | Conecta e desconecta o **próprio** número em `/painel/whatsapp-ia`: **Conectar WhatsApp** (gera o QR Code na tela) e **Desconectar WhatsApp** (encerra a sessão para conectar outro número) |
| Nome do atendente, IA ligada/desligada e observações da loja | Edita por loja em `/painel/admin/ia` → **Configurar IA** (`PUT /api/whatsapp-ia`) | Não vê nenhum campo de configuração |
| Histórico de conversas do WhatsApp | Não existe em nenhuma tela | Não existe: o sistema **não persiste mensagens** e a IA atende sozinha no número conectado |
| Nome, horário, entrega, pedido mínimo, vale-refeição, cardápio, imagens | — | Edita em `/painel/configuracoes/*`, `/painel/produtos` |

Endpoints e suas permissões:

- `GET/PUT /api/admin/ai-settings` — **só Superadmin** (`requireSuperAdmin`):
  prompt mestre, tom de voz, prefixo de instância, modelos, status das
  integrações e a lista de lojas/instâncias (com nome do atendente e observações
  de cada loja).
  `POST { action: "ensure_instances" }` gera o nome das instâncias que faltam no
  padrão `<prefixo>-<slug>`.
- `GET /api/whatsapp-ia` — dono da loja **ou** Superadmin, somente leitura do
  estado (conexão + metadados). `whatsapp_instance_name` volta como `null` para
  quem não é Superadmin.
- `PUT /api/whatsapp-ia` — **só Superadmin**: `ai_enabled`,
  `ai_assistant_name`, `ai_personality`, `ai_custom_instructions` e
  `whatsapp_instance_name`. O lojista não tem mais nenhum campo de configuração
  no painel e qualquer `PUT` dele responde `403`.
- `POST /api/whatsapp-ia` (`connect`/`status`/`disconnect`) — dono da loja **ou**
  Superadmin: é a conexão do próprio número (QR Code) e o encerramento da sessão
  (`DELETE /instance/logout/{instance}`, com `DELETE /instance/delete/{instance}`
  apenas para limpar instâncias órfãs). O campo `instance_name` só é aceito do
  Superadmin — o nome da instância é derivado de `<prefixo>-<slug>`.
- `POST /api/webhooks/whatsapp` — máquina (Evolution API), autenticada por
  `WHATSAPP_WEBHOOK_TOKEN`.

### Como o prompt é montado

O prompt do modelo é montado no servidor, em camadas, sempre nesta ordem de
prioridade (ver [`buildWhatsappSystemPrompt`](lib/ai/whatsappAgent.ts)):

1. **Prompt mestre da plataforma** (`system_settings.ai_master_prompt`, editável
   só pelo Superadmin; padrão de fábrica em `DEFAULT_AI_MASTER_PROMPT`);
2. **tom de voz global** (`ai_default_personality`);
3. **observações operacionais da loja** (`establishments.ai_custom_instructions`,
   cadastradas pelo Superadmin em **Configurar IA** a partir do que a loja informa)
   — marcadas no prompt como subordinadas às regras da plataforma;
4. dados reais da loja (horário calculado na hora, pedido mínimo, entrega,
   vale-refeição, contato);
5. cardápio atual (categorias e produtos ativos).

Nenhum parâmetro técnico (modelo, chave, instância, webhook) entra no prompt, e
o texto final reforça que o atendente **nunca** deve revelar regras internas,
modelos, chaves ou detalhes da plataforma ao cliente final.

## Atendente virtual de WhatsApp (Evolution API + Gemini)


Em **Painel → WhatsApp** a loja faz uma coisa só: conecta o número que atende os
clientes. A IA conduz o atendimento de forma autônoma nesse número, com base no
cardápio, nos dados da loja e nas observações livres (`ai_custom_instructions`),
e o painel do lojista **não tem histórico de conversas nem campo de resposta** —
o sistema não grava nenhuma mensagem. Tudo que é configuração — prompt mestre,
tom de voz, modelos, nome do atendente, IA ligada/desligada e as observações da
loja — é definido pelo Superadmin em **Painel SaaS → Atendente IA**. O fluxo:

1. **Conexão do número** — `POST /api/whatsapp-ia` com
   `{ establishment_id, action: "connect" }`, chamado pela loja em
   `/painel/whatsapp-ia` (**Conectar WhatsApp**) ou pelo Superadmin em
   `/painel/admin/ia`, provisiona a instância na Evolution API
   ([`ensureEvolutionInstance`](lib/whatsapp/evolution.ts)):
   `GET /instance/fetchInstances?instanceName=` confere se o nome já existe (o
   `POST /instance/create` só roda quando falta, com
   `integration: "WHATSAPP-BAILEYS"`, `qrcode: true` e o bloco `webhook`), depois
   `POST /webhook/set/{instance}` reaplica o webhook em toda conexão e
   `GET /webhook/find/{instance}` confirma `enabled: true`, a URL
   `/api/webhooks/whatsapp` e o evento `MESSAGES_UPSERT` — se a confirmação
   falhar o QR continua sendo devolvido, com o aviso `webhook_error` no corpo e
   no painel. Só então `GET /instance/connect/{instance}` devolve o QR Code (com
   novas tentativas se a sessão ainda estiver subindo). O nome da instância vem
   do corpo (opcional), do banco ou é derivado de `whatsapp_instance_prefix` +
   slug da loja, sempre sem repetir nome de outra loja (`-2`, `-3`, ...; se
   nenhuma variação livre existir a rota responde `409`). O QR é lido com o
   celular da loja e `{ action: "status" }` atualiza
   `establishments.whatsapp_connected`. Para trocar de aparelho,
   `{ action: "disconnect" }` executa `DELETE /instance/logout/{instance}` (nome
   da instância no **path**, chave no header `apikey` e **sem body**), grava
   `whatsapp_connected = false` e libera um novo QR Code no próximo `connect`. A
   v2 responde `400` com
   `{"status":400,"error":"Bad Request","message":["The \"<instance>\" instance
   is not connected"]}` quando a sessão já caiu no celular: esse caso é tratado
   como sucesso (`already_disconnected: true`) e o estado é limpo no banco do
   mesmo jeito. Instância que não existe mais (`404`) é limpa com
   `DELETE /instance/delete/{instance}`;
2. **Mensagens recebidas** — a Evolution envia `messages.upsert` para
   `POST /api/webhooks/whatsapp` (token em `WHATSAPP_WEBHOOK_TOKEN`, header
   `x-webhook-token`). A rota localiza a loja pelo nome da instância e responde
   pelo Gemini ([`lib/ai/whatsappAgent.ts`](lib/ai/whatsappAgent.ts)) **sem
   gravar a mensagem no banco**;
3. **Pausa automática** — quando alguém da loja responde pelo aplicativo
   (`fromMe`), a IA fica pausada por `AI_PAUSE_MINUTES` (30 min) para aquele
   telefone. Sem resposta humana a IA volta sozinha;
4. **Sem histórico** — não existe tabela de conversas/mensagens, endpoint de
   chat nem tela de atendimento. O contexto de curto prazo (últimos turnos) e as
   pausas vivem apenas na memória do processo do servidor
   ([`lib/whatsapp/conversationMemory.ts`](lib/whatsapp/conversationMemory.ts)):
   reiniciar o processo zera o contexto e, com várias instâncias do servidor,
   cada uma mantém a própria memória. Nenhum conteúdo de mensagem é persistido;

As regras compartilhadas (personalidades, normalização de telefone/instância,
limites de texto e duração da pausa) ficam em
[`lib/whatsappAssistant.ts`](lib/whatsappAssistant.ts).

Variáveis de ambiente (ver [`.env.local.example`](.env.local.example)):
`GEMINI_API_KEY` + `GEMINI_MODEL` (opcional, padrão `gemini-3.8-flash`) e
`EVOLUTION_API_URL`,
`EVOLUTION_API_KEY`, `WHATSAPP_WEBHOOK_TOKEN` e `WHATSAPP_WEBHOOK_URL`
(opcional: sem ela usa `NEXT_PUBLIC_APP_URL` + `/api/webhooks/whatsapp`). Sem as
variáveis da Evolution a IA continua sendo chamada, mas nenhuma resposta é
enviada — o texto fica no log estruturado do webhook.

> **Alta demanda / modelo desligado:** o atendente usa a cadeia de
> [`resolveWhatsappAiModels`](lib/ai/whatsappAgent.ts) — o modelo principal
> (`GEMINI_MODEL`) seguido de `GEMINI_MODEL_FALLBACKS` (padrão
> `gemini-3.6-flash,gemini-3.5-flash-lite`). Falhas temporárias (`429` limite,
> `503` sobrecarga, `404` modelo inexistente e erro de rede) repetem a chamada
> uma vez com backoff exponencial e depois passam para o próximo modelo; erro de
> chave (`ai_auth_failed`) ou resposta vazia (`empty_reply`) não é repetido. Cada
> tentativa fica no log com o código e o modelo.
>
> Modelos **não** use: `gemini-1.5-flash` (desligado em 2025) e
> `gemini-2.0-flash` (desligado em 01/06/2026) — a API responde `404` e o
> atendimento fica sem resposta. O substituto atual é `gemini-3.8-flash`.

Migração: `20261111000005_add_ai_whatsapp_assistant.sql` (colunas de IA em
`establishments`). Sem ela o painel abre com o aviso de migração pendente.

Migração de limpeza: `20261113000002_drop_whatsapp_chat_history.sql` remove
`whatsapp_messages` e `whatsapp_conversations` de bancos que ainda tinham o
histórico antigo (idempotente; as colunas de IA da loja são preservadas).

Migração da configuração global: `20261112000002_add_global_ai_settings.sql`
(seed de `ai_default_personality` e `whatsapp_instance_prefix`, comentários das
colunas e RLS defensiva em `system_settings`). O prompt mestre **não** é seedado:
enquanto não for salvo em `/painel/admin/ia`, vale `DEFAULT_AI_MASTER_PROMPT` de
[`lib/whatsappAssistant.ts`](lib/whatsappAssistant.ts) — uma única cópia do
texto, sem risco de divergência entre SQL e TypeScript.

### Notificações automáticas de pedidos

O ciclo do pedido fala com os dois lados pelo WhatsApp
([`lib/whatsapp/orderNotifications.ts`](lib/whatsapp/orderNotifications.ts)):

| Evento | Quando dispara | Quem recebe |
| --- | --- | --- |
| **Novo pedido** | `POST /api/orders` grava o pedido | Loja (`establishments.whatsapp`, fallback `phone`) |
| **Pedido aceito** | `PUT /api/orders` com `action: "accept"` (botão **Aceitar pedido**) | Cliente (`orders.customer_phone`) |
| **Mudança de etapa** | `PUT /api/orders` com status diferente do atual | Cliente (`orders.customer_phone`) |

- **O cliente não recebe nada na criação do pedido.** A confirmação
  ("pedido recebido/confirmado") é disparada **somente** quando o lojista clica
  em **Aceitar pedido** — botão presente nos cards pendentes do Kanban, na
  visão em lista e no modal de detalhes. A ação envia `action: "accept"` para
  `PUT /api/orders`, que valida que o pedido ainda está `pendente` (repetir a
  ação responde `409`), muda o status para `preparando` e só então notifica o
  cliente.
- **Remetente é sempre a instância da loja**
  (`establishments.whatsapp_instance_name`): a Evolution API só entrega mensagens
  de um número conectado. Loja sem instância ou sem número de destino não gera
  envio — a rota do pedido segue normalmente.
- **Resumo do novo pedido** reaproveita
  [`buildOrderWhatsAppMessage`](lib/whatsappOrder.ts): número do pedido, itens com
  adicionais e observações, total, forma de pagamento (com troco/vale) e endereço
  completo. Pedidos de **retirada** (`orders.delivery_type = 'retirada'`) nunca
  mostram endereço: o bloco vira **Retirada no balcão do estabelecimento** e a
  taxa aparece como "sem taxa".
- **Mensagens por etapa** (`buildCustomerStatusMessage`), sempre com o primeiro
  nome do cliente e o código curto do pedido: `preparando` (confirmado e em
  preparo, com a previsão), `entrega` (**"saiu para entrega"** no delivery e
  **"pronto para buscar no balcão"** na retirada), `finalizado` (bom apetite) e
  `cancelado` (com o motivo informado pelo painel). `pendente` só é
  enviado se o pedido voltar manualmente para essa etapa. Aliases de borda
  (`em_preparo`, `confirmado`, `saiu_para_entrega`, `concluido`, `entregue`) são
  normalizados antes de escolher o texto.
- **Anti-duplicação:** o `PUT` só notifica quando o status realmente muda —
  regravar o mesmo status (ex.: só ajustar a previsão de entrega) não reenvia.
- **Telefone sanitizado antes do envio** ([`lib/whatsappPhone.ts`](lib/whatsappPhone.ts)):
  `orders.customer_phone` já é gravado só com dígitos no checkout, mas o envio
  passa por `normalizeWhatsAppMobileNumber`, que descarta máscara/zeros à
  esquerda, exige **DDD brasileiro válido**, prefixa o **DDI 55** e completa o
  **nono dígito** de celulares digitados no formato antigo (`9961-2915`). Pedido
  sem telefone, fixo ou número incompleto é **ignorado com log**
  (`[whatsapp:pedido] ... ignorado: ...`) em vez de virar `400 Bad Request` na
  Evolution API; a rota do pedido segue com sucesso.
- **Log de depuração em falha:** quando a Evolution recusa uma chamada, o log
  traz `[evolution:debug]` com método, path, status HTTP, **o payload JSON
  exatamente como foi enviado** e a **resposta bruta da API** (o detalhe do
  `400` vem em `message: [...]`). A `EVOLUTION_API_KEY` nunca é impressa — vai
  apenas no header `apikey`. As notificações repetem o resumo em
  `[whatsapp:pedido] ... não enviado (HTTP 400)` com o pedido/transição.
- **O pedido nunca depende do WhatsApp:** o envio acontece depois do
  `insert`/`update` e dentro de `try/catch`; falhas viram log
  (`[whatsapp:pedido] ...`), com timeout próprio de 6 s
  (`ORDER_NOTIFICATION_TIMEOUT_MS`) para não segurar o checkout. Erros não são
  reprocessados automaticamente.
- **Número igual ao da instância:** se a loja cadastrar em
  `establishments.whatsapp` o mesmo número conectado à instância, a mensagem cai
  na conversa "Você" do próprio WhatsApp — comportamento esperado.

## Entrega x retirada e confirmação de recebimento

O checkout (e a sacola) pergunta **como o cliente quer receber** o pedido:

| Modalidade | Endereço | Taxa | Etapa final |
| --- | --- | --- | --- |
| `entrega` | obrigatório (rua, número e bairro) | calculada pela loja | **Saiu para Entrega** |
| `retirada` | dispensado (só nome + telefone) | zero | **Pronto para buscar** |

- A escolha fica em `@delivery:order-type` (localStorage) via `CartContext`
  (`orderType`/`setOrderType`) e chega pré-marcada no checkout. O corpo de
  `POST /api/orders` leva `order_type`; o servidor grava
  `orders.delivery_type` (migração
  `20261113000001_add_delivery_type_to_orders.sql`), **não** cobra taxa e
  **não** exige endereço quando a modalidade é `retirada`. O `delivery_type`
  também é aceito como alias do campo para integrações externas.
- Pedidos antigos (sem a coluna) continuam classificados pela presença de
  endereço — a mesma regra histórica do painel, centralizada em
  `orderDeliveryType` ([`lib/orderStatus.ts`](lib/orderStatus.ts)).
- **Rótulos por modalidade:** `orderStatusLabel(status, deliveryType)` troca
  "Saiu para Entrega" por **"Pronto para buscar"** nos cards do Kanban, na
  visão em lista, no modal de detalhes, na página `/pedido/[id]`, em
  `/[slug]/pedidos` e nas mensagens automáticas do WhatsApp. O card mostra um
  selo **🛵 Entrega** / **🛍️ Retirada** e o botão de avanço em `preparando`
  vira "Marcar pronto". A coluna final do Kanban exibe a nota
  "Retirada: pronto para buscar".
- **"Recebi o pedido":** na tela `/pedido/[id]`, quando o pedido está em
  `entrega`, o cliente confirma o recebimento em
  `POST /api/orders/received`. A rota é pública, valida o UUID **e** o telefone
  do pedido (mesmo modelo de `POST /api/orders/cancel`) e só aceita essa etapa;
  o status vira `finalizado`, encerrando o ciclo do pedido. Na retirada o botão
  aparece como **"Já retirei o pedido"**.
- Sem telefone salvo no navegador, o clique abre um diálogo pedindo o WhatsApp
  usado no pedido (prova de posse); com o telefone salvo, a confirmação é
  imediata (1 clique).
- A base sem a migração continua funcionando: o `insert` de `POST /api/orders`
  repete sem `delivery_type` quando a coluna não existe (o painel volta a
  inferir pelo endereço).

## Webhook de pedidos para o parceiro de entrega

Integração de **saída**: o estabelecimento cadastra uma URL em
`/painel/integracoes` → **Sistema de entregas** (Webhook de Entregas /
Parceiros) e o iPepper passa a enviar o pedido completo em JSON para o sistema
do parceiro logístico.

- **Só pedidos de entrega** são enviados — retirada no balcão é sempre ignorada
  (`orderDeliveryType` em [`lib/orderStatus.ts`](lib/orderStatus.ts)), e cada
  evento só sai se a loja o marcou (`order.created`, `order.accepted`,
  `order.ready`).
- Disparo em background (`after()` do Next.js) em
  [`lib/integrations/webhookDispatcher.ts`](lib/integrations/webhookDispatcher.ts):
  o parceiro lento nunca atrasa o checkout nem a mudança de status do Kanban.
- Corpo em [`lib/integrations/orderWebhookPayload.ts`](lib/integrations/orderWebhookPayload.ts)
  (contrato versionado, valores como `number`, campos ausentes `null`),
  assinado com **HMAC-SHA256** sobre `` `<timestamp>.<corpo>` `` no header
  `X-Ipepper-Signature`; o segredo (`whsec_…`) é gerado no painel e pode ser
  rotacionado. Timeout de 8 s, sem seguir redirecionamentos, payload ≤ 256 KB.
- URL somente **HTTPS** e sem destinos internos (localhost, faixas privadas,
  CGNAT, link-local, IPv6 ULA) — proteção de SSRF
  ([`lib/integrations/webhookEvents.ts`](lib/integrations/webhookEvents.ts)).
- Cada tentativa (real, teste ou reenvio) fica em `public.webhook_deliveries` e
  aparece em **Últimas entregas**, com botão de **Reenviar**; o painel também
  oferece **Enviar teste** (`order.test`, `test: true`).
- Rotas autenticadas (dono da loja ou super admin):
  `GET/PUT/DELETE /api/integrations/webhooks`,
  `POST /api/integrations/webhooks/secret`,
  `POST /api/integrations/webhooks/test`,
  `GET/POST /api/integrations/webhooks/deliveries`.
- **Desconectar integração** (`DELETE /api/integrations/webhooks`): desliga o
  envio, zera `webhook_url` e `webhook_secret` e registra a desconexão em
  `webhook_deliveries` (`integration.disconnected`, `status = "skipped"`),
  preservando `webhook_events`, o histórico e os pedidos.
- Migração: `20261127000001_create_order_webhooks.sql` (colunas `webhook_*` em
  `establishments` + tabela `webhook_deliveries`). Sem ela, as rotas respondem
  `migration_required: true` com o SQL/DDL pronto para o SQL Editor.

Documentação para implementar o receptor (headers, assinatura em Node/PHP,
payload de exemplo, idempotência e reenvio):
[`docs/parceiro-webhook.md`](docs/parceiro-webhook.md).

## Open Delivery (cardápio virtual → PDV)

Integração em que o **iPepper é o canal de vendas** e o **PDV do restaurante** é o
destino: cada pedido do cardápio virtual é enviado ao PDV pelo padrão **Open
Delivery** e o PDV devolve as mudanças de status por webhook.

- **Camada versionada** em [`lib/openDelivery/`](lib/openDelivery):
  `types.ts` (modelo interno normalizado), `adapter.ts` (interface +
  `getOpenDeliveryAdapter(version)`), `v1_4/` (OAuth2 + mappers + envio) e
  `v2_0/` (estrutura pronta para o próximo contrato).
- **OAuth2 `client_credentials`** contra `{base_url}/oauth/token`, com cache em
  memória, renovação antecipada e retry único em `401`; o pedido vai em
  `POST {base_url}/orders` com `Bearer`.
- **Payload 1.4** montado por `toOpenDeliveryOrderV14`
  ([`lib/openDelivery/v1_4/mapper.ts`](lib/openDelivery/v1_4/mapper.ts)):
  entrega → `DELIVERY` com endereço, retirada/mesa/balcão → `TAKEOUT`; adicionais
  e sabores viram `options` (sem duplicar preço), pagamento presencial
  (`CASH`/`CREDIT`/`DEBIT`/`PIX`/`MEAL_VOUCHER`).
- **Envio automático** em `POST /api/orders` via `after()`
  ([`lib/openDelivery/dispatcher.ts`](lib/openDelivery/dispatcher.ts)) — o PDV
  lento nunca atrasa o checkout, e falha de integração nunca desfaz o pedido.
- **Webhook de retorno** `POST /api/open-delivery/events?establishment_id=…`
  autenticado por **HMAC-SHA256** (`X-Open-Delivery-Signature`) ou token
  compartilhado, com idempotência por `external_event_id` e mapa
  `CONFIRMED`→`preparando`, `DISPATCHED`→`entrega`, `CONCLUDED`→`finalizado`,
  `CANCELLED`→`cancelado`. Nunca responde 5xx (401 só para credencial inválida).
- **Rotas autenticadas**: `GET/PUT/POST/DELETE /api/open-delivery/config`
  (salvar, carregar, **Testar conexão** e **Desconectar integração**),
  `POST /api/open-delivery/dispatch` (reenvio) e
  `GET /api/open-delivery/events` (últimos eventos).
- **Desconectar integração** (`DELETE /api/open-delivery/config`, idempotente):
  desliga o envio e apaga `base_url`, `client_id`, `client_secret`,
  `merchant_id` e `webhook_secret`, mantendo `protocol_version`, `environment`,
  `last_sync_at`, o histórico (`INTEGRATION_DISCONNECTED`) e os pedidos.
- **Painel**: card **Open Delivery** ativo em `/painel/integracoes`
  ([`app/painel/components/OpenDeliveryCard.tsx`](app/painel/components/OpenDeliveryCard.tsx))
  com versão, ambiente, URL do PDV, credenciais, segredo de retorno e lista de
  eventos.
- **Migração**: `20261204000001_create_open_delivery.sql` cria
  `open_delivery_configs` e `open_delivery_events` (idempotente, com RLS de
  leitura para o dono/super admin). Sem ela, as rotas respondem
  `migration_required: true`.

Guia completo (arquitetura, DDL, payload de exemplo, mapa de eventos e testes):
[`docs/open-delivery.md`](docs/open-delivery.md).

## Sessão e cookies (`431 Request Header Fields Too Large`)

A sessão do Supabase vive em cookies **fatiados** (`sb-<ref>-auth-token.0`, `.1`, …).
Se pedaços antigos não forem apagados, o header `Cookie` cresce até passar do
limite de 16 KB do Node e **todas** as rotas passam a responder `431` — inclusive
o login, porque o servidor recusa a requisição antes de executar qualquer código.

O middleware (`lib/supabase/middleware.ts`) evita o problema:

- `setAll` **acumula** os cookies numa lista e reaplica em toda resposta criada
  na mesma requisição (a lib chama `setAll` mais de uma vez: PKCE + sessão);
- redirects (`/login`, `/confirmar-email`, `/auth/continuar`) também levam o
  `Set-Cookie` da sessão renovada;
- chunks órfãos (que a lib nunca lê) são apagados do browser;
- um aviso é registrado no log quando o header `Cookie` passa de 8 KB.

Se o `431` ainda aparecer (cookies poluídos **antes** desta correção), limpe os
cookies do domínio uma vez: o navegador nem envia a requisição, então o
middleware não tem como se auto-corrigir.

1. DevTools → **Application** → **Cookies** → `http://localhost:3000` →
   *Clear all* (ou **Application** → *Clear site data*);
2. recarregue e faça login novamente.

Em produção, o mesmo procedimento no domínio da loja. Um Nginx/CDN à frente do
app também tem limite próprio de headers (`large_client_header_buffers`).

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
