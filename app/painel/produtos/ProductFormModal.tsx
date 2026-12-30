"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, MouseEvent } from "react";
import {
  formatCurrencyInput,
  formatCurrencyValue,
  parseCurrencyInput,
} from "@/lib/currency";
import type { Category, MenuProduct } from "@/lib/types";
import { BARCODE_MAX_LENGTH, SKU_MAX_LENGTH } from "@/lib/productCodes";
import { createClient } from "@/lib/supabase/client";
import {
  PRODUCT_UNITS,
  PRODUCT_UNIT_FULL_LABELS,
  PRODUCT_UNIT_LABELS,
  normalizeProductUnit,
  quantityStep,
  type ProductUnit,
} from "@/lib/units";

/**
 * Texto de apoio de cada unidade de medida (migração 20261227000001).
 * Em `un` o preço é por unidade e a quantidade é inteira; em peso/volume o
 * preço é POR unidade de medida e a quantidade aceita decimais.
 *
 * Usa a sigla curta + exemplo com o valor unitário (o nome por extenso já
 * aparece no próprio `<option>` do seletor).
 */
const UNIT_HINTS: Record<ProductUnit, string> = {
  un: "Quantidade inteira (1, 2, 3…). O preço é por unidade.",
  kg: "Quantidade decimal em quilos (0,5 kg). O preço é por quilo.",
  g: "Quantidade em gramas (250 g). O preço é por grama.",
  l: "Quantidade decimal em litros (1,5 l). O preço é por litro.",
  ml: "Quantidade em mililitros (350 ml). O preço é por mililitro.",
};

/** `true` quando o estoque pode ter decimais (peso/volume). */
function stockAllowsDecimals(unit: ProductUnit): boolean {
  return quantityStep(unit) < 1;
}

interface ProductFormModalProps {
  establishmentId: string;
  /** Indica se o requisitante é super_admin (define se envia establishment_id). */
  isSuperAdmin: boolean;
  categories: Category[];
  /** Produto em edição (null = criação). */
  editing: MenuProduct | null;
  /**
   * Exibe o toggle "Aceita meio a meio" (flag `showHalfAndHalf` do ramo da
   * loja — `getBusinessProfile(establishment).showHalfAndHalf`). Quando
   * `false`, o bloco desaparece e o produto é salvo com `allow_half_half: false`.
   */
  showHalfAndHalf?: boolean;
  onClose: () => void;
  onSubmitDone: () => void;
}

interface FormState {
  name: string;
  category_id: string;
  description: string;
  price: string;
  /** Unidade de medida: `un` (padrão) | `kg` | `g` | `l` | `ml`. */
  unit_type: ProductUnit;
  image_url: string;
  is_active: boolean;
  /** true = estoque limitado; false = estoque ilimitado. */
  track_stock: boolean;
  /** Quantidade em estoque (apenas quando `track_stock` é true). */
  stock_quantity: string;
  /** true = o produto pode ser vendido meio a meio (2 sabores). */
  allow_half_half: boolean;
  /** Código interno/SKU (opcional, migração 20261230000001). */
  sku: string;
  /** Código de barras EAN/GTIN (opcional, migração 20261230000001). */
  barcode: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  category_id: "",
  description: "",
  price: "",
  unit_type: "un",
  image_url: "",
  is_active: true,
  track_stock: false,
  stock_quantity: "0",
  allow_half_half: false,
  sku: "",
  barcode: "",
};

/**
 * Constrói o estado do formulário a partir do produto em edição.
 * Retorna um formulário limpo quando `editing` é nulo (modo criação).
 *
 * O preço é exibido no formato brasileiro (`26,90`) para casar com a máscara
 * de digitação aplicada no input.
 */
function toFormState(editing: MenuProduct | null): FormState {
  if (!editing) return EMPTY_FORM;
  return {
    name: editing.name,
    category_id: editing.category_id ?? "",
    description: editing.description,
    price: formatCurrencyValue(editing.price),
    // Produto sem a coluna (base antiga) é `un`.
    unit_type: normalizeProductUnit(editing.unit_type),
    // `image_url` pode chegar nula/vazia quando o produto não tem foto.
    image_url: editing.image_url ?? "",
    is_active: editing.is_active,
    track_stock: editing.track_stock === true,
    stock_quantity: String(editing.stock_quantity ?? 0),
    allow_half_half: editing.allow_half_half === true,
    sku: editing.sku ?? "",
    barcode: editing.barcode ?? "",
  };
}

const inputClass =
  "w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder-gray-500 outline-none transition focus:border-amber-500";

/** Bucket do Supabase Storage onde as imagens de produto são enviadas. */
const PRODUCTS_BUCKET = "products";

