/**
 * POST /api/webhooks/whatsapp — recebe os eventos da Evolution API e opera o
 * atendente virtual de IA.
 *
 * Evento tratado: `messages.upsert` (mensagem nova na instância da loja).
 * Demais eventos (`connection.update`, `qrcode.updated`, …) são confirmados
 * com 200 e ignorados.
 *
 * Regras (ver `lib/whatsappAssistant.ts`):
 *  - grupos, listas de transmissão, status e canais são ignorados;
 *  - `key.fromMe = true` NUNCA gera resposta (evita loop infinito). A Evolution
 *    entrega esse evento também para as mensagens enviadas pela própria API:
 *    o eco das respostas da IA é ignorado (`from_me_echo`, sem pausar nada) e
 *    apenas uma mensagem digitada pela loja no app pausa a IA por 30 min
 *    (`human_takeover`, `lib/whatsapp/conversationMemory.ts`);
 *  - sem `ai_enabled` ou com a IA pausada, nenhuma resposta é enviada;
 *  - com a IA ativa: contexto recente + cardápio + dados da loja →
 *    `lib/ai/whatsappAgent` → resposta enviada pelo WhatsApp.
 *
 * **Privacidade:** nenhuma mensagem (enviada ou recebida) é gravada no banco.
 * O contexto de curto prazo e a pausa da IA vivem apenas na memória do processo
 * do servidor — ver `lib/whatsapp/conversationMemory.ts`. Por isso o painel não
 * tem histórico de conversas: o lojista acompanha o WhatsApp pelo aplicativo.
 *
 * O prompt é montado em camadas: prompt mestre global + tom de voz global
 * (`getGlobalAiSettings()`, editáveis só pelo Superadmin em `/painel/admin/ia`)
 * e, por cima do contexto da loja, apenas as observações operacionais que o
 * lojista escreveu (`ai_custom_instructions`). A loja nunca define regras do
 * atendimento nem parâmetros técnicos.
 *
 * Segurança: quando `WHATSAPP_WEBHOOK_TOKEN` está definido, o header
 * `x-webhook-token` (ou `?token=`) precisa coincidir — comparação em tempo
 * constante. Sem a variável, o endpoint aceita o evento (a Evolution não envia
 * token por padrão) e apenas registra um aviso no log.
 *
 * A loja é resolvida por `establishments.whatsapp_instance_name` (único).
 * Resposta é sempre 200 para eventos válidos: erro de IA ou de envio não deve
 * gerar reentrega infinita pela Evolution (ficam no log).
 */

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getGlobalAiSettings } from "@/lib/ai/globalAiSettings";
import {
  buildWhatsappHistory,
  buildWhatsappSystemPrompt,
  generateWhatsAppReply,
  resolveWhatsappAiModels,
  WhatsappAgentError,
  type WhatsappAgentCategory,
  type WhatsappAgentProduct,
  type WhatsappAgentStore,
} from "@/lib/ai/whatsappAgent";
import { createAdminClient } from "@/lib/supabase/server";
import {
  conversationTurns,
  isAiPausedForPhone,
  isAssistantReplyEcho,
  pauseAiForPhone,
  rememberAssistantReply,
  rememberConversationTurn,
} from "@/lib/whatsapp/conversationMemory";
import { normalizeCustomerPhone } from "@/lib/whatsappAssistant";
import {
  isIgnoredWhatsappJid,
  isWhatsappLid,
  resolveWhatsappNumber,
  sendWhatsappText,
} from "@/lib/whatsapp/evolution";

/**
 * Roda no runtime Node (crypto + SDK do Gemini). Sem segment config: o projeto
 * usa `cacheComponents`, onde `runtime`/`dynamic` não são permitidos — a rota já
 * é dinâmica por ler headers e o corpo da requisição.
 */

/** Tamanho máximo de um turno guardado na memória (mesmo limite do envio). */
const MAX_TURN_LENGTH = 4000;

/** Limite do texto impresso no log (mantém os logs objetivos e curtos). */
const MAX_LOG_TEXT_LENGTH = 300;

/** Colunas da loja usadas no prompt do atendente (parte estável). */
const ESTABLISHMENT_BASE_COLUMNS = [
  "id",
  "name",
  "slug",
  "description",
  "phone",
  "whatsapp",
  "status",
  "opening_hours",
  "min_order_value",
  "accepted_meal_vouchers",
  "delivery_type",
  "delivery_fee",
  "estimated_delivery_time_min",
  "estimated_delivery_time_max",
  "ai_enabled",
  "ai_assistant_name",
  "ai_personality",
  "ai_custom_instructions",
  "whatsapp_instance_name",
];

