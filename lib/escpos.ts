/**
 * Gerador de comandos ESC/POS para impressoras térmicas (58 mm / 80 mm).
 *
 * Módulo **puro** (sem Node/Supabase): devolve `Uint8Array` com os bytes que o
 * agente local envia cru para a impressora (TCP porta 9100 ou dispositivo USB).
 *
 * Comandos usados:
 *  - `ESC @`        → inicializa a impressora;
 *  - `ESC t 19`     → seleciona a página de código CP858 (inclui € e acentos);
 *  - `ESC a n`      → alinhamento esquerda/centro/direita;
 *  - `ESC E n`      → negrito liga/desliga;
 *  - `GS ! n`       → tamanho normal / duplo (largura + altura);
 *  - `GS V 66 0`    → alimenta e faz corte parcial do papel;
 *  - `ESC d n`      → avanço de linhas antes do corte.
 *
 * A codificação padrão é **CP858**, compatível com a maioria das térmicas
 * Epson/Genéricas. Caracteres fora da tabela caem para ASCII sem acento (ou
 * `?`), evitando bytes inválidos; o texto estruturado continua em UTF-8 no
 * JSON do job para inspeção.
 */

import {
  formatQuantityLabel,
  normalizeProductUnit,
  normalizeQuantity,
  unitPriceSuffix,
  type ProductUnit,
} from "@/lib/units";

export type EscPosPaperWidth = "58" | "80";

/** Colunas úteis por largura de bobina (fonte normal). */
export const ESC_POS_COLUMNS: Record<EscPosPaperWidth, number> = {
  "58": 32,
  "80": 48,
};

export type EscPosAlign = "left" | "center" | "right";
export type EscPosEncoding = "cp858" | "utf8";

export interface EscPosAddon {
  name: string;
  price?: number;
}

export interface EscPosItem {
  name: string;
  /** Quantidade: decimal (até 3 casas) para peso/volume e inteira em `un`. */
  quantity: number;
  /** Unidade de medida (`un` quando ausente — pedidos anteriores à migração). */
  unitType?: ProductUnit | string | null;
  unitPrice: number;
  lineTotal: number;
  /** Nome dos sabores no meio a meio (ex.: "Meio Calabresa / Meio Frango"). */
  halfHalfLabel?: string | null;
  addons?: EscPosAddon[];
  notes?: string | null;
  /** `false` imprime só quantidade/nome (ficha de cozinha sem valores). */
  showPrice?: boolean;
}

export interface EscPosPayment {
  label: string;
  amount: number;
}

export interface EscPosTotals {
  subtotal: number;
  deliveryFee?: number;
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001) — já
   * somada em `total`. Impressa como "Taxa de retorno" quando > 0.
   */
  returnFee?: number;
  discount?: number;
  total: number;
}

export interface EscPosReceiptData {
  establishmentName: string;
  /** Título centralizado (ex.: "CUPOM NÃO FISCAL", "FICHA DE COZINHA"). */
  title: string;
  /** Linha de apoio (ex.: "PDV BALCÃO · CUPOM NÃO FISCAL"). */
  subtitle?: string | null;
  /** Destaque em tamanho duplo (senha, número curto do pedido, mesa). */
  highlight?: string | null;
  /** Datas/status/canal/cliente exibidos no bloco inicial. */
  metaLines?: string[];
  customerLines?: string[];
  notes?: string | null;
  items: EscPosItem[];
  /** Opcional: ficha de cozinha pode omitir valores. */
  totals?: EscPosTotals | null;
  payments?: EscPosPayment[];
  changeFor?: number | null;
  received?: number | null;
  change?: number | null;
  /** Linhas extras (ex.: aviso do caixa, mensagem de teste). */
  extraLines?: string[];
  footerLines?: string[];
  /** Inclui avanço + corte parcial (`GS V 66 0`) ao final (padrão: true). */
  cut?: boolean;
}

/** Formatação monetária simples e determinística em pt-BR (`R$ 12,90`). */
export function formatEscPosCurrency(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `R$ ${safe.toFixed(2).replace(".", ",")}`;
}

/**
 * Tabela CP858 (CP850 + € em 0xD5) para os caracteres latinos/acentuados mais
 * usados em cupons brasileiros. O restante cai em ASCII via NFD.
 */
