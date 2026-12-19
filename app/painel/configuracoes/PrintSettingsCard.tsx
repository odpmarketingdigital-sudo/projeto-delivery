"use client";

import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_PRINTER_PORT,
  MAX_PRINT_STATIONS,
  PRINT_AGENT_INSTALLER_FILE_NAME,
  PRINT_MODE_LABELS,
  PRINT_MODES,
  isFixedPrintStationKey,
  makePrintStationKey,
  normalizePrintSettings,
  printAgentDownloadUrl,
  printStationTargetLabel,
  validatePrintSettings,
  type PrintSettings,
  type PrintStation,
} from "@/lib/printSettings";

/**
 * Card **Impressão & Agente Local** de `/painel/configuracoes`.
 *
 * Configura a largura padrão da bobina (58/80 mm), os setores/impressoras
 * (Balcão/Caixa, Cozinha e setores customizados) com modo rede (`escpos_tcp`,
 * IP + porta 9100), USB (`escpos_usb`, nome exato da fila no Windows) ou
 * navegador (`browser`), e as opções de impressão automática. Também permite
 * baixar o instalador do agente Windows (`iPepperPrintAgentSetup.exe`), gerar
 * o token do agente, enfileirar um job de teste ESC/POS (acompanhando o status
 * na fila) e baixar o payload `.bin` para inspeção.
 *
 * Conversa com:
 *  - `GET/PUT /api/print/settings` (configuração em `establishments.print_settings`);
 *  - `POST/DELETE /api/print/settings/agent-token` (token do agente Windows);
 *  - `POST /api/print/jobs { action: "test" }` (enfileira `print_jobs`);
 *  - `GET /api/print/jobs` (status do último job de teste);
 *  - `GET /api/print/test` (baixa o binário ESC/POS de teste).
 */
interface PrintSettingsCardProps {
  /** Loja selecionada em `/painel/configuracoes` (null enquanto carrega). */
  establishmentId: string | null;
}

interface PrintJobSummary {
  id?: string;
  status?: string;
  error_message?: string | null;
}

interface PrintJobTestResponse {
  queued?: number;
  fallback?: boolean;
  warning?: string | null;
  error?: string;
  jobs?: PrintJobSummary[];
}

/** Último job de teste enfileirado, para acompanhar o status na fila. */
interface TestJobSnapshot {
  id: string;
  status: string;
  error_message: string | null;
}

/** Passos exibidos no guia visual de instalação do agente Windows. */
const PRINT_SETUP_STEPS: Array<{ step: string; title: string; detail: string }> = [
  {
    step: "1",
    title: "Baixar o agente",
    detail: "Instale no PC da loja ligado à impressora (Windows 10/11).",
  },
  {
    step: "2",
    title: "Copiar o token",
    detail: "Clique em Copiar token e cole no instalador do agente.",
  },
  {
    step: "3",
    title: "Configurar a impressora",
    detail: "Escolha USB (nome no Windows) ou Rede (IP + porta) e salve.",
  },
];

interface AgentTokenData {
  token: string | null;
  created_at: string | null;
  updated_at: string | null;
  migration_pending: boolean;
  warning: string | null;
}

interface AgentTokenApiResponse {
  agent_token?: {
    token?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
    migration_pending?: unknown;
    warning?: unknown;
  };
  error?: string;
  migration_required?: boolean;
}

const EMPTY_AGENT_TOKEN: AgentTokenData = {
  token: null,
  created_at: null,
  updated_at: null,
  migration_pending: false,
  warning: null,
};

function normalizeAgentTokenResponse(
  data: AgentTokenApiResponse
): AgentTokenData {
  const raw = data.agent_token;
  return {
    token:
      typeof raw?.token === "string" && raw.token ? raw.token : null,
    created_at:
      typeof raw?.created_at === "string" && raw.created_at
        ? raw.created_at
        : null,
    updated_at:
      typeof raw?.updated_at === "string" && raw.updated_at
        ? raw.updated_at
        : null,
    migration_pending: raw?.migration_pending === true,
    warning:
      typeof raw?.warning === "string" && raw.warning ? raw.warning : null,
  };
}

function formatDateTime(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("pt-BR");
}

