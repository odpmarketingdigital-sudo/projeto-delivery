import { ConfiguracoesPagamentos } from "./ConfiguracoesPagamentos";

/**
 * Rota `/painel/configuracoes/pagamentos` (Server Component).
 *
 * Página **Pagamentos** do grupo Configurações: Pix Direto, vale-refeição e
 * cartão de crédito/débito na entrega. A rota é protegida pelo guard do layout
 * do /painel; o seletor de loja (super admin), os cards e o salvamento vivem no
 * Client Component <ConfiguracoesPagamentos>.
 */
export const instant = false;

export default function ConfiguracoesPagamentosPage() {
  return <ConfiguracoesPagamentos />;
}
