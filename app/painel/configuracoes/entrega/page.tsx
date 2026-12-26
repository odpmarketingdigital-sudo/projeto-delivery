import { ConfiguracoesEntrega } from "./ConfiguracoesEntrega";

/**
 * Rota `/painel/configuracoes/entrega` (Server Component).
 *
 * Página **Entrega e Frete** do grupo Configurações: modelo de frete, taxas,
 * raio, previsão de entrega, endereço/origem geocodificada, pedido mínimo e
 * taxa de retorno no pagamento na entrega (maquininha/dinheiro). A rota é
 * protegida pelo guard do layout do /painel; o seletor de loja (super admin),
 * o formulário e o salvamento vivem no Client Component
 * <ConfiguracoesEntrega>.
 */
export const instant = false;

export default function ConfiguracoesEntregaPage() {
  return <ConfiguracoesEntrega />;
}
