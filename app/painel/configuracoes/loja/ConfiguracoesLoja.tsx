"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import {
  BUSINESS_SEGMENT_OPTIONS,
  DEFAULT_BUSINESS_PROFILE,
  normalizeBusinessSegment,
  type BusinessSegment,
} from "@/lib/businessProfile";
import type { Establishment } from "@/lib/types";
import { SettingsCard } from "../components/SettingsCard";
import { SettingsEstablishmentSelect } from "../components/SettingsEstablishmentSelect";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { SettingsSaveBar } from "../components/SettingsSaveBar";
import { SettingsToast } from "../components/SettingsToast";
import { useEstablishmentSettings } from "../components/useEstablishmentSettings";
import { useUnsavedChangesGuard } from "../components/useUnsavedChangesGuard";
import { StoreImageCard } from "./StoreImageCard";
import { useStoreImages, type StoreImageField } from "./useStoreImages";

/**
 * Página **Loja** (`/painel/configuracoes/loja`).
 *
 * Reúne o que identifica a loja na vitrine pública — antes as duas primeiras
 * seções do `/painel/configuracoes` monolítico:
 *  - **Dados da Loja**: link público (somente leitura, com cópia), nome e texto
 *    abaixo do nome (descrição/slogan);
 *  - **Identidade visual**: logo (500×500) e banner (1200×400), recortados e
 *    convertidos para WebP no navegador antes do upload (`useStoreImages`).
 *
 * Tudo é gravado por `PUT /api/establishment` no botão da barra sticky
 * ("Salvar alterações"), num único request. As mensagens de retorno seguem o
 * padrão do painel: erro/aviso na barra e confirmação em toast.
 */

/**
 * Assinatura vazia para `useSyncExternalStore`: a origem do site só existe no
 * cliente, então o servidor renderiza `""` e a hidratação não diverge.
 */
const subscribeToNothing = () => () => {};

/** Campos de imagem da vitrine: preset, rótulo e textos do estado vazio. */
const VISUAL_FIELDS: {
  key: StoreImageField;
  label: string;
  hint: string;
  emptyText: string;
}[] = [
  {
    key: "logo_url",
    label: "Logo do estabelecimento",
    hint: "500 × 500 px (1:1)",
    emptyText: "Nenhuma logo definida",
  },
  {
    key: "banner_url",
    label: "Banner/cover da loja",
    hint: "1200 × 400 px (3:1)",
    emptyText: "Nenhum banner definido",
  },
];

/**
 * Rascunho local do formulário de texto.
 *
 * Guarda o `establishmentId` de origem: ao trocar de loja (super admin), o
 * rascunho antigo deixa de casar e os campos voltam a refletir o registro
 * carregado — sem efeito de sincronização e sem `setState` em cascata.
 */
interface LojaDraft {
  establishmentId: string;
  name: string | null;
  description: string | null;
  /** Ramo de atuação (nicho) escolhido no seletor de cards. */
  business_segment: BusinessSegment | null;
}

