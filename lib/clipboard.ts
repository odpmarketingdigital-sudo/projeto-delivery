/**
 * Cópia para a área de transferência.
 *
 * Módulo isomórfico (sem APIs de servidor): centraliza o uso de
 * `navigator.clipboard` com o fallback legado (`document.execCommand("copy")`)
 * para navegadores/contextos sem a Clipboard API (ex.: HTTP sem TLS). É usado
 * nos pontos em que o suporte precisa levar um identificador (ID da loja,
 * segredos, links) para fora do painel.
 */

/** Copia `value` para a área de transferência (no-op fora do navegador). */
export async function copyTextToClipboard(value: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  // Sem `document` (SSR): nada a copiar.
  if (typeof document === "undefined") return;

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "absolute";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  document.body.removeChild(textarea);
}
