import { createAdminClient } from "@/lib/supabase/server";
import {
  DEFAULT_SERVICE_FEE_PERCENT,
  normalizeServiceFeePercent,
} from "@/lib/tableBillSplit";

/**
 * Taxa de garçom da loja (`establishments.service_fee_percent`).
 *
 * Módulo de SERVIDOR (usa `createAdminClient`): é importado pelas rotas
 * `/api/establishment/service-fee`, `/api/tables/session` e
 * `/api/tables/payments`. O percentual configurado é apenas o valor SUGERIDO no
 * recebimento — quem decide cobrar (ou não) em cada pagamento é o operador, pelo
 * switch "Cobrar taxa de garçom" do modal de recebimento.
 *
 * Migração: `supabase/migrations/20261219000001_add_table_service_fee.sql`.
 * Bases sem a coluna continuam funcionando: leitura devolve o padrão do sistema
 * (`DEFAULT_SERVICE_FEE_PERCENT`) com `migrationRequired: true` e a gravação
 * devolve o SQL que falta.
 */

/** Arquivo da migração — citado nas mensagens de erro quando falta schema. */
export const SERVICE_FEE_MIGRATION_FILE =
  "20261219000001_add_table_service_fee.sql";

/** Estado lido do banco. */
export interface EstablishmentServiceFeeState {
  /** Percentual efetivo (0 desativa a taxa). */
  percent: number;
  /** `true` quando a coluna ainda não existe no banco. */
  migrationRequired: boolean;
}

/** Resultado da leitura/gravação do percentual. */
export type ServiceFeeDbResult =
  | { ok: true; state: EstablishmentServiceFeeState }
  | { ok: false; error: string; missingSchema: boolean };

/** `true` quando o erro do PostgREST é "coluna/tabela não existe". */
export function isServiceFeeSchemaMissing(
  message: string | null | undefined
): boolean {
  return /does not exist|could not find|schema cache/i.test(message ?? "");
}

/** SQL mínimo para criar a coluna (usado nas mensagens de erro de schema). */
export function serviceFeeMigrationSql(): string {
  return "alter table public.establishments add column if not exists service_fee_percent numeric(5,2) not null default 10;";
}

/** Normaliza o valor lido da coluna (`null`/ausente = padrão do sistema). */
function percentFromRow(row: { service_fee_percent?: unknown } | null): number {
  const raw = row?.service_fee_percent;
  if (raw === null || raw === undefined || raw === "") {
    return DEFAULT_SERVICE_FEE_PERCENT;
  }
  return normalizeServiceFeePercent(raw);
}

/** Lê o percentual configurado na loja. */
export async function readEstablishmentServiceFee(
  establishmentId: string
): Promise<ServiceFeeDbResult> {
  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("establishments")
    .select("service_fee_percent")
    .eq("id", establishmentId)
    .maybeSingle();

  if (error) {
    if (isServiceFeeSchemaMissing(error.message)) {
      return {
        ok: true,
        state: { percent: DEFAULT_SERVICE_FEE_PERCENT, migrationRequired: true },
      };
    }
    return {
      ok: false,
      error: error.message ?? "Falha ao carregar a taxa de garçom.",
      missingSchema: false,
    };
  }

  const row = data as { service_fee_percent?: unknown } | null;
  return {
    ok: true,
    state: { percent: percentFromRow(row), migrationRequired: false },
  };
}

/**
 * Percentual efetivo da loja para cálculo (fallback no padrão do sistema).
 *
 * Usado pelo recebimento de mesa e pela comanda: nunca lança — em erro de banco
 * o pagamento segue com o percentual padrão e o servidor revalida o valor
 * enviado pelo painel antes de gravar.
 */
export async function fetchEstablishmentServiceFeePercent(
  establishmentId: string
): Promise<number> {
  const result = await readEstablishmentServiceFee(establishmentId);
  return result.ok ? result.state.percent : DEFAULT_SERVICE_FEE_PERCENT;
}

/** Grava o percentual configurado (0 desativa a taxa). */
export async function saveEstablishmentServiceFeePercent(
  establishmentId: string,
  percent: number
): Promise<ServiceFeeDbResult> {
  const adminClient = createAdminClient();
  const normalized = normalizeServiceFeePercent(percent);
  const { error } = await adminClient
    .from("establishments")
    .update({ service_fee_percent: normalized })
    .eq("id", establishmentId);

  if (error) {
    const missingSchema = isServiceFeeSchemaMissing(error.message);
    return {
      ok: false,
      missingSchema,
      error: missingSchema
        ? `A coluna da taxa de garçom ainda não existe no banco. Execute no SQL Editor do Supabase: ${serviceFeeMigrationSql()}`
        : (error.message ?? "Falha ao salvar a taxa de garçom."),
    };
  }

  return {
    ok: true,
    state: { percent: normalized, migrationRequired: false },
  };
}
