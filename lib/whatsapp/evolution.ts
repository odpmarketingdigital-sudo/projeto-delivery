/**
 * Cliente mínimo da Evolution API (WhatsApp) usado pelo atendente virtual.
 *
 * Só é executado no servidor — a `EVOLUTION_API_KEY` nunca vai ao navegador.
 * Endpoints usados (Evolution API v2):
 *  - `POST /message/sendText/{instance}`             envia texto
 *  - `GET  /instance/connectionState/{instance}`     estado do número
 *  - `GET  /instance/fetchInstances?instanceName=`   confere se a instância existe
 *  - `POST /instance/create`                         cria a instância (+ webhook)
 *  - `POST /webhook/set/{instance}`                  (re)grava o webhook da instância
 *  - `GET  /webhook/find/{instance}`                 confere o webhook gravado
 *  - `GET  /instance/connect/{instance}`             QR Code / pairing code
 *  - `DELETE /instance/logout/{instance}`            encerra a sessão do número
 *  - `DELETE /instance/delete/{instance}`            remove uma instância órfã
 *
 * Sem `EVOLUTION_API_URL`/`EVOLUTION_API_KEY` o sistema continua funcionando:
 * o webhook grava as mensagens e a resposta da IA, mas NÃO envia nada pelo
 * WhatsApp (o painel mostra o status "API não configurada").
 */

/** Tempo máximo de cada chamada (a Evolution pode demorar para gerar o QR). */
const REQUEST_TIMEOUT_MS = 12_000;

/**
 * Limite do `POST /instance/create`.
 *
 * Com `qrcode: true` a v2.3.7 espera 5s fixos pela sessão Baileys
 * (`delay(5000)`) antes de responder, além do tempo de subir o socket — acima
 * do timeout padrão de 12s em instalações mais lentas.
 */
const INSTANCE_CREATE_TIMEOUT_MS = 45_000;

/** Configuração lida do ambiente (URL sem barra final). */
export interface EvolutionConfig {
  baseUrl: string;
  apiKey: string;
}

/** Estado de conexão do número (`open` = conectado). */
export interface EvolutionConnectionState {
  /** Estado bruto devolvido pela Evolution (`open`, `close`, `connecting`…). */
  state: string | null;
  /** `state === "open"`. */
  connected: boolean;
  /** Mensagem de erro quando a consulta falhou. */
  error?: string;
}

/** QR Code para conectar o número. */
export interface EvolutionQrCode {
  /** Imagem em data URI (`data:image/png;base64,...`) ou null. */
  base64: string | null;
  /** Código do QR (string grande) para renderizar localmente, se necessário. */
  code: string | null;
  /** Código de pareamento de 8 dígitos (quando a Evolution devolve). */
  pairingCode: string | null;
}

/** Resultado da criação de instância. */
export interface EvolutionInstanceResult {
  ok: boolean;
  /** `true` quando a instância já existia (não é erro para o painel). */
  alreadyExists?: boolean;
  /**
   * QR Code devolvido pela própria criação (`qrcode: true`). Versões que só
   * geram o QR no `/instance/connect` devolvem `null` em todos os campos.
   */
  qrcode?: EvolutionQrCode;
  error?: string;
}

/** Resultado do envio de texto. */
export interface SendWhatsappTextResult {
  ok: boolean;
  error?: string;
  /** Status HTTP devolvido pela Evolution (`0` = falha de rede/timeout). */
  status?: number;
  /**
   * Payload JSON exatamente como foi enviado (`{ number, text, linkPreview }`).
   * Usado no log de depuração quando a Evolution recusa o envio.
   */
  payload?: string;
  /** Corpo bruto da resposta da Evolution (o detalhe real do `400`). */
  responseBody?: string | null;
  /**
   * `key.id` da mensagem criada pela Evolution (v2 devolve `{ key: { id } }`).
   *
   * Usado pelo webhook para reconhecer o eco `messages.upsert` com
   * `key.fromMe = true` da própria resposta da IA e não pausá-la por engano.
   */
  messageId?: string | null;
}

/** Resultado da desconexão (logout) do número. */
export interface EvolutionDisconnectResult {
  ok: boolean;
  /** `true` quando a sessão já estava encerrada (não é erro para o painel). */
  alreadyDisconnected?: boolean;
  /** `true` quando a instância órfã foi removida da Evolution. */
  deleted?: boolean;
  error?: string;
}

/** Lê a configuração do ambiente (null quando não configurada). */
export function getEvolutionConfig(): EvolutionConfig | null {
  const baseUrl = (process.env.EVOLUTION_API_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  const apiKey = (process.env.EVOLUTION_API_KEY ?? "").trim();
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey };
}

/** A Evolution API está configurada neste ambiente? */
export function isEvolutionConfigured(): boolean {
  return getEvolutionConfig() !== null;
}

/** Objeto JSON seguro (evita `any` nos payloads dinâmicos da Evolution). */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Lê uma propriedade string não vazia. */
function readString(
  record: Record<string, unknown> | null,
  key: string
): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Caminho público que recebe os eventos da Evolution (`app/api/webhooks/whatsapp`). */
const WEBHOOK_PATH = "/api/webhooks/whatsapp";