/**
 * Colunas da loja usadas no prompt do atendente.
 *
 * As bandeiras de cartão (migração 20261116000001) ficam no fim da lista: se a
 * base ainda não tiver as colunas, o webhook refaz o select com
 * `ESTABLISHMENT_BASE_COLUMNS` e o atendente continua respondendo (apenas sem
 * confirmar bandeiras de cartão).
 */
const ESTABLISHMENT_COLUMNS = [
  ...ESTABLISHMENT_BASE_COLUMNS,
  "accepted_credit_brands",
  "accepted_debit_brands",
].join(", ");

/** Select de reserva quando a migração das bandeiras de cartão está pendente. */
const ESTABLISHMENT_COLUMNS_LEGACY = ESTABLISHMENT_BASE_COLUMNS.join(", ");

/** Loja resolvida pela instância. */
interface EstablishmentRow extends WhatsappAgentStore {
  id: string;
  status?: string | null;
  ai_enabled?: boolean | null;
  whatsapp_instance_name?: string | null;
}

/** Chave da mensagem no payload da Evolution. */
interface EvolutionMessageKey {
  remoteJid?: string | null;
  /** Alternativa ao `@lid` (Evolution API v2.4 / Baileys 7). */
  remoteJidAlt?: string | null;
  /** Alternativa ao `@lid` em mensagens de grupo (Baileys 7). */
  participantAlt?: string | null;
  /** Número real do remetente em builds com LID (Baileys 7). */
  senderPn?: string | null;
  fromMe?: boolean | null;
  id?: string | null;
  participant?: string | null;
}

/** Conteúdo da mensagem (varia por tipo do WhatsApp). */
interface EvolutionMessageContent {
  conversation?: string | null;
  extendedTextMessage?: { text?: string | null } | null;
  imageMessage?: { caption?: string | null } | null;
  videoMessage?: { caption?: string | null } | null;
  documentMessage?: { caption?: string | null; fileName?: string | null } | null;
  buttonsResponseMessage?: { selectedDisplayText?: string | null } | null;
  templateButtonReplyMessage?: { selectedDisplayText?: string | null } | null;
  listResponseMessage?: {
    title?: string | null;
    singleSelectReply?: { selectedRowId?: string | null } | null;
  } | null;
}

/** Item de `data` em `messages.upsert`. */
interface EvolutionMessageData {
  key?: EvolutionMessageKey | null;
  pushName?: string | null;
  message?: EvolutionMessageContent | null;
  messageType?: string | null;
  messageTimestamp?: number | string | null;
  instanceName?: string | null;
}

/** Payload do webhook (campos usados; o resto é ignorado). */
interface EvolutionWebhookPayload {
  event?: string | null;
  instance?: string | null;
  instanceName?: string | null;
  data?: EvolutionMessageData | EvolutionMessageData[] | null;
}

/** Objeto JSON seguro (sem `any`). */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Corta o texto para o log (quebras de linha viram espaço). */
function truncateLogText(value: string): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length <= MAX_LOG_TEXT_LENGTH
    ? single
    : `${single.slice(0, MAX_LOG_TEXT_LENGTH)}… (${single.length} caracteres)`;
}

/**
 * O evento é `messages.upsert`?
 *
 * A v2 entrega `event: "messages.upsert"`; instalações v1/webhooks antigos
 * usam `MESSAGES_UPSERT`. Os dois formatos são aceitos (caixa ignorada).
 */
function isMessagesUpsertEvent(event: string): boolean {
  // `messages.upsert` (v2) e `MESSAGES_UPSERT` (v1/webhooks antigos) viram a
  // mesma string depois de minúsculas + `_` → `.`.
  const normalized = event.trim().toLowerCase().replace(/_/g, ".");
  return normalized === "messages.upsert";
}

/**
 * Número alternativo ao `@lid` informado pela Evolution (v2.4 / Baileys 7).
 *
 * O número real de um contato migrado para LID vem em `key.remoteJidAlt`
 * (`5517...@s.whatsapp.net`); builds mais novos também usam `participantAlt`
 * e `senderPn`. Devolve `""` quando o payload não traz nenhum alternativo.
 */
