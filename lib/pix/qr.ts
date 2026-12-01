/**
 * Gerador de QR Code **sem dependências externas** (modo byte, versões 1–40).
 *
 * O checkout precisa desenhar o QR Code do Pix Direto no navegador. Em vez de
 * adicionar um pacote novo (e o peso dele no bundle), este módulo implementa a
 * ISO/IEC 18004 no essencial: codificação byte a byte, Reed–Solomon em GF(256),
 * padrões de função, intercalação de blocos e escolha da máscara por penalidade.
 *
 * Uso interno: `createQrCode(payloadPix)` devolve a matriz de módulos, que o
 * componente `PixQrCode` converte em um `<svg>` nítido em qualquer resolução.
 * A API é síncrona e pura — funciona tanto no cliente quanto no servidor.
 */

/** Níveis de correção de erro suportados (o padrão do Pix costuma usar `M`). */
export type QrErrorCorrectionLevel = "L" | "M" | "Q" | "H";

/** Matriz pronta para desenho. */
export interface QrCode {
  /** Versão do símbolo (1–40). */
  version: number;
  /** Largura/altura em módulos (sem a margem de silêncio). */
  size: number;
  /** `modules[row][col] === true` significa módulo escuro. */
  modules: boolean[][];
  /** Máscara escolhida (0–7), útil apenas para depuração. */
  maskPattern: number;
  /** Nível de correção usado. */
  errorCorrectionLevel: QrErrorCorrectionLevel;
}

/** Total de codewords (dados + correção) por versão; índice 0 é ignorado. */
const CODEWORDS_COUNT: readonly number[] = [
  0,
  26, 44, 70, 100, 134, 172, 196, 242, 292, 346,
  404, 466, 532, 581, 655, 733, 815, 901, 991, 1085,
  1156, 1258, 1364, 1474, 1588, 1706, 1828, 1921, 2051, 2185,
  2323, 2465, 2611, 2761, 2876, 3034, 3196, 3362, 3532, 3706,
];

/** Quantidade de blocos de correção — colunas: L, M, Q, H. */
const EC_BLOCKS_TABLE: readonly number[] = [
  1, 1, 1, 1,
  1, 1, 1, 1,
  1, 1, 2, 2,
  1, 2, 2, 4,
  1, 2, 4, 4,
  2, 4, 4, 4,
  2, 4, 6, 5,
  2, 4, 6, 6,
  2, 5, 8, 8,
  4, 5, 8, 8,
  4, 5, 8, 11,
  4, 8, 10, 11,
  4, 9, 12, 16,
  4, 9, 16, 16,
  6, 10, 12, 18,
  6, 10, 17, 16,
  6, 11, 16, 19,
  6, 13, 18, 21,
  7, 14, 21, 25,
  8, 16, 20, 25,
  8, 17, 23, 25,
  9, 17, 23, 34,
  9, 18, 25, 30,
  10, 20, 27, 32,
  12, 21, 29, 35,
  12, 23, 34, 37,
  12, 25, 34, 40,
  13, 26, 35, 42,
  14, 28, 38, 45,
  15, 29, 40, 48,
  16, 31, 43, 51,
  17, 33, 45, 54,
  18, 35, 48, 57,
  19, 37, 51, 60,
  19, 38, 53, 63,
  20, 40, 56, 66,
  21, 43, 59, 70,
  22, 45, 62, 74,
  24, 47, 65, 77,
  25, 49, 68, 81,
];

