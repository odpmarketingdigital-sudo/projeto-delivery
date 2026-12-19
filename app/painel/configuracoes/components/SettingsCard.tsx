"use client";

import { useId, type ReactNode } from "react";

/**
 * Card padrão das páginas de configurações (`/painel/configuracoes/*`).
 *
 * Reproduz o visual das antigas seções do `/painel/configuracoes` monolítico:
 * cartão branco arredondado, marcador colorido ao lado do título, descrição
 * curta e um rodapé alinhado à direita para os botões próprios do card (quando
 * houver — o salvamento principal fica na barra sticky da página).
 *
 * O `aria-labelledby` é gerado com `useId`, então vários cards podem coexistir
 * na mesma página sem ids duplicados.
 */
interface SettingsCardProps {
  /** Título exibido no topo do card (também é o nome acessível da seção). */
  title: string;
  /** Texto de apoio exibido abaixo do título. */
  description?: ReactNode;
  /** Conteúdo opcional à direita do título (ex.: selo de status). */
  aside?: ReactNode;
  /**
   * Cor do marcador ao lado do título. O padrão é o amarelo do painel; use
   * `bg-emerald-400`/`bg-sky-400` em seções com identidade própria (Pix/cartão).
   */
  dotClassName?: string;
  /** Ações próprias do card, alinhadas à direita no rodapé. */
  footer?: ReactNode;
  children?: ReactNode;
}

export function SettingsCard({
  title,
  description,
  aside,
  dotClassName = "bg-yellow-400",
  footer,
  children,
}: SettingsCardProps) {
  const titleId = useId();

  return (
    <section
      aria-labelledby={titleId}
      className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden="true"
          className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${dotClassName}`}
        />
        <h2 id={titleId} className="font-semibold text-slate-900">
          {title}
        </h2>
        {aside}
      </div>

      {description && (
        <div className="mt-1 text-xs leading-relaxed text-slate-600">
          {description}
        </div>
      )}

      {children && <div className="mt-4">{children}</div>}

      {footer && (
        <div className="mt-4 flex flex-wrap justify-end gap-2">{footer}</div>
      )}
    </section>
  );
}
