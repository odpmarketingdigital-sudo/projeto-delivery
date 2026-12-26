"use client";

/**
 * Card de configuração da integração **Open Delivery** (cardápio virtual → PDV).
 *
 * Fica em `/painel/integracoes` e conversa com as rotas autenticadas:
 *  - `GET/PUT /api/open-delivery/config` → credenciais, versão, ambiente e
 *    segredo de retorno;
 *  - `POST /api/open-delivery/config` → **Testar conexão** (OAuth2 no PDV);
 *  - `DELETE /api/open-delivery/config` → **Desconectar integração** (apaga URL,
 *    credenciais e segredo de retorno, sem tocar no histórico);
 *  - `GET /api/open-delivery/events` → últimos eventos trocados com o PDV.
 *
 * Toda a regra de negócio (validação de URL, OAuth2, assinatura do webhook,
 * idempotência) fica no servidor (`lib/openDelivery/**`). Aqui só existe
 * formulário, cópia de valores e feedback.
 */

import { useCallback, useEffect, useSyncExternalStore, useState } from "react";
import { DisconnectIntegrationModal } from "./DisconnectIntegrationModal";
import {
  OPEN_DELIVERY_ENVIRONMENT_META,
  OPEN_DELIVERY_EVENT_META,
  OPEN_DELIVERY_OUTBOUND_DISCONNECTED,
  OPEN_DELIVERY_PROTOCOL_VERSION_META,
  OPEN_DELIVERY_PROTOCOL_VERSIONS,
  normalizeOpenDeliveryInboundEventType,
  type OpenDeliveryEnvironment,
  type OpenDeliveryEventRow,
  type OpenDeliveryProtocolVersion,
} from "@/lib/openDelivery/types";

/** Estado do formulário (espelha a resposta da API). */
interface OpenDeliveryConfigState {
  enabled: boolean;
  protocolVersion: OpenDeliveryProtocolVersion;
  environment: OpenDeliveryEnvironment;
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  merchantId: string;
  webhookSecret: string | null;
  lastSyncAt: string | null;
  updatedAt: string | null;
  ready: boolean;
}

const EMPTY_CONFIG: OpenDeliveryConfigState = {
  enabled: false,
  protocolVersion: "1.4",
  environment: "sandbox",
  baseUrl: "",
  clientId: "",
  clientSecret: "",
  merchantId: "",
  webhookSecret: null,
  lastSyncAt: null,
  updatedAt: null,
  ready: false,
};

const INPUT_CLASS =
  "w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-300/60 disabled:bg-slate-100";

const LABEL_CLASS =
  "mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500";

const PRIMARY_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60";

const SECONDARY_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-60";

/** Ação destrutiva (desconectar integração) — vermelho contornado. */
const DANGER_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-xl border border-red-300 px-4 py-2.5 text-sm font-semibold text-red-700 transition hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-400/40 disabled:cursor-not-allowed disabled:opacity-60";

/** Lê o JSON da resposta sem lançar (corpo vazio/erro continua tratável). */
async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const data = (await response.json()) as unknown;
    return data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Data/hora curta em pt-BR (ou "—"). */
function formatDateTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Rótulo curto de um evento registrado no histórico. */
function eventLabel(eventType: string): string {
  if (eventType === "ORDER_CREATED") return "Pedido enviado";
  if (eventType === "CONNECTION_TEST") return "Teste de conexão";
  if (eventType === OPEN_DELIVERY_OUTBOUND_DISCONNECTED) {
    return "Integração desconectada";
  }
  const inbound = normalizeOpenDeliveryInboundEventType(eventType);
  return inbound ? OPEN_DELIVERY_EVENT_META[inbound].label : eventType;
}

/** Status da integração exibido no topo do card. */
function connectionStatusMeta(input: {
  loading: boolean;
  enabled: boolean;
  ready: boolean;
}): { label: string; className: string } {
  if (input.loading) {
    return {
      label: "Carregando…",
      className: "border-slate-200 bg-slate-100 text-slate-600",
    };
  }
  if (input.enabled) {
    return {
      label: "Ativa",
      className: "border-emerald-200 bg-emerald-50 text-emerald-700",
    };
  }
  if (input.ready) {
    return {
      label: "Desligada",
      className: "border-slate-200 bg-slate-100 text-slate-600",
    };
  }
  // Sem credenciais salvas: nada conectado (estado após desconectar).
  return {
    label: "Disponível",
    className: "border-slate-200 bg-slate-100 text-slate-500",
  };
}