/** Quantidade de codewords de correção — colunas: L, M, Q, H. */
const EC_CODEWORDS_TABLE: readonly number[] = [
  7, 10, 13, 17,
  10, 16, 22, 28,
  15, 26, 36, 44,
  20, 36, 52, 64,
  26, 48, 72, 88,
  36, 64, 96, 112,
  40, 72, 108, 130,
  48, 88, 132, 156,
  60, 110, 160, 192,
  72, 130, 192, 224,
  80, 150, 224, 264,
  96, 176, 260, 308,
  104, 198, 288, 352,
  120, 216, 320, 384,
  132, 240, 360, 432,
  144, 280, 408, 480,
  168, 308, 448, 532,
  180, 338, 504, 588,
  196, 364, 546, 650,
  224, 416, 600, 700,
  224, 442, 644, 750,
  252, 476, 690, 816,
  270, 504, 750, 900,
  300, 560, 810, 960,
  312, 588, 870, 1050,
  336, 644, 952, 1110,
  360, 700, 1020, 1200,
  390, 728, 1050, 1260,
  420, 784, 1140, 1350,
  450, 812, 1200, 1440,
  480, 868, 1290, 1530,
  510, 924, 1350, 1620,
  540, 980, 1440, 1710,
  570, 1036, 1530, 1800,
  570, 1064, 1590, 1890,
  600, 1120, 1680, 1980,
  630, 1204, 1770, 2100,
  660, 1260, 1860, 2220,
  720, 1316, 1950, 2310,
  750, 1372, 2040, 2430,
];

const LEVEL_COLUMN: Record<QrErrorCorrectionLevel, number> = {
  L: 0,
  M: 1,
  Q: 2,
  H: 3,
};

/** Bits do nível usados no campo de formato (L=01, M=00, Q=11, H=10). */
const LEVEL_FORMAT_BITS: Record<QrErrorCorrectionLevel, number> = {
  L: 1,
  M: 0,
  Q: 3,
  H: 2,
};

/** Tamanho do símbolo em módulos. */
export function getQrSymbolSize(version: number): number {
  return version * 4 + 17;
}

function getTotalCodewords(version: number): number {
  return CODEWORDS_COUNT[version];
}

function getEcBlocksCount(
  version: number,
  level: QrErrorCorrectionLevel
): number {
  return EC_BLOCKS_TABLE[(version - 1) * 4 + LEVEL_COLUMN[level]];
}

function getEcTotalCodewords(
  version: number,
  level: QrErrorCorrectionLevel
): number {
  return EC_CODEWORDS_TABLE[(version - 1) * 4 + LEVEL_COLUMN[level]];
}

/** Bits do indicador de tamanho do modo byte: 8 bits (v1–9) ou 16 (v10+). */
function getByteCharCountBits(version: number): number {
  return version < 10 ? 8 : 16;
}

/** Capacidade em bytes do modo byte para a versão/nível. */
function getByteCapacity(
  version: number,
  level: QrErrorCorrectionLevel
): number {
  const dataBits =
    (getTotalCodewords(version) - getEcTotalCodewords(version, level)) * 8;
  const usableBits = dataBits - 4 - getByteCharCountBits(version);
  return Math.floor(usableBits / 8);
}

/** Menor versão que comporta `byteLength` bytes; `null` se não couber. */
function getBestVersion(
  byteLength: number,
  level: QrErrorCorrectionLevel
): number | null {
  for (let version = 1; version <= 40; version += 1) {
    if (byteLength <= getByteCapacity(version, level)) return version;
  }
  return null;
}

/** Buffer de bits usado na montagem dos codewords de dados. */
class BitBuffer {
  private readonly bits: number[] = [];

  get length(): number {
    return this.bits.length;
  }

  put(value: number, length: number): void {
    for (let index = 0; index < length; index += 1) {
      this.putBit(((value >>> (length - index - 1)) & 1) === 1);
    }
  }

  putBit(bit: boolean): void {
    this.bits.push(bit ? 1 : 0);
  }

  /** Converte para bytes, preenchendo o último byte com zeros à direita. */
  toBytes(): Uint8Array {
    const bytes = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, index) => {
      if (bit) {
        bytes[Math.floor(index / 8)] |= 0x80 >>> (index % 8);
      }
    });
    return bytes;
  }
}

/** Aritmética em GF(256) com o polinômio 0x11D (QR Code). */
const EXP_TABLE = new Uint8Array(512);
const LOG_TABLE = new Uint8Array(256);