/**
 * Domínio oficial usado quando o ambiente não informa outro.
 *
 * A instância criada pela plataforma precisa entregar os eventos em uma URL
 * válida: sem `WHATSAPP_WEBHOOK_URL` nem `NEXT_PUBLIC_APP_URL`/`NEXT_PUBLIC_SITE_URL`
 * o webhook aponta para cá (nunca criamos instância sem webhook).
 */
export const DEFAULT_WHATSAPP_WEBHOOK_BASE_URL = "https://ipepper.com.br";

/** Eventos que a plataforma consome (mensagem recebida pelo número). */
export const WHATSAPP_WEBHOOK_EVENTS: readonly string[] = ["MESSAGES_UPSERT"];

/**
 * Bloco `webhook` enviado no `POST /instance/create` e no `POST /webhook/set`.
 *
 * Na Evolution v2.3.7 o schema do body (`EventDto`) usa `enabled`, `url`,
 * `events`, `headers`, `byEvents` e `base64`; a tabela do Prisma grava os dois
 * últimos como `webhookByEvents`/`webhookBase64` (o `GET /webhook/find` devolve
 * esses nomes).
 */
export interface EvolutionWebhookConfig {
  enabled: boolean;
  url: string;
  /** Webhook por evento (`false` = uma URL só, a do painel). */
  byEvents: boolean;
  /** Não envia mídia em base64 (a plataforma só lê texto). */
  base64: boolean;
  events: string[];
  headers?: Record<string, string>;
}

/** Resultado do `GET /webhook/find/{instance}`. */
export interface EvolutionWebhookState {
  ok: boolean;
  /** `enabled` gravado na instância. */
  enabled: boolean;
  /** URL gravada (já com `?token=`, quando configurado). */
  url: string | null;
  events: string[];
  error?: string;
}

/** Resultado da configuração do webhook de uma instância. */
export interface EvolutionWebhookResult {
  ok: boolean;
  /** `true` quando o `GET /webhook/find` confirmou `enabled` + URL. */
  verified?: boolean;
  /** URL enviada (já com `?token=`, quando configurado). */
  url?: string;
  events?: string[];
  error?: string;
}

/**
 * URL pública que recebe os eventos da Evolution.
 *
 * Prioridade: `WHATSAPP_WEBHOOK_URL` (usada exatamente como informada — útil
 * quando a API roda em outro domínio) → `NEXT_PUBLIC_APP_URL` →
 * `NEXT_PUBLIC_SITE_URL` → `https://ipepper.com.br`. Nos três últimos casos o
 * caminho `/api/webhooks/whatsapp` é acrescentado, então nenhuma instância fica
 * sem webhook.
 */
export function getWhatsappWebhookUrl(): string {
  const explicit = (process.env.WHATSAPP_WEBHOOK_URL ?? "").trim();
  if (explicit) return explicit;

  const base =
    (process.env.NEXT_PUBLIC_APP_URL ?? process.env.NEXT_PUBLIC_SITE_URL ?? "")
      .trim()
      .replace(/\/+$/, "") || DEFAULT_WHATSAPP_WEBHOOK_BASE_URL;

  return base.endsWith(WEBHOOK_PATH) ? base : `${base}${WEBHOOK_PATH}`;
}

/** Token compartilhado do webhook (`null` quando não configurado). */
export function getWhatsappWebhookToken(): string | null {
  const token = (process.env.WHATSAPP_WEBHOOK_TOKEN ?? "").trim();
  return token || null;
}

/**
 * Acrescenta o token na querystring (`?token=...`).
 *
 * A rota `/api/webhooks/whatsapp` aceita o token no header (`x-webhook-token`)
 * ou na URL. Mandar os dois deixa a validação de pé mesmo quando um proxy ou
 * uma versão da Evolution descarta headers personalizados.
 */
function withWebhookToken(url: string, token: string | null): string {
  if (!token) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("token", token);
    return parsed.toString();
  } catch {
    // URL personalizada inválida: mantém exatamente o que veio do ambiente.
    return url;
  }
}

/**
 * Configuração do webhook da plataforma.
 *
 * `enabled: true`, uma URL só (`byEvents: false`), sem base64 e apenas
 * `MESSAGES_UPSERT` — é o mínimo para o atendente receber e responder.
 */
export function buildEvolutionWebhookConfig(): EvolutionWebhookConfig {
  const token = getWhatsappWebhookToken();

  return {
    enabled: true,
    url: withWebhookToken(getWhatsappWebhookUrl(), token),
    byEvents: false,
    base64: false,
    events: [...WHATSAPP_WEBHOOK_EVENTS],
    ...(token ? { headers: { "x-webhook-token": token } } : {}),
  };
}

/** Garante `data:image/png;base64,...` (o painel usa direto em `<img src>`). */
function normalizeQrBase64(value: string | null): string | null {
  if (!value) return null;
  return value.startsWith("data:") ? value : `data:image/png;base64,${value}`;
}

/**
 * Lê o QR de uma resposta da Evolution. A v2 devolve `{ base64, code,
 * pairingCode }` no `/instance/connect` e `{ qrcode: { base64, code } }` na
 * criação; os dois formatos são aceitos.
 */
