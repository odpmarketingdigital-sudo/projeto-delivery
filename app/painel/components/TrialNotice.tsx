"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { SubscriptionStatus } from "@/lib/subscriptions";
import { useSubscription } from "./SubscriptionProvider";

/**
 * Aviso do período de teste grátis em MODAL (mobile-first).
 *
 * Antes o aviso era uma faixa alta fixa no topo do painel: no celular ela
 * empurrava o conteúdo (Kanban de pedidos) para baixo e quebrava o texto em
 * várias linhas. Agora:
 *
 *  1. o aviso abre **automaticamente** quando o painel carrega com a loja sem
 *     plano ativo (trial em andamento, trial expirado, pagamento pendente ou
 *     assinatura cancelada);
 *  2. ao fechar, a decisão é gravada em `sessionStorage` — o modal **não
 *     reabre** a cada navegação dentro da mesma sessão/aba;
 *  3. um botão discreto no <AdminHeader> (`<TrialNoticeButton>`) reabre o
 *     aviso quando o lojista quiser reler ou assinar.
 *
 * Regras herdadas da faixa antiga:
 *  - fica oculto para super admin (não é dono de loja), durante o carregamento
 *    e com a migração de assinaturas pendente (evita "piscar" aviso errado);
 *  - fica oculto quando o atraso passou da carência: nesse caso o
 *    <OverdueBanner> (vermelho, no topo) já cobre o assunto;
 *  - fica oculto na própria tela de assinatura (o card do plano informa tudo).
 *
 * O link "Assinar Agora" leva a `/painel/assinatura` sem query string: a loja
 * ativa é resolvida pela sessão (o `SubscriptionProvider` lê `establishments`
 * pela RLS do dono), o que mantém a URL limpa e evita o HTTP 431 causado por
 * headers/cookies inflados.
 */

/** Tela de assinatura (rota limpa, sem `?establishment_id=`). */
const SUBSCRIPTION_HREF = "/painel/assinatura";

/** Chave de sessão: "o lojista já fechou o aviso nesta aba". */
const DISMISSED_KEY = "ipepper:painel-trial-notice-dismissed";

/* -------------------------------------------------------------------------- */
/* Store externo (sessionStorage)                                             */
/* -------------------------------------------------------------------------- */

/**
 * Cache em memória do "já fechou nesta sessão".
 *
 * `useSyncExternalStore` exige um snapshot estável (mesmo valor entre
 * chamadas); ler o `sessionStorage` direto devolveria uma leitura nova a cada
 * render. `null` = ainda não lido neste carregamento.
 */
let dismissedCache: boolean | null = null;
const dismissedListeners = new Set<() => void>();

function readDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    // Storage bloqueado (modo privado/restrito): trata como "ainda não viu".
    return false;
  }
}

function getDismissedSnapshot(): boolean {
  if (dismissedCache === null) dismissedCache = readDismissed();
  return dismissedCache;
}

/** No servidor não existe sessão: o aviso nunca é considerado fechado. */
function getDismissedServerSnapshot(): boolean {
  return false;
}

function subscribeDismissed(listener: () => void): () => void {
  dismissedListeners.add(listener);
  return () => {
    dismissedListeners.delete(listener);
  };
}

/** Marca o aviso como fechado nesta sessão e notifica os assinantes. */
function markDismissed(): void {
  dismissedCache = true;
  try {
    window.sessionStorage.setItem(DISMISSED_KEY, "1");
  } catch {
    // Sem storage o cache em memória ainda evita reabrir durante a navegação.
  }
  for (const listener of dismissedListeners) listener();
}

/* -------------------------------------------------------------------------- */
/* Textos do aviso                                                            */
/* -------------------------------------------------------------------------- */

interface TrialNoticeCopy {
  /** Selo curto no topo do modal. */
  badge: string;
  title: string;
  message: string;
  /** Expirado/atrasado → destaque vermelho; trial em dia → âmbar. */
  urgent: boolean;
}

