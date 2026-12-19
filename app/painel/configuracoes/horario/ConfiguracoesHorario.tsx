"use client";

import { useCallback, useMemo, useState } from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import type { OpeningHours } from "@/lib/types";
import {
  DEFAULT_CLOSE_TIME,
  DEFAULT_OPEN_TIME,
  WEEKDAYS,
  toEditableOpeningHours,
} from "@/lib/openingHours";
import { SettingsCard } from "../components/SettingsCard";
import { SettingsEstablishmentSelect } from "../components/SettingsEstablishmentSelect";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { SettingsSaveBar } from "../components/SettingsSaveBar";
import { SettingsToast } from "../components/SettingsToast";
import { useEstablishmentSettings } from "../components/useEstablishmentSettings";
import { useUnsavedChangesGuard } from "../components/useUnsavedChangesGuard";

/**
 * Página **Horário de funcionamento** (`/painel/configuracoes/horario`).
 *
 * Porte da seção de horários do `/painel/configuracoes` monolítico: os sete
 * dias da semana com ativar/desativar e abertura/fechamento (`HH:mm`), salvos
 * em `establishments.opening_hours` por `PUT /api/establishment`. Fora desses
 * horários a vitrine exibe "Fechado no momento" e bloqueia pedidos.
 *
 * O rascunho local guarda o id da loja de origem — trocar de estabelecimento
 * (super admin) descarta o rascunho automaticamente, sem efeito de
 * sincronização.
 */

/**
 * Estilo compartilhado dos inputs de horário (`type="time"`).
 * `[color-scheme:light]` mantém o seletor nativo legível no tema escuro.
 */
const timeInputClass =
  "w-[7.5rem] rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition [color-scheme:light] focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-40";

interface HorarioDraft {
  establishmentId: string;
  value: OpeningHours;
}

/** Compara dois conjuntos de horários dia a dia (ignora a ordem das chaves). */
function areOpeningHoursEqual(a: OpeningHours, b: OpeningHours): boolean {
  return WEEKDAYS.every((day) => {
    const left = a[day.key];
    const right = b[day.key];
    return (
      left?.enabled === right?.enabled &&
      left?.open_time === right?.open_time &&
      left?.close_time === right?.close_time
    );
  });
}