function readQrCode(data: unknown): EvolutionQrCode {
  const record = asRecord(data);
  const nested = asRecord(record?.qrcode) ?? record;

  return {
    base64: normalizeQrBase64(readString(nested, "base64")),
    code: readString(nested, "code"),
    pairingCode: readString(nested, "pairingCode"),
  };
}

/**
 * Junta um campo `message` da Evolution em texto único.
 *
 * A v2 devolve `message` como **array** (`["The \"x\" instance is not
 * connected"]`) e/ou com objetos (`[{ message: "..." }]`).
 */
function readMessageList(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!Array.isArray(value)) return null;

  const parts = value
    .map((item) => {
      if (typeof item === "string") return item.trim();
      const record = asRecord(item);
      return (
        readString(record, "message") ??
        readString(record, "description") ??
        readString(record, "detail")
      );
    })
    .filter((item): item is string => Boolean(item));

  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * Extrai a mensagem de erro de um payload da Evolution.
 *
 * As exceções da v2 têm o formato
 * `{ status, error: "Bad Request", message: ["<detalhe>"] }`: `error` é apenas a
 * frase do status HTTP e o detalhe útil vem em `message` — quase sempre um
 * ARRAY. Ler `error` primeiro (como era feito antes) descartava esse detalhe e
 * fazia o painel exibir só "Bad Request".
 */
function extractApiError(data: unknown): string | null {
  if (typeof data === "string" && data.trim()) return data.trim();

  const record = asRecord(data);
  if (!record) return null;

  const response = asRecord(record.response);
  const detail =
    readMessageList(record.message) ??
    readMessageList(response?.message) ??
    readString(record, "detail") ??
    readString(response, "detail");
  if (detail) return detail;

  // `error`/`statusCode` são o último recurso (podem ser só "Bad Request").
  return readString(record, "error") ?? readString(response, "error");
}

/** Mensagem de erro de uma exceção de rede/timeout. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "Tempo esgotado ao falar com a Evolution API.";
    }
    return error.message;
  }
  return String(error);
}

/** Limite do corpo de resposta impresso no log (evita linhas gigantes). */
const MAX_LOG_BODY_LENGTH = 4_000;

/** Corta um corpo muito grande para o log, preservando o início do conteúdo. */
function truncateForLog(value: string): string {
  return value.length <= MAX_LOG_BODY_LENGTH
    ? value
    : `${value.slice(0, MAX_LOG_BODY_LENGTH)}… (${value.length} caracteres)`;
}

/**
 * Log de depuração de uma chamada recusada pela Evolution.
 *
 * Sem isto um `400 Bad Request` chegava ao log da Vercel apenas como
 * "Bad Request": o detalhe real (`message: ["..."]`) e o payload enviado não
 * apareciam. Aqui o corpo do request é impresso EXATAMENTE como foi montado e a
 * resposta vem em seguida — a `apikey` nunca entra no log (fica só no header).
 */
function logEvolutionFailure({
  method,
  path,
  status,
  requestBody,
  responseBody,
}: {
  method: string;
  path: string;
  status: number;
  requestBody: string | null;
  responseBody: string | null;
}): void {
  console.error(
    "[evolution:debug] chamada recusada",
    JSON.stringify({
      at: new Date().toISOString(),
      method,
      path,
      status,
      requestBody,
      responseBody: responseBody ? truncateForLog(responseBody) : null,
    })
  );
}

/** Retorno normalizado de uma chamada à Evolution. */
interface EvolutionResponse {
  ok: boolean;
  status: number;
  data: unknown;
  error: string | null;
  /** Corpo bruto devolvido pela API (`null` em falha de rede/timeout). */
  raw: string | null;
}

/**
 * Executa uma chamada autenticada e devolve JSON/erro já normalizados.
 *
 * O header `apikey` vai em TODAS as chamadas. O `Content-Type` só é enviado
 * quando há body: `DELETE /instance/logout/{instance}` não leva corpo e alguns
 * proxies/hospedagens recusam (`400`/`415`) um JSON vazio declarado.
 *
 * Falhas (`4xx`/`5xx`) são registradas com o payload enviado e a resposta da
 * API (`[evolution:debug]`), além de devolverem o corpo bruto em `raw` para que
 * o chamador possa complementar o log com o contexto do pedido.
 */
async function requestEvolution(
  config: EvolutionConfig,
  path: string,
  /**
   * `timeoutMs` permite usar um limite menor em chamadas que não podem travar a
   * requisição do usuário (ex.: notificações automáticas de pedido).
   */
  init: { method: string; body?: string; timeoutMs?: number } = { method: "GET" }
): Promise<EvolutionResponse> {
  const headers: Record<string, string> = {
    apikey: config.apiKey,
    Accept: "application/json",
  };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";

  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method: init.method,
      headers,
      body: init.body,
      signal: AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });

    let data: unknown = null;
    const raw = await response.text();
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = raw;
      }
    }

    if (!response.ok) {
      const error = extractApiError(data) ?? `HTTP ${response.status}`;

      logEvolutionFailure({
        method: init.method,
        path,
        status: response.status,
        requestBody: init.body ?? null,
        responseBody: raw || null,
      });

      return { ok: false, status: response.status, data, raw, error };
    }

    return { ok: true, status: response.status, data, raw, error: null };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      data: null,
      raw: null,
      error: errorMessage(error),
    };
  }
}

