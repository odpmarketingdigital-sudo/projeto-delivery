/**
 * Regras de nome ao duplicar um produto do cardápio.
 *
 * Fica isolado da rota `POST /api/products/duplicate` por ser uma regra pura
 * (sem dependências de servidor/cliente), o que facilita testes e reutilização
 * em fluxos futuros de importação/cópia em lote.
 */

/** Sufixo do nome da cópia (ex.: "Pastel de Carne (Cópia)"). */
export const COPY_SUFFIX = " (Cópia)";

/** Limite de variações tentadas ("(Cópia 2)", "(Cópia 3)"…). */
export const MAX_COPY_NAME_ATTEMPTS = 50;

/** Tamanho máximo do nome gerado (mantém o cardápio legível). */
export const MAX_COPY_NAME_LENGTH = 140;

/** Corta o nome-base para caber junto do sufixo, respeitando o limite. */
export function clipName(value: string, suffixLength: number): string {
  const room = Math.max(1, MAX_COPY_NAME_LENGTH - suffixLength);
  return value.slice(0, room).trim();
}

/**
 * Nome da cópia que ainda não existe na loja (comparação sem diferenciar
 * maiúsculas/minúsculas). Retorna `null` quando todas as variações estão em uso.
 *
 * `taken` deve conter os nomes já cadastrados em minúsculas.
 */
export function buildCopyName(
  originalName: string,
  taken: ReadonlySet<string>
): string | null {
  const stem = originalName.trim() || "Produto";

  const first = `${clipName(stem, COPY_SUFFIX.length)}${COPY_SUFFIX}`;
  if (!taken.has(first.toLowerCase())) return first;

  for (let index = 2; index <= MAX_COPY_NAME_ATTEMPTS; index += 1) {
    const suffix = ` (Cópia ${index})`;
    const candidate = `${clipName(stem, suffix.length)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }

  return null;
}