/** Tipos MIME de imagem aceitos no upload (PNG, JPG/JPEG e WebP). */
const ACCEPTED_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

/** Extensões correspondentes, usadas para montar o nome do arquivo. */
const EXTENSION_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** Tamanho máximo permitido por imagem (5 MB). */
const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

/** Valor para o atributo `accept` do input de arquivo. */
const ACCEPT_ATTR = ACCEPTED_IMAGE_TYPES.join(",");

/**
 * Gera um caminho único e estável para o arquivo dentro do bucket.
 * Escopado por estabelecimento (`<establishmentId>/...`) — requisito das
 * policies de RLS do storage, que validam o 1º folder como `establishment_id`.
 */
function buildStoragePath(establishmentId: string, type: string): string {
  const ext = EXTENSION_BY_TYPE[type] ?? "png";
  const unique =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${establishmentId}/${unique}.${ext}`;
}

/**
 * Modal "Novo Produto" / "Editar Produto".
 *
 * Campos: Nome, Categoria, SKU e Código de barras (opcionais, migração
 * 20261230000001), Descrição, Preço (R$), Imagem (upload para o bucket
 * `products` do Supabase Storage ou URL manual), Status (Disponível/Pausado) e
 * Controle de estoque (`track_stock` + `stock_quantity`).
 * Envia POST (criar) ou PUT (editar) para /api/products.
 */
export function ProductFormModal({
  establishmentId,
  isSuperAdmin,
  categories,
  editing,
  showHalfAndHalf = true,
  onClose,
  onSubmitDone,
}: ProductFormModalProps) {
  // Inicializa já com os dados do produto em edição. O modal é montado fresco
  // a cada abertura (em PainelProdutos é renderizado condicionalmente), e o
  // `editing` chega preenchido no 1º render — por isso o inicializador lazy é
  // obrigatório para não abrir em branco.
  const [form, setForm] = useState<FormState>(() => toFormState(editing));
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isUploading, setIsUploading] = useState(false);

  // Cliente Supabase (browser) para o upload no Storage. Memoizado para não
  // recriar a cada render — mesmo padrão de AuthContext/useEstablishment.
  const supabase = useMemo(() => createClient(), []);

  // Ressincroniza caso `editing` mude com o modal já montado (ex.: super admin
  // troca de produto sem desmontar). Ajuste durante o render, sem efeito.
  const [prevEditing, setPrevEditing] = useState(editing);
  if (editing !== prevEditing) {
    setPrevEditing(editing);
    setForm(toFormState(editing));
  }

  // Enquanto salva ou envia imagem o modal não pode ser fechado (evita perder
  // dados de um submit em andamento). Usado pelo X, pelo backdrop e pelo ESC.
  const isBusy = isSubmitting || isUploading;

  // Marca se o gesto de clique começou no backdrop (ver `handleBackdropClick`).
  const pressStartedOnBackdrop = useRef(false);

  /** Fecha o modal apenas quando não há operação em andamento. */
  const requestClose = () => {
    if (isBusy) return;
    onClose();
  };

  /**
   * Fecha ao clicar no fundo escurecido (backdrop).
   *
   * Só fecha quando o gesto começou *e* terminou no backdrop e o alvo é o
   * próprio overlay (`target === currentTarget`) — assim um clique/arrasto que
   * começa dentro do card (ex.: selecionar o texto de um campo) nunca fecha o
   * modal. O card também chama `stopPropagation`, cobrindo o caminho normal.
   */
  const handleBackdropClick = (e: MouseEvent<HTMLDivElement>) => {
    const startedOnBackdrop = pressStartedOnBackdrop.current;
    pressStartedOnBackdrop.current = false;
    if (!startedOnBackdrop || e.target !== e.currentTarget) return;
    requestClose();
  };

  // Fecha com ESC e trava o scroll do body enquanto aberto.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isBusy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose, isBusy]);

  const set = (patch: Partial<FormState>) =>
    setForm((prev) => ({ ...prev, ...patch }));

  /**
   * Faz o upload do arquivo selecionado para o bucket `products` do Supabase
   * Storage e grava a URL pública gerada em `form.image_url`.
   *
   * Valida tipo (PNG/JPG/JPEG/WebP) e tamanho (<= 5 MB) antes de enviar.
   * Em caso de erro, exibe a mensagem no campo de erro do formulário.
   */
  const handleImageUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Permite reselecionar o mesmo arquivo depois (o value é read-only).
    e.target.value = "";
    if (!file) return;

    if (!ACCEPTED_IMAGE_TYPES.includes(file.type as (typeof ACCEPTED_IMAGE_TYPES)[number])) {
      setError("Formato não suportado. Envie uma imagem PNG, JPG/JPEG ou WebP.");
      return;
    }
    if (file.size > MAX_IMAGE_SIZE) {
      setError("A imagem deve ter no máximo 5 MB.");
      return;
    }

    setError(null);
    setIsUploading(true);
    try {
      const path = buildStoragePath(establishmentId, file.type);
      const { error: uploadError } = await supabase.storage
        .from(PRODUCTS_BUCKET)
        .upload(path, file, { cacheControl: "3600", upsert: false });
      if (uploadError) throw uploadError;

      const { data } = supabase.storage.from(PRODUCTS_BUCKET).getPublicUrl(path);
      set({ image_url: data.publicUrl });
    } catch (err) {
      setError(
        err instanceof Error
          ? `Falha ao enviar a imagem: ${err.message}`
          : "Falha ao enviar a imagem."
      );
    } finally {
      setIsUploading(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isSubmitting || isUploading) return;
    setError(null);

    const name = form.name.trim();
    if (!name) {
      setError("Informe o nome do produto.");
      return;
    }
    // Sanitiza o valor formatado ("26,90") para o padrão do banco (26.9).
    const price = parseCurrencyInput(form.price);
    if (!Number.isFinite(price) || price < 0) {
      setError("Informe um preço válido (ex: 26,90).");
      return;
    }

    // Unidade de medida: `un` (padrão) mantém quantidade inteira; peso/volume
    // (`kg`, `g`, `l`, `ml`) aceita decimais até 3 casas.
    const unitType = form.unit_type;

    // Estoque: quando o controle está desativado, o produto é ilimitado e a
    // quantidade é normalizada para 0. Em `kg`/`l` o estoque aceita decimais
    // (0,5 kg); nas demais unidades precisa ser inteiro.
    const trackStock = form.track_stock;
    let stockQuantity = 0;
    if (trackStock) {
      const rawStock = form.stock_quantity.trim().replace(",", ".");
      const parsedStock = Number(rawStock);
      const decimalsOk = stockAllowsDecimals(unitType);
      if (
        rawStock === "" ||
        !Number.isFinite(parsedStock) ||
        parsedStock < 0 ||
        (!decimalsOk && !Number.isInteger(parsedStock))
      ) {
        setError(
          decimalsOk
            ? "Informe uma quantidade em estoque válida (número maior ou igual a zero)."
            : "Informe uma quantidade em estoque válida (inteiro maior ou igual a zero)."
        );
        return;
      }
      stockQuantity = decimalsOk
        ? Math.round(parsedStock * 1000) / 1000
        : parsedStock;
    }

    const payload = {
      name,
      category_id: form.category_id || null,
      description: form.description.trim(),
      price,
      unit_type: unitType,
      image_url: form.image_url.trim(),
      is_active: form.is_active,
      track_stock: trackStock,
      stock_quantity: stockQuantity,
      // Ramo sem meio a meio (ex.: `retail`) não grava a flag: o bloco fica
      // oculto e o produto é salvo como item comum.
      allow_half_half: showHalfAndHalf ? form.allow_half_half : false,
      // Códigos opcionais (migração 20261230000001): vazio vira `null` — na
      // edição isso limpa o campo; a API normaliza (trim) e valida o tamanho.
      sku: form.sku.trim() || null,
      barcode: form.barcode.trim() || null,
    };

    setIsSubmitting(true);
    try {
      const res = await fetch("/api/products", {
        method: editing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          editing
            ? { id: editing.id, ...payload }
            : {
                ...(isSuperAdmin ? { establishment_id: establishmentId } : {}),
                ...payload,
              }
        ),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error ?? "Falha ao salvar o produto.");
      }
      onSubmitDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      onMouseDown={(e) => {
        pressStartedOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={handleBackdropClick}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm"
    >
      {/* Cliques dentro do card não devem borbulhar para o backdrop. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="product-form-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white shadow-xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <h2 id="product-form-title" className="text-lg font-bold text-slate-900">
              {editing ? "Editar produto" : "Novo produto"}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {editing
                ? "Ajuste os dados e a disponibilidade do item."
                : "Adicione um item ao cardápio do estabelecimento."}
            </p>
          </div>
          <button
            type="button"
            onClick={requestClose}
            disabled={isBusy}
            aria-label="Fechar"
            title="Fechar"
            className="-mr-1 -mt-1 shrink-0 rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <svg
              aria-hidden="true"
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4"
        >
          <div>
            <label htmlFor="p-name" className="mb-1.5 block text-sm font-semibold text-slate-800">
              Nome
            </label>
            <input
              id="p-name"
              value={form.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder="Ex: X-Salada Artesanal"
              className={inputClass}
              autoFocus
            />
          </div>

          <div>
            <label htmlFor="p-category" className="mb-1.5 block text-sm font-semibold text-slate-800">
              Categoria
            </label>
            <select
              id="p-category"
              value={form.category_id}
              onChange={(e) => set({ category_id: e.target.value })}
              className={inputClass}
            >
              <option value="">Sem categoria</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </select>
          </div>

          {/* Códigos opcionais (migração 20261230000001): usados na busca do
              PDV/balcão — o leitor de código de barras bipa direto no campo. */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="p-sku" className="mb-1.5 block text-sm font-semibold text-slate-800">
                SKU <span className="font-normal text-slate-500">(opcional)</span>
              </label>
              <input
                id="p-sku"
                value={form.sku}
                onChange={(e) => set({ sku: e.target.value })}
                maxLength={SKU_MAX_LENGTH}
                autoComplete="off"
                placeholder="Ex: CX-001"
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="p-barcode" className="mb-1.5 block text-sm font-semibold text-slate-800">
                Código de barras{" "}
                <span className="font-normal text-slate-500">(EAN, opcional)</span>
              </label>
              <input
                id="p-barcode"
                value={form.barcode}
                onChange={(e) => set({ barcode: e.target.value })}
                maxLength={BARCODE_MAX_LENGTH}
                inputMode="numeric"
                autoComplete="off"
                placeholder="Ex: 7891000100103"
                className={inputClass}
              />
            </div>
          </div>
          <p className="-mt-2 text-xs text-slate-500">
            Usados para achar o item rapidamente no PDV (inclusive bipando o
            leitor de código de barras).
          </p>

          <div>
            <label htmlFor="p-desc" className="mb-1.5 block text-sm font-semibold text-slate-800">
              Descrição <span className="font-normal text-slate-500">(opcional)</span>
            </label>
            <textarea
              id="p-desc"
              value={form.description}
              onChange={(e) => set({ description: e.target.value })}
              rows={3}
              maxLength={300}
              placeholder="Ex: Pão brioche, blend 160g, queijo, alface e tomate."
              className={`${inputClass} resize-none`}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="p-price" className="mb-1.5 block text-sm font-semibold text-slate-800">
                {form.unit_type === "un"
                  ? "Preço (R$)"
                  : `Preço por ${PRODUCT_UNIT_LABELS[form.unit_type]} (R$)`}
              </label>
              <input
                id="p-price"
                type="text"
                value={form.price}
                onChange={(e) => set({ price: formatCurrencyInput(e.target.value) })}
                inputMode="decimal"
                autoComplete="off"
                placeholder="26,90"
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="p-unit" className="mb-1.5 block text-sm font-semibold text-slate-800">
                Unidade de medida
              </label>
              <select
                id="p-unit"
                value={form.unit_type}
                onChange={(e) =>
                  set({ unit_type: normalizeProductUnit(e.target.value) })
                }
                className={inputClass}
              >
                {/* `value` é a sigla salva no banco; o texto exibido é o nome
                    por extenso com a sigla entre parênteses. */}
                {PRODUCT_UNITS.map((unit) => (
                  <option key={unit} value={unit}>
                    {PRODUCT_UNIT_FULL_LABELS[unit]}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-slate-500">
                {UNIT_HINTS[form.unit_type]}
              </p>
            </div>
          </div>

          <div>
            <label htmlFor="p-status" className="mb-1.5 block text-sm font-semibold text-slate-800">
              Status
            </label>
            <select
              id="p-status"
              value={form.is_active ? "disponivel" : "pausado"}
              onChange={(e) => set({ is_active: e.target.value === "disponivel" })}
              className={inputClass}
            >
              <option value="disponivel">Disponível</option>
              <option value="pausado">Pausado (esgotado)</option>
            </select>
          </div>

          {/* Controle de estoque: desativado = ilimitado; ativado = quantidade. */}
          <div className="rounded-xl border border-slate-200 bg-white p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p
                  id="p-track-stock-label"
                  className="text-sm font-semibold text-slate-800"
                >
                  Controlar estoque?
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  Desativado = estoque ilimitado. Ativado = o item fica
                  &quot;Esgotado&quot; na vitrine ao chegar a zero.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={form.track_stock}
                aria-labelledby="p-track-stock-label"
                onClick={() => set({ track_stock: !form.track_stock })}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition focus:outline-none focus:ring-2 focus:ring-amber-400/50 ${
                  form.track_stock ? "bg-yellow-400" : "bg-slate-200"
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                    form.track_stock ? "translate-x-5" : "translate-x-0.5"
                  }`}
                />
              </button>
            </div>

            {form.track_stock && (
              <div className="mt-3">
                <label
                  htmlFor="p-stock"
                  className="mb-1.5 block text-sm font-semibold text-slate-800"
                >
                  Quantidade em estoque
                  {form.unit_type !== "un" && (
                    <span className="font-normal text-slate-500">
                      {" "}
                      ({PRODUCT_UNIT_LABELS[form.unit_type]})
                    </span>
                  )}
                </label>
                <input
                  id="p-stock"
                  type="number"
                  min={0}
                  step={quantityStep(form.unit_type)}
                  inputMode={
                    stockAllowsDecimals(form.unit_type) ? "decimal" : "numeric"
                  }
                  value={form.stock_quantity}
                  onChange={(e) => set({ stock_quantity: e.target.value })}
                  placeholder="0"
                  className={inputClass}
                />
              </div>
            )}
          </div>

          {/* Meio a meio: libera a escolha de 2 sabores da mesma categoria.
              Só aparece nos ramos com `showHalfAndHalf` (Alimentação) — ver
              `getBusinessProfile(establishment)` em `lib/businessProfile.ts`. */}
          {showHalfAndHalf && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p
                    id="p-allow-half-half-label"
                    className="text-sm font-semibold text-slate-800"
                  >
                    Aceita meio a meio
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    O cliente pode pedir 1 sabor (inteira) ou 2 sabores (meio a
                    meio). No meio a meio, o preço cobrado é o do sabor mais caro.
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Ative nos sabores de pizza que podem ser combinados. O outro
                    sabor precisa estar ativo na mesma categoria e também com esta
                    opção ativada.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={form.allow_half_half}
                  aria-labelledby="p-allow-half-half-label"
                  onClick={() =>
                    set({ allow_half_half: !form.allow_half_half })
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition focus:outline-none focus:ring-2 focus:ring-amber-400/50 ${
                    form.allow_half_half ? "bg-yellow-400" : "bg-slate-200"
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                      form.allow_half_half ? "translate-x-5" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </div>
            </div>
          )}

          <div>
            <label htmlFor="p-image-file" className="mb-1.5 block text-sm font-semibold text-slate-800">
              Imagem do produto
            </label>

            {/* Upload direto para o Supabase Storage (bucket `products`). */}
            <div className="flex items-center gap-3">
              <label
                htmlFor="p-image-file"
                className="inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-semibold text-slate-800 transition hover:border-amber-300 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <svg
                  aria-hidden="true"
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 7.5L12 3m0 0L7.5 7.5M12 3v13.5"
                  />
                </svg>
                {isUploading ? "Enviando imagem..." : "Escolher arquivo"}
              </label>
              <input
                id="p-image-file"
                type="file"
                accept={ACCEPT_ATTR}
                onChange={handleImageUpload}
                disabled={isUploading || isSubmitting}
                className="hidden"
              />

              {isUploading ? (
                <span className="inline-flex items-center gap-2 text-xs text-slate-600">
                  <svg
                    aria-hidden="true"
                    className="h-4 w-4 animate-spin text-amber-600"
                    fill="none"
                    viewBox="0 0 24 24"
                  >
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth={4}
                    />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"
                    />
                  </svg>
                  Enviando imagem...
                </span>
              ) : (
                <span className="text-xs text-slate-500">
                  PNG, JPG/JPEG ou WebP (até 5 MB)
                </span>
              )}
            </div>

            {/* Alternativa: colar uma URL manualmente. */}
            <div className="mt-3">
              <label htmlFor="p-image" className="mb-1.5 block text-xs font-medium text-slate-600">
                ...ou cole a URL da imagem
              </label>
              <input
                id="p-image"
                value={form.image_url}
                onChange={(e) => set({ image_url: e.target.value })}
                placeholder="/x-salada.webp ou https://..."
                className={inputClass}
              />
            </div>

            {form.image_url && (
              <div className="mt-2 flex items-center gap-3">
                <div className="relative h-12 w-12 overflow-hidden rounded-lg bg-slate-100">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={form.image_url}
                    alt="Pré-visualização"
                    className="h-full w-full object-cover"
                  />
                </div>
                <p className="text-xs text-slate-500">Pré-visualização da imagem.</p>
              </div>
            )}
          </div>

          {error && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-600">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-3 border-t border-slate-200 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting || isUploading}
              className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting || isUploading}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-70"
            >
              {isSubmitting
                ? "Salvando..."
                : editing
                  ? "Salvar alterações"
                  : "Criar produto"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