/** Espera assíncrona usada nas tentativas de webhook/QR. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Remove o sufixo do JID e mantém somente os dígitos do telefone. */
export function normalizeJidPhone(jidOrPhone: string | null | undefined): string {
  const raw = String(jidOrPhone ?? "").trim();
  const withoutDomain = raw.includes("@") ? raw.split("@")[0] : raw;
  return withoutDomain.split(":")[0].replace(/\D/g, "");
}

/** JID usado pela Evolution no envio (`5517992650460@s.whatsapp.net`). */
export function buildWhatsappJid(phone: string | null | undefined): string | null {
  const digits = normalizeJidPhone(phone);
  return digits ? `${digits}@s.whatsapp.net` : null;
}

/** O valor é um JID LID (`<id>@lid`) em vez de um telefone real? */
export function isWhatsappLid(jidOrPhone: string | null | undefined): boolean {
  return String(jidOrPhone ?? "").trim().toLowerCase().endsWith("@lid");
}

/**
 * Número real do Brasil: DDI `55` + DDD (2 dígitos) + assinante (8 ou 9) =
 * 12 ou 13 dígitos. Usado só para decidir se os dígitos de um `@lid` formam um
 * telefone de verdade (o identificador do LID em si NÃO é telefone).
 */
function isBrazilianPhoneDigits(digits: string): boolean {
  return /^55\d{10,11}$/.test(digits);
}

/**
 * Número real de telefone para o campo `number` do `sendText` — nunca um `@lid`.
 *
 * Na Evolution API v2.4 (Baileys 7) contatos migrados para LID chegam com
 * `key.remoteJid = "<id>@lid"` e o número real em `key.remoteJidAlt`
 * (`5517999999999@s.whatsapp.net`). Enviar o id do LID como `number` faz a
 * mensagem não ser entregue ao cliente. Regra:
 *
 *  1. destino `@lid` + alternativo de telefone (`remoteJidAlt`) → usa o
 *     alternativo;
 *  2. destino `@lid` sem alternativo → usa os dígitos apenas quando eles formam
 *     um número real (`55` + DDD + número); o id do LID nunca é enviado;
 *  3. destino normal (`@s.whatsapp.net`, `5517...`, com máscara) → dígitos.
 *
 * Devolve `null` quando não há número real para enviar.
 */
export function resolveWhatsappNumber(
  jidOrPhone: string | null | undefined,
  altJid?: string | null | undefined
): string | null {
  const primary = String(jidOrPhone ?? "").trim();
  const alt = String(altJid ?? "").trim();

  // O alternativo só substitui o principal quando o principal é (ou parecia
  // ser) um LID; um JID de telefone comum sempre tem prioridade.
  if (alt && !isWhatsappLid(alt) && (!primary || isWhatsappLid(primary))) {
    const altDigits = normalizeJidPhone(alt);
    if (altDigits) return altDigits;
  }

  const digits = normalizeJidPhone(primary);
  if (!digits) return null;

  // Id de LID não é telefone: só passa se os dígitos forem de um número real.
  if (isWhatsappLid(primary) && !isBrazilianPhoneDigits(digits)) return null;

  return digits;
}

/**
 * JIDs que o atendente virtual nunca responde: grupos, listas de transmissão,
 * status e canais (newsletter).
 */
export function isIgnoredWhatsappJid(jid: string | null | undefined): boolean {
  const value = String(jid ?? "").trim().toLowerCase();
  if (!value) return true;
  return (
    value.endsWith("@g.us") ||
    value.endsWith("@broadcast") ||
    value.endsWith("@newsletter") ||
    value === "status@broadcast"
  );
}

/**
 * Envia uma mensagem de texto pelo número conectado à instância.
 *
 * `phone` pode vir com máscara/JID/DDI: o payload usa apenas os dígitos
 * (`resolveWhatsappNumber`) e o número precisa estar no formato internacional
 * (`55` + DDD + número). Para notificações de pedido a validação completa
 * (DDI/DDD/celular) acontece antes, em `lib/whatsapp/orderNotifications.ts`.
 *
 * `linkPreview: false` desliga o card de preview de link: com o preview ligado
 * a Evolution/Baileys monta o card no servidor e a mensagem chega travada (ou
 * não chega) no celular do cliente.
 *
 * `phoneAlt` é o número alternativo informado pela Evolution para contatos
 * `@lid` (`key.remoteJidAlt`, v2.4/Baileys 7): quando `phone` é um LID, o campo
 * `number` usa o alternativo (ou os dígitos do número real `55...`) — nunca o
 * id do LID. Sem número real o envio é recusado antes de chamar a API.
 *
 * `timeoutMs` é opcional: as notificações automáticas usam um limite curto para
 * nunca segurar a resposta do checkout.
 *
 * O payload é montado UMA vez e devolvido no resultado: em caso de `400` o
 * chamador imprime exatamente o que foi enviado, junto com a resposta da API.
 */
