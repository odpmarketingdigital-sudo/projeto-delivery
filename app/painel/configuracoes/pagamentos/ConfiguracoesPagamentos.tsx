"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import { getBusinessProfile } from "@/lib/businessProfile";
import type { Establishment } from "@/lib/types";
import {
  MAX_MEAL_VOUCHER_NAME_LENGTH,
  MAX_MEAL_VOUCHERS,
  MEAL_VOUCHER_OPTIONS,
  normalizeMealVoucherName,
  normalizeMealVouchers,
} from "@/lib/mealVouchers";
import {
  CARD_BRAND_OPTIONS,
  CARD_TYPE_LABELS,
  CARD_TYPES,
  MAX_CARD_BRAND_NAME_LENGTH,
  MAX_CARD_BRANDS,
  normalizeCardBrandName,
  normalizeCardBrands,
  type CardType,
} from "@/lib/cardBrands";
import {
  PIX_KEY_TYPES,
  PIX_KEY_TYPE_LABELS,
  PIX_MERCHANT_CITY_MAX_LENGTH,
  PIX_MERCHANT_NAME_MAX_LENGTH,
  isPixKeyType,
  normalizePixKey,
  type PixKeyType,
} from "@/lib/pix/brcode";
import { SettingsCard } from "../components/SettingsCard";
import { SettingsEstablishmentSelect } from "../components/SettingsEstablishmentSelect";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { SettingsSaveBar } from "../components/SettingsSaveBar";
import { SettingsSwitchRow } from "../components/SettingsSwitchRow";
import { SettingsToast } from "../components/SettingsToast";
import { useEstablishmentSettings } from "../components/useEstablishmentSettings";
import { useUnsavedChangesGuard } from "../components/useUnsavedChangesGuard";
import { ServiceFeeCard } from "../ServiceFeeCard";

/**
 * Página **Pagamentos** (`/painel/configuracoes/pagamentos`).
 *
 * Reúne as três formas de pagamento configuradas pela loja, antes espalhadas
 * em cards do `/painel/configuracoes` monolítico:
 *  - **Pix Direto**: chave da própria loja usada para montar o BR Code no
 *    checkout (recebimento direto, sem gateway/subconta);
 *  - **Vale-Refeição / Alimentação**: bandeiras aceitas presencialmente na
 *    entrega (maquininha);
 *  - **Cartão de Crédito / Débito**: bandeiras aceitas na entrega, por tipo.
 *
 * Desde a remoção da tela **Salão** (`/painel/configuracoes/salao`, hoje só um
 * redirect para cá), a página também abriga a **Taxa de garçom**
 * (`ServiceFeeCard`) — percentual sugerido no recebimento da conta de mesa.
 *
 * A **taxa de retorno (pagamento na entrega)** — valor cobrado quando o
 * entregador leva a maquininha ou recebe dinheiro — saiu desta página e vive em
 * `/painel/configuracoes/entrega`, junto das regras de entrega; aqui fica só um
 * aviso discreto apontando para lá.
 *
 * Os blocos desta página (Pix, vale-refeição e bandeiras) são gravados por
 * `PUT /api/establishment` num único request (barra sticky), enviando apenas os
 * blocos alterados. O rascunho guarda o id da loja de origem e é descartado ao
 * trocar de estabelecimento. A **Taxa de garçom** é a exceção: o card cuida do
 * próprio salvamento em `PUT /api/establishment/service-fee`.
 */

/** Inputs dos campos do Pix (chave, recebedor e cidade). */
const contactInputClass =
  "w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition placeholder:text-slate-500 hover:border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-40";

/**
 * Placeholder do campo de chave conforme o tipo escolhido — evita que o lojista
 * digite um e-mail no campo de telefone (ou vice-versa) sem perceber.
 */
function pixKeyPlaceholderFor(keyType: PixKeyType | ""): string {
  switch (keyType) {
    case "cpf":
      return "000.000.000-00";
    case "cnpj":
      return "00.000.000/0000-00";
    case "email":
      return "financeiro@sualoja.com.br";
    case "phone":
      return "(11) 99999-9999";
    case "random":
      return "Chave aleatória (UUID) do seu banco";
    default:
      return "Escolha o tipo ao lado";
  }
}

