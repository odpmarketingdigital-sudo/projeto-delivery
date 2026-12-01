/**
 * Pix Direto — montagem do BR Code (padrão EMV® QRCPS-MPM do Banco Central).
 *
 * Módulo **puro** (sem dependências de servidor ou navegador) usado tanto pelo
 * checkout público (para desenhar o QR Code no navegador) quanto pelas rotas de
 * API (para validar a chave da loja). O objetivo é gerar o "Pix Copia e Cola"
 * com o valor já embutido, de forma que o cliente pague direto para a chave Pix
 * do estabelecimento — sem subconta, gateway ou repasse da plataforma.
 *
 * Estrutura do payload (IDs EMV):
 *  - `00` Payload Format Indicator = `01`
 *  - `26` Merchant Account Information → `00` GUI `br.gov.bcb.pix`,
 *         `01` chave Pix, `02` (opcional) descrição
 *  - `52` Merchant Category Code = `0000`
 *  - `53` Transaction Currency = `986` (BRL)
 *  - `54` Transaction Amount (opcional, 2 casas decimais)
 *  - `58` Country Code = `BR`
 *  - `59` Merchant Name (até 25 caracteres)
 *  - `60` Merchant City (até 15 caracteres)
 *  - `62` Additional Data Field → `05` txid (até 25 caracteres)
 *  - `63` CRC16 (CCITT-FALSE, polinômio 0x1021, valor inicial 0xFFFF)
 */

/** Tipos de chave Pix aceitos pelo Banco Central. */
export type PixKeyType = "cpf" | "cnpj" | "email" | "phone" | "random";

/** Ordem de exibição dos tipos de chave (painel e validações). */
export const PIX_KEY_TYPES: readonly PixKeyType[] = [
  "cpf",
  "cnpj",
  "email",
  "phone",
  "random",
] as const;

/** Rótulos humanos de cada tipo de chave. */
export const PIX_KEY_TYPE_LABELS: Record<PixKeyType, string> = {
  cpf: "CPF",
  cnpj: "CNPJ",
  email: "E-mail",
  phone: "Telefone",
  random: "Chave aleatória",
};

/** Limites de caracteres definidos pelo padrão EMV. */
export const PIX_MERCHANT_NAME_MAX_LENGTH = 25;
export const PIX_MERCHANT_CITY_MAX_LENGTH = 15;
export const PIX_TXID_MAX_LENGTH = 25;
export const PIX_DESCRIPTION_MAX_LENGTH = 40;

/** Valor de `orders.payment_method` para o Pix Direto (sem gateway). */
export const PIX_DIRECT_PAYMENT_METHOD = "pix_direto";

/** `true` quando o texto recebido é um tipo de chave conhecido. */
export function isPixKeyType(value: unknown): value is PixKeyType {
  return (
    typeof value === "string" &&
    (PIX_KEY_TYPES as readonly string[]).includes(value)
  );
}

/** Mantém apenas os dígitos de um texto. */
export function onlyDigits(value: string): string {
  return value.replace(/\D/g, "");
}

/** Dígitos verificadores de CPF (11) ou CNPJ (14). */
function hasValidDocumentCheckDigits(digits: string): boolean {
  if (digits.length !== 11 && digits.length !== 14) return false;
  // Sequências repetidas (000.000.000-00) passam no cálculo, mas não são
  // documentos válidos — o Banco Central recusa a chave.
  if (/^(\d)\1+$/.test(digits)) return false;

  const isCpf = digits.length === 11;
  const weights = isCpf
    ? [
        [10, 9, 8, 7, 6, 5, 4, 3, 2],
        [11, 10, 9, 8, 7, 6, 5, 4, 3, 2],
      ]
    : [
        [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2],
        [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2],
      ];

  const digitsArray = digits.split("").map((char) => Number(char));
  const baseLength = isCpf ? 9 : 12;
  const providedCheckDigits = digitsArray.slice(baseLength);
  const calculatedCheckDigits = weights.map((weightList) => {
    const sum = weightList.reduce(
      (total, weight, index) => total + digitsArray[index] * weight,
      0
    );
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  });

  return (
    calculatedCheckDigits[0] === providedCheckDigits[0] &&
    calculatedCheckDigits[1] === providedCheckDigits[1]
  );
}

/** Formata uma chave aleatória (EVP) no padrão UUID quando possível. */
function normalizeRandomKey(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  const compact = value.replace(/[^0-9a-f]/g, "");
  if (compact.length !== 32) return null;
  // Um UUID sempre tem 32 dígitos hexadecimais; o formato com hífens é o que o
  // app do banco reconhece melhor, então devolvemos sempre canonicalizado.
  return [
    compact.slice(0, 8),
    compact.slice(8, 12),
    compact.slice(12, 16),
    compact.slice(16, 20),
    compact.slice(20),
  ].join("-");
}

/**
 * Normaliza a chave Pix conforme o tipo informado.
 *
 * Devolve `null` quando a chave é inválida — assim o mesmo helper serve para
 * validar o formulário do painel e para impedir que o checkout ofereça o Pix
 * Direto com uma chave que o banco recusaria.
 */