const CP858_HIGH: Record<string, number> = {
  "Ç": 0x80,
  "ü": 0x81,
  "é": 0x82,
  "â": 0x83,
  "ä": 0x84,
  "à": 0x85,
  "å": 0x86,
  "ç": 0x87,
  "ê": 0x88,
  "ë": 0x89,
  "è": 0x8a,
  "ï": 0x8b,
  "î": 0x8c,
  "ì": 0x8d,
  "Ä": 0x8e,
  "Å": 0x8f,
  "É": 0x90,
  "æ": 0x91,
  "Æ": 0x92,
  "ô": 0x93,
  "ö": 0x94,
  "ò": 0x95,
  "û": 0x96,
  "ù": 0x97,
  "ÿ": 0x98,
  "Ö": 0x99,
  "Ü": 0x9a,
  "ø": 0x9b,
  "£": 0x9c,
  "Ø": 0x9d,
  "×": 0x9e,
  "ƒ": 0x9f,
  "á": 0xa0,
  "í": 0xa1,
  "ó": 0xa2,
  "ú": 0xa3,
  "ñ": 0xa4,
  "Ñ": 0xa5,
  "ª": 0xa6,
  "º": 0xa7,
  "¿": 0xa8,
  "®": 0xa9,
  "¬": 0xaa,
  "½": 0xab,
  "¼": 0xac,
  "¡": 0xad,
  "«": 0xae,
  "»": 0xaf,
  "Á": 0xb5,
  "Â": 0xb6,
  "À": 0xb7,
  "©": 0xb8,
  "¢": 0xbd,
  "¥": 0xbe,
  "ã": 0xc6,
  "Ã": 0xc7,
  "ð": 0xd0,
  "Ð": 0xd1,
  "Ê": 0xd2,
  "Ë": 0xd3,
  "È": 0xd4,
  "€": 0xd5, // CP858: Euro (em CP850 este byte era "ı")
  "Í": 0xd6,
  "Î": 0xd7,
  "Ï": 0xd8,
  "Ì": 0xde,
  "Ó": 0xe0,
  "ß": 0xe1,
  "Ô": 0xe2,
  "Ò": 0xe3,
  "õ": 0xe4,
  "Õ": 0xe5,
  "µ": 0xe6,
  "þ": 0xe7,
  "Þ": 0xe8,
  "Ú": 0xe9,
  "Û": 0xea,
  "Ù": 0xeb,
  "ý": 0xec,
  "Ý": 0xed,
  "±": 0xf1,
  "÷": 0xf6,
  "°": 0xf8,
  "·": 0xfa,
  "²": 0xfd,
  "■": 0xfe,
};

/** Converte um caractere para bytes CP858 (fallback ASCII sem acento / `?`). */
function encodeCp858Char(char: string): number[] {
  const code = char.codePointAt(0);
  if (code == null) return [];
  if (code === 0x0a || (code >= 0x20 && code <= 0x7e)) return [code];
  if (code === 0x09) return [0x20];
  const mapped = CP858_HIGH[char];
  if (mapped != null) return [mapped];
  const ascii = char
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e\n]/g, "?");
  const bytes: number[] = [];
  for (const item of Array.from(ascii)) {
    const itemCode = item.codePointAt(0);
    if (itemCode == null) continue;
    bytes.push(itemCode === 0x0a ? 0x0a : itemCode >= 0x20 ? itemCode : 0x3f);
  }
  return bytes;
}

/** Codifica texto em CP858 (padrão) ou UTF-8. */
export function encodeEscPosText(
  text: string,
  encoding: EscPosEncoding = "cp858"
): number[] {
  if (encoding === "utf8") {
    return Array.from(new TextEncoder().encode(text));
  }
  const bytes: number[] = [];
  for (const char of Array.from(text)) {
    bytes.push(...encodeCp858Char(char));
  }
  return bytes;
}

/** Normaliza texto para cálculo de largura (remove acentos e emojis). */
function plainText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Quebra um texto em linhas de até `width` colunas, preservando palavras.
 * Textos maiores que a largura sem espaços são cortados em blocos.
 */
export function wrapEscPosText(text: string, width: number): string[] {
  const limit = Math.max(8, Math.floor(width));
  const normalized = plainText(text);
  if (!normalized) return [];
  const lines: string[] = [];

  for (const paragraph of normalized.split("\n")) {
    const words = paragraph.split(" ").filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }
    let current = "";
    for (const word of words) {
      if (!current) {
        if (word.length <= limit) {
          current = word;
        } else {
          let chunk = word;
          while (chunk.length > limit) {
            lines.push(chunk.slice(0, limit));
            chunk = chunk.slice(limit);
          }
          current = chunk;
        }
        continue;
      }
      if (current.length + 1 + word.length <= limit) {
        current = `${current} ${word}`;
      } else {
        lines.push(current);
        if (word.length <= limit) {
          current = word;
        } else {
          let chunk = word;
          while (chunk.length > limit) {
            lines.push(chunk.slice(0, limit));
            chunk = chunk.slice(limit);
          }
          current = chunk;
        }
      }
    }
    if (current || words.length === 0) lines.push(current);
  }

  return lines;
}

