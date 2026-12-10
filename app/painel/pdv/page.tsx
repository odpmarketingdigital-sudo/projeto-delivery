import { PainelPdv } from "./PainelPdv";

/**
 * PDV de balcão do /painel (Server Component).
 *
 * A rota é protegida pelo guard do layout do /painel; toda a interatividade
 * (cardápio, carrinho, desconto, pagamento, caixa e cupom térmico) vive em
 * <PainelPdv>.
 *
 * Diferente de `/painel/mesas`, o PDV **não** é liberado no modo garçom: o
 * middleware só permite `/painel/mesas` e `/painel/garcom` com o cookie ativo
 * (`lib/waiterMode.ts` → `isWaiterAllowedPanelPath`), e as escritas de
 * `POST /api/pdv/checkout` e `POST /api/cash-register` também ficam de fora de
 * `WAITER_API_PREFIXES`. Quem recebe dinheiro e imprime cupom é o caixa.
 */
export const instant = false;

export default function PainelPdvPage() {
  return <PainelPdv />;
}