/** Compara duas listas de bandeiras (sem diferenciar maiúsculas/ordem). */
function sameBrandList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const normalize = (list: string[]) =>
    list.map((item) => item.toLowerCase()).sort();
  const left = normalize(a);
  const right = normalize(b);
  return left.every((value, index) => value === right[index]);
}

/** Campos do Pix Direto (espelha `establishments.pix_*`). */
interface PixFormState {
  enabled: boolean;
  keyType: PixKeyType | "";
  key: string;
  merchantName: string;
  merchantCity: string;
}

/**
 * Rascunho local da página: cada bloco é `null` enquanto não foi tocado (a UI
 * mostra o valor salvo). Os campos de bandeira usam lista (substituição total,
 * como no formulário original).
 */
interface PagamentosDraft {
  establishmentId: string;
  pix: PixFormState | null;
  vouchers: string[] | null;
  creditBrands: string[] | null;
  debitBrands: string[] | null;
}

export function ConfiguracoesPagamentos() {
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

  const [draft, setDraft] = useState<PagamentosDraft | null>(null);
  // Campos de texto das bandeiras customizadas (não fazem parte do rascunho).
  const [customMealVoucher, setCustomMealVoucher] = useState("");
  const [customCardBrand, setCustomCardBrand] = useState<
    Record<CardType, string>
  >({ credito: "", debito: "" });
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const dismissToast = useCallback(() => setToast(null), []);

  // ---- Valores salvos (base de comparação do rascunho) -------------------
  const savedPix = useMemo<PixFormState>(() => {
    const rawKeyType = establishment?.pix_key_type ?? null;
    return {
      enabled: establishment?.pix_enabled === true,
      keyType: isPixKeyType(rawKeyType) ? rawKeyType : "",
      key: establishment?.pix_key ?? "",
      merchantName: establishment?.pix_merchant_name ?? "",
      merchantCity: establishment?.pix_merchant_city ?? "",
    };
  }, [establishment]);

  const savedVouchers = useMemo(
    () => normalizeMealVouchers(establishment?.accepted_meal_vouchers),
    [establishment?.accepted_meal_vouchers]
  );
  const savedCreditBrands = useMemo(
    () => normalizeCardBrands(establishment?.accepted_credit_brands),
    [establishment?.accepted_credit_brands]
  );
  const savedDebitBrands = useMemo(
    () => normalizeCardBrands(establishment?.accepted_debit_brands),
    [establishment?.accepted_debit_brands]
  );

  // ---- Valores efetivos (rascunho quando tocado, senão o salvo) ----------
  const activeDraft =
    draft && draft.establishmentId === selectedId ? draft : null;

  const pix = activeDraft?.pix ?? savedPix;
  const mealVouchers = activeDraft?.vouchers ?? savedVouchers;
  const creditBrands = activeDraft?.creditBrands ?? savedCreditBrands;
  const debitBrands = activeDraft?.debitBrands ?? savedDebitBrands;

  const pixDirty =
    pix.enabled !== savedPix.enabled ||
    pix.keyType !== savedPix.keyType ||
    pix.key !== savedPix.key ||
    pix.merchantName !== savedPix.merchantName ||
    pix.merchantCity !== savedPix.merchantCity;
  const vouchersDirty =
    activeDraft?.vouchers != null &&
    !sameBrandList(activeDraft.vouchers, savedVouchers);
  const creditDirty =
    activeDraft?.creditBrands != null &&
    !sameBrandList(activeDraft.creditBrands, savedCreditBrands);
  const debitDirty =
    activeDraft?.debitBrands != null &&
    !sameBrandList(activeDraft.debitBrands, savedDebitBrands);
  const isDirty = pixDirty || vouchersDirty || creditDirty || debitDirty;

  useUnsavedChangesGuard(isDirty);

  /** Mescla uma alteração parcial no rascunho da loja selecionada. */
  const updateDraft = (
    patch: Partial<Omit<PagamentosDraft, "establishmentId">>
  ) => {
    if (!selectedId) return;
    setDraft((prev) => {
      const base: PagamentosDraft =
        prev && prev.establishmentId === selectedId
          ? prev
          : {
              establishmentId: selectedId,
              pix: null,
              vouchers: null,
              creditBrands: null,
              debitBrands: null,
            };
      return { ...base, ...patch };
    });
    setSaveError(null);
    setSaveWarning(null);
  };

  /** Atualiza um campo do Pix Direto (feedback imediato no selo do card). */
  const updatePix = (patch: Partial<PixFormState>) => {
    updateDraft({ pix: { ...pix, ...patch } });
  };

  // Placeholder do campo de chave conforme o tipo escolhido.
  const pixKeyPlaceholder = pixKeyPlaceholderFor(pix.keyType);

  /**
   * Marca/desmarca uma bandeira de vale na lista local. O salvamento só
   * acontece no botão "Salvar alterações" (barra sticky).
   */
  const toggleMealVoucher = (voucher: string) => {
    const alreadySelected = mealVouchers.some(
      (item) => item.toLowerCase() === voucher.toLowerCase()
    );
    if (!alreadySelected && mealVouchers.length >= MAX_MEAL_VOUCHERS) {
      setSaveError(`Cadastre no máximo ${MAX_MEAL_VOUCHERS} bandeiras de vale.`);
      return;
    }
    updateDraft({
      vouchers: alreadySelected
        ? mealVouchers.filter(
            (item) => item.toLowerCase() !== voucher.toLowerCase()
          )
        : [...mealVouchers, voucher],
    });
  };

  /** Remove uma bandeira de vale da lista (chips das customizadas). */
  const removeMealVoucher = (voucher: string) => {
    updateDraft({
      vouchers: mealVouchers.filter(
        (item) => item.toLowerCase() !== voucher.toLowerCase()
      ),
    });
  };

  /** Adiciona uma bandeira de vale customizada (ex.: vale da própria região). */
  const handleAddCustomMealVoucher = () => {
    const name = normalizeMealVoucherName(customMealVoucher);
    if (!name) {
      setSaveError("Informe o nome da bandeira que deseja adicionar.");
      return;
    }
    if (customMealVoucher.trim().length > MAX_MEAL_VOUCHER_NAME_LENGTH) {
      setSaveError(
        `O nome da bandeira deve ter até ${MAX_MEAL_VOUCHER_NAME_LENGTH} caracteres.`
      );
      return;
    }
    if (mealVouchers.some((item) => item.toLowerCase() === name.toLowerCase())) {
      setSaveError(`A bandeira "${name}" já está na lista.`);
      return;
    }
    if (mealVouchers.length >= MAX_MEAL_VOUCHERS) {
      setSaveError(`Cadastre no máximo ${MAX_MEAL_VOUCHERS} bandeiras de vale.`);
      return;
    }
    updateDraft({ vouchers: [...mealVouchers, name] });
    setCustomMealVoucher("");
  };

  // Bandeiras de vale fora da lista padrão (customizadas) já selecionadas.
  const customMealVouchers = mealVouchers.filter(
    (voucher) =>
      !MEAL_VOUCHER_OPTIONS.some(
        (option) => option.toLowerCase() === voucher.toLowerCase()
      )
  );

  /** Lista local do tipo de cartão selecionado. */
  const cardBrandListOf = (type: CardType): string[] =>
    type === "credito" ? creditBrands : debitBrands;

  /** Grava a lista local do tipo de cartão (crédito/débito) no rascunho. */
  const setCardBrandListOf = (type: CardType, brands: string[]) => {
    updateDraft(
      type === "credito" ? { creditBrands: brands } : { debitBrands: brands }
    );
  };

  /** Marca/desmarca uma bandeira de cartão no tipo informado. */
  const toggleCardBrand = (type: CardType, brand: string) => {
    const list = cardBrandListOf(type);
    const alreadySelected = list.some(
      (item) => item.toLowerCase() === brand.toLowerCase()
    );
    if (!alreadySelected && list.length >= MAX_CARD_BRANDS) {
      setSaveError(
        `Cadastre no máximo ${MAX_CARD_BRANDS} bandeiras por tipo de cartão.`
      );
      return;
    }
    setCardBrandListOf(
      type,
      alreadySelected
        ? list.filter((item) => item.toLowerCase() !== brand.toLowerCase())
        : [...list, brand]
    );
  };

  /** Remove uma bandeira do tipo informado (chips das customizadas). */
  const removeCardBrand = (type: CardType, brand: string) => {
    setCardBrandListOf(
      type,
      cardBrandListOf(type).filter(
        (item) => item.toLowerCase() !== brand.toLowerCase()
      )
    );
  };

  /** Adiciona uma bandeira de cartão customizada ao tipo informado. */
  const handleAddCustomCardBrand = (type: CardType) => {
    const raw = customCardBrand[type] ?? "";
    const name = normalizeCardBrandName(raw);
    if (!name) {
      setSaveError("Informe o nome da bandeira que deseja adicionar.");
      return;
    }
    if (raw.trim().length > MAX_CARD_BRAND_NAME_LENGTH) {
      setSaveError(
        `O nome da bandeira deve ter até ${MAX_CARD_BRAND_NAME_LENGTH} caracteres.`
      );
      return;
    }

    const list = cardBrandListOf(type);
    if (list.some((item) => item.toLowerCase() === name.toLowerCase())) {
      setSaveError(
        `A bandeira "${name}" já está na lista de ${CARD_TYPE_LABELS[type].toLowerCase()}.`
      );
      return;
    }
    if (list.length >= MAX_CARD_BRANDS) {
      setSaveError(
        `Cadastre no máximo ${MAX_CARD_BRANDS} bandeiras por tipo de cartão.`
      );
      return;
    }

    setCardBrandListOf(type, [...list, name]);
    setCustomCardBrand((prev) => ({ ...prev, [type]: "" }));
  };

  /**
   * Salva os blocos alterados via `PUT /api/establishment`: Pix Direto,
   * bandeiras de vale-refeição e/ou bandeiras de cartão (crédito + débito).
   * A validação local do Pix replica a regra da rota (`normalizePixKey`) para
   * dar retorno imediato; a rota revalida tudo no servidor.
   */
  const handleSave = useCallback(async () => {
    if (!selectedId) return;
    if (!isDirty) {
      setToast("Nenhuma alteração para salvar.");
      return;
    }

    const body: Record<string, unknown> = { establishment_id: selectedId };
    const savedParts: string[] = [];

    if (pixDirty) {
      const normalizedKey =
        pix.keyType !== "" ? normalizePixKey(pix.keyType, pix.key) : null;
      if (pix.enabled && !normalizedKey) {
        setSaveError(
          "Para ativar o Pix Direto selecione o tipo e informe uma chave Pix válida."
        );
        return;
      }
      if (!pix.enabled && pix.key.trim() !== "" && !normalizedKey) {
        setSaveError("Chave Pix inválida para o tipo escolhido.");
        return;
      }
      Object.assign(body, {
        pix_enabled: pix.enabled,
        pix_key_type: pix.keyType === "" ? null : pix.keyType,
        pix_key: normalizedKey,
        pix_merchant_name: pix.merchantName.trim() || null,
        pix_merchant_city: pix.merchantCity.trim() || null,
      });
      savedParts.push(
        pix.enabled
          ? "Pix Direto ativado! A opção já aparece no checkout da sua loja."
          : "Pix Direto desligado. O checkout não oferece mais esta opção."
      );
    }

    if (vouchersDirty) {
      body.accepted_meal_vouchers = mealVouchers;
      savedParts.push(
        mealVouchers.length > 0
          ? `Bandeiras de vale salvas (${mealVouchers.length}). O checkout já mostra "Vale-Refeição / Alimentação" na entrega.`
          : "Vale-refeição desativado — a opção não aparece mais no checkout."
      );
    }

    if (creditDirty || debitDirty) {
      body.accepted_credit_brands = creditBrands;
      body.accepted_debit_brands = debitBrands;
      savedParts.push(
        creditBrands.length > 0 || debitBrands.length > 0
          ? `Bandeiras de cartão salvas (crédito: ${creditBrands.length}, débito: ${debitBrands.length}). O cliente já escolhe tipo e bandeira no checkout.`
          : "Sem bandeiras cadastradas: o checkout continua aceitando cartão na entrega, mas não pede tipo/bandeira ao cliente."
      );
    }

    setIsSaving(true);
    setSaveError(null);
    setSaveWarning(null);
    try {
      const res = await fetch("/api/establishment", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        warning?: string;
        establishment?: Partial<Establishment>;
      };
      if (!res.ok) {
        throw new Error(
          json.error ?? "Falha ao salvar as formas de pagamento."
        );
      }

      const warning =
        typeof json.warning === "string" && json.warning ? json.warning : null;
      const saved = json.establishment;
      if (saved) applySaved(saved);

      if (!warning) {
        // Tudo persistido: o `applySaved` já reflete os valores no formulário.
        setDraft(null);
      } else {
        // Base legada sem alguma coluna: mantém o rascunho apenas dos blocos
        // que a API não gravou (o aviso explica qual migração falta).
        setDraft((prev) => {
          if (!prev || prev.establishmentId !== selectedId) return prev;
          const next: PagamentosDraft = {
            ...prev,
            pix:
              pixDirty && saved?.pix_enabled === undefined ? prev.pix : null,
            vouchers:
              vouchersDirty && saved?.accepted_meal_vouchers === undefined
                ? prev.vouchers
                : null,
            creditBrands:
              (creditDirty || debitDirty) &&
              saved?.accepted_credit_brands === undefined
                ? prev.creditBrands
                : null,
            debitBrands:
              (creditDirty || debitDirty) &&
              saved?.accepted_debit_brands === undefined
                ? prev.debitBrands
                : null,
          };
          return next.pix ||
            next.vouchers ||
            next.creditBrands ||
            next.debitBrands
            ? next
            : null;
        });
      }

      setSaveWarning(warning);
      const summary = savedParts.join(" ");
      setToast(warning ? `${summary} Confira o aviso abaixo.` : summary);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSaving(false);
    }
  }, [
    applySaved,
    creditBrands,
    creditDirty,
    debitBrands,
    debitDirty,
    isDirty,
    mealVouchers,
    pix,
    pixDirty,
    selectedId,
    vouchersDirty,
  ]);

  // Colunas do Pix Direto ainda não migradas na base (migração pendente).
  const pixColumnsPending =
    Boolean(establishment) && establishment?.pix_enabled === undefined;

  /**
   * Perfil do ramo da loja (`lib/businessProfile.ts`): a **Taxa de garçom**
   * (`ServiceFeeCard`) só existe em nichos com salão (`showServiceFee`), ou
   * seja, some em "Outros ramos" (petshop, distribuidora, lojas em geral).
   * Lojas sem `business_segment` (ou base sem a coluna) caem em Alimentação,
   * mantendo o comportamento anterior.
   */
  const businessProfile = getBusinessProfile(establishment);

  const isLoading = isEstablishmentLoading || isSettingsLoading;
  const hasEstablishment = Boolean(establishment) && !loadError;

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <SettingsPageHeader
          title="Pagamentos"
          description={
            businessProfile.showServiceFee
              ? "Pix Direto (recebimento na sua chave), vale-refeição, cartão na entrega e taxa de garçom do salão."
              : "Pix Direto (recebimento na sua chave), vale-refeição e cartão na entrega."
          }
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

        {/* Atalho discreto: a taxa de retorno (levar maquininha/dinheiro na
            entrega) foi movida para a página de Entrega e Frete. */}
        <p className="text-xs text-slate-500">
          Quer cobrar taxa de retorno para levar{" "}
          <strong>maquininha ou dinheiro</strong>? Configure em{" "}
          <Link
            href="/painel/configuracoes/entrega"
            className="font-semibold text-amber-600 underline-offset-2 hover:underline"
          >
            Entrega e Frete
          </Link>
          .
        </p>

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
            <span className="sr-only">
              Carregando as formas de pagamento...
            </span>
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
          <>
            {/* Pix Direto — recebimento na chave Pix da própria loja */}
            <SettingsCard
              title="Pix Direto"
              dotClassName="bg-emerald-400"
              aside={
                <span
                  role="status"
                  aria-live="polite"
                  className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
                    pix.enabled
                      ? "bg-emerald-100 text-emerald-700"
                      : "bg-slate-100 text-slate-600"
                  }`}
                >
                  <span aria-hidden="true">{pix.enabled ? "🟢" : "⚪"}</span>
                  {pix.enabled ? "Pix ativo no checkout" : "Pix desligado"}
                </span>
              }
              description="O cliente paga pelo app do banco dele usando o QR Code (copia e cola) gerado com a sua chave Pix. O valor cai direto na sua conta — sem gateway, sem subconta e sem taxa da plataforma por pedido."
            >
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs leading-relaxed text-emerald-900">
                <p className="font-semibold">Como a confirmação funciona</p>
                <ul className="mt-1 list-disc space-y-1 pl-4">
                  <li>
                    O pedido entra no Kanban como{" "}
                    <strong>Pix Direto — conferir no banco</strong>, aguardando a
                    sua conferência.
                  </li>
                  <li>
                    Confira o recebimento no extrato do seu banco antes de
                    liberar a produção/entrega: o pedido entra como{" "}
                    <strong>pagamento pendente</strong>.
                  </li>
                  <li>
                    Não existe confirmação automática: o sistema não acessa a sua
                    conta bancária nem recebe aviso do seu banco.
                  </li>
                </ul>
              </div>
              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="pix-key-type"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Tipo de chave Pix
                  </label>
                  <select
                    id="pix-key-type"
                    value={pix.keyType}
                    onChange={(event) =>
                      updatePix({
                        keyType: isPixKeyType(event.target.value)
                          ? event.target.value
                          : "",
                      })
                    }
                    disabled={!selectedId}
                    className={contactInputClass}
                  >
                    <option value="">Selecione o tipo</option>
                    {PIX_KEY_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {PIX_KEY_TYPE_LABELS[type]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="pix-key"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Chave Pix
                  </label>
                  <input
                    id="pix-key"
                    type="text"
                    autoComplete="off"
                    value={pix.key}
                    onChange={(event) => updatePix({ key: event.target.value })}
                    placeholder={pixKeyPlaceholder}
                    aria-describedby="pix-key-hint"
                    disabled={!selectedId}
                    className={contactInputClass}
                  />
                  <p id="pix-key-hint" className="mt-1 text-xs text-slate-500">
                    Precisa ser uma chave cadastrada no seu banco. CPF/CNPJ e
                    telefone podem ser digitados com pontuação — salvamos
                    normalizado.
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="pix-merchant-name"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Nome do recebedor
                  </label>
                  <input
                    id="pix-merchant-name"
                    type="text"
                    autoComplete="off"
                    value={pix.merchantName}
                    onChange={(event) =>
                      updatePix({ merchantName: event.target.value })
                    }
                    maxLength={PIX_MERCHANT_NAME_MAX_LENGTH}
                    placeholder={establishment.name ?? "Nome da loja"}
                    aria-describedby="pix-merchant-name-hint"
                    disabled={!selectedId}
                    className={contactInputClass}
                  />
                  <p
                    id="pix-merchant-name-hint"
                    className="mt-1 text-xs text-slate-500"
                  >
                    Até {PIX_MERCHANT_NAME_MAX_LENGTH} caracteres. É o nome que
                    aparece no app do banco do cliente; em branco usamos o nome
                    da loja.
                  </p>
                </div>
                <div>
                  <label
                    htmlFor="pix-merchant-city"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Cidade do recebedor
                  </label>
                  <input
                    id="pix-merchant-city"
                    type="text"
                    autoComplete="off"
                    value={pix.merchantCity}
                    onChange={(event) =>
                      updatePix({ merchantCity: event.target.value })
                    }
                    maxLength={PIX_MERCHANT_CITY_MAX_LENGTH}
                    placeholder="Cidade da conta"
                    aria-describedby="pix-merchant-city-hint"
                    disabled={!selectedId}
                    className={contactInputClass}
                  />
                  <p
                    id="pix-merchant-city-hint"
                    className="mt-1 text-xs text-slate-500"
                  >
                    Até {PIX_MERCHANT_CITY_MAX_LENGTH} caracteres, exigidos pelo
                    padrão do QR Code Pix.
                  </p>
                </div>
              </div>

              <div className="mt-4">
                <SettingsSwitchRow
                  title="Aceitar Pix Direto no checkout"
                  description="A opção só aparece para o cliente com uma chave válida salva."
                  checked={pix.enabled}
                  onChange={(next) => updatePix({ enabled: next })}
                  switchLabel="Pix Direto"
                  disabled={!selectedId || isSaving}
                />
              </div>

              {pixColumnsPending && (
                <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-700">
                  As colunas do Pix Direto ainda não existem no banco. Execute a
                  migração{" "}
                  <code>20261130000001_add_pix_direct_to_establishments.sql</code>{" "}
                  no SQL Editor do Supabase para salvar esta configuração.
                </p>
              )}
            </SettingsCard>





            {/* Vale-Refeição / Alimentação na entrega (migração 20261111000004) */}
            <SettingsCard
              title="Vale-Refeição / Alimentação (Pagamento na entrega)"
              description={
                <>
                  Marque as bandeiras que sua loja aceita cobrar{" "}
                  <strong>presencialmente na entrega</strong> (maquininha). O
                  cliente escolhe a bandeira no checkout e o entregador leva a
                  maquininha correspondente.
                </>
              }
            >
              <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800">
                Esta opção é exclusiva para cobrança presencial na entrega — o
                pagamento <strong>não</strong> passa pelo sistema (não usa PIX
                Online/gateway).
              </p>

              <fieldset className="mt-4">
                <legend className="mb-2 block text-sm font-medium text-slate-700">
                  Bandeiras aceitas na entrega
                </legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {MEAL_VOUCHER_OPTIONS.map((option) => {
                    const checked = mealVouchers.some(
                      (voucher) => voucher.toLowerCase() === option.toLowerCase()
                    );
                    return (
                      <label
                        key={option}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition ${
                          checked
                            ? "border-yellow-400 bg-yellow-50 text-slate-900"
                            : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleMealVoucher(option)}
                          className="h-4 w-4 accent-yellow-500"
                        />
                        <span className="font-medium">{option}</span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              {customMealVouchers.length > 0 && (
                <div className="mt-4">
                  <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Outras bandeiras cadastradas
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {customMealVouchers.map((voucher) => (
                      <span
                        key={voucher}
                        className="inline-flex items-center gap-2 rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800"
                      >
                        {voucher}
                        <button
                          type="button"
                          onClick={() => removeMealVoucher(voucher)}
                          aria-label={`Remover a bandeira ${voucher}`}
                          className="text-amber-700 transition hover:text-red-600 focus:outline-none focus:ring-2 focus:ring-amber-400/50"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="flex-1">
                  <label
                    htmlFor="custom-meal-voucher"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Outra bandeira (opcional)
                  </label>
                  <input
                    id="custom-meal-voucher"
                    type="text"
                    value={customMealVoucher}
                    maxLength={MAX_MEAL_VOUCHER_NAME_LENGTH}
                    onChange={(event) => {
                      setCustomMealVoucher(event.target.value);
                      setSaveError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      handleAddCustomMealVoucher();
                    }}
                    placeholder="Ex.: Vale Local"
                    className={contactInputClass}
                  />
                </div>
                <button
                  type="button"
                  onClick={handleAddCustomMealVoucher}
                  className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40"
                >
                  Adicionar
                </button>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Sem nenhuma bandeira marcada a opção &quot;Vale-Refeição /
                Alimentação&quot; não aparece no checkout.
              </p>
            </SettingsCard>

            {/* Cartão de Crédito / Débito na entrega (migração 20261116000001) */}
            <SettingsCard
              title="Cartão de Crédito / Débito (Pagamento na entrega)"
              dotClassName="bg-sky-400"
              description={
                <>
                  Marque as bandeiras que sua loja aceita cobrar{" "}
                  <strong>presencialmente na entrega</strong> (maquininha),
                  separadas por tipo. O cliente escolhe crédito/débito e a
                  bandeira no checkout e o entregador leva a maquininha
                  correspondente.
                </>
              }
            >
              <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800">
                Esta opção é exclusiva para cobrança presencial na entrega — o
                pagamento <strong>não</strong> passa pelo sistema (não usa PIX
                Online/gateway).
              </p>

              <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
                {CARD_TYPES.map((type) => {
                  const list = type === "credito" ? creditBrands : debitBrands;
                  const customBrands = list.filter(
                    (brand) =>
                      !CARD_BRAND_OPTIONS.some(
                        (option) => option.toLowerCase() === brand.toLowerCase()
                      )
                  );
                  const inputId = `custom-card-brand-${type}`;
                  const typeLabel = CARD_TYPE_LABELS[type].toLowerCase();
                  return (
                    <fieldset
                      key={type}
                      className="rounded-xl border border-slate-200 p-3"
                    >
                      <legend className="px-1 text-sm font-medium text-slate-700">
                        {CARD_TYPE_LABELS[type]}
                      </legend>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {CARD_BRAND_OPTIONS.map((option) => {
                          const checked = list.some(
                            (brand) =>
                              brand.toLowerCase() === option.toLowerCase()
                          );
                          return (
                            <label
                              key={option}
                              className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-sm transition ${
                                checked
                                  ? "border-sky-400 bg-sky-50 text-slate-900"
                                  : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleCardBrand(type, option)}
                                className="h-4 w-4 accent-sky-500"
                              />
                              <span className="font-medium">{option}</span>
                            </label>
                          );
                        })}
                      </div>

                      {customBrands.length > 0 && (
                        <div className="mt-3">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                            Outras bandeiras
                          </p>
                          <div className="mt-1.5 flex flex-wrap gap-2">
                            {customBrands.map((brand) => (
                              <span
                                key={brand}
                                className="inline-flex items-center gap-2 rounded-full border border-sky-300 bg-sky-50 px-3 py-1 text-xs font-semibold text-sky-800"
                              >
                                {brand}
                                <button
                                  type="button"
                                  onClick={() => removeCardBrand(type, brand)}
                                  aria-label={`Remover ${brand}`}
                                  className="text-sky-700 transition hover:text-sky-900"
                                >
                                  ×
                                </button>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                        <div className="flex-1">
                          <label htmlFor={inputId} className="sr-only">
                            Outra bandeira de {typeLabel}
                          </label>
                          <input
                            id={inputId}
                            type="text"
                            value={customCardBrand[type]}
                            maxLength={MAX_CARD_BRAND_NAME_LENGTH}
                            onChange={(event) => {
                              const value = event.target.value;
                              setCustomCardBrand((prev) => ({
                                ...prev,
                                [type]: value,
                              }));
                              setSaveError(null);
                            }}
                            onKeyDown={(event) => {
                              if (event.key !== "Enter") return;
                              event.preventDefault();
                              handleAddCustomCardBrand(type);
                            }}
                            placeholder="Outra bandeira"
                            className={contactInputClass}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => handleAddCustomCardBrand(type)}
                          className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/40"
                        >
                          Adicionar
                        </button>
                      </div>
                    </fieldset>
                  );
                })}
              </div>

              <p className="mt-2 text-xs text-slate-500">
                Sem nenhuma bandeira marcada nos dois tipos o checkout continua
                aceitando cartão na entrega, mas não pede tipo/bandeira ao
                cliente. Com bandeiras marcadas, o cliente é obrigado a escolher
                uma bandeira aceita por você.
              </p>
            </SettingsCard>

            {/* Taxa de garçom — percentual sugerido no recebimento da conta de
                mesa. Veio da antiga tela Salão (`/painel/configuracoes/salao`,
                hoje só um redirect para cá). O switch "Cobrar taxa de garçom"
                fica no modal de recebimento (Mesas e PDV) e decide, pagamento a
                pagamento, se a taxa entra ou não. O card tem salvamento próprio
                (`PUT /api/establishment/service-fee`), por isso não participa da
                barra sticky desta página. Só aparece em ramos com salão
                (`showServiceFee` — some em "Outros ramos"). */}
            {selectedId && businessProfile.showServiceFee && (
              <ServiceFeeCard establishmentId={selectedId} />
            )}
          </>
        )}
      </main>

      <SettingsSaveBar
        label="Salvar alterações"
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


