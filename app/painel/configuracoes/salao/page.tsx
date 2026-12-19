import { ConfiguracoesSalao } from "./ConfiguracoesSalao";

/**
 * Rota `/painel/configuracoes/salao` (Server Component).
 *
 * Página **Salão** do grupo Configurações: modo garçom (PIN) e atalho para as
 * mesas. A rota é protegida pelo guard do layout do /painel; o seletor de loja
 * (super admin) e o card do modo garçom vivem no Client Component
 * <ConfiguracoesSalao>.
 */
export const instant = false;

export default function ConfiguracoesSalaoPage() {
  return <ConfiguracoesSalao />;
}
