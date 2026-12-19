import { ConfiguracoesLoja } from "./ConfiguracoesLoja";

/**
 * Rota `/painel/configuracoes/loja` (Server Component).
 *
 * Página **Loja** do grupo Configurações: dados públicos (nome, descrição,
 * link) + identidade visual (logo e banner). A rota é protegida pelo guard do
 * layout do /painel (o paywall libera o prefixo `/painel/configuracoes`); a
 * escolha da loja, o carregamento e o salvamento vivem no Client Component
 * <ConfiguracoesLoja>.
 */
export const instant = false;

export default function ConfiguracoesLojaPage() {
  return <ConfiguracoesLoja />;
}