/** Classes do badge de status do evento. */
function eventStatusMeta(
  status: string,
  eventType: string
): { label: string; className: string } {
  // A desconexão é só um registro de auditoria: nada foi enviado ao PDV.
  if (eventType === OPEN_DELIVERY_OUTBOUND_DISCONNECTED) {
    return {
      label: "Registro",
      className: "border-slate-200 bg-slate-100 text-slate-600",
    };
  }
  if (status === "processed") {
    return {
      label: "Processado",
      className: "border-emerald-200 bg-emerald-50 text-emerald-700",
    };
  }
  return {
    label: "Falhou",
    className: "border-red-200 bg-red-50 text-red-700",
  };
}

/** Direção exibida no histórico (“Registro” para eventos internos). */
function directionLabel(eventType: string, direction: string): string {
  if (eventType === OPEN_DELIVERY_OUTBOUND_DISCONNECTED) return "Registro";
  return direction === "outbound" ? "Enviado" : "Recebido";
}

/** Detalhe curto da linha do histórico (erro do PDV ou marca do evento local). */
function eventDetail(event: OpenDeliveryEventRow): string {
  if (event.event_type === OPEN_DELIVERY_OUTBOUND_DISCONNECTED) {
    return "Desconectado pelo painel";
  }
  return event.error_message ?? "—";
}

/** URL da rota com o estabelecimento na query (quando conhecido). */
function endpoint(path: string, establishmentId: string | null): string {
  const query = establishmentId
    ? `?establishment_id=${encodeURIComponent(establishmentId)}`
    : "";
  return `/api/open-delivery${path}${query}`;
}

/** Converte o objeto `config` da API no estado do formulário. */
function parseConfig(raw: unknown): OpenDeliveryConfigState | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;

  const protocolVersion = record.protocol_version === "2.0" ? "2.0" : "1.4";
  const environment =
    record.environment === "production" ? "production" : "sandbox";

  return {
    enabled: record.enabled === true,
    protocolVersion,
    environment,
    baseUrl: typeof record.base_url === "string" ? record.base_url : "",
    clientId: typeof record.client_id === "string" ? record.client_id : "",
    clientSecret:
      typeof record.client_secret === "string" ? record.client_secret : "",
    merchantId:
      typeof record.merchant_id === "string" ? record.merchant_id : "",
    webhookSecret:
      typeof record.webhook_secret === "string" ? record.webhook_secret : null,
    lastSyncAt:
      typeof record.last_sync_at === "string" ? record.last_sync_at : null,
    updatedAt: typeof record.updated_at === "string" ? record.updated_at : null,
    ready: record.ready === true,
  };
}

interface OpenDeliveryCardProps {
  /** Estabelecimento selecionado no painel (null enquanto carrega). */
  establishmentId: string | null;
}

/**
 * Leitura da origem do painel sem `setState` em efeito.
 *
 * A URL de retorno do PDV precisa do domínio atual, que só existe no browser.
 * `useSyncExternalStore` devolve `""` no servidor e o valor real no cliente,
 * sem divergência de hidratação (o padrão recomendado pelo React).
 */
const subscribeToOrigin = () => () => {};
const getOriginSnapshot = () => window.location.origin;
const getServerOriginSnapshot = () => "";

