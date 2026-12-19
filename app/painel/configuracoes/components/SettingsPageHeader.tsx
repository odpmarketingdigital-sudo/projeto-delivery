"use client";

import type { ReactNode } from "react";

/**
 * Cabeçalho das páginas de configurações (`/painel/configuracoes/*`).
 *
 * Segue o padrão das demais telas do painel (`PainelIntegracoes`,
 * `PainelMesas`): título grande, descrição curta e um slot à direita para o
 * seletor de estabelecimento do super admin. O "eyebrow" fixo ("Configurações")
 * deixa claro que a rota faz parte do grupo Configurações da sidebar.
 */
interface SettingsPageHeaderProps {
  /** Título da seção (ex.: "Loja", "Entrega e Frete"). */
  title: string;
  /** Descrição curta do que é configurado nesta página. */
  description: ReactNode;
  /** Slot à direita (ex.: `<SettingsEstablishmentSelect>`). */
  children?: ReactNode;
}

export function SettingsPageHeader({
  title,
  description,
  children,
}: SettingsPageHeaderProps) {
  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div>
        <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
          Configurações
        </p>
        <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
          {title}
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-slate-600">{description}</p>
      </div>

      {children}
    </div>
  );
}
