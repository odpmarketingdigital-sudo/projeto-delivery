/**
 * Resolução da imagem exibida para um produto do cardápio (imagem fallback).
 *
 * Regras:
 * 1. Se o lojista cadastrou uma foto (`products.image_url` preenchida), ela é
 *    usada exatamente como está — caminho local ou URL do Supabase Storage.
 * 2. Sem foto, tentamos identificar o tipo do produto pela **categoria**
 *    (prioridade) e, em seguida, pelo **nome** do produto, devolvendo uma das
 *    ilustrações padrão de `public/` (`/pastel.webp`, `/pizza.webp`, ...).
 * 3. Sem correspondência (ex.: "Pratos Executivos", "Outros"), retornamos
 *    `null` para a UI manter o placeholder genérico (ícone/fundo neutro) em
 *    vez de exibir uma ilustração errada.
 *
 * Importante: nada aqui é persistido. O caminho da ilustração é apenas de
 * exibição — o banco continua guardando somente a foto enviada pelo lojista
 * (ou vazio quando não há foto). A resolução acontece sempre na leitura.
 */

/** Ilustrações padrão disponíveis em `public/`. */
export const DEFAULT_PRODUCT_ILLUSTRATIONS = {
  pastel: "/pastel.webp",
  pizza: "/pizza.webp",
  lanche: "/lanche.webp",
  salgado: "/salgado.webp",
  bebida: "/refrigerante.webp",
  sorvete: "/sorvete.webp",
  doces: "/doces.webp",
} as const;

/** Tipo de uma das ilustrações padrão (ex.: `"/pastel.webp"`). */
export type DefaultProductIllustration =
  (typeof DEFAULT_PRODUCT_ILLUSTRATIONS)[keyof typeof DEFAULT_PRODUCT_ILLUSTRATIONS];

/** Dados usados para resolver a imagem de exibição de um produto. */
export interface ProductImageInput {
  /** `image_url` cadastrada pelo lojista (vazio/nulo = produto sem foto). */
  imageUrl?: string | null;
  /** Nome da categoria (ex.: "Pastéis", "Bebidas", "Pratos Executivos"). */
  categoryName?: string | null;
  /** Nome do produto — usado quando a categoria não identifica o tipo. */
  productName?: string | null;
}

/** Conjunto de ilustrações padrão (comparação exata de caminho). */
const DEFAULT_IMAGE_URLS: ReadonlySet<string> = new Set<string>(
  Object.values(DEFAULT_PRODUCT_ILLUSTRATIONS)
);

interface IllustrationRule {
  imageUrl: DefaultProductIllustration;
  /** Palavras-chave já sem acento; comparadas como palavra inteira. */
  keywords: readonly string[];
}

/**
 * Ordem de avaliação = prioridade. Ex.: "pastel de pizza" vira pastel e
 * "açaí" vira sorvete (a regra de doces só entra se nada anterior casar).
 */
const ILLUSTRATION_RULES: readonly IllustrationRule[] = [
  {
    imageUrl: DEFAULT_PRODUCT_ILLUSTRATIONS.pastel,
    keywords: ["pastel", "pasteis"],
  },
  {
    imageUrl: DEFAULT_PRODUCT_ILLUSTRATIONS.pizza,
    keywords: ["pizza", "calzone", "esfiha"],
  },
  {
    imageUrl: DEFAULT_PRODUCT_ILLUSTRATIONS.lanche,
    keywords: [
      "lanche",
      "hamburguer",
      "burger",
      "sanduiche",
      "hot dog",
      "cachorro quente",
      "artesanal",
      "combo",
    ],
  },
  {
    imageUrl: DEFAULT_PRODUCT_ILLUSTRATIONS.salgado,
    keywords: [
      "salgado",
      "coxinha",
      "kibe",
      "quibe",
      "empada",
      "risole",
      "bolinha",
      "porcao",
      "porcoes",
      "petisco",
    ],
  },
  {
    imageUrl: DEFAULT_PRODUCT_ILLUSTRATIONS.bebida,
    keywords: [
      "refrigerante",
      "bebida",
      "suco",
      "agua",
      "cerveja",
      "chopp",
      "energetico",
      "cha",
      "cafe",
      "drink",
    ],
  },
  {
    imageUrl: DEFAULT_PRODUCT_ILLUSTRATIONS.sorvete,
    keywords: [
      "sorvete",
      "acai",
      "picole",
      "gelato",
      "sundae",
      "milkshake",
      "milk shake",
    ],
  },
  {
    imageUrl: DEFAULT_PRODUCT_ILLUSTRATIONS.doces,
    keywords: [
      "doce",
      "sobremesa",
      "bolo",
      "torta",
      "brownie",
      "pudim",
      "mousse",
      "brigadeiro",
      "trufa",
      "acai",
    ],
  },
];

/**
 * Normaliza texto livre para comparação: sem acentos, minúsculo e sem
 * pontuação (hífens, barras e parênteses viram espaço).
 */
export function normalizeProductImageText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Escapa caracteres especiais de regex (palavras-chave com `.`, `+`...). */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Monta o padrão da palavra-chave como palavra inteira, aceitando plural
 * simples ("pizza"/"pizzas", "lanche"/"lanches").
 *
 * A âncora dupla evita falsos positivos como "bolo" em "à bolonhesa" ou
 * "cha" em "salsicha".
 */
function buildKeywordPattern(keyword: string): RegExp {
  return new RegExp(`(?:^|\\s)${escapeRegExp(keyword)}(?:s|es)?(?:\\s|$)`);
}

/** Palavras-chave já compiladas (executadas a cada card renderizado). */
const RULE_PATTERNS: readonly {
  imageUrl: DefaultProductIllustration;
  patterns: readonly RegExp[];
}[] = ILLUSTRATION_RULES.map((rule) => ({
  imageUrl: rule.imageUrl,
  patterns: rule.keywords.map(buildKeywordPattern),
}));

/** Primeira ilustração cujas palavras-chave aparecem no texto normalizado. */
function findIllustrationByText(
  text: string
): DefaultProductIllustration | null {
  if (!text) return null;

  for (const rule of RULE_PATTERNS) {
    if (rule.patterns.some((pattern) => pattern.test(text))) {
      return rule.imageUrl;
    }
  }

  return null;
}

/**
 * Resolve a imagem de exibição de um produto.
 *
 * @returns A `image_url` cadastrada, a ilustração padrão correspondente ou
 *   `null` quando não há foto nem palavra-chave reconhecida (a UI decide o
 *   placeholder genérico).
 */
export function getProductImageUrl({
  imageUrl,
  categoryName,
  productName,
}: ProductImageInput): string | null {
  const photo = imageUrl?.trim();
  if (photo) return photo;

  const byCategory = findIllustrationByText(
    normalizeProductImageText(categoryName ?? "")
  );
  if (byCategory) return byCategory;

  return findIllustrationByText(normalizeProductImageText(productName ?? ""));
}

/**
 * Indica se a URL informada é uma das ilustrações padrão (e não uma foto
 * enviada pelo lojista). Útil para estilos/telemetria que dependam da origem
 * da imagem — nunca use este caminho para gravar `products.image_url`.
 */
export function isDefaultProductImage(url?: string | null): boolean {
  const value = url?.trim();
  return value ? DEFAULT_IMAGE_URLS.has(value) : false;
}

