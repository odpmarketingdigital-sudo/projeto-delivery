"use client";

import Link from "next/link";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import { SettingsCard } from "../components/SettingsCard";
import { SettingsEstablishmentSelect } from "../components/SettingsEstablishmentSelect";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { ServiceFeeCard } from "../ServiceFeeCard";
import { WaiterModeCard } from "../WaiterModeCard";

/**
 * Página **Salão** (`/painel/configuracoes/salao`).
 *
 * Reúne a configuração do atendimento presencial:
 *  - o **Modo garçom** (`WaiterModeCard`, já extraído na Fase 1): PIN que
 *    restringe o aparelho do salão a mesas/comanda/fechamento;
 *  - a **Taxa de garçom** (`ServiceFeeCard`): percentual sugerido no
 *    recebimento de mesa (a cobrança é decidida por pagamento no caixa);
 *  - o atalho para **Mesas** (`/painel/mesas`), onde ficam o cadastro de mesas,
 *    os QR Codes e a comanda.
 *
 * Cada card cuida do próprio salvamento (rotas dedicadas:
 * `PUT/DELETE /api/establishment/waiter-pin` e
 * `PUT /api/establishment/service-fee`), por isso esta página não tem barra de
 * salvar.
 */
export function ConfiguracoesSalao() {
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
          title="Salão"
          description="Atendimento presencial da loja: mesas, comandas e o modo garçom do aparelho que fica no salão."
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
            <span className="sr-only">Carregando os dados do salão...</span>
          </div>
        )}

        <SettingsCard
          title="Mesas e comandas"
          description="O cadastro das mesas, os QR Codes impressos no salão e a comanda de cada mesa ficam na tela de Mesas — o garçom também opera por lá no modo garçom."
          footer={
            <Link
              href="/painel/mesas"
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40"
            >
              Abrir Mesas
            </Link>
          }
        />

        {/* Modo garçom — PIN que restringe o aparelho do salão. O cadastro é
            do dono; a entrada no modo acontece em /painel/garcom. O card só
            monta com a loja resolvida (super admin escolhe antes pelo select). */}
        {selectedId && <WaiterModeCard establishmentId={selectedId} />}

        {/* Taxa de garçom — percentual sugerido no recebimento de mesa. O
            switch "Cobrar taxa de garçom" fica no modal de recebimento (Mesas e
            PDV) e decide, pagamento a pagamento, se a taxa entra ou não. */}
        {selectedId && <ServiceFeeCard establishmentId={selectedId} />}
      </main>
    </div>
  );
}