(function initGaloisTables() {
  let value = 1;
  for (let index = 0; index < 255; index += 1) {
    EXP_TABLE[index] = value;
    LOG_TABLE[value] = index;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let index = 255; index < 512; index += 1) {
    EXP_TABLE[index] = EXP_TABLE[index - 255];
  }
})();

function gfMultiply(left: number, right: number): number {
  if (left === 0 || right === 0) return 0;
  return EXP_TABLE[LOG_TABLE[left] + LOG_TABLE[right]];
}

/** Multiplicação de polinômios em GF(256). */
function polyMultiply(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = new Uint8Array(left.length + right.length - 1);
  for (let i = 0; i < left.length; i += 1) {
    for (let j = 0; j < right.length; j += 1) {
      result[i + j] ^= gfMultiply(left[i], right[j]);
    }
  }
  return result;
}

/** Resto da divisão de polinômios em GF(256). */
function polyMod(dividend: Uint8Array, divisor: Uint8Array): Uint8Array {
  let result = new Uint8Array(dividend);

  while (result.length - divisor.length >= 0) {
    const coefficient = result[0];
    for (let index = 0; index < divisor.length; index += 1) {
      result[index] ^= gfMultiply(divisor[index], coefficient);
    }

    let offset = 0;
    while (offset < result.length && result[offset] === 0) offset += 1;
    result = result.slice(offset);
  }

  return result;
}

/** Polinômio gerador de Reed–Solomon para `degree` codewords de correção. */
function generateEcPolynomial(degree: number): Uint8Array {
  let polynomial: Uint8Array = new Uint8Array([1]);
  for (let index = 0; index < degree; index += 1) {
    polynomial = polyMultiply(polynomial, new Uint8Array([1, EXP_TABLE[index]]));
  }
  return polynomial;
}

/** Calcula os codewords de correção de um bloco de dados. */
function encodeReedSolomon(data: Uint8Array, degree: number): Uint8Array {
  const generator = generateEcPolynomial(degree);
  const padded = new Uint8Array(data.length + degree);
  padded.set(data);

  const remainder = polyMod(padded, generator);
  const start = degree - remainder.length;
  if (start <= 0) return remainder;

  const result = new Uint8Array(degree);
  result.set(remainder, start);
  return result;
}

/** Matriz de módulos com marcação de áreas reservadas (padrões de função). */
class BitMatrix {
  readonly size: number;
  readonly data: Uint8Array;
  private readonly reserved: Uint8Array;

  constructor(size: number) {
    this.size = size;
    this.data = new Uint8Array(size * size);
    this.reserved = new Uint8Array(size * size);
  }

  set(row: number, col: number, value: boolean, reserved = false): void {
    const index = row * this.size + col;
    this.data[index] = value ? 1 : 0;
    if (reserved) this.reserved[index] = 1;
  }

  get(row: number, col: number): boolean {
    return this.data[row * this.size + col] === 1;
  }

  xor(row: number, col: number, value: boolean): void {
    if (value) this.data[row * this.size + col] ^= 1;
  }

  isReserved(row: number, col: number): boolean {
    return this.reserved[row * this.size + col] === 1;
  }
}

/** Quantidade de bits significativos (usado nos códigos BCH). */
function getBchDigit(value: number): number {
  let digit = 0;
  let current = value;
  while (current !== 0) {
    digit += 1;
    current >>>= 1;
  }
  return digit;
}

