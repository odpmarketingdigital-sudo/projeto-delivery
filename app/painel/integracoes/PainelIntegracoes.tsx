"use client";

import { useEffect, useRef, useState } from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import DeliveryWebhookCard from "@/app/painel/components/DeliveryWebhookCard";
import OpenDeliveryCard from "@/app/painel/components/OpenDeliveryCard";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";

/**
 * Página de Integrações do estabelecimento.
 *
 * Reúne os recursos que conectam a loja a sistemas externos:
 *  - **Sistema de entregas** (ativo): envia cada pedido de entrega em JSON para
 *    a URL HTTPS cadastrada. A configuração completa vive no
 *    <DeliveryWebhookCard>, aberto pelo botão do card;
 *  - **Open Delivery** (ativo): envia os pedidos do cardápio virtual para o PDV
 *    do restaurante (OAuth2 + contrato 1.4) e recebe de volta as mudanças de
 *    status. A configuração vive no <OpenDeliveryCard>;
 *  - **Emissão fiscal (NFC-e)**: card informativo dos próximos passos da
 *    plataforma ("Em breve"), sem ações ou botões quebrados.
 *
 * O webhook ficou fora de `/painel/configuracoes` para não duplicar telas:
 * configurações da loja tratam do funcionamento da operação, enquanto esta
 * página trata das conexões com parceiros.
 */

/** Ícone simples do card "Sistema de entregas" (caminhão). */
function DeliveryIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
    >
      <path d="M3 6h10v10H3z" />
      <path d="M13 9h4l3 3v4h-7z" />
      <circle cx="7" cy="18" r="1.6" />
      <circle cx="17" cy="18" r="1.6" />
    </svg>
  );
}

/** Ícone do card "Open Delivery" (nós conectados). */
function NetworkIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="5" r="2.2" />
      <circle cx="5" cy="18" r="2.2" />
      <circle cx="19" cy="18" r="2.2" />
      <path d="M12 7.2v4.3M12 11.5 6.4 16.2M12 11.5l5.6 4.7" />
    </svg>
  );
}

/** Ícone do card "Emissão fiscal" (documento/cupom). */
function ReceiptIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
    >
      <path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Z" />
      <path d="M9 8h6M9 12h6M9 16h3" />
    </svg>
  );
}

