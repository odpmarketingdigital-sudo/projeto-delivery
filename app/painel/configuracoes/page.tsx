import { redirect } from "next/navigation";

/**
 * Rota `/painel/configuracoes` — **compatibilidade**.
 *
 * Até a Fase 2 aqui vivia a tela monolítica de configurações. As seções viraram
 * páginas próprias no grupo Configurações da sidebar
 * (`/painel/configuracoes/{loja,horario,entrega,pagamentos,impressao}` +
 * `/painel/integracoes`), e esta raiz redireciona para a primeira delas
 * (**Loja**) para não quebrar favoritos, e-mails e links antigos.
 *
 * A antiga página `/painel/configuracoes/salao` foi removida (a Taxa de garçom
 * foi para Pagamentos) e hoje também só redireciona.
 *
 * A query string é preservada (`?establishment_id=...` de deep-links do super
 * admin, por exemplo): a rota de destino lê os mesmos parâmetros.
 */
export default async function ConfiguracoesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) query.append(key, item);
    } else {
      query.append(key, value);
    }
  }
  const search = query.toString();
  redirect(`/painel/configuracoes/loja${search ? `?${search}` : ""}`);
}