export async function sendWhatsappText({
  instanceName,
  phone,
  phoneAlt,
  text,
  timeoutMs,
}: {
  instanceName: string;
  phone: string;
  /** Número alternativo ao `@lid` (`key.remoteJidAlt` no webhook). */
  phoneAlt?: string | null;
  text: string;
  timeoutMs?: number;
}): Promise<SendWhatsappTextResult> {
  const config = getEvolutionConfig();
  if (!config) {
    return {
      ok: false,
      error:
        "Evolution API não configurada (EVOLUTION_API_URL/EVOLUTION_API_KEY).",
    };
  }

  // O `number` NUNCA carrega `@lid`: para um destino LID usa o alternativo
  // (`remoteJidAlt`) ou os dígitos do número real (`55...`). Também remove o
  // sufixo de JID (`@s.whatsapp.net`), o device (`:12`) e qualquer caractere
  // não numérico (traço, parêntese, espaço, `+`).
  const number = resolveWhatsappNumber(phone, phoneAlt);
  if (!number) {
    return {
      ok: false,
      error: isWhatsappLid(phone)
        ? "Destino é um LID do WhatsApp sem número real (remoteJidAlt ausente)."
        : "Telefone do cliente inválido.",
    };
  }

  const payload = JSON.stringify({ number, text, linkPreview: false });

  // Log objetivo do número EXATO enviado no `sendText` (conferir no log da
  // Vercel para onde a mensagem foi): nunca inclui a `apikey` nem o texto.
  console.info(
    "[evolution] sendText:",
    JSON.stringify({
      instance: instanceName,
      number,
      chars: text.length,
    })
  );

  const result = await requestEvolution(
    config,
    `/message/sendText/${encodeURIComponent(instanceName)}`,
    {
      method: "POST",
      body: payload,
      ...(timeoutMs ? { timeoutMs } : {}),
    }
  );

  if (!result.ok) {
    // O payload e a resposta exata já saem em `[evolution:debug]`; aqui fica o
    // resumo com a instância, o número usado e o corpo do erro devolvido pela
    // Evolution (ajuda a cruzar com o pedido).
    console.warn(
      `[evolution] sendText recusado (instância ${instanceName}, número ${number}, HTTP ${result.status}): ${
        result.error ?? "erro desconhecido"
      }${result.raw ? ` | resposta: ${truncateForLog(result.raw)}` : ""}`
    );

    return {
      ok: false,
      status: result.status,
      error: result.error ?? undefined,
      payload,
      responseBody: result.raw,
    };
  }

  // `key.id` da mensagem enviada: o webhook recebe o eco `messages.upsert`
  // (`fromMe: true`) dessa mesma mensagem e precisa reconhecê-lo.
  const dataRecord = asRecord(result.data);
  const messageId =
    readString(asRecord(dataRecord?.key), "id") ?? readString(dataRecord, "id");

  return { ok: true, status: result.status, payload, messageId };
}

/** Consulta o estado de conexão do número. */
export async function fetchEvolutionConnectionState(
  instanceName: string
): Promise<EvolutionConnectionState> {
  const config = getEvolutionConfig();
  if (!config) {
    return {
      state: null,
      connected: false,
      error: "Evolution API não configurada.",
    };
  }

  const result = await requestEvolution(
    config,
    `/instance/connectionState/${encodeURIComponent(instanceName)}`
  );

  if (!result.ok) {
    return { state: null, connected: false, error: result.error ?? undefined };
  }

  const record = asRecord(result.data);
  const state =
    readString(asRecord(record?.instance), "state") ??
    readString(record, "state");

  return { state, connected: state === "open" };
}

/**
 * Confere se a instância já existe (`GET /instance/fetchInstances?instanceName=`).
 *
 * Existe para **não** repetir o `POST /instance/create` quando a instância já
 * está criada: na v2.3.7 o create duplicado gera um `instanceId` novo só em
 * memória (o banco mantém o antigo) e o `POST /webhook/set` passa a falhar,
 * porque grava `webhook.instanceId` com o id errado.
 *
 * A Evolution responde `404` (`Instance "x" not found`) quando o nome não
 * existe; `error` volta preenchido apenas quando não foi possível saber.
 */
export async function evolutionInstanceExists(
  instanceName: string
): Promise<{ exists: boolean; error?: string }> {
  const config = getEvolutionConfig();
  if (!config) {
    return { exists: false, error: "Evolution API não configurada." };
  }

  const name = String(instanceName ?? "").trim();
  if (!name) {
    return { exists: false, error: "Nome da instância do WhatsApp não informado." };
  }

  const result = await requestEvolution(
    config,
    `/instance/fetchInstances?instanceName=${encodeURIComponent(name)}`
  );

  if (result.status === 404) return { exists: false };
  if (!result.ok) return { exists: false, error: result.error ?? undefined };

  const record = asRecord(result.data);
  const list = Array.isArray(result.data)
    ? result.data
    : Array.isArray(record?.instances)
      ? (record?.instances as unknown[])
      : [];

  const exists = list.some((row) => {
    const item = asRecord(row);
    const rowName =
      readString(item, "name") ??
      readString(asRecord(item?.instance), "instanceName") ??
      readString(item, "instanceName");
    return rowName === name;
  });

  return { exists };
}