function resolveAltJid(key: Record<string, unknown> | null): string {
  for (const field of ["remoteJidAlt", "participantAlt", "senderPn"]) {
    const value = key?.[field];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Destino do evento: JID bruto, alternativo ao LID e JID efetivo. */
interface ResolvedRecipient {
  /** `key.remoteJid` exatamente como veio no payload. */
  raw: string;
  /** Número real alternativo (`remoteJidAlt`/`participantAlt`/`senderPn`). */
  alt: string;
  /** JID efetivo: o alternativo quando o bruto é `@lid`. */
  jid: string;
}

/**
 * Resolve o destino de uma mensagem.
 *
 * Na v2.4 (Baileys 7) contatos migrados para LID chegam com
 * `key.remoteJid = "<id>@lid"` e o número real em `key.remoteJidAlt`
 * (`...@s.whatsapp.net`): `jid` devolve o alternativo nesse caso. `raw` e
 * `alt` são preservados para o log e para `resolveWhatsappNumber`, que decide
 * o `number` real do envio (nunca um `@lid`).
 */
function resolveRecipient(key: Record<string, unknown> | null): ResolvedRecipient {
  const raw = typeof key?.remoteJid === "string" ? key.remoteJid.trim() : "";
  const alt = resolveAltJid(key);
  const jid = isWhatsappLid(raw) && alt ? alt : raw;
  return { raw, alt, jid };
}

/**
 * Confere o token compartilhado. Sem `WHATSAPP_WEBHOOK_TOKEN` configurado o
 * evento é aceito (comportamento padrão da Evolution) — configure a variável e
 * o header `x-webhook-token` no painel da Evolution para bloquear chamadas
 * externas.
 */
function isAuthorized(request: Request): boolean {
  const expected = (process.env.WHATSAPP_WEBHOOK_TOKEN ?? "").trim();
  if (!expected) return true;

  const url = new URL(request.url);
  const provided =
    request.headers.get("x-webhook-token")?.trim() ||
    request.headers.get("apikey")?.trim() ||
    url.searchParams.get("token")?.trim() ||
    "";

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Texto enviado pelo cliente (conversa, texto estendido ou legenda de mídia). */
function extractMessageText(message: unknown): string {
  const content = asRecord(message);
  if (!content) return "";

  const candidates: unknown[] = [
    content.conversation,
    asRecord(content.extendedTextMessage)?.text,
    asRecord(content.imageMessage)?.caption,
    asRecord(content.videoMessage)?.caption,
    asRecord(content.documentMessage)?.caption,
    asRecord(content.buttonsResponseMessage)?.selectedDisplayText,
    asRecord(content.templateButtonReplyMessage)?.selectedDisplayText,
    asRecord(content.listResponseMessage)?.title,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

/** Normaliza `data` (objeto ou lista) em uma lista de mensagens. */
function toMessageDataList(payload: EvolutionWebhookPayload): EvolutionMessageData[] {
  if (Array.isArray(payload.data)) return payload.data;
  const single = asRecord(payload.data) as EvolutionMessageData | null;
  return single ? [single] : [];
}

/** Nome da instância informado pelo evento (varia entre versões da Evolution). */
function extractInstanceName(payload: EvolutionWebhookPayload): string {
  const fromPayload = String(payload.instance ?? payload.instanceName ?? "").trim();
  if (fromPayload) return fromPayload;

  // Alguns builds da v2 repetem o nome da instância dentro de `data`.
  const first = toMessageDataList(payload)[0];
  return String(first?.instanceName ?? "").trim();
}

/** Resultado do processamento de uma mensagem (vai na resposta do webhook). */
interface HandledMessage {
  phone?: string;
  skipped?: string;
  replied?: boolean;
  error?: string;
}

/**
 * Monta o prompt com o cardápio, recupera o contexto recente da conversa
 * (memória do processo, sem banco) e envia a resposta da IA. Erros viram
 * `HandledMessage.error` (o webhook continua respondendo 200).
 */
async function replyWithAi({
  store,
  phone,
  instanceName,
}: {
  store: EstablishmentRow;
  phone: string;
  instanceName: string;
}): Promise<HandledMessage> {
  const admin = createAdminClient();

  // Leituras independentes (categorias, produtos e configuração global da IA)
  // saem em PARALELO: em série, a resposta pagava a soma das três idas ao
  // Supabase. `getGlobalAiSettings()` nunca lança (cai no padrão de fábrica), e
  // o resultado de cada consulta é lido logo abaixo como antes.
  const contextStartedAt = Date.now();
  const [categoriesResult, productsResult, globalAi] = await Promise.all([
    admin
      .from("categories")
      .select("id, name, position, sort_order, is_active")
      .eq("establishment_id", store.id),
    admin
      .from("products")
      .select("name, price, description, category_id, is_active, allow_half_half")
      .eq("establishment_id", store.id),
    // Prompt mestre, tom de voz e cadeia de modelos vêm da configuração GLOBAL
    // (`/painel/admin/ia`, chaves em `system_settings`). A loja contribui apenas
    // com dados operacionais (nome, horário, cardápio e observações).
    getGlobalAiSettings(),
  ]);
  const contextMs = Date.now() - contextStartedAt;

  // Contexto de curto prazo mantido em memória — nada é lido/gravado no banco.
  const history = buildWhatsappHistory(conversationTurns(store.id, phone));

  const systemPrompt = buildWhatsappSystemPrompt({
    store,
    categories: (categoriesResult.data ?? []) as WhatsappAgentCategory[],
    products: (productsResult.data ?? []) as WhatsappAgentProduct[],
    masterPrompt: globalAi.masterPrompt,
    personality: globalAi.defaultPersonality,
  });

  // Cadeia de modelos em vigor (cadeia do Superadmin ou GEMINI_MODEL +
  // fallbacks): vai no log para saber QUAL modelo respondeu cada mensagem.
  const models = resolveWhatsappAiModels(globalAi.models);

  let reply: string;
  const aiStartedAt = Date.now();
  try {
    reply = await generateWhatsAppReply({
      systemPrompt,
      history,
      models: globalAi.models,
    });
  } catch (error) {
    const agentError =
      error instanceof WhatsappAgentError
        ? error
        : new WhatsappAgentError(502, "ai_request_failed", String(error));
    console.error(
      `[whatsapp-webhook] IA falhou (loja ${store.id}):`,
      agentError.code,
      agentError.message,
      JSON.stringify({
        store_id: store.id,
        phone,
        instance: instanceName,
        models,
        context_ms: contextMs,
        ai_ms: Date.now() - aiStartedAt,
        prompt_chars: systemPrompt.length,
        history_messages: history.length,
      })
    );
    return { phone, error: agentError.code };
  }
  const aiMs = Date.now() - aiStartedAt;

  // A resposta entra no contexto ANTES do envio: sem a Evolution configurada o
  // envio vira mock, mas a conversa continua coerente na próxima mensagem.
  rememberConversationTurn(store.id, phone, "assistant", reply);

  const sendStartedAt = Date.now();
  const sendResult = await sendWhatsappText({
    instanceName,
    phone,
    text: reply,
  });
  const sendMs = Date.now() - sendStartedAt;

  // Tempos de cada etapa (ms) — a soma explica a demora percebida no WhatsApp:
  // contexto (Supabase) + IA (modelo/cadeia) + sendText (Evolution).
  console.info(
    "[whatsapp-webhook] tempos da resposta:",
    JSON.stringify({
      event: "messages.upsert",
      store_id: store.id,
      instance: instanceName,
      phone,
      context_ms: contextMs,
      ai_ms: aiMs,
      send_ms: sendMs,
      models,
      prompt_chars: systemPrompt.length,
      history_messages: history.length,
      sent: sendResult.ok,
      status: sendResult.status ?? null,
    })
  );

  if (!sendResult.ok) {
    // Sem a Evolution configurada não há envio: a resposta gerada fica no log
    // para a loja conseguir responder manualmente pelo aplicativo.
    console.warn(
      "[whatsapp-webhook] resposta da IA não enviada:",
      JSON.stringify({
        event: "messages.upsert",
        store_id: store.id,
        instance: instanceName,
        phone,
        status: sendResult.status ?? null,
        reason: sendResult.error ?? "send_failed",
        responseBody: sendResult.responseBody
          ? truncateLogText(sendResult.responseBody)
          : null,
        reply: truncateLogText(reply),
      })
    );
    return {
      phone,
      replied: false,
      error: sendResult.error ?? "send_failed",
    };
  }

  // Registra a resposta enviada (id + texto) para reconhecer o eco
  // `messages.upsert` com `fromMe: true` que a Evolution entrega para ela.
  rememberAssistantReply(store.id, phone, {
    id: sendResult.messageId ?? null,
    text: reply,
  });

  console.info(
    "[whatsapp-webhook] resposta da IA enviada:",
    JSON.stringify({
      event: "messages.upsert",
      store_id: store.id,
      instance: instanceName,
      phone,
      status: sendResult.status ?? null,
      messageId: sendResult.messageId ?? null,
      chars: reply.length,
    })
  );

  return { phone, replied: true };
}

/**
 * Processa UMA mensagem do evento: aplica a pausa/intervenção humana quando for
 * a loja respondendo e, quando permitido, aciona a IA. Nada é gravado no banco.
 */
async function handleMessage({
  store,
  instanceName,
  data,
}: {
  store: EstablishmentRow;
  instanceName: string;
  data: EvolutionMessageData;
}): Promise<HandledMessage> {
  const startedAt = Date.now();
  const key = asRecord(data.key);
  const recipient = resolveRecipient(key);
  const messageId = typeof key?.id === "string" ? key.id.trim() || null : null;
  const fromMe = key?.fromMe === true;
  const text = extractMessageText(data.message);

  /**
   * Único ponto de saída: registra o tempo total do processamento (ms) — do
   * evento recebido até a resposta enviada (ou o motivo de não responder).
   */
  const finish = (result: HandledMessage): HandledMessage => {
    console.info(
      "[whatsapp-webhook] mensagem processada:",
      JSON.stringify({
        event: "messages.upsert",
        instance: instanceName,
        store_id: store.id,
        phone: result.phone ?? phone ?? null,
        messageId,
        skipped: result.skipped ?? null,
        replied: result.replied === true,
        error: result.error ?? null,
        total_ms: Date.now() - startedAt,
      })
    );
    return result;
  };

  // `number` do envio NUNCA é um `@lid`: quando o contato chega como LID, o
  // número real vem de `remoteJidAlt` (ou dos dígitos `55...` do próprio
  // remoteJid) — ver `resolveWhatsappNumber`. Sem número real não há resposta.
  const phone = normalizeCustomerPhone(
    resolveWhatsappNumber(recipient.raw, recipient.alt)
  );

  console.info(
    "[whatsapp-webhook] mensagem recebida:",
    JSON.stringify({
      event: "messages.upsert",
      instance: instanceName,
      store_id: store.id,
      remoteJid: recipient.raw,
      remoteJidAlt: recipient.alt || null,
      number: phone,
      fromMe,
      messageId,
      messageType: data.messageType ?? null,
      text: truncateLogText(text),
    })
  );

  // Grupos, listas de transmissão, status e canais nunca são respondidos.
  if (isIgnoredWhatsappJid(recipient.jid)) return finish({ skipped: "ignored_jid" });

  if (!phone) return finish({ skipped: "invalid_phone" });

  // `fromMe = true` NUNCA recebe resposta (é o que evita o loop infinito): a
  // Evolution entrega esse evento também para as mensagens que a própria API
  // enviou. O eco das respostas da IA é ignorado aqui (sem pausar); apenas uma
  // mensagem digitada pela loja no app caracteriza takeover humano.
  if (fromMe) {
    if (isAssistantReplyEcho(store.id, phone, { id: messageId, text })) {
      return finish({ phone, skipped: "from_me_echo" });
    }

    // Loja respondeu pelo próprio WhatsApp → humano assumiu o atendimento.
    pauseAiForPhone(store.id, phone);

    if (text) {
      rememberConversationTurn(
        store.id,
        phone,
        "human_agent",
        text.slice(0, MAX_TURN_LENGTH)
      );
    }

    return finish({ phone, skipped: "human_takeover" });
  }

  // Áudio/figurinha/imagem sem legenda: nada para interpretar.
  if (!text) return finish({ phone, skipped: "no_text" });

  // A mensagem do cliente entra no contexto mesmo com a IA desligada/pausada:
  // quando ela voltar a responder, a conversa não recomeça do zero.
  rememberConversationTurn(
    store.id,
    phone,
    "user",
    text.slice(0, MAX_TURN_LENGTH)
  );

  if (store.ai_enabled !== true) return finish({ phone, skipped: "ai_disabled" });
  if (store.status && store.status !== "ativo") {
    return finish({ phone, skipped: "store_inactive" });
  }
  if (isAiPausedForPhone(store.id, phone)) {
    return finish({ phone, skipped: "ai_paused" });
  }

  return finish(await replyWithAi({ store, phone, instanceName }));
}

/** POST — entrada do webhook da Evolution API. */
export async function POST(request: Request) {
  const requestStartedAt = Date.now();
  if (!isAuthorized(request)) {
    return NextResponse.json(
      { error: "Token do webhook inválido." },
      { status: 401 }
    );
  }

  let payload: EvolutionWebhookPayload;
  try {
    payload = (await request.json()) as EvolutionWebhookPayload;
  } catch {
    return NextResponse.json(
      { error: "Payload inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const event = String(payload.event ?? "").trim();
  const instanceName = extractInstanceName(payload);
  const messageCount = toMessageDataList(payload).length;

  // Log objetivo do evento (nunca o payload bruto: ele traz a `apikey` da
  // instância no topo).
  console.info(
    "[whatsapp-webhook] evento recebido:",
    JSON.stringify({
      event: event || "(vazio)",
      instance: instanceName || null,
      messages: messageCount,
    })
  );

  if (event && !isMessagesUpsertEvent(event)) {
    return NextResponse.json({ received: true, ignored: event });
  }

  if (!instanceName) {
    console.warn("[whatsapp-webhook] evento sem instância:", event || "(vazio)");
    return NextResponse.json({ received: true, ignored: "missing_instance" });
  }

  const admin = createAdminClient();
  const storeQuery = () =>
    admin
      .from("establishments")
      .select(ESTABLISHMENT_COLUMNS)
      .eq("whatsapp_instance_name", instanceName)
      .maybeSingle();

  /** Tempo da busca da loja (ms) — entra no log final do evento. */
  const storeLookupStartedAt = Date.now();

  let { data: storeRow, error: storeError } = await storeQuery();

  // Migração 20261116000001 pendente: o atendente continua funcionando, só não
  // recebe as bandeiras de cartão no prompt.
  if (
    storeError &&
    /accepted_credit_brands|accepted_debit_brands/i.test(
      storeError.message ?? ""
    )
  ) {
    console.warn(
      "[whatsapp-webhook] colunas de bandeiras de cartão ausentes; seguindo sem elas:",
      storeError.message
    );
    ({ data: storeRow, error: storeError } = await admin
      .from("establishments")
      .select(ESTABLISHMENT_COLUMNS_LEGACY)
      .eq("whatsapp_instance_name", instanceName)
      .maybeSingle());
  }

  if (storeError) {
    // Sem a migração a coluna não existe: confirmar para a Evolution não
    // reenviar o evento para sempre.
    const migrationPending = /whatsapp_instance_name/i.test(
      storeError.message ?? ""
    );
    console.error(
      "[whatsapp-webhook] falha ao localizar a loja:",
      storeError.message
    );
    return NextResponse.json({
      received: true,
      ignored: migrationPending ? "migration_pending" : "store_lookup_failed",
    });
  }

  if (!storeRow) {
    console.warn(
      "[whatsapp-webhook] instância sem loja vinculada (establishments.whatsapp_instance_name):",
      instanceName
    );
    return NextResponse.json({
      received: true,
      ignored: "unknown_instance",
      instance: instanceName,
    });
  }

  const store = storeRow as unknown as EstablishmentRow;
  const storeLookupMs = Date.now() - storeLookupStartedAt;
  const results: HandledMessage[] = [];

  // Sequencial de propósito: mensagens do mesmo cliente não podem gerar duas
  // respostas fora de ordem.
  for (const data of toMessageDataList(payload)) {
    const result = await handleMessage({ store, instanceName, data });
    results.push(result);

    if (result.skipped || result.error) {
      console.info(
        "[whatsapp-webhook] mensagem não respondida:",
        JSON.stringify({
          instance: instanceName,
          store_id: store.id,
          phone: result.phone ?? null,
          skipped: result.skipped ?? null,
          error: result.error ?? null,
        })
      );
    }
  }

  console.info(
    "[whatsapp-webhook] evento processado:",
    JSON.stringify({
      instance: instanceName,
      store_id: store.id,
      messages: results.length,
      replied: results.filter((result) => result.replied === true).length,
      store_lookup_ms: storeLookupMs,
      total_ms: Date.now() - requestStartedAt,
    })
  );

  return NextResponse.json({ received: true, results });
}
