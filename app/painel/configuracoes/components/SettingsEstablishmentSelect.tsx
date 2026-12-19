"use client";

import type { EstablishmentOption } from "@/app/painel/produtos/useEstablishment";

/**
 * Seletor de estabelecimento do **super admin** nas páginas de configurações.
 *
 * O admin de loja tem uma única loja (definida pela RLS) e não vê este campo —
 * as páginas só o renderizam quando `isSuperAdmin` é `true`. O markup repete o
 * padrão de `PainelIntegracoes` (label em caixa alta + `<select>` arredondado)
 * para manter as telas de configurações visualmente iguais.
 */
interface SettingsEstablishmentSelectProps {
  establishments: EstablishmentOption[];
  selectedId: string | null;
  isLoading: boolean;
  onSelect: (id: string) => void;
  /** `id` do campo (padrão `settings-establishment`), usado pelo `<label>`. */
  fieldId?: string;
}

export function SettingsEstablishmentSelect({
  establishments,
  selectedId,
  isLoading,
  onSelect,
  fieldId = "settings-establishment",
}: SettingsEstablishmentSelectProps) {
  return (
    <div>
      <label
        htmlFor={fieldId}
        className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
      >
        Estabelecimento
      </label>
      <select
        id={fieldId}
        value={selectedId ?? ""}
        onChange={(event) => onSelect(event.target.value)}
        disabled={isLoading || establishments.length === 0}
        className="min-w-56 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-amber-500 disabled:opacity-60"
      >
        {establishments.map((establishment) => (
          <option key={establishment.id} value={establishment.id}>
            {establishment.name}
          </option>
        ))}
      </select>
    </div>
  );
}