/**
 * Cria a instância na Evolution (idempotente do ponto de vista do painel:
 * "já existe" não é tratado como erro).
 *
 * Usa `POST /instance/create` (Evolution API v2) com
 * `integration: "WHATSAPP-BAILEYS"`, `qrcode: true` e o webhook da plataforma,
 * então o número conectado passa a entregar `MESSAGES_UPSERT` sem ajuste
 * manual. Instalações antigas (v1) só têm `POST /instance`: o 404 do primeiro
 * endpoint cai no fallback.
 *
 * O nome é o identificador único da loja (índice único no banco). O caminho
 * normal passa por `ensureEvolutionInstance`, que confere a existência antes de
 * criar; ainda assim, nomes repetidos (400/403/409 com "already"/"in use") são
 * tratados como sucesso, porque a instância já tem tudo o que a loja precisa.
 */
export async function createEvolutionInstance(
  instanceName: string
): Promise<EvolutionInstanceResult> {
  const config = getEvolutionConfig();
  if (!config) {
    return {
      ok: false,
      error:
        "Evolution API não configurada (EVOLUTION_API_URL/EVOLUTION_API_KEY).",
    };
  }

  const name = String(instanceName ?? "").trim();
  if (!name) {
    return { ok: false, error: "Nome da instância do WhatsApp não informado." };
  }

  const body = JSON.stringify({
    instanceName: name,
    integration: "WHATSAPP-BAILEYS",
    qrcode: true,
    webhook: buildEvolutionWebhookConfig(),
  });

  let result = await requestEvolution(config, "/instance/create", {
    method: "POST",
    body,
    timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
  });

  if (result.status === 404) {
    result = await requestEvolution(config, "/instance", {
      method: "POST",
      body,
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    });
  }

  if (result.ok) {
    // A criação já devolve o QR em muitas versões: evita depender do
    // `/instance/connect`, que responde 404 enquanto a instância não existe.
    return { ok: true, qrcode: readQrCode(result.data) };
  }

  const message = (result.error ?? "").toLowerCase();
  const alreadyExists =
    result.status === 403 ||
    result.status === 409 ||
    message.includes("already") ||
    message.includes("já existe") ||
    message.includes("in use");

  if (alreadyExists) return { ok: true, alreadyExists: true };

  return { ok: false, error: result.error ?? undefined };
}

/** Lê o `webhook` devolvido pelo `GET /webhook/find/{instance}`. */
function readWebhookState(data: unknown): EvolutionWebhookState {
  // A v2.3.7 devolve a linha do Prisma direto (`enabled`, `url`, `events`,
  // `webhookByEvents`, `webhookBase64`); versões que aninham em `webhook`
  // também são aceitas.
  const record = asRecord(asRecord(data)?.webhook) ?? asRecord(data);
  const events = Array.isArray(record?.events)
    ? record.events.filter((event): event is string => typeof event === "string")
    : [];

  return {
    ok: true,
    enabled: record?.enabled === true,
    url: readString(record, "url"),
    events,
  };
}

/** Consulta o webhook gravado na instância (`GET /webhook/find/{instance}`). */
export async function fetchEvolutionWebhook(
  instanceName: string
): Promise<EvolutionWebhookState> {
  const config = getEvolutionConfig();
  if (!config) {
    return {
      ok: false,
      enabled: false,
      url: null,
      events: [],
      error: "Evolution API não configurada.",
    };
  }

  const name = String(instanceName ?? "").trim();
  if (!name) {
    return {
      ok: false,
      enabled: false,
      url: null,
      events: [],
      error: "Nome da instância do WhatsApp não informado.",
    };
  }

  const result = await requestEvolution(
    config,
    `/webhook/find/${encodeURIComponent(name)}`
  );

  if (!result.ok) {
    return {
      ok: false,
      enabled: false,
      url: null,
      events: [],
      error: result.error ?? undefined,
    };
  }

  // `GET /webhook/find` devolve `null` quando a instância não tem webhook.
  if (!asRecord(result.data)) {
    return {
      ok: false,
      enabled: false,
      url: null,
      events: [],
      error: "A instância não tem webhook configurado.",
    };
  }

  return readWebhookState(result.data);
}

/** Tentativas do `POST /webhook/set` enquanto a instância recém-criada sobe. */
const WEBHOOK_SET_ATTEMPTS = 3;

/** Intervalo entre as tentativas de configuração do webhook. */
const WEBHOOK_RETRY_DELAY_MS = 800;

/**
 * (Re)grava e confirma o webhook da instância (`POST /webhook/set/{instance}`).
 *
 * O `POST /instance/create` já envia o webhook, mas instâncias antigas (criadas
 * no Evolution Manager ou antes deste código) continuam com a URL configurada
 * manualmente — esta chamada é o que garante que TODAS apontem para
 * `/api/webhooks/whatsapp`. Depois do set a configuração é conferida com
 * `GET /webhook/find`: um `201` sem `enabled`/URL corretos não é sucesso.
 *
 * `404`/`409`/`5xx`/falha de rede são repetidos: logo após o create a instância
 * pode ainda não estar registrada no monitor da Evolution.
 */