export default function OpenDeliveryCard({
  establishmentId,
}: OpenDeliveryCardProps) {
  const [config, setConfig] = useState<OpenDeliveryConfigState>(EMPTY_CONFIG);
  const [events, setEvents] = useState<OpenDeliveryEventRow[]>([]);
  const origin = useSyncExternalStore(
    subscribeToOrigin,
    getOriginSnapshot,
    getServerOriginSnapshot
  );
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [showClientSecret, setShowClientSecret] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const [feedback, setFeedback] = useState<
    { type: "success" | "error"; message: string } | null
  >(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [migrationWarning, setMigrationWarning] = useState<string | null>(null);

  /** Carrega o histórico de eventos do estabelecimento. */
  const loadEvents = useCallback(async () => {
    if (!establishmentId) {
      setEvents([]);
      return;
    }
    const response = await fetch(endpoint("/events", establishmentId), {
      cache: "no-store",
    });
    const data = await readJson(response);
    if (!response.ok || !Array.isArray(data.events)) {
      throw new Error("Falha ao carregar os últimos eventos.");
    }
    setEvents(data.events as OpenDeliveryEventRow[]);
  }, [establishmentId]);

  /** Carrega configuração + histórico quando o estabelecimento muda. */
  const loadConfig = useCallback(async () => {
    if (!establishmentId) {
      setConfig(EMPTY_CONFIG);
      setEvents([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    setMigrationWarning(null);
    try {
      const response = await fetch(endpoint("/config", establishmentId), {
        cache: "no-store",
      });
      const data = await readJson(response);
      if (!response.ok) {
        const message =
          typeof data.error === "string"
            ? data.error
            : "Não foi possível carregar a configuração.";
        throw new Error(message);
      }
      const parsed = parseConfig(data.config);
      if (parsed) setConfig(parsed);
      if (data.migration_required === true) {
        setMigrationWarning(
          typeof data.warning === "string"
            ? data.warning
            : "Execute a migração 20261204000001_create_open_delivery.sql no Supabase."
        );
      }
      await loadEvents();
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : "Erro ao carregar a configuração do Open Delivery."
      );
    } finally {
      setLoading(false);
    }
  }, [establishmentId, loadEvents]);

  useEffect(() => {
    let active = true;
    // Fora do corpo síncrono do efeito (regra `react-hooks/set-state-in-effect`).
    (async () => {
      if (active) await loadConfig();
    })();
    return () => {
      active = false;
    };
  }, [loadConfig]);

  /** Limpa os avisos de "copiado". */
  useEffect(() => {
    if (!secretCopied) return;
    const timer = setTimeout(() => setSecretCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [secretCopied]);

  useEffect(() => {
    if (!urlCopied) return;
    const timer = setTimeout(() => setUrlCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [urlCopied]);

  /** Atualiza um campo do formulário. */
  function update<K extends keyof OpenDeliveryConfigState>(
    key: K,
    value: OpenDeliveryConfigState[K]
  ) {
    setConfig((prev) => ({ ...prev, [key]: value }));
  }

  /** Copia o segredo/URL com feedback (clipboard pode estar bloqueado). */
  async function copy(value: string, kind: "secret" | "url") {
    try {
      await navigator.clipboard.writeText(value);
      if (kind === "secret") setSecretCopied(true);
      else setUrlCopied(true);
    } catch {
      setFeedback({
        type: "error",
        message: "Não foi possível copiar. Selecione o texto manualmente.",
      });
    }
  }

  /** Salva a configuração da loja. */
  async function handleSave() {
    if (!establishmentId) return;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch(endpoint("/config", establishmentId), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: establishmentId,
          enabled: config.enabled,
          protocol_version: config.protocolVersion,
          environment: config.environment,
          base_url: config.baseUrl.trim(),
          client_id: config.clientId.trim(),
          client_secret: config.clientSecret.trim(),
          merchant_id: config.merchantId.trim(),
        }),
      });
      const data = await readJson(response);
      if (!response.ok) {
        const message =
          typeof data.error === "string"
            ? data.error
            : "Não foi possível salvar a configuração.";
        throw new Error(message);
      }
      const parsed = parseConfig(data.config);
      if (parsed) setConfig(parsed);
      setMigrationWarning(null);
      setFeedback({
        type: "success",
        message:
          parsed && parsed.enabled
            ? "Integração salva. Os próximos pedidos do cardápio virtual serão enviados ao PDV."
            : "Integração salva. O envio automático está desligado.",
      });
      await loadEvents().catch(() => undefined);
    } catch (err) {
      setFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Erro ao salvar a configuração do Open Delivery.",
      });
    } finally {
      setSaving(false);
    }
  }

  /** Testa a autenticação OAuth2 no PDV com as credenciais salvas. */
  async function handleTest() {
    if (!establishmentId) return;
    setTesting(true);
    setFeedback(null);
    try {
      const response = await fetch(endpoint("/config", establishmentId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ establishment_id: establishmentId }),
      });
      const data = await readJson(response);
      const message =
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : "Não foi possível testar a conexão.";
      setFeedback({ type: data.ok === true ? "success" : "error", message });
      await loadEvents().catch(() => undefined);
    } catch {
      setFeedback({
        type: "error",
        message: "Erro de rede ao testar a conexão com o PDV.",
      });
    } finally {
      setTesting(false);
    }
  }

  /**
   * Desconecta a integração Open Delivery: desliga o envio automático, apaga a
   * URL do PDV, as credenciais OAuth2 e o segredo de retorno. O histórico de
   * eventos e os pedidos da loja continuam intactos.
   *
   * Lança `Error` em caso de falha — o modal de confirmação exibe a mensagem e
   * continua aberto para o lojista tentar de novo.
   */
  async function handleDisconnect() {
    if (!establishmentId) {
      throw new Error("Selecione um estabelecimento para desconectar.");
    }

    const response = await fetch(endpoint("/config", establishmentId), {
      method: "DELETE",
    });
    const data = await readJson(response);
    if (!response.ok) {
      const message =
        typeof data.error === "string"
          ? data.error
          : "Não foi possível desconectar a integração.";
      throw new Error(message);
    }

    const parsed = parseConfig(data.config);
    setConfig(parsed ?? EMPTY_CONFIG);
    setShowClientSecret(false);
    setSecretCopied(false);
    setMigrationWarning(null);
    setDisconnectOpen(false);
    setFeedback({
      type: "success",
      message:
        "Integração desconectada. As credenciais OAuth2 e o segredo de retorno anteriores foram apagados e nenhum pedido será enviado ao PDV.",
    });
    // O histórico ganha a linha “Integração desconectada”; uma falha aqui não
    // desfaz a desconexão já gravada no servidor.
    await loadEvents().catch(() => undefined);
  }

  const webhookUrl =
    establishmentId && origin
      ? `${origin}/api/open-delivery/events?establishment_id=${establishmentId}`
      : "";

  const statusMeta = connectionStatusMeta({
    loading,
    enabled: config.enabled,
    ready: config.ready,
  });

  return (
    <section
      aria-labelledby="open-delivery-config-title"
      className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6"
    >
      <div className="flex flex-col gap-3 border-b border-slate-100 pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2
            id="open-delivery-config-title"
            className="text-lg font-bold text-slate-900"
          >
            Open Delivery — conexão com o PDV
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Configure as credenciais que o seu PDV forneceu. Depois de ativar,
            cada novo pedido do cardápio virtual é enviado automaticamente para
            ele, e o PDV devolve as mudanças de status para o iPepper.
          </p>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-semibold ${statusMeta.className}`}
        >
          {statusMeta.label}
        </span>
      </div>

      {loading && (
        <p className="mt-4 text-sm text-slate-500">Carregando configuração…</p>
      )}

      {loadError && (
        <p
          role="alert"
          className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
        >
          {loadError}
        </p>
      )}

      {migrationWarning && (
        <p
          role="alert"
          className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
        >
          {migrationWarning}
        </p>
      )}

      {feedback && (
        <p
          role="status"
          className={`mt-4 rounded-xl border px-4 py-3 text-sm ${
            feedback.type === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
              : "border-red-200 bg-red-50 text-red-600"
          }`}
        >
          {feedback.message}
        </p>
      )}

      {!loading && establishmentId && (
        <>
          <div className="mt-5 flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <label className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-slate-800">
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(event) => update("enabled", event.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-amber-500 focus:ring-amber-400"
              />
              Enviar pedidos automaticamente para o PDV
            </label>
            <span className="text-xs text-slate-500">
              Último pedido aceito pelo PDV: {formatDateTime(config.lastSyncAt)}
            </span>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="od-version" className={LABEL_CLASS}>
                Versão do protocolo
              </label>
              <select
                id="od-version"
                value={config.protocolVersion}
                onChange={(event) =>
                  update(
                    "protocolVersion",
                    event.target.value as OpenDeliveryProtocolVersion
                  )
                }
                className={INPUT_CLASS}
              >
                {OPEN_DELIVERY_PROTOCOL_VERSIONS.map((version) => {
                  const meta = OPEN_DELIVERY_PROTOCOL_VERSION_META[version];
                  return (
                    <option
                      key={version}
                      value={version}
                      disabled={!meta.available}
                    >
                      {meta.label}
                    </option>
                  );
                })}
              </select>
              <p className="mt-1 text-xs text-slate-500">
                {OPEN_DELIVERY_PROTOCOL_VERSION_META[config.protocolVersion].description}
              </p>
            </div>

            <div>
              <label htmlFor="od-environment" className={LABEL_CLASS}>
                Ambiente
              </label>
              <select
                id="od-environment"
                value={config.environment}
                onChange={(event) =>
                  update(
                    "environment",
                    event.target.value as OpenDeliveryEnvironment
                  )
                }
                className={INPUT_CLASS}
              >
                <option value="sandbox">
                  {OPEN_DELIVERY_ENVIRONMENT_META.sandbox.label}
                </option>
                <option value="production">
                  {OPEN_DELIVERY_ENVIRONMENT_META.production.label}
                </option>
              </select>
              <p className="mt-1 text-xs text-slate-500">
                {OPEN_DELIVERY_ENVIRONMENT_META[config.environment].description}
              </p>
            </div>
          </div>

          <div className="mt-4">
            <label htmlFor="od-base-url" className={LABEL_CLASS}>
              URL da API do PDV
            </label>
            <input
              id="od-base-url"
              type="url"
              inputMode="url"
              placeholder="https://pdv.sualoja.com.br/open-delivery"
              value={config.baseUrl}
              onChange={(event) => update("baseUrl", event.target.value)}
              className={INPUT_CLASS}
            />
            <p className="mt-1 text-xs text-slate-500">
              Sempre HTTPS. Os endpoints <code>/oauth/token</code> e{" "}
              <code>/orders</code> são chamados a partir desta URL.
            </p>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="od-client-id" className={LABEL_CLASS}>
                Client ID
              </label>
              <input
                id="od-client-id"
                type="text"
                autoComplete="off"
                value={config.clientId}
                onChange={(event) => update("clientId", event.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            <div>
              <label htmlFor="od-client-secret" className={LABEL_CLASS}>
                Client Secret
              </label>
              <div className="flex gap-2">
                <input
                  id="od-client-secret"
                  type={showClientSecret ? "text" : "password"}
                  autoComplete="new-password"
                  value={config.clientSecret}
                  onChange={(event) =>
                    update("clientSecret", event.target.value)
                  }
                  className={INPUT_CLASS}
                />
                <button
                  type="button"
                  onClick={() => setShowClientSecret((prev) => !prev)}
                  className={SECONDARY_BUTTON_CLASS}
                  aria-label={
                    showClientSecret
                      ? "Ocultar Client Secret"
                      : "Mostrar Client Secret"
                  }
                >
                  {showClientSecret ? "Ocultar" : "Mostrar"}
                </button>
              </div>
            </div>
          </div>

          <div className="mt-4">
            <label htmlFor="od-merchant-id" className={LABEL_CLASS}>
              Merchant ID
            </label>
            <input
              id="od-merchant-id"
              type="text"
              autoComplete="off"
              value={config.merchantId}
              onChange={(event) => update("merchantId", event.target.value)}
              className={INPUT_CLASS}
            />
            <p className="mt-1 text-xs text-slate-500">
              Identificador da sua loja no PDV (vai em cada pedido enviado).
            </p>
          </div>

          <div className="mt-6 rounded-xl border border-slate-200 bg-slate-50 p-4">
            <h3 className="text-sm font-bold text-slate-900">
              Retorno de status (webhook do PDV)
            </h3>
            <p className="mt-1 text-xs text-slate-600">
              Cadastre esta URL no PDV para ele avisar o iPepper quando o pedido
              for confirmado, despachado ou concluído. O segredo abaixo autentica
              as chamadas (assinatura HMAC ou token).
            </p>

            <div className="mt-3">
              <span className={LABEL_CLASS}>URL de retorno</span>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  readOnly
                  value={webhookUrl || "Selecione um estabelecimento"}
                  className={`${INPUT_CLASS} font-mono text-xs`}
                  aria-label="URL de retorno do webhook"
                />
                <button
                  type="button"
                  onClick={() => copy(webhookUrl, "url")}
                  disabled={!webhookUrl}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {urlCopied ? "Copiado!" : "Copiar"}
                </button>
              </div>
            </div>

            <div className="mt-3">
              <span className={LABEL_CLASS}>Segredo de retorno</span>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  readOnly
                  value={config.webhookSecret ?? "Salve a configuração para gerar"}
                  className={`${INPUT_CLASS} font-mono text-xs`}
                  aria-label="Segredo de retorno do webhook"
                />
                <button
                  type="button"
                  onClick={() =>
                    copy(config.webhookSecret ?? "", "secret")
                  }
                  disabled={!config.webhookSecret}
                  className={SECONDARY_BUTTON_CLASS}
                >
                  {secretCopied ? "Copiado!" : "Copiar"}
                </button>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Ao trocar o segredo, atualize o PDV — o valor anterior deixa de
                ser aceito.
              </p>
            </div>
          </div>

          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className={PRIMARY_BUTTON_CLASS}
            >
              {saving ? "Salvando…" : "Salvar configuração"}
            </button>
            <button
              type="button"
              onClick={handleTest}
              disabled={testing}
              className={SECONDARY_BUTTON_CLASS}
            >
              {testing ? "Testando…" : "Testar conexão"}
            </button>
            {(config.ready || config.enabled) && (
              <button
                type="button"
                onClick={() => setDisconnectOpen(true)}
                disabled={saving || testing}
                className={DANGER_BUTTON_CLASS}
              >
                Desconectar integração
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                loadEvents().catch(() =>
                  setFeedback({
                    type: "error",
                    message: "Não foi possível atualizar os eventos.",
                  })
                );
              }}
              className={SECONDARY_BUTTON_CLASS}
            >
              Atualizar eventos
            </button>
          </div>

          <div className="mt-6">
            <h3 className="text-sm font-bold text-slate-900">Últimos eventos</h3>
            <p className="mt-1 text-xs text-slate-600">
              Pedidos enviados ao PDV e status recebidos dele (mais recentes
              primeiro).
            </p>

            {events.length === 0 ? (
              <p className="mt-3 rounded-xl border border-dashed border-slate-300 bg-white px-4 py-6 text-center text-sm text-slate-500">
                Nenhum evento ainda. Os pedidos aparecem aqui assim que a
                integração estiver ativa.
              </p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                      <th className="px-2 py-2 font-semibold">Quando</th>
                      <th className="px-2 py-2 font-semibold">Evento</th>
                      <th className="px-2 py-2 font-semibold">Direção</th>
                      <th className="px-2 py-2 font-semibold">Status</th>
                      <th className="px-2 py-2 font-semibold">Detalhe</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {events.map((event) => {
                      const tone = eventStatusMeta(event.status, event.event_type);
                      return (
                        <tr key={event.id} className="align-top">
                          <td className="whitespace-nowrap px-2 py-2 text-slate-600">
                            {formatDateTime(event.created_at)}
                          </td>
                          <td className="px-2 py-2 text-slate-800">
                            {eventLabel(event.event_type)}
                            {event.order_id && (
                              <span className="ml-1 font-mono text-[11px] text-slate-400">
                                {event.order_id.slice(0, 8)}
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-2 text-slate-600">
                            {directionLabel(event.event_type, event.direction)}
                          </td>
                          <td className="px-2 py-2">
                            <span
                              className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${tone.className}`}
                            >
                              {tone.label}
                            </span>
                          </td>
                          <td className="max-w-sm px-2 py-2 text-xs text-slate-500">
                            {eventDetail(event)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {disconnectOpen && (
        <DisconnectIntegrationModal
          integrationName="Open Delivery"
          onCancel={() => setDisconnectOpen(false)}
          onConfirm={handleDisconnect}
        />
      )}
    </section>
  );
}