const G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;
const G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);
const G15_BCH = getBchDigit(G15);
const G18 =
  (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;
const G18_BCH = getBchDigit(G18);

/** 15 bits de formato (nível de correção + máscara, com BCH e XOR fixo). */
function getFormatInfoBits(
  level: QrErrorCorrectionLevel,
  maskPattern: number
): number {
  const data = (LEVEL_FORMAT_BITS[level] << 3) | maskPattern;
  let remainder = data << 10;

  while (getBchDigit(remainder) - G15_BCH >= 0) {
    remainder ^= G15 << (getBchDigit(remainder) - G15_BCH);
  }

  return ((data << 10) | remainder) ^ G15_MASK;
}

/** 18 bits de versão (apenas para versões 7+). */
function getVersionInfoBits(version: number): number {
  let remainder = version << 12;
  while (getBchDigit(remainder) - G18_BCH >= 0) {
    remainder ^= G18 << (getBchDigit(remainder) - G18_BCH);
  }
  return (version << 12) | remainder;
}
/** Posições centrais dos padrões de alinhamento (versões 2+). */
function getAlignmentRowColCoords(version: number): number[] {
  if (version === 1) return [];

  const size = getQrSymbolSize(version);
  const positionsCount = Math.floor(version / 7) + 2;
  const intervals =
    size === 145 ? 26 : Math.ceil((size - 13) / (2 * positionsCount - 2)) * 2;
  const positions: number[] = [size - 7];

  for (let index = 1; index < positionsCount - 1; index += 1) {
    positions[index] = positions[index - 1] - intervals;
  }

  positions.push(6);
  return positions.reverse();
}

/** Coordenadas (linha, coluna) de cada padrão de alinhamento. */
function getAlignmentPatternPositions(version: number): Array<[number, number]> {
  const coords: Array<[number, number]> = [];
  const positions = getAlignmentRowColCoords(version);
  const length = positions.length;

  for (let i = 0; i < length; i += 1) {
    for (let j = 0; j < length; j += 1) {
      const isFinderArea =
        (i === 0 && j === 0) ||
        (i === 0 && j === length - 1) ||
        (i === length - 1 && j === 0);
      if (!isFinderArea) coords.push([positions[i], positions[j]]);
    }
  }

  return coords;
}

/** Desenha os três padrões localizadores (incluindo a borda clara). */
function setupFinderPatterns(matrix: BitMatrix): void {
  const size = matrix.size;
  const positions: Array<[number, number]> = [
    [0, 0],
    [size - 7, 0],
    [0, size - 7],
  ];

  for (const [startRow, startCol] of positions) {
    for (let r = -1; r <= 7; r += 1) {
      if (startRow + r <= -1 || size <= startRow + r) continue;
      for (let c = -1; c <= 7; c += 1) {
        if (startCol + c <= -1 || size <= startCol + c) continue;

        const isDark =
          (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
          (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4);

        matrix.set(startRow + r, startCol + c, isDark, true);
      }
    }
  }
}

/** Padrões de sincronização (linha e coluna 6). */
function setupTimingPatterns(matrix: BitMatrix): void {
  const size = matrix.size;
  for (let index = 8; index < size - 8; index += 1) {
    const isDark = index % 2 === 0;
    matrix.set(index, 6, isDark, true);
    matrix.set(6, index, isDark, true);
  }
}

/** Padrões de alinhamento (versões 2+). */
function setupAlignmentPatterns(matrix: BitMatrix, version: number): void {
  for (const [row, col] of getAlignmentPatternPositions(version)) {
    for (let r = -2; r <= 2; r += 1) {
      for (let c = -2; c <= 2; c += 1) {
        const isDark =
          r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0);
        matrix.set(row + r, col + c, isDark, true);
      }
    }
  }
}
/** Informações de formato (duas cópias, uma vertical e uma horizontal). */
function setupFormatInfo(
  matrix: BitMatrix,
  level: QrErrorCorrectionLevel,
  maskPattern: number
): void {
  const size = matrix.size;
  const bits = getFormatInfoBits(level, maskPattern);

  for (let index = 0; index < 15; index += 1) {
    const isDark = ((bits >> index) & 1) === 1;

    if (index < 6) {
      matrix.set(index, 8, isDark, true);
    } else if (index < 8) {
      matrix.set(index + 1, 8, isDark, true);
    } else {
      matrix.set(size - 15 + index, 8, isDark, true);
    }

    if (index < 8) {
      matrix.set(8, size - index - 1, isDark, true);
    } else if (index < 9) {
      matrix.set(8, 15 - index, isDark, true);
    } else {
      matrix.set(8, 15 - index - 1, isDark, true);
    }
  }

  // Módulo escuro fixo exigido pela norma.
  matrix.set(size - 8, 8, true, true);
}

/** Informações de versão (somente versões 7+). */
function setupVersionInfo(matrix: BitMatrix, version: number): void {
  const size = matrix.size;
  const bits = getVersionInfoBits(version);

  for (let index = 0; index < 18; index += 1) {
    const row = Math.floor(index / 3);
    const col = (index % 3) + size - 11;
    const isDark = ((bits >> index) & 1) === 1;

    matrix.set(row, col, isDark, true);
    matrix.set(col, row, isDark, true);
  }
}

/** Distribui os codewords na área de dados (zigue-zague da direita p/ esquerda). */
function setupData(matrix: BitMatrix, data: Uint8Array): void {
  const size = matrix.size;
  let increment = -1;
  let row = size - 1;
  let bitIndex = 7;
  let byteIndex = 0;

  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;

    for (;;) {
      for (let offset = 0; offset < 2; offset += 1) {
        if (!matrix.isReserved(row, col - offset)) {
          let isDark = false;

          if (byteIndex < data.length) {
            isDark = ((data[byteIndex] >>> bitIndex) & 1) === 1;
          }

          matrix.set(row, col - offset, isDark);
          bitIndex -= 1;

          if (bitIndex === -1) {
            byteIndex += 1;
            bitIndex = 7;
          }
        }
      }

      row += increment;
      if (row < 0 || size <= row) {
        row -= increment;
        increment = -increment;
        break;
      }
    }
  }
}

