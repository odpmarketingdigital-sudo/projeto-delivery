/**
 * Preparação de imagens e PDFs de cardápio **no navegador**.
 *
 * O modal "Cadastro de cardápio com IA" aceita fotos (JPG/PNG/WEBP) e PDFs. Para
 * não estourar o limite de payload da hospedagem serverless (na Vercel, ~4,5 MB)
 * e reduzir o custo de tokens de visão, cada arquivo é redimensionado/compactado
 * aqui no cliente antes de ser enviado como data URL no JSON da rota
 * `POST /api/ai/import-menu`.
 *
 * - Imagens: redimensionadas para no máximo 1400 px de largura e salvas em JPEG.
 * - PDFs: as páginas são renderizadas em canvas pelo `pdfjs-dist` (build
 *   carregado sob demanda) e convertidas para JPEG. Limitamos a 6 páginas — o
 *   mesmo teto de imagens aceito pela rota.
 * - O worker do PDF.js é servido de `/pdf.worker.min.mjs` (copiado para `public/`
 *   pelo script `scripts/sync-pdfjs-worker.mjs` no `postinstall`/`prebuild`).
 *
 * Este módulo usa APIs exclusivas do navegador (`document`, canvas, Worker) e só
 * deve ser importado por Client Components.
 */

import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

/** Máximo de imagens/páginas enviadas em uma análise. */
export const MAX_MENU_IMAGES = 6;

/** Máximo de páginas convertidas de um único PDF. */
export const MAX_MENU_PDF_PAGES = 6;

/** Tamanho máximo aceito para uma foto antes da compressão (15 MB). */
export const MAX_MENU_IMAGE_FILE_BYTES = 15 * 1024 * 1024;

/** Tamanho máximo aceito para um PDF antes da conversão (20 MB). */
export const MAX_MENU_PDF_FILE_BYTES = 20 * 1024 * 1024;

/** Orçamento de caracteres de uma data URL (≈ 450 KB de JPEG). */
export const MAX_MENU_IMAGE_DATA_URL_CHARS = 600_000;

/** Orçamento total das imagens enviadas no corpo JSON (≈ 3 MB de caracteres). */
export const MAX_MENU_IMAGES_TOTAL_CHARS = 3_000_000;

/** Abaixo deste tamanho uma página não teria legibilidade suficiente. */
export const MIN_MENU_IMAGE_DATA_URL_CHARS = 120_000;

/** Largura máxima em pixels aplicada a fotos e páginas de PDF. */
const TARGET_MAX_WIDTH = 1400;

/** Escala máxima usada ao rasterizar uma página de PDF (evita canvas gigante). */
const PDF_RENDER_MAX_SCALE = 2;

/** Qualidades tentadas em ordem decrescente até caber no orçamento. */
const JPEG_QUALITIES = [0.82, 0.72, 0.62, 0.52] as const;

/** Larguras tentadas quando nem a menor qualidade cabe no orçamento. */
const WIDTH_STEPS = [1200, 1000, 820] as const;

/** Worker module servido de `public/` (gerado pelo script de sincronização). */
const PDF_WORKER_URL = "/pdf.worker.min.mjs";

/** Diretório dos decodificadores wasm (JBIG2/JPEG2000) copiados para `public/`. */
const PDF_WASM_URL = "/pdfjs/wasm/";

/** MIME types de imagem aceitos (mesmos formatos suportados pela DeepSeek). */
const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** Extensões aceitas quando o navegador não informa o MIME type. */
const IMAGE_EXTENSIONS = /\.(?:jpe?g|png|webp)$/i;

/** Erro amigável de preparação de arquivo (exibido no modal). */
export class MenuFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MenuFileError";
  }
}

/** Origem do anexo: foto enviada ou página de PDF rasterizada. */
export type MenuImageSource = "image" | "pdf";