export async function configureEvolutionWebhook(
  instanceName: string
): Promise<EvolutionWebhookResult> {
  const config = getEvolutionConfig();
  if (!config) {
    return { ok: false, error: "Evolution API não configurada." };
  }

  const name = String(instanceName ?? "").trim();
  if (!name) {
    return { ok: false, error: "Nome da instância do WhatsApp não informado." };
  }

  const webhook = buildEvolutionWebhookConfig();
  const body = JSON.stringify({ webhook });

  let lastError: string | null = null;

  for (let attempt = 1; attempt <= WEBHOOK_SET_ATTEMPTS; attempt += 1) {
    const result = await requestEvolution(
      config,
      `/webhook/set/${encodeURIComponent(name)}`,
      { method: "POST", body }
    );

    if (result.ok) {
      const saved = await fetchEvolutionWebhook(name);

      if (!saved.ok) {
        // O set foi aceito; sem a confirmação não há como garantir a URL, então
        // o chamador decide (o `connect` segue com o QR e registra no log).
        console.warn(
          `[evolution] webhook de ${name} gravado, mas não confirmado: ${
            saved.error ?? "consulta indisponível"
          }`
        );
        return {
          ok: true,
          verified: false,
          url: webhook.url,
          events: webhook.events,
        };
      }

      if (!saved.enabled || saved.url !== webhook.url) {
        return {
          ok: false,
          verified: false,
          url: webhook.url,
          events: webhook.events,
          error:
            "A Evolution aceitou o webhook, mas a configuração devolvida não confere (enabled/URL).",
        };
      }

      return {
        ok: true,
        verified: true,
        url: webhook.url,
        events: webhook.events,
      };
    }

    lastError = result.error ?? `HTTP ${result.status}`;

    const retryable =
      result.status === 0 ||
      result.status === 404 ||
      result.status === 409 ||
      result.status >= 500;
    if (!retryable || attempt === WEBHOOK_SET_ATTEMPTS) break;

    await sleep(WEBHOOK_RETRY_DELAY_MS);
  }

  return {
    ok: false,
    url: webhook.url,
    events: webhook.events,
    error: lastError ?? "Falha ao configurar o webhook da instância.",
  };
}

/** Resultado de "garantir a instância": criação + webhook configurado. */
export interface EvolutionInstanceSetup extends EvolutionInstanceResult {
  /** Estado do webhook (ausente quando o create falhou). */
  webhook?: EvolutionWebhookResult;
}

/**
 * Garante a instância e o webhook dela em uma única chamada.
 *
 * 1. `GET /instance/fetchInstances` para saber se o nome já existe (create
 *    duplicado na v2.3.7 deixa o `instanceId` de memória diferente do banco);
 * 2. `POST /instance/create` apenas quando necessário (idempotente: 400/403/409
 *    com "já existe" também é tratado como sucesso) com
 *    `integration: "WHATSAPP-BAILEYS"`, `qrcode: true` e o bloco `webhook`;
 * 3. `POST /webhook/set/{instance}` + `GET /webhook/find/{instance}` para
 *    confirmar `enabled: true`, URL da plataforma e `MESSAGES_UPSERT` — inclusive
 *    quando a instância já existia.
 *
 * Falha do webhook não invalida a criação (o QR ainda precisa aparecer), mas
 * volta em `webhook` para o chamador registrar/avisar.
 */
export async function ensureEvolutionInstance(
  instanceName: string
): Promise<EvolutionInstanceSetup> {
  // Instância já criada → não repete o create (ver `evolutionInstanceExists`).
  const known = await evolutionInstanceExists(instanceName);
  if (known.error) {
    console.warn(
      `[evolution] não foi possível conferir a instância ${instanceName}: ${known.error}`
    );
  }

  const created: EvolutionInstanceResult =
    known.exists && !known.error
      ? { ok: true, alreadyExists: true }
      : await createEvolutionInstance(instanceName);

  if (!created.ok) return created;

  const webhook = await configureEvolutionWebhook(instanceName);

  if (!webhook.ok) {
    console.error(
      `[evolution] webhook da instância ${instanceName} não configurado: ${
        webhook.error ?? "erro desconhecido"
      }`
    );
  }

  return { ...created, webhook };
}

/**
 * Pede o QR Code (ou pairing code) para conectar o número.
 *
 * `retries`/`retryDelayMs` existem porque a instância recém-criada pode
 * responder `404`/`500` no `/instance/connect` por alguns instantes (o create
 * ainda está subindo a sessão). O padrão continua sendo uma única tentativa.
 *
 * A v2.3.7 NÃO usa status HTTP no `/instance/connect`: o controller captura a
 * exceção e responde `200` com `{ error: true, message }`. Por isso o corpo
 * também é inspecionado — antes esse caso voltava como "sem QR e sem erro".
 */
export async function fetchEvolutionQrCode(
  instanceName: string,
  options: { retries?: number; retryDelayMs?: number } = {}
): Promise<EvolutionQrCode & { error?: string }> {
  const config = getEvolutionConfig();
  if (!config) {
    return {
      base64: null,
      code: null,
      pairingCode: null,
      error: "Evolution API não configurada.",
    };
  }

  const retries = Math.max(0, Math.trunc(options.retries ?? 0));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 800);
  const empty = {
    base64: null,
    code: null,
    pairingCode: null,
  } as const;

  let lastError: string | null = null;

  for (let attempt = 0; ; attempt += 1) {
    const result = await requestEvolution(
      config,
      `/instance/connect/${encodeURIComponent(instanceName)}`
    );

    if (result.ok) {
      const record = asRecord(result.data);

      if (record?.error !== true) {
        const qr = readQrCode(result.data);
        if (qr.base64 || qr.code || qr.pairingCode) return qr;

        // Sem QR e sem erro: o número pode já estar conectado (a v2 devolve o
        // `connectionState` nesse caso) ou o código ainda está sendo gerado.
        lastError = "A Evolution ainda não devolveu o QR Code da instância.";
        if (attempt >= retries) return { ...qr, error: lastError };
      } else {
        lastError =
          readString(record, "message") ??
          "A Evolution recusou a conexão da instância.";
        if (attempt >= retries) return { ...empty, error: lastError };
      }

      await sleep(retryDelayMs);
      continue;
    }

    lastError = result.error ?? `HTTP ${result.status}`;

    const retryable =
      result.status === 0 ||
      result.status === 404 ||
      result.status === 422 ||
      result.status >= 500;

    if (!retryable || attempt >= retries) {
      return { ...empty, error: lastError };
    }

    await sleep(retryDelayMs);
  }
}