/** Valor da máscara em (row, col) para cada um dos 8 padrões. */
function getMaskValue(maskPattern: number, row: number, col: number): boolean {
  switch (maskPattern) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return (((row * col) % 3) + ((row + col) % 2)) % 2 === 0;
  }
}

/** Aplica/remove a máscara (XOR) apenas na região de dados. */
function applyMask(maskPattern: number, matrix: BitMatrix): void {
  const size = matrix.size;
  for (let col = 0; col < size; col += 1) {
    for (let row = 0; row < size; row += 1) {
      if (matrix.isReserved(row, col)) continue;
      matrix.xor(row, col, getMaskValue(maskPattern, row, col));
    }
  }
}
/** Pontuação das penalidades de máscara definidas pela norma. */
const PENALTY_N1 = 3;
const PENALTY_N2 = 3;
const PENALTY_N3 = 40;
const PENALTY_N4 = 10;

/** N1: sequências de 5+ módulos de mesma cor em linha/coluna. */
function getPenaltyN1(matrix: BitMatrix): number {
  const size = matrix.size;
  let points = 0;

  for (let row = 0; row < size; row += 1) {
    let sameCountCol = 0;
    let sameCountRow = 0;
    let lastCol: boolean | null = null;
    let lastRow: boolean | null = null;

    for (let col = 0; col < size; col += 1) {
      const colModule = matrix.get(row, col);
      if (colModule === lastCol) {
        sameCountCol += 1;
      } else {
        if (sameCountCol >= 5) points += PENALTY_N1 + (sameCountCol - 5);
        lastCol = colModule;
        sameCountCol = 1;
      }

      const rowModule = matrix.get(col, row);
      if (rowModule === lastRow) {
        sameCountRow += 1;
      } else {
        if (sameCountRow >= 5) points += PENALTY_N1 + (sameCountRow - 5);
        lastRow = rowModule;
        sameCountRow = 1;
      }
    }

    if (sameCountCol >= 5) points += PENALTY_N1 + (sameCountCol - 5);
    if (sameCountRow >= 5) points += PENALTY_N1 + (sameCountRow - 5);
  }

  return points;
}