/** Imagem pronta para envio na rota de importação. */
export interface MenuImageAttachment {
  id: string;
  name: string;
  /** Data URL `data:image/jpeg;base64,...` já compactada. */
  dataUrl: string;
  source: MenuImageSource;
  /** Tamanho aproximado do binário (bytes), exibido no modal. */
  bytes: number;
}

/** Progresso da conversão de PDF (para feedback no modal). */
export interface PdfConversionProgress {
  page: number;
  totalPages: number;
}

/** Opções de `convertPdfToMenuImages`. */
export interface PdfConversionOptions {
  /** Máximo de páginas a converter (limitado a `MAX_MENU_PDF_PAGES`). */
  maxPages?: number;
  /** Orçamento de caracteres por página. */
  maxCharsPerImage?: number;
  /** Orçamento total das páginas convertidas. */
  maxTotalChars?: number;
  /** Chamado antes de renderizar cada página. */
  onProgress?: (progress: PdfConversionProgress) => void;
}

/** Resultado da conversão de um PDF. */
export interface PdfConversionResult {
  attachments: MenuImageAttachment[];
  /** Total de páginas do PDF (pode ser maior que `convertedPages`). */
  pageCount: number;
  convertedPages: number;
}

/**
 * Identificador estável para as chaves do React. Não é usado como segredo, por
 * isso `Math.random` é suficiente e evita depender de `crypto.randomUUID`
 * (indisponível em contextos não seguros, ex.: HTTP em rede local).
 */
function createAttachmentId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Estima o tamanho em bytes de uma data URL base64 (sem decodificar). */
export function approximateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** Soma dos caracteres das data URLs (usada para respeitar o teto do payload). */
export function totalAttachmentChars(
  images: readonly MenuImageAttachment[],
): number {
  return images.reduce((total, image) => total + image.dataUrl.length, 0);
}

/** Indica se o arquivo é uma foto aceita pelo modal. */
export function isSupportedMenuImage(file: File): boolean {
  return (
    IMAGE_MIME_TYPES.has(file.type.toLowerCase()) ||
    IMAGE_EXTENSIONS.test(file.name)
  );
}

/** Indica se o arquivo é um PDF aceito pelo modal. */
export function isPdfMenuFile(file: File): boolean {
  return (
    file.type === "application/pdf" ||
    file.name.toLowerCase().endsWith(".pdf")
  );
}

/** Formata bytes em MB para as mensagens de erro. */
function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** Normaliza o orçamento de caracteres para a faixa suportada. */
function normalizeBudget(value: number | undefined): number {
  const requested =
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : MAX_MENU_IMAGE_DATA_URL_CHARS;
  return Math.round(
    Math.min(
      MAX_MENU_IMAGE_DATA_URL_CHARS,
      Math.max(MIN_MENU_IMAGE_DATA_URL_CHARS, requested),
    ),
  );
}

/**
 * Desenha a origem em um canvas branco, reduzindo para `maxWidth`. O fundo
 * branco garante que PNGs/WEBPs transparentes não fiquem pretos no JPEG.
 */
function drawScaledCanvas(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxWidth: number,
): HTMLCanvasElement {
  const scale = Math.min(1, maxWidth / Math.max(1, width));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));

  const context = canvas.getContext("2d");
  if (!context) {
    throw new MenuFileError(
      "O navegador não conseguiu processar a imagem. Tente novamente.",
    );
  }
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, canvas.width, canvas.height);

  return canvas;
}

/** Converte o canvas em JPEG respeitando o orçamento, reduzindo se preciso. */
function encodeWithinBudget(
  canvas: HTMLCanvasElement,
  budget: number,
  label: string,
): string {
  let current = canvas;

  for (let step = 0; step <= WIDTH_STEPS.length; step += 1) {
    for (const quality of JPEG_QUALITIES) {
      const dataUrl = current.toDataURL("image/jpeg", quality);
      if (dataUrl.length <= budget) return dataUrl;
    }

    const nextWidth = WIDTH_STEPS[step];
    if (!nextWidth || nextWidth >= current.width) continue;
    current = drawScaledCanvas(
      current,
      current.width,
      current.height,
      nextWidth,
    );
  }

  throw new MenuFileError(
    `${label} ficou grande demais para a análise. Divida o cardápio em mais partes e tente novamente.`,
  );
}

