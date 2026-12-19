"use client";

import { useEffect, useRef } from "react";

/**
 * Aviso de **alterações não salvas** ao tentar sair da página.
 *
 * Cobre os dois caminhos de saída do painel:
 *
 *  1. **fechar/recarregar a aba** → `beforeunload` (o navegador mostra o
 *     diálogo nativo "Deseja sair do site?");
 *  2. **navegar para outra tela do painel** → clique em qualquer `<a>` interno
 *     (a sidebar usa `<Link>`, que renderiza um `<a>`), interceptado na fase de
 *     captura do `document` antes do roteador do Next. O usuário confirma no
 *     `window.confirm`; se cancelar, a navegação é bloqueada.
 *
 * Ficam de fora: links externos, `target="_blank"`, âncoras (`#...`), downloads,
 * `mailto:`/`tel:`, cliques com modificador (Ctrl/Cmd/Shift/Alt) e o próprio link
 * da rota atual.
 *
 * Limitação conhecida: o botão "voltar" do navegador (`popstate`) não é
 * interceptado — controlar isso no App Router exige empurrar um estado no
 * histórico a cada alteração, o que atrapalha a navegação normal. O
 * `beforeunload` continua valendo para recarregamentos e fechamento da aba.
 */
export function useUnsavedChangesGuard(isDirty: boolean): void {
  // Ref sempre com o valor mais recente: os listeners são registrados uma vez
  // por estado "dirty" e não podem capturar um `isDirty` antigo.
  const isDirtyRef = useRef(isDirty);
  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  useEffect(() => {
    if (!isDirty) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current) return;
      event.preventDefault();
      // Necessário em navegadores antigos (Chrome/Edge/Firefox antigos).
      event.returnValue = "";
    };

    const handleDocumentClick = (event: MouseEvent) => {
      if (!isDirtyRef.current) return;
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }

      const target = event.target as Element | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;

      const href = anchor.getAttribute("href") ?? "";
      if (!href || href.startsWith("#")) return;
      if (/^(mailto|tel):/i.test(href)) return;

      let url: URL;
      try {
        url = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      // Mesma rota (ex.: link do item ativo) não tira o usuário da página.
      if (url.pathname === window.location.pathname) return;

      const confirmed = window.confirm(
        "Há alterações não salvas nesta página. Deseja sair mesmo assim?"
      );
      if (confirmed) return;

      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    document.addEventListener("click", handleDocumentClick, true);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      document.removeEventListener("click", handleDocumentClick, true);
    };
  }, [isDirty]);
}
