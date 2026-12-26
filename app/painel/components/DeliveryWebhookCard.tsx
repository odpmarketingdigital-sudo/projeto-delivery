"use client";

/**
 * Card de configuração do webhook de pedidos (sistema de entregas parceiro).
 *
 * Fica em `/painel/integracoes` e conversa com as rotas autenticadas:
 *  - `GET/PUT /api/integrations/webhooks` → URL, eventos, segredo e estado;
 *  - `POST /api/integrations/webhooks/secret` → novo segredo de assinatura;
 *  - `POST /api/integrations/webhooks/test` → evento `order.test` (dados fake);
 *  - `GET/POST /api/integrations/webhooks/deliveries` → histórico e reenvio;
 *  - `DELETE /api/integrations/webhooks` → **Desconectar integração** (limpa a
 *    URL, invalida o segredo e desliga o envio, sem tocar no histórico).
 *
 * A visão principal mostra a URL e o segredo de assinatura lado a lado — os
 * dois valores que o lojista precisa enviar ao parceiro —, junto do
 * liga/desliga, salvar, testar e copiar instruções. Eventos e histórico ficam
 * em “Opções avançadas e histórico”, recolhido por padrão, para não poluir o
 * essencial de quem só quer conectar o sistema de entregas.
 *
 * Regras de negócio ficam no servidor (validação HTTPS, SSRF, assinatura
 * HMAC-SHA256 e filtro de pedidos de retirada); aqui só há formulário e status.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { DisconnectIntegrationModal } from "./DisconnectIntegrationModal";
import {
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_DISCONNECT_EVENT,
  WEBHOOK_EVENTS,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_META,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TEST_EVENT,
  WEBHOOK_TIMESTAMP_HEADER,
  normalizeWebhookEvents,
  type WebhookEvent,
} from "@/lib/integrations/webhookEvents";

/** Estado do formulário (espelha a resposta da API). */
interface WebhookConfigState {
  enabled: boolean;
  url: string;
  secret: string | null;
  events: WebhookEvent[];
  updated_at: string | null;
  ready: boolean;
}

/** Linha do histórico de entregas. */
interface WebhookDeliveryRow {
  id: string;
  order_id: string | null;
  event: string;
  status: string;
  http_status: number | null;
  duration_ms: number | null;
  attempt: number;
  is_test: boolean;
  error_message: string | null;
  created_at: string | null;
}

const EMPTY_CONFIG: WebhookConfigState = {
  enabled: false,
  url: "",
  secret: null,
  events: [...WEBHOOK_EVENTS],
  updated_at: null,
  ready: false,
};

const INPUT_CLASS =
  "w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-300/60 disabled:bg-slate-100";

const PRIMARY_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60";

const SECONDARY_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-60";

const UTILITY_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-1.5 rounded-xl px-1 py-2.5 text-sm font-semibold text-amber-700 underline decoration-amber-300 decoration-dotted underline-offset-4 transition hover:text-amber-800 focus:outline-none focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-60";

/** Ação destrutiva (desconectar integração) — vermelho contornado. */
const DANGER_BUTTON_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-xl border border-red-300 px-4 py-2.5 text-sm font-semibold text-red-700 transition hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-400/40 disabled:cursor-not-allowed disabled:opacity-60";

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

/** Rótulo/cores do status de uma entrega. */
function deliveryStatusMeta(status: string): {
  label: string;
  className: string;
} {
  if (status === "success") {
    return {
      label: "Enviado",
      className: "border-emerald-200 bg-emerald-50 text-emerald-700",
    };
  }
  // `skipped` = registro local (ex.: desconexão da integração), sem envio.
  if (status === "skipped") {
    return {
      label: "Registro",
      className: "border-slate-200 bg-slate-100 text-slate-600",
    };
  }
  return {
    label: "Falhou",
    className: "border-red-200 bg-red-50 text-red-700",
  };
}