export function ConfiguracoesLoja() {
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
  const {
    logo,
    banner,
    hasStored,
    isBusy: isImagesBusy,
    handleFile,
    clearField,
  } = useStoreImages(selectedId);

  const [draft, setDraft] = useState<LojaDraft | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const dismissToast = useCallback(() => setToast(null), []);

  // Link público da loja: exibido apenas para leitura/cópia (o slug é definido
  // no cadastro do estabelecimento e não é editável por esta tela).
  const siteOrigin = useSyncExternalStore(
    subscribeToNothing,
    () => window.location.origin,
    () => ""
  );
  const [storeLinkCopied, setStoreLinkCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  // Cancela o timer do aviso "Copiado!" ao desmontar a tela.
  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const storeSlug = establishment?.slug?.trim() ?? "";
  const storePath = storeSlug ? `/${storeSlug}` : "/";
  // Origem só existe no cliente; até a hidratação o link aparece relativo.
  const storeLink = siteOrigin ? `${siteOrigin}${storePath}` : storePath;

  /**
   * Copia o link público da loja para a área de transferência. O endereço é
   * somente informativo: o slug não pode ser alterado por esta tela.
   */
  const handleCopyStoreLink = useCallback(async () => {
    const url = siteOrigin ? `${siteOrigin}${storePath}` : storePath;
    try {
      await navigator.clipboard.writeText(url);
      setStoreLinkCopied(true);
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(
        () => setStoreLinkCopied(false),
        2000
      );
    } catch {
      // Navegadores sem Clipboard API (ex.: contexto não seguro).
    }
  }, [siteOrigin, storePath]);

  const activeDraft =
    draft && draft.establishmentId === selectedId ? draft : null;
  const savedName = establishment?.name ?? "";
  const savedDescription = establishment?.description ?? "";
  // Nicho: base sem a coluna (ou com valor desconhecido) cai em `food_service`
  // — o mesmo fallback seguro usado pelo painel e pela vitrine.
  const savedSegment = normalizeBusinessSegment(
    establishment?.business_segment
  );
  const nameValue = activeDraft?.name ?? savedName;
  const descriptionValue = activeDraft?.description ?? savedDescription;
  const segmentValue = activeDraft?.business_segment ?? savedSegment;

  const nameDirty =
    activeDraft?.name != null && activeDraft.name !== savedName;
  const descriptionDirty =
    activeDraft?.description != null &&
    activeDraft.description !== savedDescription;
  const segmentDirty =
    activeDraft?.business_segment != null &&
    activeDraft.business_segment !== savedSegment;
  // Imagens já enviadas ao Storage também contam como alteração pendente: elas
  // só viram URL pública no banco depois do "Salvar alterações".
  const isDirty = nameDirty || descriptionDirty || segmentDirty || hasStored;

  useUnsavedChangesGuard(isDirty);

  /** Atualiza o rascunho de texto e limpa os avisos da barra de salvar. */
  const updateDraft = (patch: {
    name?: string;
    description?: string;
    business_segment?: BusinessSegment;
  }) => {
    if (!selectedId) return;
    setDraft((prev) => {
      const base: LojaDraft =
        prev && prev.establishmentId === selectedId
          ? prev
          : {
              establishmentId: selectedId,
              name: null,
              description: null,
              business_segment: null,
            };
      return { ...base, ...patch };
    });
    setSaveError(null);
    setSaveWarning(null);
  };

  /**
   * Salva nome, descrição e as imagens pendentes via `PUT /api/establishment`.
   * Os campos vão juntos no mesmo request (a rota aceita todos) e o retorno da
   * API é espelhado no estado local por `applySaved`.
   */
  const handleSave = useCallback(async () => {
    if (!selectedId) return;

    const name = nameValue.trim();
    if (!name) {
      setSaveError("Informe o nome do estabelecimento.");
      return;
    }
    if (!isDirty) {
      setToast("Nenhuma alteração para salvar.");
      return;
    }

    setIsSaving(true);
    setSaveError(null);
    setSaveWarning(null);
    try {
      const body: {
        establishment_id: string;
        name: string;
        description: string;
        business_segment?: BusinessSegment;
        logo_url?: string;
        banner_url?: string;
      } = {
        establishment_id: selectedId,
        name,
        description: descriptionValue.trim(),
      };
      // O nicho só é enviado quando o lojista o alterou — assim o PUT segue
      // válido em bases que ainda não têm a coluna `business_segment`.
      if (segmentDirty) body.business_segment = segmentValue;
      if (logo.status === "stored" && logo.url) body.logo_url = logo.url;
      if (banner.status === "stored" && banner.url) body.banner_url = banner.url;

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
          json.error ?? "Falha ao salvar as configurações da loja."
        );
      }

      const warning =
        typeof json.warning === "string" && json.warning ? json.warning : null;
      const saved = json.establishment;
      if (saved) applySaved(saved);

      // Imagens persistidas: descarta as prévias locais (revoga as object URLs)
      // e volta o selo para "Atual" — as URLs novas já estão no estado local.
      if (logo.status === "stored") clearField("logo_url");
      if (banner.status === "stored") clearField("banner_url");

      // A descrição e o ramo podem não ter sido gravados (base sem a coluna →
      // a API devolve `warning` e omite o campo). Nesse caso mantém o que foi
      // digitado e só descarta o rascunho do nome.
      const descriptionPersisted = saved?.description !== undefined;
      // O ramo só vai no PUT quando mudou; se não foi enviado, não há o que
      // "não persistir" — o rascunho pode ser descartado normalmente.
      const segmentPersisted =
        !segmentDirty || saved?.business_segment !== undefined;
      setDraft(
        descriptionPersisted && segmentPersisted
          ? null
          : {
              establishmentId: selectedId,
              name: null,
              description: descriptionPersisted ? null : descriptionValue,
              business_segment: segmentPersisted ? null : segmentValue,
            }
      );

      setSaveWarning(warning);
      setToast(
        warning
          ? "Dados salvos. Confira o aviso abaixo."
          : "Configurações da loja salvas. A vitrine já reflete a alteração."
      );
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSaving(false);
    }
  }, [
    applySaved,
    banner,
    clearField,
    descriptionValue,
    isDirty,
    logo,
    nameValue,
    segmentDirty,
    segmentValue,
    selectedId,
  ]);

  const isLoading = isEstablishmentLoading || isSettingsLoading;
  const hasEstablishment = Boolean(establishment) && !loadError;

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <SettingsPageHeader
          title="Loja"
          description="Nome, texto e imagens exibidos no cardápio público. O que for salvo aqui aparece na vitrine no próximo carregamento."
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
            <span className="sr-only">Carregando os dados da loja...</span>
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
            {/* Dados públicos da loja (nome, descrição e link da vitrine) */}
            <SettingsCard
              title="Dados da Loja"
              description="Nome, texto e link exibidos no cardápio público. O link abaixo é apenas informativo — ele é gerado no cadastro e não pode ser alterado por aqui."
            >
              <div className="flex flex-col gap-4">
                {/* Link público: somente leitura + cópia (o slug não é editável). */}
                <div>
                  <span className="mb-1.5 block text-sm font-medium text-slate-700">
                    Link da loja
                  </span>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <input
                      type="text"
                      readOnly
                      value={storeLink}
                      aria-label="Link público da loja (somente leitura)"
                      onFocus={(event) => event.currentTarget.select()}
                      className="w-full cursor-text rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm text-slate-600 outline-none focus:border-slate-300"
                    />
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCopyStoreLink()}
                        className="rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40"
                      >
                        {storeLinkCopied ? "Copiado!" : "Copiar"}
                      </button>
                      <a
                        href={storePath}
                        target="_blank"
                        rel="noreferrer"
                        className="rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40"
                      >
                        Abrir
                      </a>
                    </div>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    Endereço fixo do cardápio — não é possível editar o slug.
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="store-name"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Nome do estabelecimento
                  </label>
                  <input
                    id="store-name"
                    type="text"
                    value={nameValue}
                    onChange={(event) =>
                      updateDraft({ name: event.target.value })
                    }
                    maxLength={80}
                    placeholder="Ex.: Burger Gourmet"
                    className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition placeholder:text-slate-500 hover:border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40"
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    {nameValue.trim().length}/80 caracteres
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="store-description"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Texto abaixo do nome (descrição / slogan)
                  </label>
                  <textarea
                    id="store-description"
                    value={descriptionValue}
                    onChange={(event) =>
                      updateDraft({ description: event.target.value })
                    }
                    rows={2}
                    maxLength={200}
                    placeholder="Ex.: Artesanal na brasa · Entrega em 30 min"
                    className="w-full resize-y rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition placeholder:text-slate-500 hover:border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40"
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    Deixe vazio para exibir o selo “Pedidos online” padrão.{" "}
                    {descriptionValue.trim().length}/200 caracteres
                  </p>
                </div>
              </div>
            </SettingsCard>

            {/* Ramo de atuação: define módulos e rótulos do painel/vitrine */}
            <SettingsCard
              title="Ramo de atuação"
              description="O ramo escolhido ajusta o que aparece no painel (mesas, taxa de garçom, meio a meio) e os rótulos do catálogo. Pedidos, PDV, caixa, cupom e WhatsApp funcionam igual em qualquer ramo."
            >
              <div
                id="store-business-segment"
                role="radiogroup"
                aria-label="Ramo de atuação"
                className="grid gap-3 sm:grid-cols-2"
              >
                {BUSINESS_SEGMENT_OPTIONS.map((option) => {
                  const active = segmentValue === option.segment;
                  return (
                    <button
                      key={option.segment}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={isSaving}
                      onClick={() =>
                        updateDraft({ business_segment: option.segment })
                      }
                      className={`rounded-xl border p-3.5 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/50 disabled:cursor-not-allowed disabled:opacity-70 ${
                        active
                          ? "border-amber-400 bg-amber-50/70 ring-1 ring-amber-400"
                          : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50"
                      }`}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-slate-900">
                          {option.label}
                        </span>
                        <span
                          aria-hidden="true"
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                            active
                              ? "border-amber-500 bg-amber-500"
                              : "border-slate-300 bg-white"
                          }`}
                        >
                          {active && (
                            <span className="h-1.5 w-1.5 rounded-full bg-white" />
                          )}
                        </span>
                      </span>
                      <span className="mt-1 block text-xs leading-relaxed text-slate-600">
                        {option.description}
                      </span>
                      <span className="mt-2 block text-[11px] leading-relaxed text-slate-500">
                        {option.examples.join(" · ")}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-3 text-xs leading-relaxed text-slate-500">
                Nada é bloqueado ao trocar de ramo: itens e pedidos continuam
                intactos. Lojas sem ramo definido seguem no perfil padrão (
                {DEFAULT_BUSINESS_PROFILE.label}) — o fallback é automático e
                seguro.
              </p>
            </SettingsCard>

            {/* Identidade visual: logo e banner otimizados no navegador */}
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              {VISUAL_FIELDS.map((field) => {
                const state = field.key === "logo_url" ? logo : banner;
                const currentUrl =
                  field.key === "logo_url"
                    ? (establishment.logo_url ?? null)
                    : (establishment.banner_url ?? null);
                return (
                  <StoreImageCard
                    key={field.key}
                    field={field.key}
                    label={field.label}
                    hint={field.hint}
                    emptyText={field.emptyText}
                    state={state}
                    currentUrl={currentUrl}
                    disabled={isSaving}
                    onSelectFile={(imageField, file) => {
                      setSaveError(null);
                      setSaveWarning(null);
                      void handleFile(imageField, file);
                    }}
                    onClear={clearField}
                  />
                );
              })}
            </div>
          </>
        )}
      </main>

      <SettingsSaveBar
        label="Salvar alterações"
        isDirty={isDirty}
        isSaving={isSaving}
        canSave={Boolean(selectedId) && hasEstablishment && !isImagesBusy}
        onSave={() => void handleSave()}
        error={saveError}
        warning={saveWarning}
      />

      <SettingsToast message={toast} onDismiss={dismissToast} />
    </div>
  );
}