function buildCopy(
  status: SubscriptionStatus,
  daysRemaining: number
): TrialNoticeCopy {
  const isTrialRunning = status === "trialing" && daysRemaining > 0;
  const urgent = !isTrialRunning || daysRemaining <= 3;

  if (isTrialRunning) {
    return {
      badge: "Teste grátis",
      title:
        daysRemaining <= 3
          ? "Seu teste grátis está acabando"
          : "Você está no período de teste",
      message:
        daysRemaining === 1
          ? "Você tem 1 dia restante no seu período de testes grátis."
          : `Você tem ${daysRemaining} dias restantes no seu período de testes grátis.`,
      urgent,
    };
  }

  if (status === "trialing") {
    return {
      badge: "Teste grátis",
      title: "Seu teste grátis expirou",
      message: "Assine para voltar a acessar pedidos, produtos e dashboard.",
      urgent: true,
    };
  }

  if (status === "past_due") {
    return {
      badge: "Assinatura",
      title: "Pagamento pendente",
      message:
        "Não identificamos o pagamento da sua assinatura. Regularize para não perder o acesso ao painel.",
      urgent: true,
    };
  }

  return {
    badge: "Assinatura",
    title: "Assinatura cancelada",
    message:
      "Sua assinatura está cancelada. Reative o plano para voltar a usar todos os recursos.",
    urgent: true,
  };
}

/** `Termina em 12/12/2026` (null fora do trial ou com data inválida). */
function formatTrialEnd(trialEndsAt: string | null): string | null {
  if (!trialEndsAt) return null;
  const end = new Date(trialEndsAt);
  if (!Number.isFinite(end.getTime())) return null;
  return `Termina em ${end.toLocaleDateString("pt-BR")}`;
}

/** Ícone de relógio compartilhado (selo do modal e botão do cabeçalho). */
function ClockIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={2}
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/* Contexto: modal (provider) + botão discreto (header)                       */
/* -------------------------------------------------------------------------- */

interface TrialNoticeContextValue {
  /** `true` quando o aviso deve ser oferecido ao lojista. */
  isApplicable: boolean;
  /** Reabre o modal (usado pelo botão discreto do cabeçalho). */
  openNotice: () => void;
}

const TrialNoticeContext = createContext<TrialNoticeContextValue | null>(null);

/**
 * Provider do aviso de teste/assinatura.
 *
 * Deve envolver o conteúdo do painel (inclusive o <AdminHeader>) para que o
 * botão discreto consiga reabrir o modal. O modal é renderizado como irmão do
 * conteúdo — nunca dentro do fluxo da página — para não empurrar nada.
 */
export function TrialNoticeProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const {
    status,
    daysRemaining,
    trialEndsAt,
    isLoading,
    isSuperAdmin,
    isSchemaPending,
    isOverdue,
  } = useSubscription();

  // Reabertura manual pelo botão do cabeçalho (independe do "já fechou").
  const [isForcedOpen, setIsForcedOpen] = useState(false);
  const isDismissed = useSyncExternalStore(
    subscribeDismissed,
    getDismissedSnapshot,
    getDismissedServerSnapshot
  );

  const isApplicable =
    !isLoading &&
    !isSuperAdmin &&
    !isSchemaPending &&
    !isOverdue &&
    status !== "active" &&
    !(pathname?.startsWith(SUBSCRIPTION_HREF) ?? false);

  // Aberto = a situação exige aviso E (o lojista pediu para ver OU ainda não
  // fechou nesta sessão). Derivar evita `setState` dentro de efeito no
  // auto-open (regra react-hooks/set-state-in-effect).
  const isOpen = isApplicable && (isForcedOpen || !isDismissed);

  const close = useCallback(() => {
    setIsForcedOpen(false);
    markDismissed();
  }, []);

  const openNotice = useCallback(() => setIsForcedOpen(true), []);

  const value = useMemo<TrialNoticeContextValue>(
    () => ({ isApplicable, openNotice }),
    [isApplicable, openNotice]
  );

  return (
    <TrialNoticeContext.Provider value={value}>
      {children}
      {isOpen && (
        <TrialNoticeDialog
          status={status}
          daysRemaining={daysRemaining}
          trialEndsAt={trialEndsAt}
          onClose={close}
        />
      )}
    </TrialNoticeContext.Provider>
  );
}

/**
 * Botão discreto do <AdminHeader> (ícone de relógio + dias restantes).
 *
 * Substitui a faixa alta: ocupa ~36px de altura no canto direito e mantém o
 * aviso a um toque de distância. Não renderiza nada fora do provider ou quando
 * a situação da loja está em dia.
 */
