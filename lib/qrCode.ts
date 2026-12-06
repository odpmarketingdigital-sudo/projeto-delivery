/**
 * Geração de QR Code (SVG) sem dependência de DOM.
 *
 * Usa `qrcode-generator` (implementação de Kazuhiko Arase, MIT) apenas para
 * calcular a matriz de módulos. O desenho é feito aqui em SVG — assim o mesmo
 * código serve para a prévia no painel, o download (.svg) e a folha de impressão
 * da mesa, sempre vetorial (não pixeliza na bobina/impressora comum).
 *
 * Os QR Codes do iPepper apontam para o cardápio público da loja com o código da
 * mesa (`/[slug]?mesa=CODIGO`). Nenhum dado sensível do painel entra no código.
 */

import qrcode from "qrcode-generator";

/** Níveis de correção de erro suportados (letras padrão do QR Code). */
export type QrErrorCorrectionLevel = "L" | "M" | "Q" | "H";

/** Matriz quadrada de módulos do QR Code (`true` = módulo escuro). */
export interface QrMatrix {
  /** Quantidade de módulos por lado (sem contar a margem). */
  size: number;
  /** Linhas × colunas de módulos. */
  cells: boolean[][];
}

/**
 * Matriz do QR Code para o conteúdo informado.
 *
 * `level` "M" (~15% de recuperação) é o equilíbrio usual para impressão em
 * adesivo de mesa: tolera reflexo/risco sem inflar a densidade do código.
 */
export function buildQrMatrix(
  value: string,
  level: QrErrorCorrectionLevel = "M"
): QrMatrix {
  // 0 = escolhe automaticamente a versão (menor que caiba o conteúdo).
  const qr = qrcode(0, level);
  qr.addData(value);
  qr.make();

  const size = qr.getModuleCount();
  const cells: boolean[][] = [];
  for (let row = 0; row < size; row += 1) {
    const line: boolean[] = [];
    for (let col = 0; col < size; col += 1) {
      line.push(qr.isDark(row, col));
    }
    cells.push(line);
  }

  return { size, cells };
}

/**
 * Caminho SVG (`d`) com todos os módulos escuros.
 *
 * Cada sequência horizontal vira um único retângulo (`M x y h N v1 h-N z`), o
 * que mantém o atributo pequeno mesmo em QR Codes de versão alta.
 */
export function buildQrSvgPath(matrix: QrMatrix): string {
  const parts: string[] = [];
  for (let row = 0; row < matrix.size; row += 1) {
    let col = 0;
    while (col < matrix.size) {
      if (!matrix.cells[row][col]) {
        col += 1;
        continue;
      }
      let run = 1;
      while (col + run < matrix.size && matrix.cells[row][col + run]) {
        run += 1;
      }
      parts.push(`M${col} ${row}h${run}v1h-${run}z`);
      col += run;
    }
  }
  return parts.join("");
}


/** Opções da folha/markup SVG do QR Code. */
export interface QrSvgOptions {
  /** Conteúdo codificado (URL do cardápio da mesa). */
  value: string;
  level?: QrErrorCorrectionLevel;
  /** Margem branca em módulos (o padrão 4 é o mínimo exigido pela especificação). */
  margin?: number;
  /** Cor dos módulos escuros (padrão preto — melhor leitura na impressão). */
  dark?: string;
  /** Cor do fundo (padrão branco). */
  light?: string;
}

/**
 * SVG completo (`<svg …>`) pronto para download/impressão.
 *
 * O `viewBox` é em módulos (sem `width`/`height` fixos), então o mesmo arquivo
 * pode ser ampliado para um adesivo A4 ou reduzido no cupom sem perder
 * qualidade. Usa `shape-rendering: crispEdges` para os módulos ficarem nítidos.
 */
export function buildQrSvgMarkup({
  value,
  level = "M",
  margin = 4,
  dark = "#000000",
  light = "#ffffff",
}: QrSvgOptions): string {
  const matrix = buildQrMatrix(value, level);
  const safeMargin = Math.max(0, Math.trunc(margin));
  const total = matrix.size + safeMargin * 2;
  const path = buildQrSvgPath(matrix);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}"`,
    ` role="img" aria-label="QR Code do cardápio" shape-rendering="crispEdges">`,
    `<rect width="${total}" height="${total}" fill="${light}"/>`,
    `<g transform="translate(${safeMargin} ${safeMargin})" fill="${dark}">`,
    `<path d="${path}"/>`,
    `</g>`,
    `</svg>`,
  ].join("");
}