/** Selo de disponibilidade do card. */
function StatusBadge({
  tone,
  children,
}: {
  tone: "available" | "soon";
  children: string;
}) {
  const className =
    tone === "available"
      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
      : "border-slate-200 bg-slate-100 text-slate-600";
  return (
    <span
      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${className}`}
    >
      {children}
    </span>
  );
}

export function PainelIntegracoes() {
  const {
    establishments,
    selectedId,
    isSuperAdmin,
    isLoading,
    error: estError,
    select,
  } = useEstablishment();

  // O formulário do webhook fica recolhido até o lojista pedir para configurar.
  const [webhookOpen, setWebhookOpen] = useState(false);
  const webhookRef = useRef<HTMLDivElement | null>(null);

  // Mesma lógica para a configuração do PDV (Open Delivery).
  const [openDeliveryOpen, setOpenDeliveryOpen] = useState(false);
  const openDeliveryRef = useRef<HTMLDivElement | null>(null);

  // Ao abrir, leva o formulário para a área visível (o card fica abaixo da
  // grade, fora da dobra em telas pequenas).
  useEffect(() => {
    if (!webhookOpen) return;
    webhookRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [webhookOpen]);

  useEffect(() => {
    if (!openDeliveryOpen) return;
    openDeliveryRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }, [openDeliveryOpen]);

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
              Integrações
            </h1>
            <p className="mt-1 max-w-3xl text-sm text-slate-600">
              Conecte a loja a sistemas de entregas, marketplaces e emissão
              fiscal. Cada integração é ativada separadamente, sem afetar o
              cardápio e os pedidos que já estão funcionando.
            </p>
          </div>

          {isSuperAdmin && (
            <div>
              <label
                htmlFor="integracoes-estabelecimento"
                className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
              >
                Estabelecimento
              </label>
              <select
                id="integracoes-estabelecimento"
                value={selectedId ?? ""}
                onChange={(event) => select(event.target.value)}
                disabled={isLoading || establishments.length === 0}
                className="min-w-56 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-amber-500 disabled:opacity-60"
              >
                {establishments.map((establishment) => (
                  <option key={establishment.id} value={establishment.id}>
                    {establishment.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {estError && (
          <p
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
          >
            {estError}
          </p>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {/* Integração ativa: webhook para o sistema de entregas da loja. */}
          <section
            aria-labelledby="integracao-entregas-title"
            className="flex flex-col rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <div className="flex items-start justify-between gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
                <DeliveryIcon />
              </span>
              <StatusBadge tone="available">Disponível</StatusBadge>
            </div>
            <h2
              id="integracao-entregas-title"
              className="mt-4 text-lg font-bold text-slate-900"
            >
              Sistema de entregas
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-600">
              Envie automaticamente cada pedido de entrega para o sistema que a
              sua loja já usa. O parceiro recebe o pedido completo, com itens,
              endereço e forma de pagamento.
            </p>
            <p className="mt-2 text-xs text-slate-500">
              Pedidos de retirada no balcão nunca são enviados.
            </p>
            <div className="mt-4 flex-1" />
            <button
              type="button"
              onClick={() => setWebhookOpen((prev) => !prev)}
              aria-expanded={webhookOpen}
              aria-controls="integracao-entregas-config"
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 sm:w-auto"
            >
              {webhookOpen ? "Fechar configuração" : "Configurar integração"}
            </button>
          </section>

          {/* Open Delivery: pedidos do cardápio virtual → PDV da loja. */}
          <section
            aria-labelledby="integracao-open-delivery-title"
            className="flex flex-col rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <div className="flex items-start justify-between gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
                <NetworkIcon />
              </span>
              <StatusBadge tone="available">Disponível</StatusBadge>
            </div>
            <h2
              id="integracao-open-delivery-title"
              className="mt-4 text-lg font-bold text-slate-900"
            >
              Open Delivery
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-600">
              Envie os pedidos do seu cardápio virtual direto para o seu PDV
              compatível com Open Delivery. O pedido chega completo (itens,
              adicionais, cliente, endereço e forma de pagamento) e o PDV avisa
              o iPepper a cada mudança de status.
            </p>
            <p className="mt-2 text-xs text-slate-500">
              Versão 1.4 do padrão. Pedidos de entrega e de retirada são
              enviados; o iPepper continua sendo o canal de vendas.
            </p>
            <div className="mt-4 flex-1" />
            <button
              type="button"
              onClick={() => setOpenDeliveryOpen((prev) => !prev)}
              aria-expanded={openDeliveryOpen}
              aria-controls="integracao-open-delivery-config"
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 sm:w-auto"
            >
              {openDeliveryOpen ? "Fechar configuração" : "Configurar integração"}
            </button>
          </section>

          <section
            aria-labelledby="integracao-nfce-title"
            className="flex flex-col rounded-2xl border border-slate-200 bg-white p-5"
          >
            <div className="flex items-start justify-between gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-100 text-slate-500">
                <ReceiptIcon />
              </span>
              <StatusBadge tone="soon">Em breve</StatusBadge>
            </div>
            <h2
              id="integracao-nfce-title"
              className="mt-4 text-lg font-bold text-slate-900"
            >
              Emissão fiscal (NFC-e)
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-600">
              Cupom fiscal integrado aos pedidos. Emita a NFC-e diretamente
              pelo painel, sem digitar os dados do pedido em outro sistema.
            </p>
            <p className="mt-3 text-xs text-slate-500">
              Estamos preparando esta integração.
            </p>
          </section>
        </div>

        {webhookOpen && (
          <div
            id="integracao-entregas-config"
            ref={webhookRef}
            className="scroll-mt-24"
          >
            <DeliveryWebhookCard establishmentId={selectedId} />
          </div>
        )}

        {openDeliveryOpen && (
          <div
            id="integracao-open-delivery-config"
            ref={openDeliveryRef}
            className="scroll-mt-24"
          >
            <OpenDeliveryCard establishmentId={selectedId} />
          </div>
        )}
      </main>
    </div>
  );
}
