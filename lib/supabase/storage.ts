import { createAdminClient } from "./server";

const PRODUCTS_BUCKET = "products";

/**
 * Trecho das URLs de Storage do bucket `products` (públicas, assinadas ou
 * autenticadas). Ex.:
 * `https://xyz.supabase.co/storage/v1/object/public/products/foto.webp`.
 */
const PRODUCTS_STORAGE_URL_PATTERN = new RegExp(
  `/storage/v1/object/(?:public|sign|authenticated)/${PRODUCTS_BUCKET}/`
);

/**
 * Indica se o valor aponta para um arquivo do bucket `products`.
 *
 * Somente arquivos do Storage podem ser removidos. Caminhos locais servidos
 * por `public/` (ex.: `/pastel.webp`, `/window.svg`, as ilustrações padrão de
 * produto), `data:` URLs e valores vazios são ignorados — eles não existem no
 * bucket e nunca são gravados em `products.image_url`.
 */
export function isProductsBucketFile(
  fileUrlOrName?: string | null
): boolean {
  const value = fileUrlOrName?.trim();
  if (!value) return false;
  if (value.startsWith("data:")) return false;
  if (PRODUCTS_STORAGE_URL_PATTERN.test(value)) return true;
  // Chave relativa dentro do bucket (ex.: "produtos/foto-123.webp").
  return value.startsWith(`${PRODUCTS_BUCKET}/`);
}

export async function deleteProductImageFromStorage(
  fileUrlOrName?: string | null
): Promise<void> {
  console.log("----------------------------------------");
  console.log(" [DEBUG STORAGE] Função deleteProductImageFromStorage chamada!");
  console.log(" [DEBUG STORAGE] Valor bruto recebido:", JSON.stringify(fileUrlOrName));

  if (!fileUrlOrName || typeof fileUrlOrName !== "string") {
    console.log(" [DEBUG STORAGE] Operação cancelada: Caminho vazio ou inválido.");
    return;
  }

  // Guarda: apenas arquivos do bucket `products` são removíveis. Isso impede
  // que caminhos locais (`/pastel.webp`) ou ilustrações padrão sejam enviados
  // ao Supabase Storage por engano.
  if (!isProductsBucketFile(fileUrlOrName)) {
    console.log(
      " [DEBUG STORAGE] Operação cancelada: o valor não pertence ao bucket `products`.",
      fileUrlOrName
    );
    console.log("----------------------------------------");
    return;
  }

  const adminClient = createAdminClient();
  let filePath = fileUrlOrName.trim().split("?")[0].split("#")[0];

  // Remove qualquer prefixo de Storage (público, assinado ou autenticado) ou a
  // própria chave do bucket, restando o caminho relativo do arquivo.
  const storagePrefix = PRODUCTS_STORAGE_URL_PATTERN.exec(filePath);
  if (storagePrefix) {
    filePath = filePath.slice(storagePrefix.index + storagePrefix[0].length);
    console.log(" [DEBUG STORAGE] Removido prefixo da URL. Caminho ajustado:", filePath);
  } else if (filePath.startsWith(`${PRODUCTS_BUCKET}/`)) {
    filePath = filePath.slice(`${PRODUCTS_BUCKET}/`.length);
    console.log(" [DEBUG STORAGE] Removido prefixo do bucket. Caminho ajustado:", filePath);
  }

  const fileName = filePath.split("/").pop()?.trim();
  if (!fileName) {
    console.log(" [DEBUG STORAGE] Nome do ficheiro inválido após o parse.");
    return;
  }

  const pathToRemove = filePath.includes("/") ? filePath : fileName;
  console.log(" [DEBUG STORAGE] Caminho final exato que será enviado ao Supabase remove():", pathToRemove);

  try {
    const { data, error } = await adminClient.storage
      .from(PRODUCTS_BUCKET)
      .remove([pathToRemove]);

    if (error) {
      console.error(" [DEBUG STORAGE ERROR] Erro retornado pelo Supabase Storage:", error);
    } else {
      console.log(" [DEBUG STORAGE SUCCESS] Supabase executou o remove com sucesso. Resposta:", data);
    }
  } catch (err) {
    console.error(" [DEBUG STORAGE CATCH] Erro crítico na execução:", err);
  }
  console.log("----------------------------------------");
}