function settingsEndpoint(establishmentId: string | null): string {
  const base = "/api/print/settings";
  return establishmentId
    ? `${base}?establishment_id=${encodeURIComponent(establishmentId)}`
    : base;
}

function testDownloadEndpoint(
  establishmentId: string | null,
  stationKey: string
): string {
  const params = new URLSearchParams({ station_key: stationKey });
  if (establishmentId) params.set("establishment_id", establishmentId);
  return `/api/print/test?${params.toString()}`;
}

const inputClass =
  "w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition placeholder:text-slate-500 hover:border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-50";

export function PrintSettingsCard({ establishmentId }: PrintSettingsCardProps) {
  const [settings, setSettings] = useState<PrintSettings>(() =>
    normalizePrintSettings(null)
  );
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [migrationPending, setMigrationPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [testStationKey, setTestStationKey] = useState("");
  const [agentToken, setAgentToken] =
    useState<AgentTokenData>(EMPTY_AGENT_TOKEN);
  const [isGeneratingToken, setIsGeneratingToken] = useState(false);
  const [isRevokingToken, setIsRevokingToken] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [testJob, setTestJob] = useState<TestJobSnapshot | null>(null);

  const clearFeedback = useCallback(() => {
    setError(null);
    setWarning(null);
    setFeedback(null);
  }, []);

  const loadSettings = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    try {
      const res = await fetch(settingsEndpoint(establishmentId), {
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as {
        settings?: unknown;
        migration_pending?: boolean;
        warning?: string | null;
        error?: string;
        agent_token?: AgentTokenApiResponse["agent_token"];
      };
      if (!res.ok) {
        throw new Error(
          data.error ?? "Falha ao carregar a configuração de impressão."
        );
      }
      setSettings(normalizePrintSettings(data.settings));
      setMigrationPending(data.migration_pending === true);
      setWarning(
        typeof data.warning === "string" && data.warning ? data.warning : null
      );
      setAgentToken(
        normalizeAgentTokenResponse({ agent_token: data.agent_token })
      );
      setTokenCopied(false);
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Erro inesperado ao carregar a impressão."
      );
    } finally {
      setIsLoading(false);
    }
  }, [establishmentId]);

  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await loadSettings();
    })();
    return () => {
      active = false;
    };
  }, [loadSettings]);

  // Acompanha o job de teste (pending → printed/error) para confirmar na tela
  // que o agente local realmente enviou o cupom à térmica.
  useEffect(() => {
    if (!testJob || testJob.status !== "pending" || !establishmentId) return;
    let active = true;
    let attempts = 0;
    let timer: number | null = null;
    const jobId = testJob.id;

    const poll = async (): Promise<void> => {
      attempts += 1;
      try {
        const params = new URLSearchParams({
          establishment_id: establishmentId,
          limit: "5",
        });
        const res = await fetch(`/api/print/jobs?${params.toString()}`, {
          cache: "no-store",
        });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            jobs?: PrintJobSummary[];
          };
          const job = (data.jobs ?? []).find((item) => item.id === jobId);
          if (
            active &&
            job &&
            typeof job.status === "string" &&
            job.status !== "pending"
          ) {
            setTestJob({
              id: jobId,
              status: job.status,
              error_message:
                typeof job.error_message === "string" && job.error_message
                  ? job.error_message
                  : null,
            });
            return;
          }
        }
      } catch {
        // Acompanhamento apenas informativo: ignora falhas de rede.
      }
      if (active && attempts < 12) {
        timer = window.setTimeout(() => void poll(), 2500);
      }
    };

    void poll();
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [establishmentId, testJob]);

  const fieldsDisabled = isLoading || migrationPending;

  const updateStation = (key: string, patch: Partial<PrintStation>) => {
    clearFeedback();
    setSettings((prev) => ({
      ...prev,
      stations: prev.stations.map((station) =>
        station.key === key ? { ...station, ...patch } : station
      ),
    }));
  };

  const handleAddStation = () => {
    clearFeedback();
    setSettings((prev) => {
      if (prev.stations.length >= MAX_PRINT_STATIONS) {
        setError(
          `Configure no máximo ${MAX_PRINT_STATIONS} setores de impressão.`
        );
        return prev;
      }
      const label = `Setor ${prev.stations.length + 1}`;
      const key = makePrintStationKey(
        label,
        prev.stations.map((station) => station.key)
      );
      const nextStation: PrintStation = {
        key,
        label,
        enabled: false,
        mode: "escpos_tcp",
        host: "",
        port: DEFAULT_PRINTER_PORT,
      };
      return { ...prev, stations: [...prev.stations, nextStation] };
    });
  };

  const handleRemoveStation = (key: string) => {
    if (isFixedPrintStationKey(key)) return;
    clearFeedback();
    setSettings((prev) => ({
      ...prev,
      stations: prev.stations.filter((station) => station.key !== key),
    }));
    if (testStationKey === key) setTestStationKey("");
  };

  const handleSave = useCallback(async (): Promise<void> => {
    if (!establishmentId) {
      setError("Selecione um estabelecimento para salvar a impressão.");
      return;
    }
    const validation = validatePrintSettings(settings);
    if (validation) {
      setError(validation);
      setWarning(null);
      setFeedback(null);
      return;
    }

    setIsSaving(true);
    clearFeedback();
    try {
      const res = await fetch("/api/print/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ establishment_id: establishmentId, settings }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        settings?: unknown;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(
          data.error ?? "Falha ao salvar a configuração de impressão."
        );
      }
      setSettings(normalizePrintSettings(data.settings ?? settings));
      setMigrationPending(false);
      setFeedback(
        "Configuração de impressão salva. O agente local já pode consumir os jobs da fila."
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Erro inesperado ao salvar."
      );
    } finally {
      setIsSaving(false);
    }
  }, [clearFeedback, establishmentId, settings]);

  const enabledStations = settings.stations.filter((station) => station.enabled);
  const testableStations = enabledStations.filter(
    (station) => station.mode !== "browser"
  );
  const activeTestKey = testableStations.some(
    (station) => station.key === testStationKey
  )
    ? testStationKey
    : (testableStations[0]?.key ?? "");

  const handleTestPrint = async (): Promise<void> => {
    if (!establishmentId || !activeTestKey) {
      setError("Ative ao menos uma impressora ESC/POS (rede ou USB) para testar.");
      return;
    }
    setIsTesting(true);
    clearFeedback();
    setTestJob(null);
    try {
      const res = await fetch("/api/print/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: establishmentId,
          action: "test",
          station_key: activeTestKey,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as PrintJobTestResponse;
      if (!res.ok) {
        throw new Error(data.error ?? "Falha ao enfileirar o teste de impressão.");
      }
      const queued =
        typeof data.queued === "number" && data.queued > 0 ? data.queued : 0;
      const firstJob = data.jobs?.[0];
      const jobId = firstJob?.id?.slice(0, 8);
      if (queued > 0) {
        setTestJob(
          firstJob?.id
            ? {
                id: firstJob.id,
                status: firstJob.status ?? "pending",
                error_message: firstJob.error_message ?? null,
              }
            : null
        );
        setFeedback(
          `Teste ESC/POS enfileirado${jobId ? ` (job #${jobId})` : ""}. O agente local vai enviar o cupom à impressora.`
        );
        if (typeof data.warning === "string" && data.warning) {
          setWarning(data.warning);
        }
      } else if (typeof data.warning === "string" && data.warning) {
        setWarning(data.warning);
      } else {
        setError(
          "Nenhum job de teste foi enfileirado. Verifique a configuração do setor."
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado no teste.");
    } finally {
      setIsTesting(false);
    }
  };

  const handleGenerateAgentToken = async (): Promise<void> => {
    if (!establishmentId) {
      setError("Selecione um estabelecimento para gerar o token do agente.");
      return;
    }
    if (
      agentToken.token &&
      !window.confirm(
        "Gerar um novo token desativa o token atual, então o agente da loja para de imprimir até receber o novo token. Depois de copiar o novo token, abra o ícone do iPepper Impressão na bandeja do PC da loja (ou o atalho Configurar Token - iPepper Impressão no Menu Iniciar) e cole-o. Deseja continuar?"
      )
    ) {
      return;
    }
    setIsGeneratingToken(true);
    clearFeedback();
    setTokenCopied(false);
    try {
      const res = await fetch("/api/print/settings/agent-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ establishment_id: establishmentId }),
      });
      const data = (await res.json().catch(() => ({}))) as AgentTokenApiResponse;
      if (!res.ok) {
        throw new Error(
          data.error ?? "Falha ao gerar o token do agente de impressão."
        );
      }
      setAgentToken(normalizeAgentTokenResponse(data));
      setFeedback(
        "Novo token gerado. Clique em Copiar token e cole no campo Token do Agente (no instalador, ou depois no ícone da bandeja do PC da loja em Trocar token)."
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Erro inesperado ao gerar o token do agente."
      );
    } finally {
      setIsGeneratingToken(false);
    }
  };

  const handleRevokeAgentToken = async (): Promise<void> => {
    if (!establishmentId || !agentToken.token) return;
    if (
      !window.confirm(
        "Revogar o token? O agente da loja deixa de imprimir até você gerar um novo token e colá-lo no ícone da bandeja do PC da loja (Trocar token)."
      )
    ) {
      return;
    }
    setIsRevokingToken(true);
    clearFeedback();
    setTokenCopied(false);
    try {
      const params = new URLSearchParams({
        establishment_id: establishmentId,
      });
      const res = await fetch(
        `/api/print/settings/agent-token?${params.toString()}`,
        { method: "DELETE" }
      );
      const data = (await res.json().catch(() => ({}))) as AgentTokenApiResponse;
      if (!res.ok) {
        throw new Error(
          data.error ?? "Falha ao revogar o token do agente de impressão."
        );
      }
      setAgentToken(normalizeAgentTokenResponse(data));
      setFeedback(
        "Token revogado. O agente instalado não conseguirá mais consultar a fila de impressão."
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Erro inesperado ao revogar o token do agente."
      );
    } finally {
      setIsRevokingToken(false);
    }
  };

  const handleCopyAgentToken = async (): Promise<void> => {
    if (!agentToken.token) return;
    try {
      await navigator.clipboard.writeText(agentToken.token);
      setTokenCopied(true);
      window.setTimeout(() => setTokenCopied(false), 2000);
    } catch {
      setError(
        "Não foi possível copiar o token. Selecione o texto e copie manualmente."
      );
    }
  };

  const agentTokenUpdatedLabel = formatDateTime(
    agentToken.updated_at ?? agentToken.created_at
  );

  const downloadHref = activeTestKey
    ? testDownloadEndpoint(establishmentId, activeTestKey)
    : null;

  const downloadUrl = printAgentDownloadUrl();

  return (
    <section
      aria-labelledby="print-settings-title"
      className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="mt-1.5 h-2.5 w-2.5 rounded-full bg-violet-400" />
        <h2 id="print-settings-title" className="font-semibold text-slate-900">
          Impressão &amp; Agente Local
        </h2>
        <span className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-violet-100 px-2.5 py-1 text-xs font-semibold text-violet-700">
          <span aria-hidden="true">🖨️</span>
          Fila ESC/POS
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-slate-600">
        O <strong>iPepper Impressão</strong> (agente para Windows) consulta a
        fila <code>print_jobs</code> do servidor e envia comandos ESC/POS direto
        à térmica — por <strong>rede</strong> (IP + porta) ou{" "}
        <strong>USB</strong> (nome da impressora no Windows) —, sem terminal nem
        arquivo <code>.env.local</code> no PC da loja. Se nenhum setor ESC/POS
        estiver ativo, os cupons continuam saindo pelo navegador (
        <code>window.print()</code>).
      </p>

      {migrationPending && (
        <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800">
          {warning ??
            "A migração de impressão ainda não foi aplicada no banco. Execute 20261214000001_create_print_jobs.sql no SQL Editor do Supabase para habilitar a fila."}
        </p>
      )}

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      {feedback && (
        <p className="mt-3 flex items-center gap-2 text-sm text-green-600">
          <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
          {feedback}
        </p>
      )}
      {warning && !migrationPending && (
        <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-700">
          {warning}
        </p>
      )}

      <div className="mt-4">
        <span className="mb-1.5 block text-sm font-medium text-slate-700">
          Largura padrão da bobina
        </span>
        <div
          role="group"
          aria-label="Largura padrão da bobina"
          className="inline-flex rounded-xl border border-slate-300 bg-white p-1"
        >
          {(["58", "80"] as const).map((width) => {
            const active = settings.paper_width === width;
            return (
              <button
                key={width}
                type="button"
                disabled={fieldsDisabled}
                aria-pressed={active}
                onClick={() => {
                  clearFeedback();
                  setSettings((prev) => ({ ...prev, paper_width: width }));
                }}
                className={`rounded-lg px-4 py-2 text-xs font-bold transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? "bg-violet-500 text-white shadow-sm"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                {width} mm
              </button>
            );
          })}
        </div>
        <p className="mt-1 text-xs text-slate-500">
          58 mm = 32 colunas · 80 mm = 48 colunas no payload ESC/POS.
        </p>
      </div>

      <div className="mt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">
              Impressoras / setores
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Ative o setor e escolha o modo: <strong>USB</strong> usa o nome da
              impressora instalada no Windows, <strong>Rede</strong> usa IP +
              porta e <strong>Navegador</strong> é o fallback por{" "}
              <code>window.print()</code>. Os setores padrão são Balcão/Caixa e
              Cozinha.
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddStation}
            disabled={
              fieldsDisabled ||
              settings.stations.length >= MAX_PRINT_STATIONS
            }
            className="rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-400/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            + Adicionar setor
          </button>
        </div>

        <div className="mt-3 space-y-3">
          {settings.stations.map((station) => (
            <PrintStationEditor
              key={station.key}
              station={station}
              disabled={fieldsDisabled}
              onChange={(patch) => updateStation(station.key, patch)}
              onRemove={() => handleRemoveStation(station.key)}
              onEnabled={() => setTestStationKey(station.key)}
            />
          ))}
        </div>
      </div>

      <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">
          Impressão automática
        </p>
        <div className="mt-3 space-y-2.5">
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={settings.auto_print_counter}
              disabled={fieldsDisabled}
              onChange={(event) => {
                clearFeedback();
                setSettings((prev) => ({
                  ...prev,
                  auto_print_counter: event.target.checked,
                }));
              }}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-violet-500"
            />
            <span>
              <span className="font-medium text-slate-800">
                Imprimir cupom ao criar pedido no balcão/PDV
              </span>
              <span className="block text-xs text-slate-500">
                Enfileira o cupom do cliente no setor Balcão / Caixa quando a
                venda é criada (ou pedido de balcão/mesa no painel).
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={settings.auto_print_kitchen}
              disabled={fieldsDisabled}
              onChange={(event) => {
                clearFeedback();
                setSettings((prev) => ({
                  ...prev,
                  auto_print_kitchen: event.target.checked,
                }));
              }}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-violet-500"
            />
            <span>
              <span className="font-medium text-slate-800">
                Enviar ficha automaticamente para a cozinha
              </span>
              <span className="block text-xs text-slate-500">
                Enfileira a ficha de produção no setor Cozinha ao criar o pedido
                para produção ou ao aceitar o pedido (entrar em preparo).
              </span>
            </span>
          </label>
        </div>
      </div>

      <div
        id="print-agent"
        className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">
              Agente de impressão (Windows)
            </p>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              O <strong>iPepper Impressão</strong> é o programinha instalado no
              PC da loja que consulta a fila em{" "}
              <code>/api/print/agent/poll</code>, envia os pedidos para a
              impressora térmica e confirma em{" "}
              <code>/api/print/agent/ack</code>. Ele usa só este token — o PC da
              loja não recebe chaves do Supabase e não precisa de terminal ou{" "}
              <code>.env.local</code>.
            </p>
          </div>
          {agentToken.token ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-1 text-[11px] font-semibold text-emerald-700">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              Token ativo
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
              <span className="h-1.5 w-1.5 rounded-full bg-slate-400" />
              Sem token
            </span>
          )}
        </div>

        <ol className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {PRINT_SETUP_STEPS.map((item) => (
            <li
              key={item.step}
              className="rounded-xl border border-slate-200 bg-white p-3"
            >
              <div className="flex items-center gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-violet-500 text-[11px] font-bold text-white">
                  {item.step}
                </span>
                <p className="text-xs font-semibold text-slate-800">
                  {item.title}
                </p>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                {item.detail}
              </p>
            </li>
          ))}
        </ol>

        {(agentToken.migration_pending || agentToken.warning) && (
          <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800">
            {agentToken.warning ??
              "Execute a migração 20261214000002_create_print_agent_tokens.sql no SQL Editor do Supabase para habilitar o token do agente."}
          </p>
        )}

        <div className="mt-3">
          <label
            htmlFor="print-agent-token"
            className="mb-1 block text-xs font-medium text-slate-600"
          >
            Token do agente
          </label>
          <div className="flex flex-col gap-2">
            <input
              id="print-agent-token"
              type="text"
              readOnly
              spellCheck={false}
              autoComplete="off"
              value={agentToken.token ?? ""}
              placeholder="Nenhum token gerado. Clique em “Gerar token”."
              onFocus={(event) => event.currentTarget.select()}
              className={`${inputClass} font-mono text-xs`}
            />
            <div className="flex flex-wrap gap-2">
              <a
                href={downloadUrl}
                download={PRINT_AGENT_INSTALLER_FILE_NAME}
                className="inline-flex items-center gap-1.5 rounded-xl bg-violet-500 px-3.5 py-2 text-xs font-bold text-white shadow-sm shadow-violet-500/25 transition hover:bg-violet-400 focus:outline-none focus:ring-2 focus:ring-violet-400"
              >
                <span aria-hidden="true">⬇️</span>
                Baixar agente para Windows (.exe)
              </a>
              <button
                type="button"
                onClick={() => void handleCopyAgentToken()}
                disabled={!agentToken.token || isGeneratingToken || isRevokingToken}
                className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-400/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {tokenCopied ? "Copiado!" : "Copiar token"}
              </button>
              <button
                type="button"
                onClick={() => void handleGenerateAgentToken()}
                disabled={
                  !establishmentId ||
                  isLoading ||
                  isGeneratingToken ||
                  isRevokingToken
                }
                className="inline-flex items-center gap-1.5 rounded-xl border border-violet-300 bg-violet-50 px-3.5 py-2 text-xs font-bold text-violet-700 transition hover:bg-violet-100 focus:outline-none focus:ring-2 focus:ring-violet-400/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isGeneratingToken
                  ? "Gerando..."
                  : agentToken.token
                    ? "Gerar novo token"
                    : "Gerar token"}
              </button>
              <button
                type="button"
                onClick={() => void handleRevokeAgentToken()}
                disabled={
                  !agentToken.token ||
                  isGeneratingToken ||
                  isRevokingToken ||
                  isLoading
                }
                className="rounded-xl border border-red-200 bg-white px-3.5 py-2 text-xs font-semibold text-red-600 transition hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isRevokingToken ? "Revogando..." : "Revogar token"}
              </button>
            </div>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
            Na primeira instalação, se o Windows exibir o alerta azul do
            SmartScreen (“O Windows protegeu seu PC”), clique em{" "}
            <strong>Mais informações</strong> →{" "}
            <strong>Executar assim mesmo</strong>. O arquivo é o{" "}
            <code>{PRINT_AGENT_INSTALLER_FILE_NAME}</code> (~15 MB).
          </p>
          <div className="mt-2 rounded-lg border border-slate-200 bg-white p-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              Como instalar (passo a passo)
            </p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-slate-600">
              <li>
                <strong>Baixe e instale</strong> o agente no PC da loja pelo botão{" "}
                <strong>Baixar agente para Windows (.exe)</strong> acima e só
                avance clicando em “Avançar / Instalar / Concluir”.
              </li>
              <li>
                <strong>Cole o token</strong> acima no campo “Token do Agente”
                do instalador (use o botão <strong>Copiar token</strong> aqui do
                painel). Se deixar em branco, o próprio agente abre uma janela
                pedindo só o token na primeira execução — o endereço do sistema
                já vem preenchido.
              </li>
              <li>
                <strong>Pronto!</strong> O agente já inicia sozinho junto com o
                Windows, fica na bandeja do sistema (ícone perto do relógio) e
                começa a imprimir os pedidos.
              </li>
            </ol>
            <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
              O endereço do sistema já vem preenchido no instalador e o token
              fica salvo localmente em{" "}
              <code>%APPDATA%\iPepperPrintAgent\config.json</code>. Para trocar
              o token depois, clique no ícone{" "}
              <strong>iPepper Impressão</strong> da bandeja e escolha{" "}
              <strong>Trocar token</strong> (ou use o atalho{" "}
              <strong>Configurar Token - iPepper Impressão</strong> no Menu
              Iniciar) — não precisa de terminal. O mesmo ícone mostra o status
              e tem a opção <strong>Testar impressão</strong>.
              {agentTokenUpdatedLabel
                ? ` Token atualizado em ${agentTokenUpdatedLabel}.`
                : ""}
            </p>
          </div>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={isSaving || fieldsDisabled || !establishmentId}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-violet-500 px-5 py-2.5 text-sm font-bold text-white shadow-md shadow-violet-500/25 transition hover:bg-violet-400 focus:outline-none focus:ring-2 focus:ring-violet-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSaving ? (
            <>
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-transparent" />
              Salvando...
            </>
          ) : (
            "Salvar configuração de impressão"
          )}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor="print-test-station"
            className="text-xs font-semibold text-slate-600"
          >
            Teste:
          </label>
          <select
            id="print-test-station"
            value={activeTestKey}
            onChange={(event) => setTestStationKey(event.target.value)}
            disabled={testableStations.length === 0 || fieldsDisabled}
            className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700 disabled:opacity-50"
          >
            {testableStations.length === 0 ? (
              <option value="">Nenhum setor ESC/POS ativo</option>
            ) : (
              testableStations.map((station) => (
                <option key={station.key} value={station.key}>
                  {station.label}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            onClick={() => void handleTestPrint()}
            disabled={
              isTesting ||
              fieldsDisabled ||
              !establishmentId ||
              testableStations.length === 0
            }
            className="inline-flex items-center gap-1.5 rounded-xl border border-violet-300 bg-violet-50 px-3.5 py-2 text-xs font-bold text-violet-700 transition hover:bg-violet-100 focus:outline-none focus:ring-2 focus:ring-violet-400/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isTesting ? "Enfileirando..." : "Testar impressão ESC/POS"}
          </button>
          {downloadHref ? (
            <a
              href={downloadHref}
              download
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-400/40"
            >
              Baixar payload .bin
            </a>
          ) : (
            <span className="text-xs text-slate-500">
              Ative um setor ESC/POS para baixar o payload de teste.
            </span>
          )}
        </div>
      </div>
      {testJob && (
        <p
          className={`mt-2 text-xs font-medium ${
            testJob.status === "printed"
              ? "text-green-600"
              : testJob.status === "error"
                ? "text-red-600"
                : "text-slate-500"
          }`}
        >
          {testJob.status === "printed" ? (
            <>✅ Teste #{testJob.id.slice(0, 8)} impresso pelo agente local.</>
          ) : testJob.status === "error" ? (
            <>
              ⚠️ O agente não conseguiu imprimir o teste #
              {testJob.id.slice(0, 8)}:{" "}
              {testJob.error_message ?? "erro não informado pelo agente."}
            </>
          ) : (
            <>
              ⏳ Teste #{testJob.id.slice(0, 8)} na fila, aguardando o agente
              local…
            </>
          )}
        </p>
      )}
      <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
        O teste enfileira um <code>print_job</code> de tipo <code>test</code> no
        setor escolhido e o download do <code>.bin</code> usa a configuração já
        salva. O agente local lê os jobs <code>pending</code> da fila, envia o{" "}
        <code>payload_base64</code> via TCP (rede) ou pelo spooler do Windows
        (USB) e atualiza o status para <code>printed</code>/<code>error</code>.
      </p>
    </section>
  );
}

interface PrintStationEditorProps {
  station: PrintStation;
  disabled: boolean;
  onChange: (patch: Partial<PrintStation>) => void;
  onRemove: () => void;
  onEnabled: () => void;
}

/** Editor de um setor/impressora dentro do card de impressão. */
function PrintStationEditor({
  station,
  disabled,
  onChange,
  onRemove,
  onEnabled,
}: PrintStationEditorProps) {
  const labelId = `print-station-label-${station.key}`;
  const modeId = `print-station-mode-${station.key}`;
  const hostId = `print-station-host-${station.key}`;
  const portId = `print-station-port-${station.key}`;

  return (
    <div
      className={`rounded-xl border p-3.5 transition ${
        station.enabled
          ? "border-violet-200 bg-violet-50/40"
          : "border-slate-200 bg-slate-50"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium text-slate-700">
          <input
            type="checkbox"
            checked={station.enabled}
            disabled={disabled}
            onChange={(event) => {
              onChange({ enabled: event.target.checked });
              if (event.target.checked) onEnabled();
            }}
            className="h-4 w-4 accent-violet-500"
          />
          Setor ativo
        </label>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] uppercase tracking-wide text-slate-400">
            chave: {station.key}
          </span>
          {!isFixedPrintStationKey(station.key) && (
            <button
              type="button"
              onClick={onRemove}
              disabled={disabled}
              className="rounded-lg px-1.5 py-1 text-[11px] font-semibold text-red-600 transition hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-300 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Remover
            </button>
          )}
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-12">
        <div className="lg:col-span-4">
          <label
            htmlFor={labelId}
            className="mb-1 block text-xs font-medium text-slate-600"
          >
            Nome do setor
          </label>
          <input
            id={labelId}
            type="text"
            value={station.label}
            maxLength={40}
            disabled={disabled}
            onChange={(event) => onChange({ label: event.target.value })}
            className={inputClass}
          />
        </div>

        <div className="lg:col-span-4">
          <label
            htmlFor={modeId}
            className="mb-1 block text-xs font-medium text-slate-600"
          >
            Modo de impressão
          </label>
          <select
            id={modeId}
            value={station.mode}
            disabled={disabled}
            onChange={(event) => {
              const mode = PRINT_MODES.includes(
                event.target.value as (typeof PRINT_MODES)[number]
              )
                ? (event.target.value as PrintStation["mode"])
                : "escpos_tcp";
              onChange({ mode });
            }}
            className={inputClass}
          >
            {PRINT_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {PRINT_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </div>

        {station.mode === "browser" ? (
          <p className="text-xs leading-relaxed text-slate-500 sm:col-span-2 lg:col-span-4">
            Este setor não gera <code>print_job</code> ESC/POS: a impressão usa
            o cupom HTML e o <code>window.print()</code> do navegador.
          </p>
        ) : station.mode === "escpos_tcp" ? (
          <>
            <div className="lg:col-span-3">
              <label
                htmlFor={hostId}
                className="mb-1 block text-xs font-medium text-slate-600"
              >
                IP / host da impressora
              </label>
              <input
                id={hostId}
                type="text"
                value={station.host}
                disabled={disabled}
                placeholder="192.168.0.100"
                onChange={(event) => onChange({ host: event.target.value })}
                className={inputClass}
              />
            </div>
            <div className="lg:col-span-1">
              <label
                htmlFor={portId}
                className="mb-1 block text-xs font-medium text-slate-600"
              >
                Porta
              </label>
              <input
                id={portId}
                type="number"
                min={1}
                max={65535}
                value={station.port}
                disabled={disabled}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => {
                  const parsed = Number(event.target.value);
                  onChange({ port: Number.isFinite(parsed) ? parsed : 0 });
                }}
                className={inputClass}
              />
            </div>
          </>
        ) : (
          <div className="lg:col-span-4">
            <label
              htmlFor={hostId}
              className="mb-1 block text-xs font-medium text-slate-600"
            >
              Nome da impressora no Windows
            </label>
            <input
              id={hostId}
              type="text"
              value={station.host}
              disabled={disabled}
              placeholder="EPSON TM-T20 Receipt"
              onChange={(event) => onChange({ host: event.target.value })}
              className={inputClass}
            />
            <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
              Copie o nome <strong>exato</strong> que aparece em{" "}
              <strong>Configurações → Impressoras e scanners</strong> do Windows
              — pode conter espaços. A impressora precisa estar instalada no
              mesmo PC do agente.
            </p>
          </div>
        )}
      </div>

      <p className="mt-2 text-[11px] text-slate-500">
        Destino:{" "}
        <span className="font-medium text-slate-600">
          {PRINT_MODE_LABELS[station.mode]}
        </span>{" "}
        · {printStationTargetLabel(station)}
      </p>
    </div>
  );
}