/**
 * Texto da Evolution que indica que a sessão já não está aberta.
 * A v2 responde 400 com `The "<instance>" instance is not connected` quando o
 * celular já desvinculou o aparelho.
 */
const SESSION_CLOSED_HINT =
  /not connected|not logged|no session|session closed|connection closed|already (disconnected|logged out)|já (está )?desconectad/i;

/**
 * Encerra a sessão do WhatsApp da instância (logout).
 *
 * Endpoint oficial da Evolution API v2:
 * `DELETE /instance/logout/{instanceName}` — o nome da instância vai no PATH e a
 * chave no header `apikey`; **não há body**. O `POST` no mesmo caminho é tentado
 * apenas como fallback quando o `DELETE` é barrado (proxy/hospedagem sem esse
 * método).
 *
 * O logout desvincula o aparelho mantendo a instância: o próximo
 * `/instance/connect` devolve um QR Code novo, que é exatamente o fluxo
 * "desconectar → gerar novo QR Code" do painel.
 *
 * Casos tratados como sucesso:
 *  - a sessão já estava encerrada (`Instance is not connected` / `no session`);
 *  - a Evolution respondeu 400 mas o `connectionState` confirma que o número não
 *    está mais `open` (é o 400 que a v2 devolve nesse cenário — antes ele
 *    aparecia no painel apenas como "Bad Request");
 *  - a instância não existe mais (`404`) → aí o endpoint de delete é chamado
 *    apenas para limpar o resíduo, e o próximo `connect` recria tudo (com
 *    webhook) sem intervenção manual.
 */
export async function disconnectEvolutionInstance(
  instanceName: string
): Promise<EvolutionDisconnectResult> {
  const config = getEvolutionConfig();
  if (!config) {
    return { ok: false, error: "Evolution API não configurada." };
  }

  // O nome vem do banco/painel: normaliza antes de montar a URL para não enviar
  // `" loja "` (espaço/quebra de linha) como identificador da instância.
  const name = String(instanceName ?? "").trim();
  if (!name) {
    return { ok: false, error: "Nome da instância do WhatsApp não informado." };
  }

  const encoded = encodeURIComponent(name);

  // 1) Endpoint oficial da v2: nome da instância no path, `apikey` no header.
  let logout = await requestEvolution(config, `/instance/logout/${encoded}`, {
    method: "DELETE",
  });

  if (logout.ok) return { ok: true };

  let message = (logout.error ?? "").toLowerCase();

  // 2) Já desconectado: o objetivo do botão já está cumprido.
  if (SESSION_CLOSED_HINT.test(message)) {
    return { ok: true, alreadyDisconnected: true };
  }

  // 3) Confirma o estado real antes de decidir. A v2 devolve 400
  //    {"status":400,"error":"Bad Request","message":["The \"x\" instance is not
  //    connected"]} quando a sessão já caiu no celular — sem esta checagem o
  //    painel marcava falha e a loja continuava como conectada no banco.
  const state = await fetchEvolutionConnectionState(name);
  if (!state.error && !state.connected) {
    return { ok: true, alreadyDisconnected: true };
  }

  // 4) Instância inexistente (`404`): remove o resíduo para o próximo `connect`
  //    recriar tudo com o webhook.
  const notFound =
    logout.status === 404 ||
    /not found|does not exist|não existe/i.test(message);
  if (notFound && state.error) {
    const removed = await requestEvolution(
      config,
      `/instance/delete/${encoded}`,
      { method: "DELETE" }
    );

    if (removed.ok || removed.status === 404) {
      return { ok: true, alreadyDisconnected: true, deleted: removed.ok };
    }

    return { ok: false, error: removed.error ?? logout.error ?? undefined };
  }

  // 5) Método barrado no caminho (proxy/hospedagem sem DELETE): repete via POST.
  //    A Evolution v2 aceita apenas o DELETE nesse endpoint, então o POST só é
  //    útil quando um intermediário reescreve o método.
  const methodBlocked =
    logout.status === 404 || logout.status === 405 || logout.status === 501;
  if (methodBlocked) {
    logout = await requestEvolution(config, `/instance/logout/${encoded}`, {
      method: "POST",
    });

    if (logout.ok) return { ok: true };

    message = (logout.error ?? "").toLowerCase();
    if (SESSION_CLOSED_HINT.test(message)) {
      return { ok: true, alreadyDisconnected: true };
    }
  }

  return { ok: false, error: logout.error ?? undefined };
}


