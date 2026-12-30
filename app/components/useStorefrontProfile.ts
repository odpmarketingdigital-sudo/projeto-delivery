"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_BUSINESS_SEGMENT,
  getBusinessProfile,
  resolveBusinessSegment,
  type BusinessProfile,
  type BusinessSegment,
} from "@/lib/businessProfile";
import { createClient } from "@/lib/supabase/client";

/**
 * Perfil do negócio (nicho) da loja dona do `slug` nas telas públicas que NÃO
 * carregam o cardápio inteiro (`/api/menu`): histórico de pedidos
 * (`/[slug]/pedidos`) e acompanhamento (`/pedido/[id]`). A vitrine em si já
 * recebe o `business_segment` junto do cardápio e não precisa deste hook.
 *
 * A leitura é mínima — uma linha de `establishments` por slug — usando o
 * cliente público: a RLS `establishments_select_public` libera apenas lojas
 * `status = 'ativo'`, a mesma informação que a vitrine usa para trocar
 * "Cardápio" × "Catálogo" (barra inferior, título e textos de ajuda).
 *
 * Falhas (rede, slug desconhecido, loja inativa, base sem a coluna
 * `business_segment`) caem no perfil padrão `food_service` — os textos de
 * antes, sem bloquear nem piscar a tela.
 */
export function useStorefrontProfile(slug?: string | null): BusinessProfile {
  const normalizedSlug = slug?.trim() ?? "";
  const supabase = useMemo(() => createClient(), []);
  /** Estado resolvido para uma loja específica (evita vazar perfil de outra). */
  const [resolved, setResolved] = useState<{
    slug: string;
    segment: BusinessSegment;
  } | null>(null);
  // Descarta respostas fora de ordem (troca rápida de loja).
  const sequence = useRef(0);

  useEffect(() => {
    if (!normalizedSlug) return;
    const current = ++sequence.current;

    (async () => {
      const { data, error } = await supabase
        .from("establishments")
        .select("business_segment")
        .eq("slug", normalizedSlug)
        .eq("status", "ativo")
        .limit(1)
        .maybeSingle();

      if (current !== sequence.current) return;
      setResolved({
        slug: normalizedSlug,
        segment: error ? DEFAULT_BUSINESS_SEGMENT : resolveBusinessSegment(data),
      });
    })();
  }, [normalizedSlug, supabase]);

  const segment =
    resolved && resolved.slug === normalizedSlug
      ? resolved.segment
      : DEFAULT_BUSINESS_SEGMENT;

  return useMemo(() => getBusinessProfile(segment), [segment]);
}
