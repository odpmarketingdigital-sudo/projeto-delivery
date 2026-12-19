import { ConfiguracoesHorario } from "./ConfiguracoesHorario";

/**
 * Rota `/painel/configuracoes/horario` (Server Component).
 *
 * Página **Horário de funcionamento** do grupo Configurações: dias ativos e
 * horários de abertura/fechamento da loja (`establishments.opening_hours`). A
 * rota é protegida pelo guard do layout do /painel; o seletor de loja
 * (super admin), o formulário e o salvamento vivem no Client Component
 * <ConfiguracoesHorario>.
 */
export const instant = false;

export default function ConfiguracoesHorarioPage() {
  return <ConfiguracoesHorario />;
}
