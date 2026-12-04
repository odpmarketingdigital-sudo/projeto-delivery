import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/server";

/**
 * PIN do **Modo Garçom** (`public.establishment_waiter_pins`).
 *
 * O PIN nunca é gravado em texto: guardamos `scrypt$<salt>$<hash>` (salt
 * aleatório por loja, 32 bytes derivados). A verificação usa `timingSafeEqual`
 * para não vazar informação por tempo de resposta.
 *
 * A tabela tem RLS ligada e **nenhuma policy**: o anon/authenticated não lê nem
 * escreve nada; somente o Route Handler (service role) toca nestes dados. Por
 * isso o acesso passa sempre por este módulo, usado apenas no servidor.
 *
 * Migração: `supabase/migrations/20261203000001_create_establishment_waiter_pins.sql`.
 */

/** Nome da tabela (constante para não repetir strings). */
export const WAITER_PIN_TABLE = "establishment_waiter_pins";

/** Arquivo da migração — citado nas mensagens de erro quando falta schema. */
export const WAITER_PIN_MIGRATION_FILE =
  "20261203000001_create_establishment_waiter_pins.sql";

/** Algoritmo gravado no início do hash (permite migrar no futuro). */
const HASH_ALGORITHM = "scrypt";

/** Tamanho do salt e da chave derivada (bytes). */
const SALT_BYTES = 16;
const KEY_BYTES = 32;

/** Resultado de leitura/gravação do PIN. */
export type WaiterPinDbResult =
  | { ok: true; hash: string | null }
  | { ok: false; error: string; missingSchema: boolean };

/** Deriva o hash do PIN para gravação (`scrypt$salt$hash`, tudo em hex). */
export function hashWaiterPin(pin: string): string {
  const salt = randomBytes(SALT_BYTES);
  const derived = scryptSync(pin, salt, KEY_BYTES);
  return `${HASH_ALGORITHM}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/**
 * Confere o PIN contra o hash gravado.
 * Hash ausente/malformado sempre responde `false` (nunca lança).
 */
export function verifyWaiterPin(pin: string, storedHash: string | null): boolean {
  if (!storedHash) return false;

  const [algorithm, saltHex, hashHex] = storedHash.split("$");
  if (algorithm !== HASH_ALGORITHM || !saltHex || !hashHex) return false;

  let expected: Buffer;
  try {
    expected = Buffer.from(hashHex, "hex");
  } catch {
    return false;
  }
  if (expected.length === 0) return false;

  const derived = scryptSync(pin, Buffer.from(saltHex, "hex"), expected.length);
  return (
    derived.length === expected.length && timingSafeEqual(derived, expected)
  );
}

/** `true` quando o erro indica tabela ausente (migração ainda não executada). */
export function isWaiterPinSchemaMissing(
  message: string | null | undefined
): boolean {
  if (!message) return false;
  return /does not exist|could not find|schema cache|relation .* does not exist/i.test(
    message
  );
}

/** Mensagem padrão de migração pendente. */
export function waiterPinSchemaMessage(): string {
  return `Modo garçom indisponível: execute a migração ${WAITER_PIN_MIGRATION_FILE} no Supabase.`;
}

/** Lê o hash do PIN da loja (`null` quando ainda não foi cadastrado). */
export async function readWaiterPinHash(
  establishmentId: string
): Promise<WaiterPinDbResult> {
  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from(WAITER_PIN_TABLE)
    .select("establishment_id, pin_hash")
    .eq("establishment_id", establishmentId)
    .maybeSingle();

  if (error) {
    return {
      ok: false,
      error: isWaiterPinSchemaMissing(error.message)
        ? waiterPinSchemaMessage()
        : (error.message ?? "Falha ao carregar o PIN do modo garçom."),
      missingSchema: isWaiterPinSchemaMissing(error.message),
    };
  }

  const row = data as { pin_hash?: string | null } | null;
  return { ok: true, hash: row?.pin_hash ?? null };
}

/** Grava (cria ou substitui) o hash do PIN da loja. */
export async function saveWaiterPinHash(
  establishmentId: string,
  pin: string
): Promise<WaiterPinDbResult> {
  const adminClient = createAdminClient();
  const { error } = await adminClient.from(WAITER_PIN_TABLE).upsert(
    {
      establishment_id: establishmentId,
      pin_hash: hashWaiterPin(pin),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "establishment_id" }
  );

  if (error) {
    return {
      ok: false,
      error: isWaiterPinSchemaMissing(error.message)
        ? waiterPinSchemaMessage()
        : (error.message ?? "Falha ao salvar o PIN do modo garçom."),
      missingSchema: isWaiterPinSchemaMissing(error.message),
    };
  }

  return { ok: true, hash: null };
}

/** Remove o PIN da loja (desliga o modo garçom até cadastrar outro). */
export async function deleteWaiterPinHash(
  establishmentId: string
): Promise<{ ok: true } | { ok: false; error: string; missingSchema: boolean }> {
  const adminClient = createAdminClient();
  const { error } = await adminClient
    .from(WAITER_PIN_TABLE)
    .delete()
    .eq("establishment_id", establishmentId);

  if (error) {
    return {
      ok: false,
      error: isWaiterPinSchemaMissing(error.message)
        ? waiterPinSchemaMessage()
        : (error.message ?? "Falha ao remover o PIN do modo garçom."),
      missingSchema: isWaiterPinSchemaMissing(error.message),
    };
  }

  return { ok: true };
}