interface EscPosBuilderOptions {
  columns: number;
  encoding: EscPosEncoding;
  output: number[];
}

function pushBytes(buffer: EscPosBuilderOptions, bytes: number[]): void {
  buffer.output.push(...bytes);
}

function command(buffer: EscPosBuilderOptions, bytes: number[]): void {
  pushBytes(buffer, bytes);
}

function textLine(buffer: EscPosBuilderOptions, text = ""): void {
  pushBytes(buffer, encodeEscPosText(text, buffer.encoding));
  pushBytes(buffer, [0x0a]);
}

function aligned(buffer: EscPosBuilderOptions, align: EscPosAlign): void {
  const value = align === "center" ? 1 : align === "right" ? 2 : 0;
  command(buffer, [0x1b, 0x61, value]);
}

function bold(buffer: EscPosBuilderOptions, enabled: boolean): void {
  command(buffer, [0x1b, 0x45, enabled ? 1 : 0]);
}

function doubleSize(buffer: EscPosBuilderOptions, enabled: boolean): void {
  command(buffer, [0x1d, 0x21, enabled ? 0x11 : 0x00]);
}

function writeWrapped(
  buffer: EscPosBuilderOptions,
  text: string,
  align: EscPosAlign = "left"
): void {
  aligned(buffer, align);
  const lines = wrapEscPosText(text, buffer.columns);
  if (lines.length === 0) {
    textLine(buffer, "");
    return;
  }
  for (const line of lines) textLine(buffer, line);
}

function writePair(
  buffer: EscPosBuilderOptions,
  left: string,
  right: string,
  options?: { bold?: boolean }
): void {
  const rightText = plainText(right);
  const rightWidth = rightText.length;
  const leftLimit = Math.max(8, buffer.columns - rightWidth - 1);
  const leftLines = wrapEscPosText(left, leftLimit);
  const lines = leftLines.length > 0 ? leftLines : [""];
  aligned(buffer, "left");
  if (options?.bold) bold(buffer, true);
  lines.forEach((line, index) => {
    if (index < lines.length - 1) {
      textLine(buffer, line);
      return;
    }
    const gap = Math.max(1, buffer.columns - line.length - rightWidth);
    textLine(buffer, `${line}${" ".repeat(gap)}${rightText}`);
  });
  if (options?.bold) bold(buffer, false);
}

function writeDivider(buffer: EscPosBuilderOptions): void {
  aligned(buffer, "left");
  textLine(buffer, "-".repeat(buffer.columns));
}