export function TrialNoticeButton() {
  const context = useContext(TrialNoticeContext);
  const { status, daysRemaining } = useSubscription();

  if (!context?.isApplicable) return null;

  const isTrialRunning = status === "trialing" && daysRemaining > 0;
  const urgent = !isTrialRunning || daysRemaining <= 3;

  const shortLabel = isTrialRunning ? `${daysRemaining}d` : "Assinar";
  const longLabel = isTrialRunning
    ? `Teste · ${daysRemaining} ${daysRemaining === 1 ? "dia" : "dias"}`
    : "Assinar agora";
  const ariaLabel = isTrialRunning
    ? `Faltam ${daysRemaining} ${
        daysRemaining === 1 ? "dia" : "dias"
      } de teste grátis. Ver detalhes da assinatura`
    : "Ver detalhes da assinatura";

  return (
    <button
      type="button"
      onClick={context.openNotice}
      aria-label={ariaLabel}
      title={ariaLabel}
      className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-bold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
        urgent
          ? "border-red-300 bg-red-50 text-red-700 hover:bg-red-100"
          : "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
      }`}
    >
      <ClockIcon className="h-3.5 w-3.5" />
      <span className="tabular-nums sm:hidden">{shortLabel}</span>
      <span className="hidden tabular-nums sm:inline">{longLabel}</span>
    </button>
  );
}

/**
 * Modal do aviso.
 *
 * Layout mobile: "bottom sheet" colado na base (padrão dos demais modais do
 * painel), no máximo 85vh e com rolagem interna no corpo — o cabeçalho e os
 * botões ficam sempre visíveis, mesmo em telas baixas. A partir de `sm` vira um
 * card centralizado.
 */
function TrialNoticeDialog({
  status,
  daysRemaining,
  trialEndsAt,
  onClose,
}: {
  status: SubscriptionStatus;
  daysRemaining: number;
  trialEndsAt: string | null;
  onClose: () => void;
}) {
  const copy = buildCopy(status, daysRemaining);
  const trialEndLabel = formatTrialEnd(trialEndsAt);
  const isTrialRunning = status === "trialing" && daysRemaining > 0;

  // Fecha com ESC e trava a rolagem do documento enquanto aberto.
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <button
        type="button"
        aria-label="Fechar aviso do período de teste"
        onClick={onClose}
        className="absolute inset-0 cursor-default bg-slate-950/60 backdrop-blur-sm"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="trial-notice-title"
        aria-describedby="trial-notice-description"
        className="relative flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-slate-200 bg-white shadow-2xl sm:rounded-2xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
                copy.urgent
                  ? "bg-red-100 text-red-600"
                  : "bg-amber-100 text-amber-600"
              }`}
            >
              <ClockIcon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <p
                className={`text-[10px] font-bold uppercase tracking-widest ${
                  copy.urgent ? "text-red-600" : "text-amber-600"
                }`}
              >
                {copy.badge}
              </p>
              <h2
                id="trial-notice-title"
                className="text-base font-bold leading-tight text-slate-900"
              >
                {copy.title}
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            title="Fechar"
            className="-mr-1 -mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            <svg
              aria-hidden="true"
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              viewBox="0 0 24 24"
            >
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          <p
            id="trial-notice-description"
            className="text-sm leading-relaxed text-slate-600"
          >
            {copy.message}
          </p>

          {isTrialRunning && trialEndLabel && (
            <p className="mt-3 flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700">
              <svg
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-slate-400"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                viewBox="0 0 24 24"
              >
                <rect x="3" y="5" width="18" height="16" rx="2" />
                <path d="M8 3v4M16 3v4M3 11h18" />
              </svg>
              {trialEndLabel}
            </p>
          )}

          <p className="mt-3 text-xs leading-relaxed text-slate-500">
            Você pode assinar agora ou depois em{" "}
            <span className="font-semibold text-slate-700">Assinatura</span>, no
            menu do painel.
          </p>
        </div>

        <footer className="flex shrink-0 flex-col-reverse gap-2 border-t border-slate-200 px-4 py-3.5 sm:flex-row sm:justify-end sm:px-5">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-11 items-center justify-center rounded-xl border border-slate-300 px-4 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 sm:h-10"
          >
            Agora não
          </button>
          <Link
            href={SUBSCRIPTION_HREF}
            onClick={onClose}
            className={`inline-flex h-11 items-center justify-center rounded-xl px-4 text-sm font-bold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-white sm:h-10 ${
              copy.urgent
                ? "bg-red-500 text-white hover:bg-red-400 focus-visible:ring-red-300"
                : "bg-yellow-400 text-slate-950 hover:bg-yellow-300 focus-visible:ring-amber-400"
            }`}
          >
            Assinar Agora
          </Link>
        </footer>
      </div>
    </div>
  );
}
