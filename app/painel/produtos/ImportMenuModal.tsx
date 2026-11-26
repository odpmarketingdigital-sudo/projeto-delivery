"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, DragEvent, MouseEvent } from "react";
import {
  formatCurrencyInput,
  formatCurrencyValue,
  parseCurrencyInput,
} from "@/lib/currency";
import {
  convertPdfToMenuImages,
  isPdfMenuFile,
  isSupportedMenuImage,
  MAX_MENU_IMAGES,
  MAX_MENU_IMAGES_TOTAL_CHARS,
  MAX_MENU_IMAGE_DATA_URL_CHARS,
  MAX_MENU_IMAGE_FILE_BYTES,
  MAX_MENU_PDF_FILE_BYTES,
  MIN_MENU_IMAGE_DATA_URL_CHARS,
  prepareMenuImage,
  totalAttachmentChars,
  type MenuImageAttachment,
} from "@/lib/menu/menuImages";
import type { ImportedMenu } from "@/lib/types";

interface ImportMenuModalProps {
  establishmentId: string;
  /** Indica se o requisitante é super_admin (define se envia establishment_id). */
  isSuperAdmin: boolean;
  onClose: () => void;
  /** Chamado após salvar com sucesso: recarrega o cardápio e fecha o modal. */
  onImported: () => void;
}

/** Opcional/adicional em revisão (preço como string mascarada). */
interface ReviewAddon {
  key: string;
  name: string;
  price: string;
}

/** Grupo de opcionais em revisão (regras de seleção como string). */
interface ReviewAddonGroup {
  key: string;
  name: string;
  description: string;
  isRequired: boolean;
  minSelectors: string;
  maxSelectors: string;
  addons: ReviewAddon[];
}

/** Produto em revisão (preço como string mascarada, ex.: "29,90"). */
interface ReviewProduct {
  key: string;
  name: string;
  description: string;
  price: string;
  allowHalfHalf: boolean;
  addonGroups: ReviewAddonGroup[];
}

/** Categoria em revisão, com os produtos editáveis. */
interface ReviewCategory {
  key: string;
  name: string;
  products: ReviewProduct[];
}

/** Resultado do save em lote (contadores/avisos retornados pela API). */
interface ImportResult {
  categories: number;
  products: number;
  addonGroups: number;
  addons: number;
  warnings: string[];
}

type Step = "text" | "review";

/** Payload de opcional aceito pela rota de gravação em lote. */
interface SaveAddonPayload {
  name: string;
  price: number;
}

/** Payload de grupo de opcionais aceito pela rota de gravação em lote. */
interface SaveAddonGroupPayload {
  name: string;
  description: string;
  is_required: boolean;
  min_selectors: number;
  max_selectors: number;
  addons: SaveAddonPayload[];
}

/** Payload de produto aceito pela rota de gravação em lote. */
interface SaveProductPayload {
  name: string;
  description: string;
  price: number;
  allow_half_half: boolean;
  addon_groups: SaveAddonGroupPayload[];
}

/** Payload de categoria aceito pela rota de gravação em lote. */
interface SaveCategoryPayload {
  name: string;
  products: SaveProductPayload[];
}

/** Payload completo de `POST /api/ai/import-menu/save`. */
interface SaveMenuPayload {
  /** Obrigatório no save apenas para super_admin. */
  establishment_id?: string;
  categories: SaveCategoryPayload[];
}


/** Limites espelhados da rota `/api/ai/import-menu` e do textarea. */
const MIN_TEXT_LENGTH = 40;
const MAX_TEXT_LENGTH = 30_000;
const MAX_TEXT_FILE_BYTES = 1024 * 1024;

const compactInputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder-gray-500 outline-none transition focus:border-amber-500";

/** Formata bytes em KB/MB para os limites e as miniaturas. */
function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024))
      .toFixed(1)
      .replace(".", ",")} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Converte um contador devolvido pela API em número seguro (0 se inválido). */
function countValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Converte um preço numérico em string mascarada (0 quando inválido). */
function toPriceInput(value: unknown): string {
  const parsed = Number(value);
  return formatCurrencyValue(Number.isFinite(parsed) && parsed >= 0 ? parsed : 0);
}

/**
 * Normaliza as regras de seleção do grupo. Retorna `null` quando o mínimo é
 * negativo, o máximo é menor que 1 ou o mínimo ultrapassa o máximo.
 */
function parseSelectors(
  group: ReviewAddonGroup,
): { min: number; max: number } | null {
  const minRaw = Number.parseInt(group.minSelectors, 10);
  const maxRaw = Number.parseInt(group.maxSelectors, 10);
  if (!Number.isFinite(minRaw) || !Number.isFinite(maxRaw)) return null;
  if (minRaw < 0 || maxRaw < 1) return null;

  const min = group.isRequired ? Math.max(1, minRaw) : minRaw;
  if (min > maxRaw) return null;
  return { min, max: maxRaw };
}

/** Um grupo só é enviado quando possui ao menos um opcional com nome. */
function hasNamedAddons(group: ReviewAddonGroup): boolean {
  return group.addons.some((addon) => addon.name.trim().length > 0);
}

/**
 * Converte o cardápio devolvido pela IA em estado editável do modal.
 * Cria chaves estáveis para inputs controlados (não usamos o índice).
 */
function toReviewCategories(
  menu: ImportedMenu | undefined,
  makeKey: (prefix: string) => string,
): ReviewCategory[] {
  if (!menu || !Array.isArray(menu.categories)) return [];

  return menu.categories.map((category) => ({
    key: makeKey("category"),
    name: category.name ?? "",
    products: (category.products ?? []).map((product) => ({
      key: makeKey("product"),
      name: product.name ?? "",
      description: product.description ?? "",
      price: toPriceInput(product.price),
      allowHalfHalf: Boolean(product.allow_half_half),
      addonGroups: (product.addon_groups ?? []).map((group) => ({
        key: makeKey("group"),
        name: group.name ?? "",
        description: group.description ?? "",
        isRequired: Boolean(group.is_required),
        minSelectors: String(Number(group.min_selectors) || 0),
        maxSelectors: String(Number(group.max_selectors) || 1),
        addons: (group.addons ?? []).map((addon) => ({
          key: makeKey("addon"),
          name: addon.name ?? "",
          price: toPriceInput(addon.price),
        })),
      })),
    })),
  }));
}

