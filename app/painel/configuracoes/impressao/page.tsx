import { ConfiguracoesImpressao } from "./ConfiguracoesImpressao";

/**
 * Rota `/painel/configuracoes/impressao` (Server Component).
 *
 * Página **Impressão** do grupo Configurações: reaproveita o
 * <PrintSettingsCard> (bobina, setores, agente local, token e teste). A rota é
 * protegida pelo guard do layout do /painel; o seletor de loja (super admin) e
 * o card vivem no Client Component <ConfiguracoesImpressao>.
 */
export const instant = false;

export default function ConfiguracoesImpressaoPage() {
  return <ConfiguracoesImpressao />;
}
