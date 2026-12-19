"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { Establishment } from "@/lib/types";

/**
 * Carrega o registro completo da loja (`establishments` → `select("*")`) para
 * as páginas de `/painel/configuracoes/*`.
 *
 * Cada seção virou uma página própria, mas todas leem o mesmo registro e
 * gravam por `PUT /api/establishment` — este hook concentra a leitura para não
 * repetir a consulta/RPS em seis telas.
 *
 * O estado segue o padrão de carregamento já usado no painel: nada de
 * `setState` síncrono no efeito, e o "carregando" é **derivado** da chave do
 * carregamento (`${id}:${tentativa}`) comparada com a chave atual. Assim, ao
 * trocar de loja (super admin) ou pedir "Tentar novamente", a tela entra em
 * loading sem precisar zerar o estado anterior na mão.
 *
 * `applySaved` espelha no estado local o que a API devolveu no PUT — evita um
 * re-SELECT depois de salvar e mantém a comparação de "alterações não salvas"
 * coerente com o banco.
 */
export interface UseEstablishmentSettingsResult {
  /** Registro da loja selecionada (null enquanto carrega ou em erro). */
  establishment: Establishment | null;
  /** `true` enquanto a loja selecionada ainda não terminou de carregar. */
  isLoading: boolean;
  /** Mensagem de erro de leitura (null quando a loja carregou). */
  loadError: string | null;
  /** Mescla no estado local o registro devolvido por `PUT /api/establishment`. */
  applySaved: (patch: Partial<Establishment>) => void;
  /** Refaz a leitura (botão "Tentar novamente"). */
  reload: () => void;
}

interface SettingsLoadState {
  /** Chave do carregamento (`${establishmentId}:${tentativa}`). */
  key: string;
  data: Establishment | null;
  error: string | null;
}

const EMPTY_LOAD_STATE: SettingsLoadState = { key: "", data: null, error: null };

export function useEstablishmentSettings(
  establishmentId: string | null
): UseEstablishmentSettingsResult {
  const supabase = useMemo(() => createClient(), []);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<SettingsLoadState>(EMPTY_LOAD_STATE);

  const loadKey = establishmentId ? `${establishmentId}:${attempt}` : "";

  useEffect(() => {
    if (!establishmentId) return;

    let active = true;
    const key = `${establishmentId}:${attempt}`;

    (async () => {
      // `select("*")` é tolerante a colunas ainda não migradas (description,
      // opening_hours etc.) — a tela continua abrindo em bases legadas.
      const { data, error } = await supabase
        .from("establishments")
        .select("*")
        .eq("id", establishmentId)
        .single();

      if (!active) return;

      if (error || !data) {
        setState({
          key,
          data: null,
          error: "Não foi possível carregar os dados da loja selecionada.",
        });
        return;
      }

      setState({ key, data: data as Establishment, error: null });
    })();

    return () => {
      active = false;
    };
  }, [attempt, establishmentId, supabase]);

  /** `true` quando o estado guardado corresponde à loja/tentativa atuais. */
  const isCurrent = Boolean(establishmentId) && state.key === loadKey;

  const applySaved = useCallback((patch: Partial<Establishment>) => {
    setState((prev) =>
      prev.data ? { ...prev, data: { ...prev.data, ...patch } } : prev
    );
  }, []);

  const reload = useCallback(() => setAttempt((prev) => prev + 1), []);

  return {
    establishment: isCurrent ? state.data : null,
    isLoading: Boolean(establishmentId) && !isCurrent,
    loadError: isCurrent ? state.error : null,
    applySaved,
    reload,
  };
}