/** Opções de `prepareMenuImage`. */
export interface PrepareImageOptions {
  /** Orçamento de caracteres da data URL (padrão: 600.000). */
  maxChars?: number;
}

/**
 * Valida, redimensiona e compacta uma foto para envio à IA. O arquivo original
 * não sai do navegador — só a data URL JPEG resultante.
 */
export async function prepareMenuImage(
  file: File,
  options: PrepareImageOptions = {},
): Promise<MenuImageAttachment> {
  if (typeof document === "undefined") {
    throw new MenuFileError(
      "A preparação de imagens só funciona no navegador.",
    );
  }
  if (!isSupportedMenuImage(file)) {
    throw new MenuFileError(
      `"${file.name}" não é uma imagem suportada. Envie arquivos JPG, PNG ou WEBP.`,
    );
  }
  if (file.size > MAX_MENU_IMAGE_FILE_BYTES) {
    throw new MenuFileError(
      `"${file.name}" passa de ${formatMegabytes(MAX_MENU_IMAGE_FILE_BYTES)}. Envie uma foto menor.`,
    );
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new MenuFileError(
      `Não foi possível abrir "${file.name}". Confira se a imagem não está corrompida.`,
    );
  }

  try {
    const canvas = drawScaledCanvas(
      bitmap,
      bitmap.width,
      bitmap.height,
      TARGET_MAX_WIDTH,
    );
    const dataUrl = encodeWithinBudget(
      canvas,
      normalizeBudget(options.maxChars),
      `A imagem "${file.name}"`,
    );

    return {
      id: createAttachmentId("image"),
      name: file.name || "imagem.jpg",
      dataUrl,
      source: "image",
      bytes: approximateDataUrlBytes(dataUrl),
    };
  } finally {
    bitmap.close();
  }
}

/** Tipo do módulo carregado dinamicamente (somente no navegador). */
type PdfJsModule = typeof import("pdfjs-dist");

let pdfJsPromise: Promise<PdfJsModule> | null = null;

/**
 * Importa o `pdfjs-dist` sob demanda (fora do bundle inicial) e aponta o worker
 * para a cópia estática em `public/`. Uma falha limpa o cache para permitir
 * nova tentativa do usuário.
 */
function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = import("pdfjs-dist").then((module) => {
      module.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
      return module;
    });
    pdfJsPromise.catch(() => {
      pdfJsPromise = null;
    });
  }
  return pdfJsPromise;
}

/** Devolve o controle ao navegador entre páginas (mantém o modal responsivo). */
function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

/** Renderiza uma página do PDF em um canvas branco (fundo opaco para o JPEG). */
async function renderPdfPage(page: PDFPageProxy): Promise<HTMLCanvasElement> {
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(
    PDF_RENDER_MAX_SCALE,
    TARGET_MAX_WIDTH / Math.max(1, baseViewport.width),
  );
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));

  const context = canvas.getContext("2d");
  if (!context) {
    throw new MenuFileError(
      "O navegador não conseguiu renderizar o PDF. Tente enviar fotos das páginas.",
    );
  }
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvas, viewport, background: "#ffffff" }).promise;
  return canvas;
}

/** Traduz falhas do PDF.js em mensagens amigáveis em pt-BR. */
function toPdfError(error: unknown, convertedPages = 0): MenuFileError {
  if (error instanceof MenuFileError) return error;

  const name =
    error && typeof error === "object"
      ? (error as { name?: unknown }).name
      : undefined;

  if (name === "PasswordException") {
    return new MenuFileError(
      "O PDF está protegido por senha. Remova a proteção ou envie fotos das páginas.",
    );
  }
  if (name === "InvalidPDFException") {
    return new MenuFileError(
      "O arquivo não parece ser um PDF válido ou está corrompido.",
    );
  }
  if (convertedPages > 0) {
    return new MenuFileError(
      `O PDF foi convertido apenas até a página ${convertedPages}. Tente novamente com um arquivo menor.`,
    );
  }
  return new MenuFileError(
    "Não foi possível ler o PDF. Tente outro arquivo ou envie fotos das páginas.",
  );
}

