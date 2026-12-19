import { ConfiguracoesEquipe } from "./ConfiguracoesEquipe";

/**
 * Rota `/painel/configuracoes/equipe` (Server Component).
 *
 * Página **Equipe** do grupo Configurações: cadastro dos membros da loja e dos
 * módulos que cada um pode abrir (evolução do antigo "Modo garçom"). A rota é
 * protegida pelo guard do layout do /painel e pelo middleware (membro sem a
 * permissão `equipe` é redirecionado ao primeiro módulo liberado); o seletor
 * de loja do super admin e a gestão vivem no Client Component
 * <ConfiguracoesEquipe>.
 */
export const instant = false;

export default function ConfiguracoesEquipePage() {
  return <ConfiguracoesEquipe />;
}
