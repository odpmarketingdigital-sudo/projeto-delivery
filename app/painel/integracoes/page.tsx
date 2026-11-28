import { PainelIntegracoes } from "./PainelIntegracoes";

/**
 * Página de Integrações do /painel (Server Component).
 *
 * A rota é protegida pelo guard do layout do /painel; a escolha do
 * estabelecimento, os cards de integração e a configuração do webhook de
 * entregas vivem em <PainelIntegracoes> (Client Component).
 */
export const instant = false;

export default function PainelIntegracoesPage() {
  return <PainelIntegracoes />;
}