export function normalizePixKey(
  keyType: PixKeyType,
  rawKey: string | null | undefined
): string | null {
  const raw = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!raw) return null;

  switch (keyType) {
    case "cpf":
    case "cnpj": {
      const digits = onlyDigits(raw);
      if (!hasValidDocumentCheckDigits(digits)) return null;
      if (keyType === "cpf" && digits.length !== 11) return null;
      if (keyType === "cnpj" && digits.length !== 14) return null;
      return digits;
    }
    case "email": {
      const email = raw.toLowerCase();
      // Validação deliberadamente permissiva: o padrão de e-mail do cliente e o
      // do banco podem divergir; aqui só barramos o que claramente não é e-mail.
      if (
        email.length > 77 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ||
        /[\s\u0000-\u001f]/.test(email)
      ) {
        return null;
      }
      return email;
    }
    case "phone": {
      const digits = onlyDigits(raw);
      const national =
        digits.length > 11 && digits.startsWith("55") ? digits.slice(2) : digits;
      if (national.length !== 10 && national.length !== 11) return null;
      // DDD válido no Brasil: 11–99.
      const areaCode = Number(national.slice(0, 2));
      if (areaCode < 11 || areaCode > 99) return null;
      // Celular precisa começar com 9; fixo não pode começar com 0/1.
      const subscriber = national.slice(2);
      if (national.length === 11 && !subscriber.startsWith("9")) return null;
      if (national.length === 10 && /^[01]/.test(subscriber)) return null;
      return `+55${national}`;
    }
    case "random":
      return normalizeRandomKey(raw);
    default:
      return null;
  }
}

/**
 * Texto aceito nos campos 59/60 do BR Code: sem acentos, maiúsculo, apenas
 * caracteres imprimíveis e cortado no limite do padrão.
 */
export function sanitizePixText(
  value: string | null | undefined,
  maxLength: number
): string {
  const normalized = (typeof value === "string" ? value : "")
    .normalize("NFD")
    // Remove os acentos separados pela decomposição NFD.
    .replace(/[\u0300-\u036f]/g, "")
    // Mantém apenas ASCII imprimível (o payload EMV é ASCII).
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

  return normalized.slice(0, maxLength).trim();
}

/**
 * `txid` do Pix: apenas letras/números, até 25 caracteres.
 * Sem valor informado o padrão usa `***`.
 */
export function sanitizePixTxid(value: string | null | undefined): string {
  const txid = (typeof value === "string" ? value : "")
    .replace(/[^0-9A-Za-z]/g, "")
    .slice(0, PIX_TXID_MAX_LENGTH);
  return txid || "***";
}

/** Valor com exatamente duas casas decimais (ponto como separador). */
export function formatPixAmount(
  amount: number | null | undefined
): string | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  // Arredonda em centavos para evitar 12.345 virando "12.34".
  const rounded = Math.round(amount * 100) / 100;
  return rounded.toFixed(2);
}

/** Monta um campo EMV: `ID` + tamanho (2 dígitos) + valor. */
export function emvField(id: string, value: string): string {
  const length = value.length.toString().padStart(2, "0");
  return `${id}${length}${value}`;
}

/**
 * CRC16/CCITT-FALSE — polinômio 0x1021, valor inicial 0xFFFF.
 *
 * É o checksum exigido no campo 63 do BR Code. Devolvido em hexadecimal
 * maiúsculo com 4 dígitos (ex.: `1D3D`).
 */
export function crc16(payload: string): string {
  let crc = 0xffff;

  for (let index = 0; index < payload.length; index += 1) {
    crc ^= payload.charCodeAt(index) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }

  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/** Dados de entrada do BR Code. */
export interface PixBrCodeInput {
  keyType: PixKeyType | string | null | undefined;
  key: string | null | undefined;
  merchantName: string | null | undefined;
  merchantCity: string | null | undefined;
  /** Valor em reais (opcional; sem valor o QR é estático). */
  amount?: number | null;
  /** Identificador da transação (aparece no extrato do recebedor). */
  txid?: string | null;
  /** Descrição opcional exibida no app do banco. */
  description?: string | null;
}

/** Resultado da montagem (campos já normalizados). */
export interface PixBrCode {
  payload: string;
  key: string;
  keyType: PixKeyType;
  merchantName: string;
  merchantCity: string;
  txid: string;
  amount: number | null;
}

/**
 * Monta o BR Code do Pix Direto.
 *
 * Devolve `null` quando o tipo de chave é desconhecido ou a chave é inválida —
 * as telas tratam isso como "Pix Direto indisponível".
 */
export function buildPixBrCode(input: PixBrCodeInput): PixBrCode | null {
  if (!isPixKeyType(input.keyType)) return null;

  const key = normalizePixKey(input.keyType, input.key);
  if (!key) return null;

  const merchantName =
    sanitizePixText(input.merchantName, PIX_MERCHANT_NAME_MAX_LENGTH) || "LOJA";
  const merchantCity =
    sanitizePixText(input.merchantCity, PIX_MERCHANT_CITY_MAX_LENGTH) || "BRASIL";
  const txid = sanitizePixTxid(input.txid);
  const description = sanitizePixText(
    input.description,
    PIX_DESCRIPTION_MAX_LENGTH
  );
  const amountLabel = formatPixAmount(input.amount);
  const amount = amountLabel ? Number(amountLabel) : null;

  const merchantAccount =
    emvField("00", "br.gov.bcb.pix") +
    emvField("01", key) +
    (description ? emvField("02", description) : "");

  const payloadWithoutCrc =
    emvField("00", "01") +
    emvField("26", merchantAccount) +
    emvField("52", "0000") +
    emvField("53", "986") +
    (amountLabel ? emvField("54", amountLabel) : "") +
    emvField("58", "BR") +
    emvField("59", merchantName) +
    emvField("60", merchantCity) +
    emvField("62", emvField("05", txid)) +
    "6304";

  return {
    payload: `${payloadWithoutCrc}${crc16(payloadWithoutCrc)}`,
    key,
    keyType: input.keyType,
    merchantName,
    merchantCity,
    txid,
    amount,
  };
}