/** N2: blocos 2x2 totalmente claros ou escuros. */
function getPenaltyN2(matrix: BitMatrix): number {
  const size = matrix.size;
  let points = 0;

  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const count =
        (matrix.get(row, col) ? 1 : 0) +
        (matrix.get(row, col + 1) ? 1 : 0) +
        (matrix.get(row + 1, col) ? 1 : 0) +
        (matrix.get(row + 1, col + 1) ? 1 : 0);

      if (count === 4 || count === 0) points += 1;
    }
  }

  return points * PENALTY_N2;
}

/** N3: proporção 1:1:3:1:1 com área clara de 4 módulos. */
function getPenaltyN3(matrix: BitMatrix): number {
  const size = matrix.size;
  let points = 0;

  for (let row = 0; row < size; row += 1) {
    let bitsCol = 0;
    let bitsRow = 0;

    for (let col = 0; col < size; col += 1) {
      bitsCol = ((bitsCol << 1) & 0x7ff) | (matrix.get(row, col) ? 1 : 0);
      if (col >= 10 && (bitsCol === 0x5d0 || bitsCol === 0x05d)) points += 1;

      bitsRow = ((bitsRow << 1) & 0x7ff) | (matrix.get(col, row) ? 1 : 0);
      if (col >= 10 && (bitsRow === 0x5d0 || bitsRow === 0x05d)) points += 1;
    }
  }

  return points * PENALTY_N3;
}

/** N4: desvio da proporção de módulos escuros em relação a 50%. */
function getPenaltyN4(matrix: BitMatrix): number {
  let darkCount = 0;
  for (let index = 0; index < matrix.data.length; index += 1) {
    darkCount += matrix.data[index];
  }

  const percentage = (darkCount * 100) / matrix.data.length;
  const steps = Math.abs(Math.ceil(percentage / 5) - 10);
  return steps * PENALTY_N4;
}

/** Soma das quatro penalidades. */
function getTotalPenalty(matrix: BitMatrix): number {
  return (
    getPenaltyN1(matrix) +
    getPenaltyN2(matrix) +
    getPenaltyN3(matrix) +
    getPenaltyN4(matrix)
  );
}

/** Escolhe a máscara de menor penalidade (deixando a matriz sem máscara). */
function findBestMask(
  matrix: BitMatrix,
  level: QrErrorCorrectionLevel
): number {
  let bestPattern = 0;
  let lowestPenalty = Number.POSITIVE_INFINITY;

  for (let pattern = 0; pattern < 8; pattern += 1) {
    setupFormatInfo(matrix, level, pattern);
    applyMask(pattern, matrix);
    const penalty = getTotalPenalty(matrix);
    // Desfaz a máscara para avaliar o próximo padrão sobre a matriz original.
    applyMask(pattern, matrix);

    if (penalty < lowestPenalty) {
      lowestPenalty = penalty;
      bestPattern = pattern;
    }
  }

  return bestPattern;
}
/**
 * Monta os codewords de dados: indicador de modo (byte), contador de
 * caracteres, bytes UTF-8, terminador e bytes de preenchimento.
 */
function createDataCodewords(
  bytes: Uint8Array,
  version: number,
  level: QrErrorCorrectionLevel
): Uint8Array {
  const buffer = new BitBuffer();
  buffer.put(0b0100, 4);
  buffer.put(bytes.length, getByteCharCountBits(version));
  for (const byte of bytes) buffer.put(byte, 8);

  const dataBits =
    (getTotalCodewords(version) - getEcTotalCodewords(version, level)) * 8;

  if (buffer.length + 4 <= dataBits) buffer.put(0, 4);
  while (buffer.length % 8 !== 0) buffer.putBit(false);

  const remainingBytes = (dataBits - buffer.length) / 8;
  for (let index = 0; index < remainingBytes; index += 1) {
    buffer.put(index % 2 ? 0x11 : 0xec, 8);
  }

  return buffer.toBytes();
}

/**
 * Divide os dados em blocos, calcula a correção de cada bloco e intercala
 * dados/correção na ordem exigida pelo decodificador.
 */
