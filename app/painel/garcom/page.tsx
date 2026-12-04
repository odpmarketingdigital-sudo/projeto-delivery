import { cookies } from "next/headers";
import { WAITER_MODE_COOKIE, isWaiterModeActive } from "@/lib/waiterMode";
import { WaiterGate } from "./WaiterGate";

/**
 * Entrada/saída do MODO GARÇOM (`/painel/garcom`).
 *
 * Rota liberada no modo restrito (ver `lib/waiterMode.ts`) justamente para o
 * garçom conseguir devolver o aparelho ao painel completo — o PIN é do
 * responsável da loja. O cookie httpOnly é lido aqui no servidor: a tela sabe
 * se está entrando ou saindo do modo antes do primeiro render.
 */
export const instant = false;

export default async function PainelGarcomPage() {
  const cookieStore = await cookies();
  const isWaiterMode = isWaiterModeActive(
    cookieStore.get(WAITER_MODE_COOKIE)?.value
  );

  return <WaiterGate isWaiterMode={isWaiterMode} />;
}
