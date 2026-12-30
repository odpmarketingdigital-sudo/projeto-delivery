import { redirect } from "next/navigation";

/**
 * Rota `/painel/configuracoes/salao` — **compatibilidade**.
 *
 * A antiga tela **Salão** foi removida e seu conteúdo foi consolidado:
 *  - a **Taxa de garçom** (`ServiceFeeCard`) passou para
 *    `/painel/configuracoes/pagamentos`;
 *  - o cadastro de mesas, QR Codes e comanda vive em `/painel/mesas`;
 *  - a gestão de acessos (equipe) vive em `/painel/configuracoes/equipe`.
 *
 * Esta rota redireciona para **Pagamentos** (preservando a query string, como
 * a raiz `/painel/configuracoes`) para não quebrar favoritos, e-mails e links
 * antigos — em vez de devolver um 404 seco.
 */
export default async function ConfiguracoesSalaoPage({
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
  redirect(`/painel/configuracoes/pagamentos${search ? `?${search}` : ""}`);
}