function createCodewords(
  dataCodewords: Uint8Array,
  version: number,
  level: QrErrorCorrectionLevel
): Uint8Array {
  const totalCodewords = getTotalCodewords(version);
  const ecTotalCodewords = getEcTotalCodewords(version, level);
  const dataTotalCodewords = totalCodewords - ecTotalCodewords;
  const ecTotalBlocks = getEcBlocksCount(version, level);

  const blocksInGroup2 = totalCodewords % ecTotalBlocks;
  const blocksInGroup1 = ecTotalBlocks - blocksInGroup2;
  const totalCodewordsInGroup1 = Math.floor(totalCodewords / ecTotalBlocks);
  const dataCodewordsInGroup1 = Math.floor(dataTotalCodewords / ecTotalBlocks);
  const dataCodewordsInGroup2 = dataCodewordsInGroup1 + 1;
  const ecCount = totalCodewordsInGroup1 - dataCodewordsInGroup1;

  const dcData: Uint8Array[] = [];
  const ecData: Uint8Array[] = [];
  let offset = 0;
  let maxDataSize = 0;

  for (let block = 0; block < ecTotalBlocks; block += 1) {
    const dataSize =
      block < blocksInGroup1 ? dataCodewordsInGroup1 : dataCodewordsInGroup2;
    const blockData = dataCodewords.slice(offset, offset + dataSize);
    dcData.push(blockData);
    ecData.push(encodeReedSolomon(blockData, ecCount));
    offset += dataSize;
    maxDataSize = Math.max(maxDataSize, dataSize);
  }

  const result = new Uint8Array(totalCodewords);
  let index = 0;

  for (let position = 0; position < maxDataSize; position += 1) {
    for (const blockData of dcData) {
      if (position < blockData.length) {
        result[index] = blockData[position];
        index += 1;
      }
    }
  }

  for (let position = 0; position < ecCount; position += 1) {
    for (const blockData of ecData) {
      result[index] = blockData[position];
      index += 1;
    }
  }

  return result;
}

/** Opções de geração. */
export interface CreateQrCodeOptions {
  errorCorrectionLevel?: QrErrorCorrectionLevel;
}

/**
 * Gera a matriz de um QR Code em modo byte.
 *
 * @throws quando o texto é vazio ou maior que a capacidade da versão 40.
 */
export function createQrCode(
  text: string,
  options: CreateQrCodeOptions = {}
): QrCode {
  if (!text) throw new Error("createQrCode: texto vazio");

  const errorCorrectionLevel = options.errorCorrectionLevel ?? "M";
  const bytes = new TextEncoder().encode(text);
  const version = getBestVersion(bytes.length, errorCorrectionLevel);

  if (!version) {
    throw new Error("createQrCode: conteúdo grande demais para um QR Code");
  }

  const dataCodewords = createDataCodewords(
    bytes,
    version,
    errorCorrectionLevel
  );
  const codewords = createCodewords(dataCodewords, version, errorCorrectionLevel);
  const size = getQrSymbolSize(version);
  const matrix = new BitMatrix(size);

  setupFinderPatterns(matrix);
  setupTimingPatterns(matrix);
  setupAlignmentPatterns(matrix, version);
  // Reserva a área de formato antes da máscara; os bits corretos entram depois.
  setupFormatInfo(matrix, errorCorrectionLevel, 0);
  if (version >= 7) setupVersionInfo(matrix, version);

  setupData(matrix, codewords);

  const maskPattern = findBestMask(matrix, errorCorrectionLevel);
  applyMask(maskPattern, matrix);
  setupFormatInfo(matrix, errorCorrectionLevel, maskPattern);

  const modules: boolean[][] = [];
  for (let row = 0; row < size; row += 1) {
    const line: boolean[] = [];
    for (let col = 0; col < size; col += 1) {
      line.push(matrix.get(row, col));
    }
    modules.push(line);
  }

  return {
    version,
    size,
    modules,
    maskPattern,
    errorCorrectionLevel,
  };
}