/** Rótulo amigável do evento registrado na entrega. */
function eventLabel(event: string): string {
  if (event === WEBHOOK_TEST_EVENT) return "Pedido de teste";
  if (event === WEBHOOK_DISCONNECT_EVENT) return "Integração desconectada";
  const [normalized] = normalizeWebhookEvents([event]);
  return normalized ? WEBHOOK_EVENT_META[normalized].label : event;
}

/** Lê o JSON da resposta sem lançar (corpo vazio/erro continua tratável). */
async function readJson(
  response: Response
): Promise<Record<string, unknown>> {
  try {
    const data = (await response.json()) as unknown;
    return data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Monta a URL da rota já com o `establishment_id` quando conhecido. */
function endpoint(path: string, establishmentId: string | null): string {
  const query = establishmentId
    ? `?establishment_id=${encodeURIComponent(establishmentId)}`
    : "";
  return `/api/integrations/webhooks${path}${query}`;
}

/** Converte o objeto `config` da API no estado do formulário. */
function parseConfig(raw: unknown): WebhookConfigState | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  return {
    enabled: record.enabled === true,
    url: typeof record.url === "string" ? record.url : "",
    secret: typeof record.secret === "string" ? record.secret : null,
    events: normalizeWebhookEvents(record.events),
    updated_at: typeof record.updated_at === "string" ? record.updated_at : null,
    ready: record.ready === true,
  };
}

/**
 * Exemplo resumido do corpo enviado ao parceiro (contrato completo em
 * `docs/parceiro-webhook.md`). Serve apenas para a mensagem copiada ao suporte
 * do sistema de entregas — nenhum dado real da loja é exposto.
 */
const PARTNER_PAYLOAD_EXAMPLE = {
  id: "5f0c8a4e-9c8c-4f1a-9d57-0c9f0b2a7d11",
  event: "order.created",
  test: false,
  version: 1,
  sent_at: "2026-11-27T18:42:10.512Z",
  establishment: {
    id: "1d3f7c0a-2f8b-4d0f-9a2c-5f7f1e1b9a10",
    name: "Minha Loja",
    slug: "minha-loja",
    whatsapp: "5511999998888",
    phone: "1133334444",
  },
  order: {
    id: "b2a1f5d0-7c44-4a5c-9f3e-0d5a1c9e7b22",
    code: "#B2A1F5",
    status: "pendente",
    delivery_type: "entrega",
    created_at: "2026-11-27T18:42:10.120Z",
    subtotal: 33.9,
    delivery_fee: 7.9,
    discount_amount: 0,
    total: 41.8,
    payment_method: "dinheiro",
    payment_status: "pendente",
    notes: null,
    customer: {
      name: "Cliente de exemplo",
      phone: "11999999999",
      address: {
        street: "Rua de Exemplo",
        number: "100",
        neighborhood: "Centro",
        city: "São Paulo",
        complement: null,
        reference: null,
        cep: "01001000",
        latitude: null,
        longitude: null,
      },
    },
    delivery: {
      distance_km: 3.2,
      duration_minutes: 18,
      distance_source: null,
    },
    items: [
      {
        product_id: "00000000-0000-4000-8000-000000000001",
        name: "Produto de exemplo",
        quantity: 1,
        unit_price: 29.9,
        line_total: 29.9,
        notes: null,
        addons: [],
        half_half: null,
      },
    ],
  },
};

/**
 * Mensagem pronta para o lojista enviar ao suporte/desenvolvedor do parceiro
 * (WhatsApp, e-mail etc.), com endpoint, cabeçalhos, assinatura e payload.
 */
function buildPartnerInstructions(input: {
  url: string;
  secret: string | null;
}): string {
  const endpointLine = input.url.trim()
    ? input.url.trim()
    : "https://... (cole aqui a URL que o sistema de entregas deve disponibilizar)";
  const secretLine = input.secret
    ? input.secret
    : "(o segredo aparece depois de salvar a configuração)";

  return [
    "Olá! Segue a configuração do webhook de pedidos da nossa loja no iPepper.",
    "",
    `Endereço que vocês devem disponibilizar: ${endpointLine}`,
    "Método: POST, com Content-Type: application/json e corpo em JSON (UTF-8).",
    "Resposta esperada: qualquer HTTP 2xx em até 8 segundos (3xx e tempo esgotado contam como falha).",
    "",
    "Cabeçalhos enviados em cada pedido:",
    `- ${WEBHOOK_EVENT_HEADER}: order.created, order.accepted, order.ready ou order.test`,
    `- ${WEBHOOK_DELIVERY_HEADER}: identificador da tentativa (muda a cada envio/reenvio)`,
    `- ${WEBHOOK_TIMESTAMP_HEADER}: epoch em segundos`,
    `- ${WEBHOOK_SIGNATURE_HEADER}: sha256=<hex>`,
    "",
    "Como validar a assinatura:",
    `- Calcule HMAC-SHA256 de "<${WEBHOOK_TIMESTAMP_HEADER}>.<corpo bruto>" usando o segredo abaixo.`,
    "- Compare com o valor após \"sha256=\" em tempo constante e recuse timestamps antigos (ex.: mais de 5 minutos).",
    `- Segredo: ${secretLine}`,
    "",
    "Quando enviamos:",
    "- order.created: pedido criado no checkout;",
    "- order.accepted: loja aceitou o pedido;",
    "- order.ready: pedido saiu para entrega.",
    "Pedidos de retirada no balcão nunca são enviados.",
    "",
    "Exemplo do corpo enviado (campos resumidos; o pedido real traz os itens completos):",
    JSON.stringify(PARTNER_PAYLOAD_EXAMPLE, null, 2),
    "",
    "Ao receber, responda 2xx. Qualquer outro status faz a entrega aparecer como falha no painel e poderá ser reenviada.",
  ].join("\n");
}

interface DeliveryWebhookCardProps {
  /** Estabelecimento selecionado no painel (null enquanto carrega). */
  establishmentId: string | null;
}

export default function DeliveryWebhookCard({
  establishmentId,
}: DeliveryWebhookCardProps) {
  const [config, setConfig] = useState<WebhookConfigState>(EMPTY_CONFIG);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [secretBusy, setSecretBusy] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [instructionsCopied, setInstructionsCopied] = useState(false);
  const [feedback, setFeedback] = useState<
    { type: "success" | "error"; message: string } | null
  >(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const selectedEventCount = normalizeWebhookEvents(config.events).length;
  const canEnable = selectedEventCount > 0;
  /** “Desconectar” só aparece quando já existe integração configurada/ativa. */
  const canDisconnect =
    config.ready || config.enabled || Boolean(config.url.trim());
  const instructions = useMemo(
    () => buildPartnerInstructions({ url: config.url, secret: config.secret }),
    [config.url, config.secret]
  );

  /** Carrega o histórico de entregas do estabelecimento selecionado. */
  const loadDeliveries = useCallback(async () => {
    if (!establishmentId) {
      setDeliveries([]);
      return;
    }
    const response = await fetch(endpoint("/deliveries", establishmentId), {
      cache: "no-store",
    });
    const data = await readJson(response);
    if (!response.ok || !Array.isArray(data.deliveries)) {
      throw new Error("Falha ao carregar o histórico de entregas.");
    }
    setDeliveries(data.deliveries as WebhookDeliveryRow[]);
  }, [establishmentId]);

  /** Carrega configuração + histórico quando o estabelecimento muda. */
  const loadConfig = useCallback(async () => {
    if (!establishmentId) {
      setConfig({ ...EMPTY_CONFIG, events: [...WEBHOOK_EVENTS] });
      setDeliveries([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetch(endpoint("", establishmentId), {
        cache: "no-store",
      });
      const data = await readJson(response);
      if (!response.ok) {
        throw new Error("Não foi possível carregar a configuração.");
      }
      const parsed = parseConfig(data.config);
      if (parsed) setConfig(parsed);
      await loadDeliveries();
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : "Erro ao carregar a configuração do webhook."
      );
    } finally {
      setLoading(false);
    }
  }, [establishmentId, loadDeliveries]);

  useEffect(() => {
    let active = true;
    // Chama o carregamento fora do corpo síncrono do efeito (regra
    // `react-hooks/set-state-in-effect`): o `setLoading` só roda após o await.
    (async () => {
      if (active) await loadConfig();
    })();
    return () => {
      active = false;
    };
  }, [loadConfig]);

  /** Limpa o aviso de "copiado" do botão de segredo. */
  useEffect(() => {
    if (!secretCopied) return;
    const timer = setTimeout(() => setSecretCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [secretCopied]);

  /** Limpa o aviso de "copiado" do botão de instruções. */
  useEffect(() => {
    if (!instructionsCopied) return;
    const timer = setTimeout(() => setInstructionsCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [instructionsCopied]);

  /** Marca/desmarca um dos eventos enviados ao parceiro. */
  function handleToggleEvent(event: WebhookEvent) {
    setConfig((prev) => {
      const selected = prev.events.includes(event);
      const events = selected
        ? prev.events.filter((item) => item !== event)
        : [...prev.events, event];
      return { ...prev, events: normalizeWebhookEvents(events) };
    });
  }

  /** Salva URL, liga/desliga e eventos selecionados. */
  async function handleSave() {
    if (!establishmentId) return;
    const url = config.url.trim();
    if (config.enabled && !canEnable) {
      setFeedback({
        type: "error",
        message:
          "Selecione ao menos um evento para ativar o envio automático.",
      });
      return;
    }
    if (config.enabled && !url) {
      setFeedback({
        type: "error",
        message:
          "Informe a URL do sistema de entregas antes de ativar o envio.",
      });
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch(endpoint("", establishmentId), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: establishmentId,
          url,
          enabled: config.enabled,
          events: config.events,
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
      const enabled = parsed ? parsed.enabled : config.enabled;
      setFeedback({
        type: "success",
        message: enabled
          ? "Configuração salva. Os próximos pedidos de entrega serão enviados automaticamente."
          : "Configuração salva. O envio automático está desligado.",
      });
      await loadDeliveries();
    } catch (err) {
      setFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Não foi possível salvar a configuração.",
      });
    } finally {
      setSaving(false);
    }
  }

  /** Dispara o evento `order.test` com dados fictícios para o parceiro. */
  async function handleTest() {
    if (!establishmentId) return;
    setTesting(true);
    setFeedback(null);
    try {
      const response = await fetch(endpoint("/test", establishmentId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ establishment_id: establishmentId }),
      });
      const data = await readJson(response);
      if (!response.ok) {
        const message =
          typeof data.error === "string"
            ? data.error
            : "Não foi possível enviar o pedido de teste.";
        throw new Error(message);
      }
      await loadDeliveries();
      // 200 com `ok: false` = o envio aconteceu, mas o parceiro recusou/timeout.
      if (data.ok === false) {
        const message =
          typeof data.error === "string" && data.error
            ? data.error
            : "O parceiro não aceitou o pedido de teste.";
        setFeedback({
          type: "error",
          message: `O teste não foi aceito pelo parceiro: ${message}`,
        });
        return;
      }
      setFeedback({
        type: "success",
        message:
          "Pedido de teste enviado. Confira no sistema de entregas se ele chegou; o resultado também aparece no histórico abaixo.",
      });
    } catch (err) {
      setFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Não foi possível enviar o pedido de teste.",
      });
    } finally {
      setTesting(false);
    }
  }

  /** Gera um novo segredo de assinatura (invalida o anterior no parceiro). */
  async function handleGenerateSecret() {
    if (!establishmentId) return;
    const confirmed = window.confirm(
      "Gerar um novo segredo? O sistema de entregas precisa ser atualizado com o novo valor, senão as assinaturas passam a ser recusadas."
    );
    if (!confirmed) return;

    setSecretBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(endpoint("/secret", establishmentId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ establishment_id: establishmentId }),
      });
      const data = await readJson(response);
      if (!response.ok) {
        const message =
          typeof data.error === "string"
            ? data.error
            : "Não foi possível gerar um novo segredo.";
        throw new Error(message);
      }
      // A rota devolve só `{ secret }`; mantemos o resto da configuração atual.
      const secret = typeof data.secret === "string" ? data.secret : null;
      if (secret) {
        setConfig((prev) => ({ ...prev, secret, ready: Boolean(prev.url) }));
      } else {
        await loadConfig();
      }
      setSecretCopied(false);
      setFeedback({
        type: "success",
        message:
          "Novo segredo gerado. Copie o valor e envie ao parceiro; o anterior deixou de valer.",
      });
    } catch (err) {
      setFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Não foi possível gerar um novo segredo.",
      });
    } finally {
      setSecretBusy(false);
    }
  }

  /**
   * Desconecta a integração com o sistema de entregas: desliga o envio
   * automático, apaga a URL e invalida o segredo de assinatura. Histórico de
   * entregas e pedidos da loja continuam intactos.
   *
   * Lança `Error` em caso de falha — o modal de confirmação exibe a mensagem e
   * continua aberto para o lojista tentar de novo.
   */
  async function handleDisconnect() {
    if (!establishmentId) return;

    const response = await fetch(endpoint("", establishmentId), {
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
    setConfig(parsed ?? { ...EMPTY_CONFIG, events: [...WEBHOOK_EVENTS] });
    setSecretCopied(false);
    setInstructionsCopied(false);
    setDisconnectOpen(false);
    setFeedback({
      type: "success",
      message:
        "Integração desconectada. A URL e o segredo de assinatura anteriores foram invalidados e nenhum pedido será enviado automaticamente.",
    });
    // O histórico ganha a linha “Integração desconectada”; uma falha aqui não
    // desfaz a desconexão já gravada no servidor.
    await loadDeliveries().catch(() => undefined);
  }

  /** Copia um texto para a área de transferência (com fallback antigo). */
  async function copyText(value: string) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return;
    }
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "absolute";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
  }

  /** Copia o segredo de assinatura para enviar ao parceiro. */
  async function handleCopySecret() {
    if (!config.secret) return;
    try {
      await copyText(config.secret);
      setSecretCopied(true);
      setFeedback({
        type: "success",
        message: "Segredo copiado. Envie ao parceiro por um canal seguro.",
      });
    } catch (err) {
      setFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Não foi possível copiar o segredo.",
      });
    }
  }

  /** Copia o texto de integração (URL + segredo) pronto para o parceiro. */
  async function handleCopyInstructions() {
    try {
      await copyText(instructions);
      setInstructionsCopied(true);
      if (!config.ready) {
        setFeedback({
          type: "error",
          message:
            "Instruções copiadas, mas a configuração ainda não está salva. Clique em Salvar e copie de novo para enviar a URL e o segredo de assinatura corretos ao parceiro.",
        });
        return;
      }
      setFeedback({
        type: "success",
        message:
          "Instruções copiadas com a URL e o segredo de assinatura. Cole em um e-mail ou no WhatsApp do parceiro.",
      });
    } catch (err) {
      setFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Não foi possível copiar as instruções.",
      });
    }
  }

  /** Reenvia manualmente uma entrega que falhou. */
  async function handleResend(deliveryId: string) {
    if (!establishmentId) return;
    setResendingId(deliveryId);
    setFeedback(null);
    try {
      const response = await fetch(endpoint("/deliveries", establishmentId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: establishmentId,
          delivery_id: deliveryId,
        }),
      });
      const data = await readJson(response);
      if (!response.ok) {
        const message =
          typeof data.error === "string"
            ? data.error
            : "Não foi possível reenviar a entrega.";
        throw new Error(message);
      }
      await loadDeliveries();
      // 200 com `ok: false` = reenvio feito, mas o parceiro recusou/timeout.
      if (data.ok === false) {
        const message =
          typeof data.error === "string" && data.error
            ? data.error
            : "O parceiro não aceitou a entrega reenviada.";
        setFeedback({
          type: "error",
          message: `O reenvio não foi aceito pelo parceiro: ${message}`,
        });
        return;
      }
      setFeedback({
        type: "success",
        message: "Entrega reenviada. O resultado aparece no histórico.",
      });
    } catch (err) {
      setFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Não foi possível reenviar a entrega.",
      });
    } finally {
      setResendingId(null);
    }
  }

  return (
    <section
      aria-labelledby="delivery-webhook-title"
      className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden="true"
          className="h-2.5 w-2.5 rounded-full bg-indigo-400"
        />
        <h2
          id="delivery-webhook-title"
          className="text-lg font-bold text-slate-900"
        >
          Sistema de entregas
        </h2>
        {config.ready && (
          <span
            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
              config.enabled
                ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                : "border-slate-200 bg-slate-100 text-slate-600"
            }`}
          >
            {config.enabled ? "Envio ativo" : "Envio pausado"}
          </span>
        )}
        {!loading && !config.ready && (
          <span className="rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
            Disponível
          </span>
        )}
      </div>

      <p className="mt-1 max-w-3xl text-sm text-slate-600">
        Cole o endereço (link) que o sistema de entregas da sua loja forneceu.
        Cada pedido de entrega é enviado automaticamente para esse endereço.{" "}
        <strong className="font-semibold text-slate-800">
          Pedidos de retirada no balcão nunca são enviados.
        </strong>
      </p>

      {loadError && (
        <p
          role="alert"
          className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {loadError}
        </p>
      )}

      {!loading && !config.ready && (
        <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Integração ainda não configurada. Cole a URL, clique em Salvar e ative
          o envio automático. Se o sistema de entregas não forneceu o endereço,
          peça a eles um link HTTPS que receba requisições POST em JSON.
        </p>
      )}

      <div className="mt-5">
        <label
          htmlFor="delivery-webhook-url"
          className="mb-1.5 block text-sm font-semibold text-slate-800"
        >
          URL do sistema de entregas
        </label>
        <input
          id="delivery-webhook-url"
          type="url"
          inputMode="url"
          value={config.url}
          onChange={(event) =>
            setConfig((prev) => ({ ...prev, url: event.target.value }))
          }
          placeholder="https://..."
          disabled={!establishmentId || loading}
          autoComplete="off"
          spellCheck={false}
          className={INPUT_CLASS}
        />
        <p className="mt-1 text-xs text-slate-500">
          Precisa começar com https://. O endereço é conferido quando você
          clica em Salvar.
        </p>
      </div>

      {/* Segredo de assinatura — ao lado da URL, já que os dois vão ao parceiro */}
      <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
        <p className="text-sm font-semibold text-slate-800">
          Segredo de assinatura
        </p>
        <p className="mt-1 text-xs leading-relaxed text-slate-600">
          Envie este segredo junto com a URL para o sistema de entregas. Com
          ele, o parceiro confirma que cada pedido veio mesmo da sua loja antes
          de aceitar a entrega.
        </p>
        {config.secret ? (
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <input
              readOnly
              value={config.secret}
              onFocus={(event) => event.currentTarget.select()}
              aria-label="Segredo de assinatura"
              className="w-full rounded-xl border border-slate-300 bg-slate-100 px-3 py-2 font-mono text-xs text-slate-800"
            />
            <div className="flex shrink-0 gap-2">
              <button
                type="button"
                onClick={() => void handleCopySecret()}
                className={SECONDARY_BUTTON_CLASS}
              >
                {secretCopied ? "Copiado" : "Copiar"}
              </button>
              <button
                type="button"
                onClick={() => void handleGenerateSecret()}
                disabled={secretBusy}
                className={SECONDARY_BUTTON_CLASS}
              >
                {secretBusy ? "Gerando..." : "Gerar novo"}
              </button>
            </div>
          </div>
        ) : (
          <p className="mt-3 rounded-xl border border-dashed border-slate-300 bg-white px-3 py-2 text-xs text-slate-600">
            Nenhum segredo gerado ainda. Ele é criado automaticamente na
            primeira vez que a configuração é salva.
          </p>
        )}
        <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
          Tecnicamente, cada pedido leva os cabeçalhos{" "}
          <code className="rounded bg-slate-200 px-1">
            {WEBHOOK_SIGNATURE_HEADER}
          </code>{" "}
          (HMAC-SHA256 de{" "}
          <code className="rounded bg-slate-200 px-1">
            &lt;timestamp&gt;.&lt;corpo&gt;
          </code>
          ) e{" "}
          <code className="rounded bg-slate-200 px-1">
            {WEBHOOK_TIMESTAMP_HEADER}
          </code>
          . O parceiro usa esse segredo para recusar reenvios antigos ou
          forjados.
        </p>
      </div>

      <div className="mt-4 flex items-start justify-between gap-4 rounded-xl border border-slate-200 bg-slate-50 px-3 py-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-800">
            Ativar envio automático de pedidos de entrega
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            Pedidos de retirada no balcão nunca são enviados. Com o envio
            desligado, a configuração continua salva e nada é enviado.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          aria-label="Ativar envio automático de pedidos de entrega"
          onClick={() =>
            setConfig((prev) => ({ ...prev, enabled: !prev.enabled }))
          }
          disabled={!establishmentId || loading}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60 ${
            config.enabled ? "bg-emerald-500" : "bg-slate-300"
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
              config.enabled ? "translate-x-[22px]" : "translate-x-0.5"
            }`}
          />
        </button>
      </div>

      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || loading || !establishmentId}
          className={PRIMARY_BUTTON_CLASS}
        >
          {saving ? "Salvando..." : "Salvar"}
        </button>
        <button
          type="button"
          onClick={() => void handleTest()}
          disabled={testing || loading || !establishmentId}
          className={SECONDARY_BUTTON_CLASS}
        >
          {testing ? "Enviando teste..." : "Enviar pedido de teste"}
        </button>
        {canDisconnect && (
          <button
            type="button"
            onClick={() => setDisconnectOpen(true)}
            disabled={loading || !establishmentId}
            className={DANGER_BUTTON_CLASS}
          >
            Desconectar integração
          </button>
        )}
        <button
          type="button"
          onClick={() => void handleCopyInstructions()}
          disabled={loading || !establishmentId}
          className={`${UTILITY_BUTTON_CLASS} sm:ml-auto`}
        >
          {instructionsCopied
            ? "Instruções copiadas"
            : "Copiar instruções para o parceiro"}
        </button>
      </div>

      {feedback && (
        <div
          role="status"
          className={`mt-4 rounded-xl border px-3 py-2 text-xs ${
            feedback.type === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
              : "border-red-200 bg-red-50 text-red-700"
          }`}
        >
          {feedback.message}
        </div>
      )}

      {config.updated_at && (
        <p className="mt-3 text-xs text-slate-500">
          Última alteração: {formatDateTime(config.updated_at)}
        </p>
      )}

      <details className="group mt-6 rounded-2xl border border-slate-200 bg-slate-50">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-sm font-semibold text-slate-800 transition hover:text-slate-950 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 [&::-webkit-details-marker]:hidden">
          Opções avançadas e histórico
          <svg
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-slate-500 transition group-open:rotate-180"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            viewBox="0 0 24 24"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </summary>

        <div className="flex flex-col gap-5 border-t border-slate-200 bg-white p-4 sm:p-5">
          {/* Eventos enviados */}
          <fieldset className="rounded-xl border border-slate-200 p-4">
            <legend className="px-1 text-xs font-semibold uppercase tracking-wider text-slate-500">
              Eventos enviados
            </legend>
            <p className="mt-1 text-xs text-slate-500">
              Escolha os momentos em que o parceiro deve receber o pedido. As
              três opções já vêm marcadas e atendem a maioria das operações.
            </p>
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {WEBHOOK_EVENTS.map((event) => {
                const meta = WEBHOOK_EVENT_META[event];
                const checked = config.events.includes(event);
                return (
                  <label
                    key={event}
                    className={`flex cursor-pointer items-start gap-2 rounded-xl border px-3 py-2.5 transition ${
                      checked
                        ? "border-amber-300 bg-amber-50/60"
                        : "border-slate-200 bg-white hover:border-slate-300"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => handleToggleEvent(event)}
                      disabled={!establishmentId || loading}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-500 focus:ring-amber-400"
                    />
                    <span className="min-w-0 text-sm">
                      <span className="block font-semibold text-slate-800">
                        {meta.label}
                      </span>
                      <span className="mt-0.5 block text-xs text-slate-500">
                        {meta.description}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            {!canEnable && (
              <p role="alert" className="mt-2 text-xs font-medium text-red-600">
                Marque ao menos um evento para ativar o envio automático.
              </p>
            )}
          </fieldset>

          {/* Histórico de entregas */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                Últimas entregas
              </h3>
              <button
                type="button"
                onClick={() => {
                  void loadDeliveries().catch((err: unknown) =>
                    setFeedback({
                      type: "error",
                      message:
                        err instanceof Error
                          ? err.message
                          : "Não foi possível atualizar o histórico.",
                    })
                  );
                }}
                disabled={loading || !establishmentId}
                className={UTILITY_BUTTON_CLASS}
              >
                Atualizar
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Cada linha é uma tentativa de envio. Falhas podem ser reenviadas
              manualmente.
            </p>

            {loading ? (
              <p className="mt-3 text-xs text-slate-500">
                Carregando histórico...
              </p>
            ) : deliveries.length === 0 ? (
              <p className="mt-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-3 py-4 text-center text-xs text-slate-500">
                Nenhum envio registrado ainda. Use “Enviar pedido de teste” para
                confirmar a conexão com o parceiro.
              </p>
            ) : (
              <div className="mt-3 overflow-x-auto rounded-xl border border-slate-200">
                <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                  <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        Quando
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        Evento
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        Pedido
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold">
                        Status
                      </th>
                      <th
                        scope="col"
                        className="px-3 py-2 text-right font-semibold"
                      >
                        <span className="sr-only">Ações</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {deliveries.map((delivery) => {
                      const meta = deliveryStatusMeta(delivery.status);
                      return (
                        <tr key={delivery.id}>
                          <td className="whitespace-nowrap px-3 py-2 text-slate-600">
                            {formatDateTime(delivery.created_at)}
                          </td>
                          <td className="px-3 py-2">
                            <span className="font-medium text-slate-800">
                              {eventLabel(delivery.event)}
                            </span>
                            {delivery.is_test && (
                              <span className="ml-1 rounded bg-slate-100 px-1 py-0.5 text-[10px] font-semibold uppercase text-slate-500">
                                teste
                              </span>
                            )}
                          </td>

                          <td className="px-3 py-2 font-mono text-[11px] text-slate-500">
                            {delivery.order_id
                              ? delivery.order_id.slice(0, 8)
                              : "—"}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={`rounded-full border px-2 py-0.5 font-semibold ${meta.className}`}
                            >
                              {meta.label}
                            </span>
                            {delivery.http_status !== null && (
                              <span className="ml-1 text-slate-400">
                                HTTP {delivery.http_status}
                              </span>
                            )}
                            {delivery.attempt > 1 && (
                              <span className="ml-1 text-slate-400">
                                tentativa {delivery.attempt}
                              </span>
                            )}
                            {delivery.error_message && (
                              <p
                                title={delivery.error_message}
                                className="mt-0.5 max-w-xs truncate text-[11px] text-red-600"
                              >
                                {delivery.error_message}
                              </p>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {delivery.status === "failed" && (
                              <button
                                type="button"
                                onClick={() => void handleResend(delivery.id)}
                                disabled={resendingId === delivery.id}
                                className={UTILITY_BUTTON_CLASS}
                              >
                                {resendingId === delivery.id
                                  ? "Reenviando..."
                                  : "Reenviar"}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </details>

      {disconnectOpen && (
        <DisconnectIntegrationModal
          integrationName="Sistema de entregas"
          onCancel={() => setDisconnectOpen(false)}
          onConfirm={handleDisconnect}
        />
      )}
    </section>
  );
}
