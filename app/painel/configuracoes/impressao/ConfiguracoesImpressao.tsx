"use client";

import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import { SettingsEstablishmentSelect } from "../components/SettingsEstablishmentSelect";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { PrintSettingsCard } from "../PrintSettingsCard";

/**
 * Página **Impressão** (`/painel/configuracoes/impressao`).
 *
 * Reaproveita o `PrintSettingsCard` já existente (extraído na Fase 1): largura
 * da bobina, setores/impressoras, agente local, token, impressão de teste e
 * download do instalador. O card salva pelas rotas próprias
 * (`GET/PUT /api/print/settings`, `POST/DELETE /api/print/settings/agent-token`,
 * `POST /api/print/jobs`), então esta página não tem barra de salvar.
 */
export function ConfiguracoesImpressao() {
  const {
    establishments,
    selectedId,
    isSuperAdmin,
    isLoading,
    error: estError,
    select,
  } = useEstablishment();

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <SettingsPageHeader
          title="Impressão"
          description="Impressora térmica e agente local: bobina, setores de impressão, token do agente e teste de impressão."
        >
          {isSuperAdmin && (
            <SettingsEstablishmentSelect
              establishments={establishments}
              selectedId={selectedId}
              isLoading={isLoading}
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
            <span className="sr-only">Carregando as configurações de impressão...</span>
          </div>
        )}

        {/* Impressão térmica + fila ESC/POS consumida pelo agente local. O card
            só monta com a loja resolvida (super admin escolhe antes no select). */}
        {selectedId && <PrintSettingsCard establishmentId={selectedId} />}
      </main>
    </div>
  );
}