export function ConfiguracoesHorario() {
  const {
    establishments,
    selectedId,
    isSuperAdmin,
    isLoading: isEstablishmentLoading,
    error: estError,
    select,
  } = useEstablishment();
  const {
    establishment,
    isLoading: isSettingsLoading,
    loadError,
    applySaved,
    reload,
  } = useEstablishmentSettings(selectedId);

  const [draft, setDraft] = useState<HorarioDraft | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const dismissToast = useCallback(() => setToast(null), []);

  // Horários como estão no banco (com os 7 dias preenchidos para edição).
  const savedHours = useMemo(
    () => toEditableOpeningHours(establishment?.opening_hours),
    [establishment?.opening_hours]
  );

  const activeDraft =
    draft && draft.establishmentId === selectedId ? draft : null;
  const openingHours = activeDraft?.value ?? savedHours;
  const isDirty = !areOpeningHoursEqual(openingHours, savedHours);

  useUnsavedChangesGuard(isDirty);

  /** Atualiza os horários locais de um dia e limpa os avisos da barra. */
  const updateDay = (
    dayKey: string,
    patch: Partial<OpeningHours[string]>
  ) => {
    if (!selectedId) return;
    setDraft((prev) => {
      const base =
        prev && prev.establishmentId === selectedId ? prev.value : savedHours;
      const current = base[dayKey] ?? {
        enabled: false,
        open_time: DEFAULT_OPEN_TIME,
        close_time: DEFAULT_CLOSE_TIME,
      };
      return {
        establishmentId: selectedId,
        value: { ...base, [dayKey]: { ...current, ...patch } },
      };
    });
    setSaveError(null);
    setSaveWarning(null);
  };

  /**
   * Salva os horários de funcionamento via `PUT /api/establishment`.
   * A validação garante que dias ativos tenham abertura e fechamento.
   */
  const handleSave = useCallback(async () => {
    if (!selectedId) return;

    if (!isDirty) {
      setToast("Nenhuma alteração para salvar.");
      return;
    }

    for (const day of WEEKDAYS) {
      const value = openingHours[day.key];
      if (value?.enabled && (!value.open_time || !value.close_time)) {
        setSaveError(`Informe a abertura e o fechamento de ${day.label}.`);
        return;
      }
    }

    setIsSaving(true);
    setSaveError(null);
    setSaveWarning(null);
    try {
      const res = await fetch("/api/establishment", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: selectedId,
          opening_hours: openingHours,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        warning?: string;
        establishment?: { opening_hours?: OpeningHours | null };
      };
      if (!res.ok) {
        throw new Error(
          json.error ?? "Falha ao salvar o horário de funcionamento."
        );
      }

      const warning =
        typeof json.warning === "string" && json.warning ? json.warning : null;
      const saved = json.establishment;
      if (saved) applySaved(saved);

      // Reflete no formulário exatamente o que ficou gravado no banco.
      if (saved?.opening_hours !== undefined) {
        setDraft(
          saved.opening_hours === null
            ? null
            : {
                establishmentId: selectedId,
                value: toEditableOpeningHours(saved.opening_hours),
              }
        );
      } else {
        setDraft(null);
      }

      setSaveWarning(warning);
      setToast(
        warning
          ? "Horário salvo. Confira o aviso abaixo."
          : "Horário de funcionamento salvo. A vitrine já reflete a alteração."
      );
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSaving(false);
    }
  }, [applySaved, isDirty, openingHours, selectedId]);

  const isLoading = isEstablishmentLoading || isSettingsLoading;
  const hasEstablishment = Boolean(establishment) && !loadError;

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <SettingsPageHeader
          title="Horário de funcionamento"
          description="Dias e horários em que a loja atende no cardápio público. Fora deles os pedidos ficam bloqueados e a vitrine mostra “Fechado no momento”."
        >
          {isSuperAdmin && (
            <SettingsEstablishmentSelect
              establishments={establishments}
              selectedId={selectedId}
              isLoading={isEstablishmentLoading}
              onSelect={select}
            />
          )}
        </SettingsPageHeader>

        {estError && (
          <p
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
          >
            {estError}
          </p>
        )}

        {isLoading && (
          <div className="flex items-center justify-center py-12">
            <span
              aria-hidden="true"
              className="h-5 w-5 animate-spin rounded-full border-2 border-amber-400 border-t-transparent"
            />
            <span className="sr-only">Carregando os horários da loja...</span>
          </div>
        )}

        {loadError && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            <span className="min-w-0 flex-1">{loadError}</span>
            <button
              type="button"
              onClick={reload}
              className="shrink-0 rounded-full border border-red-300 px-3 py-1 text-xs font-bold text-red-700 transition hover:bg-red-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
            >
              Tentar novamente
            </button>
          </div>
        )}

        {!isLoading && hasEstablishment && establishment && (
          <SettingsCard
            title="Horário de Funcionamento"
            description="Ative os dias em que a loja abre e informe a abertura/fechamento. Fora desses horários a vitrine exibe “Fechado no momento” e os pedidos são bloqueados."
          >
            <div className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200">
              {WEEKDAYS.map((day) => {
                const value = openingHours[day.key] ?? {
                  enabled: false,
                  open_time: DEFAULT_OPEN_TIME,
                  close_time: DEFAULT_CLOSE_TIME,
                };
                const enabledId = `hours-${day.key}-enabled`;
                const openId = `hours-${day.key}-open`;
                const closeId = `hours-${day.key}-close`;

                return (
                  <div
                    key={day.key}
                    className="flex flex-col gap-3 bg-slate-50 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <label
                      htmlFor={enabledId}
                      className="flex cursor-pointer items-center gap-3"
                    >
                      <input
                        id={enabledId}
                        type="checkbox"
                        checked={value.enabled}
                        onChange={(event) =>
                          updateDay(day.key, { enabled: event.target.checked })
                        }
                        className="h-4 w-4 cursor-pointer rounded border-slate-300 bg-white accent-yellow-400 focus:ring-2 focus:ring-amber-400/40"
                      />
                      <span
                        className={`text-sm font-medium ${
                          value.enabled ? "text-slate-800" : "text-slate-500"
                        }`}
                      >
                        {day.label}
                      </span>
                    </label>

                    <div
                      className={`flex flex-wrap items-center gap-2 ${
                        value.enabled ? "" : "opacity-40"
                      }`}
                    >
                      <label htmlFor={openId} className="sr-only">
                        Abertura de {day.label}
                      </label>
                      <input
                        id={openId}
                        type="time"
                        value={value.open_time}
                        disabled={!value.enabled}
                        onChange={(event) =>
                          updateDay(day.key, { open_time: event.target.value })
                        }
                        className={timeInputClass}
                      />
                      <span className="text-xs font-medium text-slate-500">
                        às
                      </span>
                      <label htmlFor={closeId} className="sr-only">
                        Fechamento de {day.label}
                      </label>
                      <input
                        id={closeId}
                        type="time"
                        value={value.close_time}
                        disabled={!value.enabled}
                        onChange={(event) =>
                          updateDay(day.key, { close_time: event.target.value })
                        }
                        className={timeInputClass}
                      />
                      {!value.enabled && (
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                          Fechado
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <p className="mt-2 text-xs text-slate-500">
              Fechamento menor que a abertura indica virada de noite (ex.: 18:00
              às 02:00). Horários iguais significam funcionamento 24h naquele
              dia.
            </p>
          </SettingsCard>
        )}
      </main>

      <SettingsSaveBar
        label="Salvar horários"
        isDirty={isDirty}
        isSaving={isSaving}
        canSave={Boolean(selectedId) && hasEstablishment}
        onSave={() => void handleSave()}
        error={saveError}
        warning={saveWarning}
      />

      <SettingsToast message={toast} onDismiss={dismissToast} />
    </div>
  );
}