/** Gera os bytes ESC/POS de um cupom/ficha estruturado. */
export function buildEscPosReceipt(
  data: EscPosReceiptData,
  width: EscPosPaperWidth,
  encoding: EscPosEncoding = "cp858"
): Uint8Array {
  const columns = ESC_POS_COLUMNS[width] ?? ESC_POS_COLUMNS["80"];
  const buffer: EscPosBuilderOptions = {
    columns,
    encoding,
    output: [],
  };

  // Inicialização + página de código + estado limpo.
  command(buffer, [0x1b, 0x40]); // ESC @
  if (encoding === "cp858") command(buffer, [0x1b, 0x74, 19]); // ESC t 19 (CP858)
  aligned(buffer, "left");
  bold(buffer, false);
  doubleSize(buffer, false);

  const name = plainText(data.establishmentName) || "—";
  aligned(buffer, "center");
  bold(buffer, true);
  doubleSize(buffer, true);
  for (const line of wrapEscPosText(
    name,
    Math.max(8, Math.floor(columns / 2))
  )) {
    textLine(buffer, line);
  }
  doubleSize(buffer, false);
  bold(buffer, false);

  if (data.title) {
    aligned(buffer, "center");
    for (const line of wrapEscPosText(data.title, columns)) {
      textLine(buffer, line);
    }
  }
  if (data.subtitle) {
    aligned(buffer, "center");
    for (const line of wrapEscPosText(data.subtitle, columns)) {
      textLine(buffer, line);
    }
  }

  if (data.highlight) {
    aligned(buffer, "center");
    bold(buffer, true);
    doubleSize(buffer, true);
    for (const line of wrapEscPosText(
      data.highlight,
      Math.max(8, Math.floor(columns / 2))
    )) {
      textLine(buffer, line);
    }
    doubleSize(buffer, false);
    bold(buffer, false);
  }

  writeDivider(buffer);

  for (const line of data.metaLines ?? []) writeWrapped(buffer, line);
  for (const line of data.customerLines ?? []) writeWrapped(buffer, line);
  if (data.notes) writeWrapped(buffer, `Obs: ${data.notes}`);

  if (data.items.length > 0) {
    writeDivider(buffer);
    aligned(buffer, "left");
    bold(buffer, true);
    textLine(buffer, "ITENS");
    bold(buffer, false);

    data.items.forEach((item) => {
      // Unidade de medida: `un` imprime "2x Item" (como sempre foi); peso/volume
      // imprime "1,5 kg Item" e o preço unitário ganha o sufixo " / kg".
      const unit = normalizeProductUnit(item.unitType);
      const quantity = normalizeQuantity(item.quantity, unit) ?? 1;
      const showPrice = item.showPrice !== false;
      writePair(
        buffer,
        `${formatQuantityLabel(quantity, unit)} ${plainText(item.name)}`,
        showPrice ? formatEscPosCurrency(item.lineTotal) : ""
      );
      if (showPrice && item.unitPrice > 0 && Number.isFinite(item.unitPrice)) {
        aligned(buffer, "left");
        textLine(
          buffer,
          `  UN: ${formatEscPosCurrency(item.unitPrice)}${unitPriceSuffix(unit)}`
        );
      }
      if (item.halfHalfLabel) writeWrapped(buffer, `  ${item.halfHalfLabel}`);
      for (const addon of item.addons ?? []) {
        writePair(
          buffer,
          `  + ${plainText(addon.name)}`,
          showPrice && addon.price && addon.price > 0
            ? formatEscPosCurrency(addon.price)
            : ""
        );
      }
      if (item.notes) writeWrapped(buffer, `  Obs: ${item.notes}`);
    });
  }

  return finishEscPosReceipt(buffer, data);
}

function finishEscPosReceipt(
  buffer: EscPosBuilderOptions,
  data: EscPosReceiptData
): Uint8Array {
  if (data.totals) {
    writeDivider(buffer);
    writePair(buffer, "Subtotal", formatEscPosCurrency(data.totals.subtotal));
    if ((data.totals.deliveryFee ?? 0) > 0) {
      writePair(
        buffer,
        "Entrega",
        formatEscPosCurrency(data.totals.deliveryFee ?? 0)
      );
    }
    // Taxa de retorno no pagamento na entrega (migração 20261226000001).
    if ((data.totals.returnFee ?? 0) > 0) {
      writePair(
        buffer,
        "Taxa de retorno",
        formatEscPosCurrency(data.totals.returnFee ?? 0)
      );
    }
    if ((data.totals.discount ?? 0) > 0) {
      writePair(
        buffer,
        "Desconto",
        `-${formatEscPosCurrency(data.totals.discount ?? 0)}`
      );
    }
    writePair(buffer, "TOTAL", formatEscPosCurrency(data.totals.total), {
      bold: true,
    });
  }

  if (data.payments && data.payments.length > 0) {
    writeDivider(buffer);
    for (const payment of data.payments) {
      writePair(buffer, payment.label, formatEscPosCurrency(payment.amount));
    }
  }

  if (data.changeFor != null && data.changeFor > 0) {
    writePair(buffer, "Troco para", formatEscPosCurrency(data.changeFor));
  }
  if (data.received != null && data.received > 0) {
    writePair(buffer, "Recebido", formatEscPosCurrency(data.received));
  }
  if (data.change != null && data.change > 0) {
    writePair(buffer, "TROCO", formatEscPosCurrency(data.change), {
      bold: true,
    });
  }

  for (const line of data.extraLines ?? []) writeWrapped(buffer, line);

  if (data.footerLines && data.footerLines.length > 0) {
    writeDivider(buffer);
    aligned(buffer, "center");
    for (const line of data.footerLines) {
      for (const wrapped of wrapEscPosText(line, buffer.columns)) {
        textLine(buffer, wrapped);
      }
    }
  }

  // Avança o papel e faz o corte parcial (GS V 66 0).
  if (data.cut !== false) {
    command(buffer, [0x1b, 0x64, 3]); // ESC d 3
    command(buffer, [0x1d, 0x56, 66, 0]); // GS V 66 0
  }

  return Uint8Array.from(buffer.output);
}

/** Tamanho em bytes do payload ESC/POS. */
export function escPosByteLength(bytes: Uint8Array): number {
  return bytes.byteLength;
}