/**
 * Converte as primeiras páginas de um PDF em JPEGs prontos para a IA.
 *
 * O PDF nunca é enviado ao servidor: o `pdfjs-dist` renderiza cada página em um
 * canvas local. Respeita `MAX_MENU_PDF_PAGES` e os orçamentos de tamanho para
 * manter o corpo JSON abaixo do limite da hospedagem.
 */
export async function convertPdfToMenuImages(
  file: File,
  options: PdfConversionOptions = {},
): Promise<PdfConversionResult> {
  if (typeof window === "undefined") {
    throw new MenuFileError("A conversão de PDF só funciona no navegador.");
  }
  if (!isPdfMenuFile(file)) {
    throw new MenuFileError(`"${file.name}" não é um arquivo PDF.`);
  }
  if (file.size > MAX_MENU_PDF_FILE_BYTES) {
    throw new MenuFileError(
      `O PDF "${file.name}" passa de ${formatMegabytes(MAX_MENU_PDF_FILE_BYTES)}. Envie um arquivo menor ou divida em partes.`,
    );
  }

  const maxPages = Math.max(
    1,
    Math.min(options.maxPages ?? MAX_MENU_PDF_PAGES, MAX_MENU_PDF_PAGES),
  );
  const perPageBudget = normalizeBudget(options.maxCharsPerImage);
  const maxTotalChars = Math.round(
    Math.min(
      Math.max(
        options.maxTotalChars ?? MAX_MENU_IMAGES_TOTAL_CHARS,
        MIN_MENU_IMAGE_DATA_URL_CHARS,
      ),
      MAX_MENU_IMAGES_TOTAL_CHARS,
    ),
  );

  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    isOffscreenCanvasSupported: true,
    // Sem o wasm, PDFs com imagens JBIG2/JPEG2000 digitalizadas saem em branco.
    wasmUrl: PDF_WASM_URL,
  });

  let pdf: PDFDocumentProxy;
  try {
    pdf = await loadingTask.promise;
  } catch (error) {
    throw toPdfError(error);
  }

  const attachments: MenuImageAttachment[] = [];
  const pageCount = pdf.numPages;
  const pagesToConvert = Math.min(pageCount, maxPages);
  let remaining = maxTotalChars;

  try {
    for (let pageNumber = 1; pageNumber <= pagesToConvert; pageNumber += 1) {
      if (remaining < MIN_MENU_IMAGE_DATA_URL_CHARS) break;

      options.onProgress?.({ page: pageNumber, totalPages: pagesToConvert });

      const page = await pdf.getPage(pageNumber);
      try {
        const canvas = await renderPdfPage(page);
        const dataUrl = encodeWithinBudget(
          canvas,
          Math.min(perPageBudget, remaining),
          `A página ${pageNumber} do PDF`,
        );
        // Libera a memória do canvas antes de renderizar a próxima página.
        canvas.width = 0;
        canvas.height = 0;

        attachments.push({
          id: createAttachmentId("pdf"),
          name: `${file.name} — pág. ${pageNumber}`,
          dataUrl,
          source: "pdf",
          bytes: approximateDataUrlBytes(dataUrl),
        });
        remaining -= dataUrl.length;
      } finally {
        page.cleanup();
      }

      await yieldToBrowser();
    }
  } catch (error) {
    throw toPdfError(error, attachments.length);
  } finally {
    await pdf.destroy().catch(() => undefined);
  }

  if (attachments.length === 0) {
    throw new MenuFileError(
      `Não foi possível converter nenhuma página de "${file.name}". Verifique se o PDF tem conteúdo legível.`,
    );
  }

  return {
    attachments,
    pageCount,
    convertedPages: attachments.length,
  };
}