/** Ícone de lixeira usado nas linhas removíveis da prévia. */
function TrashIcon({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3" />
    </svg>
  );
}

/** Ícone de "mais" para os botões de adicionar linha. */
function PlusIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** Ícone de fechar do cabeçalho. */
function CloseIcon({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
    >
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

/**
 * Modal "Cadastro de cardápio com IA".
 *
 * Fluxo em duas etapas: (1) o lojista envia FOTOS, PDF e/ou o TEXTO do cardápio
 * (ou carrega um `.txt`); fotos e páginas de PDF são compactadas no navegador e
 * a análise roda no DeepSeek via `POST /api/ai/import-menu`; (2) revisão
 * editável de categorias, produtos, preços, meio a meio e grupos de opcionais,
 * gravando tudo em lote em `POST /api/ai/import-menu/save`.
 */
export function ImportMenuModal({
  establishmentId,
  isSuperAdmin,
  onClose,
  onImported,
}: ImportMenuModalProps) {
  const [step, setStep] = useState<Step>("text");
  const [menuText, setMenuText] = useState("");
  const [textFileName, setTextFileName] = useState<string | null>(null);
  const [images, setImages] = useState<MenuImageAttachment[]>([]);
  const [categories, setCategories] = useState<ReviewCategory[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [prepLabel, setPrepLabel] = useState<string | null>(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saved, setSaved] = useState<ImportResult | null>(null);

  /** Contador de chaves estáveis das linhas em revisão. */
  const keyCounter = useRef(0);
  const isBusy = isAnalyzing || isSaving || isPreparing;

  const makeKey = (prefix: string) => {
    keyCounter.current += 1;
    return `${prefix}-${keyCounter.current}`;
  };

  const totalProducts = useMemo(
    () =>
      categories.reduce(
        (total, category) => total + category.products.length,
        0,
      ),
    [categories],
  );

  const totalGroups = useMemo(
    () =>
      categories.reduce(
        (total, category) =>
          total +
          category.products.reduce(
            (productTotal, product) =>
              productTotal + product.addonGroups.length,
            0,
          ),
        0,
      ),
    [categories],
  );

  const totalAddons = useMemo(
    () =>
      categories.reduce(
        (total, category) =>
          total +
          category.products.reduce(
            (productTotal, product) =>
              productTotal +
              product.addonGroups.reduce(
                (groupTotal, group) =>
                  groupTotal +
                  group.addons.filter((addon) => addon.name.trim()).length,
                0,
              ),
            0,
          ),
        0,
      ),
    [categories],
  );

  const trimmedLength = menuText.trim().length;
  const isTextValid =
    trimmedLength >= MIN_TEXT_LENGTH && trimmedLength <= MAX_TEXT_LENGTH;
  const hasImages = images.length > 0;
  /** Com fotos/PDF o texto é opcional; sem eles o mínimo continua valendo. */
  const canAnalyze = hasImages || isTextValid;
  const totalImageBytes = useMemo(
    () => images.reduce((total, image) => total + image.bytes, 0),
    [images],
  );

  // Trava o scroll do body e fecha no ESC / clique no backdrop (padrão dos
  // demais modais do painel). Durante o processamento o fechamento é bloqueado.
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isBusy) {
        if (saved) onImported();
        else onClose();
      }
    };
    document.addEventListener("keydown", onKey);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, onImported, isBusy, saved]);

  const requestClose = () => {
    if (isBusy) return;
    if (saved) {
      onImported();
      return;
    }
    onClose();
  };

  const stopPropagation = (event: MouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
  };

  const updateCategoryName = (key: string, name: string) => {
    setCategories((prev) =>
      prev.map((category) =>
        category.key === key ? { ...category, name } : category,
      ),
    );
  };

  /** Atualiza um produto preservando as demais categorias/produtos. */
  const updateProduct = (
    categoryKey: string,
    productKey: string,
    updater: (product: ReviewProduct) => ReviewProduct,
  ) => {
    setCategories((prev) =>
      prev.map((category) => {
        if (category.key !== categoryKey) return category;
        return {
          ...category,
          products: category.products.map((product) =>
            product.key === productKey ? updater(product) : product,
          ),
        };
      }),
    );
  };

  const removeProduct = (categoryKey: string, productKey: string) => {
    setCategories((prev) =>
      prev.map((category) =>
        category.key === categoryKey
          ? {
              ...category,
              products: category.products.filter(
                (product) => product.key !== productKey,
              ),
            }
          : category,
      ),
    );
  };

  const removeCategory = (key: string) => {
    setCategories((prev) => prev.filter((category) => category.key !== key));
  };

  /** Adiciona um grupo vazio (já com um opcional em branco) ao produto. */
  const addAddonGroup = (categoryKey: string, productKey: string) => {
    updateProduct(categoryKey, productKey, (product) => ({
      ...product,
      addonGroups: [
        ...product.addonGroups,
        {
          key: makeKey("group"),
          name: "",
          description: "",
          isRequired: false,
          minSelectors: "0",
          maxSelectors: "1",
          addons: [{ key: makeKey("addon"), name: "", price: "0,00" }],
        },
      ],
    }));
  };

  const removeAddonGroup = (
    categoryKey: string,
    productKey: string,
    groupKey: string,
  ) => {
    updateProduct(categoryKey, productKey, (product) => ({
      ...product,
      addonGroups: product.addonGroups.filter(
        (group) => group.key !== groupKey,
      ),
    }));
  };

  const addAddon = (
    categoryKey: string,
    productKey: string,
    groupKey: string,
  ) => {
    updateProduct(categoryKey, productKey, (product) => ({
      ...product,
      addonGroups: product.addonGroups.map((group) =>
        group.key === groupKey
          ? {
              ...group,
              addons: [
                ...group.addons,
                { key: makeKey("addon"), name: "", price: "0,00" },
              ],
            }
          : group,
      ),
    }));
  };

  const removeAddon = (
    categoryKey: string,
    productKey: string,
    groupKey: string,
    addonKey: string,
  ) => {
    updateProduct(categoryKey, productKey, (product) => ({
      ...product,
      addonGroups: product.addonGroups.map((group) =>
        group.key === groupKey
          ? {
              ...group,
              addons: group.addons.filter((addon) => addon.key !== addonKey),
            }
          : group,
      ),
    }));
  };

  const updateAddonGroup = (
    categoryKey: string,
    productKey: string,
    groupKey: string,
    patch: Partial<Omit<ReviewAddonGroup, "key" | "addons">>,
  ) => {
    updateProduct(categoryKey, productKey, (product) => ({
      ...product,
      addonGroups: product.addonGroups.map((group) =>
        group.key === groupKey ? { ...group, ...patch } : group,
      ),
    }));
  };

  const updateAddon = (
    categoryKey: string,
    productKey: string,
    groupKey: string,
    addonKey: string,
    patch: Partial<Omit<ReviewAddon, "key">>,
  ) => {
    updateProduct(categoryKey, productKey, (product) => ({
      ...product,
      addonGroups: product.addonGroups.map((group) =>
        group.key === groupKey
          ? {
              ...group,
              addons: group.addons.map((addon) =>
                addon.key === addonKey ? { ...addon, ...patch } : addon,
              ),
            }
          : group,
      ),
    }));
  };

  /** Lê um `.txt` local e joga o conteúdo no textarea (sem upload ao servidor). */
  const handleTextFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Permite selecionar o mesmo arquivo novamente após um erro.
    event.target.value = "";
    if (!file) return;

    setError(null);
    if (file.size > MAX_TEXT_FILE_BYTES) {
      setError("O arquivo é muito grande. Envie um .txt de até 1 MB.");
      return;
    }
    const isTextFile =
      file.name.toLowerCase().endsWith(".txt") || file.type === "text/plain";
    if (!isTextFile) {
      setError("Envie um arquivo .txt com o texto do cardápio.");
      return;
    }

    try {
      const content = (await file.text()).replace(/\r\n/g, "\n");
      if (content.trim().length < MIN_TEXT_LENGTH) {
        setError(
          `O arquivo tem pouco conteúdo. Cole pelo menos ${MIN_TEXT_LENGTH} caracteres.`,
        );
        return;
      }
      if (content.length > MAX_TEXT_LENGTH) {
        setError(
          `O arquivo passa de ${MAX_TEXT_LENGTH.toLocaleString("pt-BR")} caracteres. Divida o cardápio em partes.`,
        );
        return;
      }
      setMenuText(content);
      setTextFileName(file.name);
    } catch {
      setError("Não foi possível ler o arquivo. Tente colar o texto.");
    }
  };

  /** Remove uma foto/página da lista (o arquivo original nunca foi enviado). */
  const removeImage = (id: string) => {
    setImages((prev) => prev.filter((image) => image.id !== id));
  };

  /**
   * Prepara fotos e PDFs no navegador (reduz/compacta imagens e rasteriza as
   * páginas do PDF em JPEG) respeitando o limite de quantidade e o orçamento
   * total do corpo JSON. O arquivo original não sai do dispositivo.
   */
  const handleMenuFiles = async (files: File[]) => {
    if (isBusy || files.length === 0) return;

    setError(null);
    setNotice(null);
    setIsPreparing(true);
    setPrepLabel("Preparando arquivos...");

    const additions: MenuImageAttachment[] = [];
    const problems: string[] = [];
    const notices: string[] = [];

    try {
      for (const file of files) {
        const slots = MAX_MENU_IMAGES - (images.length + additions.length);
        if (slots <= 0) {
          problems.push(
            `Envie no máximo ${MAX_MENU_IMAGES} imagens/páginas por análise.`,
          );
          break;
        }

        const available =
          MAX_MENU_IMAGES_TOTAL_CHARS -
          totalAttachmentChars(images) -
          totalAttachmentChars(additions);
        if (available < MIN_MENU_IMAGE_DATA_URL_CHARS) {
          problems.push(
            "As imagens já ocupam quase todo o limite de tamanho. Remova alguma antes de adicionar outra.",
          );
          break;
        }

        try {
          if (isPdfMenuFile(file)) {
            setPrepLabel(`Convertendo ${file.name}...`);
            const result = await convertPdfToMenuImages(file, {
              maxPages: slots,
              maxTotalChars: available,
              onProgress: ({ page, totalPages }) => {
                setPrepLabel(
                  `Convertendo ${file.name}: página ${page} de ${totalPages}...`,
                );
              },
            });
            additions.push(...result.attachments);
            if (result.pageCount > result.convertedPages) {
              notices.push(
                `O PDF "${file.name}" tem ${result.pageCount} páginas; as ${result.convertedPages} primeiras foram usadas. Envie o restante em outro arquivo, se precisar.`,
              );
            }
          } else if (isSupportedMenuImage(file)) {
            setPrepLabel(`Preparando ${file.name}...`);
            additions.push(
              await prepareMenuImage(file, {
                maxChars: Math.min(available, MAX_MENU_IMAGE_DATA_URL_CHARS),
              }),
            );
          } else {
            problems.push(
              `"${file.name}" não é suportado. Envie JPG, PNG, WEBP ou PDF.`,
            );
          }
        } catch (fileError) {
          problems.push(
            fileError instanceof Error
              ? fileError.message
              : `Não foi possível preparar "${file.name}".`,
          );
        }
      }
    } finally {
      // Descarta o excedente caso algum arquivo tenha passado do orçamento.
      const baseChars = totalAttachmentChars(images);
      let trimmed = 0;
      while (
        additions.length > 0 &&
        baseChars + totalAttachmentChars(additions) >
          MAX_MENU_IMAGES_TOTAL_CHARS
      ) {
        additions.pop();
        trimmed += 1;
      }
      if (trimmed > 0) {
        problems.push(
          "Algumas imagens/páginas foram descartadas porque o conjunto passou do limite de tamanho.",
        );
      }

      if (additions.length > 0) {
        setImages((prev) =>
          [...prev, ...additions].slice(0, MAX_MENU_IMAGES),
        );
      }
      setIsPreparing(false);
      setPrepLabel(null);
      if (problems.length > 0) setError(problems.join(" "));
      if (notices.length > 0) setNotice(notices.join(" "));
    }
  };

  const handleMenuFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    // Permite escolher o mesmo arquivo novamente após remover/errar.
    event.target.value = "";
    void handleMenuFiles(files);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!isBusy) setIsDragging(true);
  };

  const handleFileDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (isBusy) return;
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) void handleMenuFiles(files);
  };

  /** Etapa 1: envia texto e/ou imagens ao DeepSeek e monta a prévia editável. */
  const handleAnalyze = async () => {
    if (isBusy) return;
    const text = menuText.trim();
    if (!hasImages && text.length < MIN_TEXT_LENGTH) {
      setError(
        `Cole o cardápio com pelo menos ${MIN_TEXT_LENGTH} caracteres ou envie fotos/PDF.`,
      );
      return;
    }
    if (text.length > MAX_TEXT_LENGTH) {
      setError(
        `O texto passa de ${MAX_TEXT_LENGTH.toLocaleString("pt-BR")} caracteres. Divida o cardápio em partes.`,
      );
      return;
    }

    setError(null);
    setNotice(null);
    setIsAnalyzing(true);
    try {
      const response = await fetch("/api/ai/import-menu", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(text ? { text } : {}),
          ...(hasImages
            ? { images: images.map((image) => image.dataUrl) }
            : {}),
          ...(isSuperAdmin ? { establishment_id: establishmentId } : {}),
        }),
      });

      const data = (await response.json().catch(() => null)) as
        | { menu?: ImportedMenu; error?: string }
        | null;

      if (!response.ok || !data?.menu) {
        throw new Error(
          data?.error ??
            "Não foi possível analisar o cardápio. Tente novamente.",
        );
      }
      if (!Array.isArray(data.menu.categories) || data.menu.categories.length === 0) {
        throw new Error(
          "Nenhum item foi identificado. Confira o texto ou as fotos/PDF e tente novamente.",
        );
      }

      setCategories(toReviewCategories(data.menu, makeKey));
      setTextFileName(null);
      setStep("review");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível analisar o cardápio. Tente novamente.",
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  /** Volta para a etapa de texto mantendo o que já foi digitado. */
  const handleBackToText = () => {
    if (isBusy) return;
    setError(null);
    setStep("text");
  };

  /**
   * Valida a prévia e monta o payload final. Linhas vazias são ignoradas:
   * produtos sem nome interrompem o salvamento (para não perder item), enquanto
   * grupos sem opcionais nomeados e opcionais em branco são descartados.
   */
  const buildSavePayload = (): {
    payload: SaveMenuPayload | null;
    error: string | null;
  } => {
    const saveCategories: SaveCategoryPayload[] = [];

    for (const category of categories) {
      if (category.products.length === 0) continue;

      const categoryName = category.name.trim();
      if (!categoryName) {
        return {
          payload: null,
          error: "Informe o nome de todas as categorias antes de salvar.",
        };
      }

      const products: SaveProductPayload[] = [];
      for (const product of category.products) {
        const productName = product.name.trim();
        if (!productName) {
          return {
            payload: null,
            error: `Informe o nome de todos os produtos da categoria "${categoryName}".`,
          };
        }

        const price = parseCurrencyInput(product.price);
        if (!Number.isFinite(price) || price < 0) {
          return {
            payload: null,
            error: `Preço inválido para "${productName}". Use, por exemplo, 29,90.`,
          };
        }

        const addonGroups: SaveAddonGroupPayload[] = [];
        for (const group of product.addonGroups) {
          // Grupos que o usuário adicionou mas deixou sem opcionais são ignorados.
          if (!hasNamedAddons(group)) continue;

          const groupName = group.name.trim();
          if (!groupName) {
            return {
              payload: null,
              error: `Informe o nome do grupo de opcionais do produto "${productName}".`,
            };
          }

          const selectors = parseSelectors(group);
          if (!selectors) {
            return {
              payload: null,
              error: `No grupo "${groupName}" de "${productName}", o mínimo deve ser menor ou igual ao máximo (máximo de 1 ou mais).`,
            };
          }

          const addons: SaveAddonPayload[] = [];
          for (const addon of group.addons) {
            const addonName = addon.name.trim();
            if (!addonName) continue;

            const addonPrice = parseCurrencyInput(addon.price);
            if (!Number.isFinite(addonPrice) || addonPrice < 0) {
              return {
                payload: null,
                error: `Preço inválido no opcional "${addonName}" do produto "${productName}".`,
              };
            }
            addons.push({ name: addonName, price: addonPrice });
          }

          if (addons.length === 0) continue;
          addonGroups.push({
            name: groupName,
            description: group.description.trim(),
            is_required: group.isRequired,
            min_selectors: selectors.min,
            max_selectors: selectors.max,
            addons,
          });
        }

        products.push({
          name: productName,
          description: product.description.trim(),
          price,
          allow_half_half: product.allowHalfHalf,
          addon_groups: addonGroups,
        });
      }

      if (products.length > 0) {
        saveCategories.push({ name: categoryName, products });
      }
    }

    if (saveCategories.length === 0) {
      return {
        payload: null,
        error: "Adicione ao menos um produto antes de salvar o cardápio.",
      };
    }

    return {
      payload: {
        ...(isSuperAdmin ? { establishment_id: establishmentId } : {}),
        categories: saveCategories,
      },
      error: null,
    };
  };

  /** Etapa 2: grava categorias, produtos, complementos e opcionais em lote. */
  const handleSave = async () => {
    if (isBusy) return;

    const { payload, error: validationError } = buildSavePayload();
    if (!payload) {
      setError(validationError ?? "Revise os dados antes de salvar.");
      return;
    }

    setError(null);
    setIsSaving(true);
    try {
      const response = await fetch("/api/ai/import-menu/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = (await response.json().catch(() => null)) as
        | {
            created?: {
              categories?: unknown;
              products?: unknown;
              addon_groups?: unknown;
              addons?: unknown;
            };
            warnings?: unknown;
            error?: string;
          }
        | null;

      if (!response.ok) {
        throw new Error(
          data?.error ?? "Não foi possível salvar o cardápio. Tente novamente.",
        );
      }

      const warnings = Array.isArray(data?.warnings)
        ? data.warnings.filter((item): item is string => typeof item === "string")
        : [];

      setSaved({
        categories: countValue(data?.created?.categories),
        products: countValue(data?.created?.products),
        addonGroups: countValue(data?.created?.addon_groups),
        addons: countValue(data?.created?.addons),
        warnings,
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível salvar o cardápio. Tente novamente.",
      );
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 backdrop-blur-sm sm:p-4"
      onClick={requestClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-menu-title"
        onClick={stopPropagation}
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
      >
        {/* Cabeçalho */}
        <header className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4 sm:px-6">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600 ring-1 ring-amber-200">
              <svg
                aria-hidden="true"
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1M7.7 16.3l-2.1 2.1" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </span>
            <div>
              <h2
                id="import-menu-title"
                className="text-lg font-bold tracking-tight text-slate-900"
              >
                Cadastro de cardápio com IA
              </h2>
              <p className="mt-0.5 text-sm text-slate-600">
                Envie fotos, PDF ou o texto do cardápio, revise os itens e salve
                tudo de uma vez.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={requestClose}
            disabled={isBusy}
            aria-label="Fechar"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CloseIcon />
          </button>
        </header>

        {/* Conteúdo rolável */}
        <div className="flex-1 overflow-y-auto px-5 py-4 sm:px-6 sm:py-5">
          {error && (
            <div
              role="alert"
              className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-600"
            >
              {error}
            </div>
          )}

          {saved ? (
            <div className="flex flex-col items-center gap-4 py-4 text-center">
              <span className="flex h-14 w-14 items-center justify-center rounded-full bg-emerald-50 text-emerald-600 ring-1 ring-emerald-200">
                <svg
                  aria-hidden="true"
                  className="h-7 w-7"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m5 13 4 4L19 7" />
                </svg>
              </span>
              <div>
                <h3 className="text-xl font-bold text-slate-900">
                  Cardápio importado!
                </h3>
                <p className="mt-1 text-sm text-slate-600">
                  {saved.products}{" "}
                  {saved.products === 1 ? "produto criado" : "produtos criados"}{" "}
                  no cardápio.
                </p>
              </div>

              <dl className="grid w-full grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  ["Categorias novas", saved.categories],
                  ["Produtos", saved.products],
                  ["Grupos", saved.addonGroups],
                  ["Opcionais", saved.addons],
                ].map(([label, value]) => (
                  <div
                    key={label}
                    className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-left"
                  >
                    <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      {label}
                    </dt>
                    <dd className="text-lg font-bold text-slate-900">{value}</dd>
                  </div>
                ))}
              </dl>

              {saved.warnings.length > 0 && (
                <div className="w-full rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-left">
                  <p className="text-sm font-semibold text-amber-900">
                    Alguns itens precisam de atenção
                  </p>
                  <ul className="mt-1.5 list-inside list-disc space-y-1 text-xs text-amber-800">
                    {saved.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs text-amber-800">
                    Categorias e produtos foram salvos; ajuste os opcionais na tela
                    de adicionais do produto, se necessário.
                  </p>
                </div>
              )}

              <p className="text-xs text-slate-500">
                O cardápio será recarregado ao concluir. Confira preços e
                disponibilidade antes de divulgar.
              </p>
            </div>
          ) : step === "text" ? (
            <div className="flex flex-col gap-4">
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
                <p className="text-sm font-semibold text-amber-900">
                  Como funciona
                </p>
                <p className="mt-1 text-sm text-amber-800">
                  Envie fotos, páginas de PDF ou cole o texto com categorias,
                  itens, preços e opcionais. A IA organiza tudo (incluindo meio a
                  meio e grupos de opcionais) e você revisa antes de salvar. A
                  análise pode levar até 1 minuto.
                </p>
                <p className="mt-1 text-xs text-amber-700">
                  Fotos e PDF são processados no seu navegador; o arquivo
                  original não é enviado ao servidor.
                </p>
              </div>

              {/* Dropzone de fotos/PDF */}
              <div
                onDragOver={handleDragOver}
                onDragLeave={(event) => {
                  // Ignora a saída para elementos internos (evita piscar a borda).
                  if (
                    !event.currentTarget.contains(event.relatedTarget as Node | null)
                  ) {
                    setIsDragging(false);
                  }
                }}
                onDrop={handleFileDrop}
                className={`flex flex-col items-center gap-2 rounded-xl border-2 border-dashed px-4 py-5 text-center transition ${
                  isDragging
                    ? "border-amber-500 bg-amber-50"
                    : "border-slate-300 bg-slate-50"
                }`}
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white text-amber-600 ring-1 ring-slate-200">
                  <svg
                    aria-hidden="true"
                    className="h-5 w-5"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M4 5h16v14H4z" />
                    <path d="m4 16 4.6-4.6a2 2 0 0 1 2.8 0L20 20" />
                    <path d="m14 14 1.6-1.6a2 2 0 0 1 2.8 0L20 14" />
                  </svg>
                </span>
                <p className="text-sm font-semibold text-slate-800">
                  Arraste fotos ou PDF do cardápio
                </p>
                <p className="text-xs text-slate-500">
                  JPG, PNG, WEBP ou PDF · até {MAX_MENU_IMAGES}{" "}
                  imagens/páginas · {formatAttachmentSize(MAX_MENU_IMAGE_FILE_BYTES)}{" "}
                  por foto e {formatAttachmentSize(MAX_MENU_PDF_FILE_BYTES)} por
                  PDF
                </p>
                <label
                  className={`mt-1 inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 ${
                    isBusy ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                  }`}
                >
                  <input
                    type="file"
                    accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf"
                    multiple
                    disabled={isBusy}
                    onChange={handleMenuFileInput}
                    className="sr-only"
                  />
                  <svg
                    aria-hidden="true"
                    className="h-4 w-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 16V4m0 0L8 8m4-4 4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                  </svg>
                  Escolher fotos ou PDF
                </label>
              </div>

              {isPreparing && prepLabel && (
                <p
                  role="status"
                  className="flex items-center gap-2 text-xs font-semibold text-amber-700"
                >
                  <svg
                    aria-hidden="true"
                    className="h-3.5 w-3.5 animate-spin"
                    fill="none"
                    viewBox="0 0 24 24"
                  >
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="4"
                    />
                    <path
                      className="opacity-90"
                      fill="currentColor"
                      d="M4 12a8 8 0 0 1 8-8V0C5.4 0 0 5.4 0 12h4Z"
                    />
                  </svg>
                  {prepLabel}
                </p>
              )}

              {notice && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-medium text-amber-800">
                  {notice}
                </div>
              )}

              {images.length > 0 && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-700">
                      {images.length} de {MAX_MENU_IMAGES} imagens/páginas ·{" "}
                      {formatAttachmentSize(totalImageBytes)}
                    </p>
                    <button
                      type="button"
                      onClick={() => setImages([])}
                      disabled={isBusy}
                      className="text-xs font-semibold text-slate-500 underline-offset-2 transition hover:text-red-600 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Limpar imagens
                    </button>
                  </div>
                  <ul className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                    {images.map((image) => (
                      <li
                        key={image.id}
                        className="relative overflow-hidden rounded-lg border border-slate-200 bg-white"
                      >
                        {/* Data URL local: não passa pelo otimizador do Next. */}
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={image.dataUrl}
                          alt={image.name}
                          className="h-20 w-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => removeImage(image.id)}
                          disabled={isBusy}
                          aria-label={`Remover ${image.name}`}
                          title="Remover imagem"
                          className="absolute right-1 top-1 rounded-full bg-slate-950/70 p-1 text-white transition hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <CloseIcon className="h-3 w-3" />
                        </button>
                        <span
                          className="block truncate px-1.5 py-1 text-[10px] font-medium text-slate-500"
                          title={image.name}
                        >
                          {image.source === "pdf" ? "PDF" : "Foto"} ·{" "}
                          {formatAttachmentSize(image.bytes)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div>
                <div className="mb-1.5 flex items-end justify-between gap-3">
                  <label
                    htmlFor="menu-text"
                    className="text-sm font-semibold text-slate-800"
                  >
                    Texto do cardápio (opcional)
                  </label>
                  <span
                    className={`text-xs ${
                      trimmedLength > MAX_TEXT_LENGTH
                        ? "font-semibold text-red-600"
                        : "text-slate-500"
                    }`}
                  >
                    {trimmedLength.toLocaleString("pt-BR")} /{" "}
                    {MAX_TEXT_LENGTH.toLocaleString("pt-BR")}
                  </span>
                </div>
                <textarea
                  id="menu-text"
                  value={menuText}
                  onChange={(event) => setMenuText(event.target.value)}
                  rows={12}
                  maxLength={MAX_TEXT_LENGTH}
                  disabled={isBusy}
                  placeholder={
                    "Pizzas\nCalabresa — R$ 49,90\nMussarela — R$ 45,90\n\nBebidas\nRefrigerante lata — R$ 6,00"
                  }
                  className="w-full resize-y rounded-xl border border-slate-300 bg-white px-3.5 py-3 font-mono text-[13px] leading-relaxed text-slate-900 placeholder-gray-400 outline-none transition focus:border-amber-500 disabled:bg-slate-50 disabled:opacity-70"
                />
                <p className="mt-1.5 text-xs text-slate-500">
                  Use o texto junto das fotos/PDF para complementar informações.
                  Sem imagens, cole pelo menos {MIN_TEXT_LENGTH} caracteres.
                  Prefira manter uma linha por item e separe as categorias em
                  blocos. Você também pode carregar um arquivo{" "}
                  <code className="font-semibold">.txt</code>.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <label
                  className={`inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 ${
                    isBusy ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                  }`}
                >
                  <input
                    type="file"
                    accept=".txt,text/plain"
                    disabled={isBusy}
                    onChange={(event) => {
                      void handleTextFileChange(event);
                    }}
                    className="sr-only"
                  />
                  <svg
                    aria-hidden="true"
                    className="h-4 w-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 16V4m0 0L8 8m4-4 4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                  </svg>
                  Carregar arquivo .txt
                </label>

                {textFileName && (
                  <span className="max-w-full truncate rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">
                    {textFileName}
                  </span>
                )}

                {menuText.length > 0 && !isBusy && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuText("");
                      setTextFileName(null);
                      setError(null);
                    }}
                    className="text-xs font-semibold text-slate-500 underline-offset-2 transition hover:text-slate-800 hover:underline"
                  >
                    Limpar texto
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {/* Resumo da prévia */}
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
                <span className="font-semibold text-slate-800">
                  Prévia da importação
                </span>
                <span className="rounded-full bg-white px-2 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200">
                  {categories.length}{" "}
                  {categories.length === 1 ? "categoria" : "categorias"}
                </span>
                <span className="rounded-full bg-white px-2 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200">
                  {totalProducts} {totalProducts === 1 ? "produto" : "produtos"}
                </span>
                <span className="rounded-full bg-white px-2 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200">
                  {totalGroups} {totalGroups === 1 ? "grupo" : "grupos"}
                </span>
                <span className="rounded-full bg-white px-2 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200">
                  {totalAddons} {totalAddons === 1 ? "opcional" : "opcionais"}
                </span>
                <span className="ml-auto text-slate-500">
                  Edite o que precisar antes de salvar.
                </span>
              </div>

              {categories.length === 0 && (
                <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center">
                  <p className="text-sm font-semibold text-slate-700">
                    Nenhuma categoria na prévia.
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Volte e tente analisar o texto ou as fotos/PDF novamente.
                  </p>
                </div>
              )}

              {categories.map((category) => (
                <section
                  key={category.key}
                  className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
                >
                  <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50/80 px-3 py-2.5 sm:px-4">
                    <input
                      value={category.name}
                      onChange={(event) =>
                        updateCategoryName(category.key, event.target.value)
                      }
                      placeholder="Nome da categoria"
                      aria-label="Nome da categoria"
                      className="min-w-0 flex-1 rounded-lg border border-transparent bg-transparent px-2 py-1 text-sm font-bold text-slate-900 outline-none transition hover:border-slate-300 focus:border-amber-500 focus:bg-white"
                    />
                    <span className="shrink-0 text-xs font-medium text-slate-500">
                      {category.products.length}{" "}
                      {category.products.length === 1 ? "produto" : "produtos"}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeCategory(category.key)}
                      aria-label={`Remover categoria ${category.name || "sem nome"}`}
                      title="Remover categoria"
                      className="shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                    >
                      <TrashIcon />
                    </button>
                  </div>

                  <div className="flex flex-col divide-y divide-slate-100">
                    {category.products.length === 0 ? (
                      <p className="px-4 py-5 text-center text-xs text-slate-500">
                        Nenhum produto nesta categoria. Ela será ignorada ao
                        salvar.
                      </p>
                    ) : (
                      category.products.map((product) => (
                        <article
                          key={product.key}
                          className="flex flex-col gap-2.5 p-3 sm:p-4"
                        >
                          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_120px_auto]">
                            <input
                              value={product.name}
                              onChange={(event) =>
                                updateProduct(
                                  category.key,
                                  product.key,
                                  (current) => ({
                                    ...current,
                                    name: event.target.value,
                                  }),
                                )
                              }
                              placeholder="Nome do produto"
                              aria-label="Nome do produto"
                              className={`${compactInputClass} font-semibold`}
                            />
                            <div className="relative">
                              <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-slate-500">
                                R$
                              </span>
                              <input
                                value={product.price}
                                onChange={(event) =>
                                  updateProduct(
                                    category.key,
                                    product.key,
                                    (current) => ({
                                      ...current,
                                      price: formatCurrencyInput(
                                        event.target.value,
                                      ),
                                    }),
                                  )
                                }
                                inputMode="decimal"
                                placeholder="0,00"
                                aria-label={`Preço de ${product.name || "produto"}`}
                                className={`${compactInputClass} pl-8 text-right`}
                              />
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                removeProduct(category.key, product.key)
                              }
                              aria-label={`Remover produto ${product.name || "sem nome"}`}
                              title="Remover produto"
                              className="justify-self-end rounded-lg p-1.5 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                            >
                              <TrashIcon />
                            </button>
                          </div>

                          <input
                            value={product.description}
                            onChange={(event) =>
                              updateProduct(
                                category.key,
                                product.key,
                                (current) => ({
                                  ...current,
                                  description: event.target.value,
                                }),
                              )
                            }
                            placeholder="Descrição (opcional)"
                            aria-label={`Descrição de ${product.name || "produto"}`}
                            className={compactInputClass}
                          />

                          <label className="flex w-fit items-center gap-2 text-xs font-medium text-slate-600">
                            <input
                              type="checkbox"
                              checked={product.allowHalfHalf}
                              onChange={(event) =>
                                updateProduct(
                                  category.key,
                                  product.key,
                                  (current) => ({
                                    ...current,
                                    allowHalfHalf: event.target.checked,
                                  }),
                                )
                              }
                              className="h-4 w-4 rounded border-slate-300 text-amber-500 focus:ring-amber-500"
                            />
                            Permite meio a meio
                          </label>

                          <div className="flex flex-col gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                                Opcionais / adicionais
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  addAddonGroup(category.key, product.key)
                                }
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-slate-100"
                              >
                                <PlusIcon />
                                Grupo de opcionais
                              </button>
                            </div>

                            {product.addonGroups.length === 0 ? (
                              <p className="text-xs text-slate-500">
                                Nenhum grupo. Use o botão acima para criar
                                tamanhos, sabores ou adicionais.
                              </p>
                            ) : (
                              product.addonGroups.map((group) => (
                                <div
                                  key={group.key}
                                  className="rounded-lg border border-slate-200 bg-white p-2.5 shadow-sm"
                                >
                                  <div className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                                    <input
                                      value={group.name}
                                      onChange={(event) =>
                                        updateAddonGroup(
                                          category.key,
                                          product.key,
                                          group.key,
                                          { name: event.target.value },
                                        )
                                      }
                                      placeholder="Nome do grupo (ex.: Tamanho)"
                                      aria-label="Nome do grupo de opcionais"
                                      className={`${compactInputClass} font-semibold`}
                                    />
                                    <input
                                      value={group.description}
                                      onChange={(event) =>
                                        updateAddonGroup(
                                          category.key,
                                          product.key,
                                          group.key,
                                          {
                                            description: event.target.value,
                                          },
                                        )
                                      }
                                      placeholder="Descrição (opcional)"
                                      aria-label="Descrição do grupo"
                                      className={compactInputClass}
                                    />
                                    <button
                                      type="button"
                                      onClick={() =>
                                        removeAddonGroup(
                                          category.key,
                                          product.key,
                                          group.key,
                                        )
                                      }
                                      aria-label="Remover grupo de opcionais"
                                      title="Remover grupo"
                                      className="justify-self-end rounded-lg p-1.5 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                                    >
                                      <TrashIcon />
                                    </button>
                                  </div>

                                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-slate-600">
                                    <label className="flex items-center gap-1.5">
                                      <input
                                        type="checkbox"
                                        checked={group.isRequired}
                                        onChange={(event) =>
                                          updateAddonGroup(
                                            category.key,
                                            product.key,
                                            group.key,
                                            {
                                              isRequired:
                                                event.target.checked,
                                            },
                                          )
                                        }
                                        className="h-3.5 w-3.5 rounded border-slate-300 text-amber-500 focus:ring-amber-500"
                                      />
                                      Obrigatório
                                    </label>
                                    <label className="flex items-center gap-1.5">
                                      Mín.
                                      <input
                                        type="number"
                                        min={0}
                                        max={99}
                                        value={group.minSelectors}
                                        onChange={(event) =>
                                          updateAddonGroup(
                                            category.key,
                                            product.key,
                                            group.key,
                                            {
                                              minSelectors:
                                                event.target.value,
                                            },
                                          )
                                        }
                                        aria-label="Mínimo de opcionais"
                                        className="w-14 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 outline-none focus:border-amber-500"
                                      />
                                    </label>
                                    <label className="flex items-center gap-1.5">
                                      Máx.
                                      <input
                                        type="number"
                                        min={1}
                                        max={99}
                                        value={group.maxSelectors}
                                        onChange={(event) =>
                                          updateAddonGroup(
                                            category.key,
                                            product.key,
                                            group.key,
                                            {
                                              maxSelectors:
                                                event.target.value,
                                            },
                                          )
                                        }
                                        aria-label="Máximo de opcionais"
                                        className="w-14 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 outline-none focus:border-amber-500"
                                      />
                                    </label>
                                    {group.isRequired && (
                                      <span className="text-[11px] font-medium text-amber-700">
                                        Mínimo considerado: 1
                                      </span>
                                    )}
                                  </div>

                                  <div className="mt-2 flex flex-col gap-1.5">
                                    {group.addons.map((addon) => (
                                      <div
                                        key={addon.key}
                                        className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_100px_auto]"
                                      >
                                        <input
                                          value={addon.name}
                                          onChange={(event) =>
                                            updateAddon(
                                              category.key,
                                              product.key,
                                              group.key,
                                              addon.key,
                                              { name: event.target.value },
                                            )
                                          }
                                          placeholder="Opcional (ex.: Catupiry)"
                                          aria-label="Nome do opcional"
                                          className={compactInputClass}
                                        />
                                        <div className="relative">
                                          <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[11px] text-slate-500">
                                            R$
                                          </span>
                                          <input
                                            value={addon.price}
                                            onChange={(event) =>
                                              updateAddon(
                                                category.key,
                                                product.key,
                                                group.key,
                                                addon.key,
                                                {
                                                  price: formatCurrencyInput(
                                                    event.target.value,
                                                  ),
                                                },
                                              )
                                            }
                                            inputMode="decimal"
                                            placeholder="0,00"
                                            aria-label={`Preço do opcional ${addon.name || "sem nome"}`}
                                            className={`${compactInputClass} pl-7 text-right`}
                                          />
                                        </div>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            removeAddon(
                                              category.key,
                                              product.key,
                                              group.key,
                                              addon.key,
                                            )
                                          }
                                          aria-label={`Remover opcional ${addon.name || "sem nome"}`}
                                          title="Remover opcional"
                                          className="justify-self-end rounded-lg p-1.5 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                                        >
                                          <TrashIcon className="h-3.5 w-3.5" />
                                        </button>
                                      </div>
                                    ))}
                                  </div>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      addAddon(
                                        category.key,
                                        product.key,
                                        group.key,
                                      )
                                    }
                                    className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 transition hover:text-amber-800"
                                  >
                                    <PlusIcon />
                                    Adicionar opcional
                                  </button>
                                </div>
                              ))
                            )}
                          </div>
                        </article>
                      ))
                    )}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>

        {/* Rodapé */}
        <footer className="flex flex-col-reverse gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          {saved ? (
            <>
              <p className="text-xs text-slate-500">
                Você pode editar categorias, produtos e adicionais depois.
              </p>
              <button
                type="button"
                onClick={onImported}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400"
              >
                Concluir
              </button>
            </>
          ) : step === "text" ? (
            <>
              <button
                type="button"
                onClick={requestClose}
                disabled={isBusy}
                className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => {
                  void handleAnalyze();
                }}
                disabled={!canAnalyze || isBusy}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isAnalyzing || isPreparing ? (
                  <>
                    <svg
                      aria-hidden="true"
                      className="h-4 w-4 animate-spin"
                      fill="none"
                      viewBox="0 0 24 24"
                    >
                      <circle
                        className="opacity-25"
                        cx="12"
                        cy="12"
                        r="10"
                        stroke="currentColor"
                        strokeWidth="4"
                      />
                      <path
                        className="opacity-90"
                        fill="currentColor"
                        d="M4 12a8 8 0 0 1 8-8V0C5.4 0 0 5.4 0 12h4Z"
                      />
                    </svg>
                    {isAnalyzing
                      ? "Analisando cardápio..."
                      : "Preparando arquivos..."}
                  </>
                ) : (
                  <>
                    <svg
                      aria-hidden="true"
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={1.8}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1M7.7 16.3l-2.1 2.1" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                    Analisar com IA
                  </>
                )}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={requestClose}
                disabled={isBusy}
                className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancelar
              </button>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <button
                  type="button"
                  onClick={handleBackToText}
                  disabled={isBusy}
                  className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Voltar e ajustar
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void handleSave();
                  }}
                  disabled={isBusy}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isSaving ? (
                    <>
                      <svg
                        aria-hidden="true"
                        className="h-4 w-4 animate-spin"
                        fill="none"
                        viewBox="0 0 24 24"
                      >
                        <circle
                          className="opacity-25"
                          cx="12"
                          cy="12"
                          r="10"
                          stroke="currentColor"
                          strokeWidth="4"
                        />
                        <path
                          className="opacity-90"
                          fill="currentColor"
                          d="M4 12a8 8 0 0 1 8-8V0C5.4 0 0 5.4 0 12h4Z"
                        />
                      </svg>
                      Salvando cardápio...
                    </>
                  ) : (
                    "Salvar no cardápio"
                  )}
                </button>
              </div>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
