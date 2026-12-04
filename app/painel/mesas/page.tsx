import { cookies } from "next/headers";
import { WAITER_MODE_COOKIE, isWaiterModeActive } from "@/lib/waiterMode";
import { PainelMesas } from "./PainelMesas";

/**
 * Página de Mesas do /painel (Server Component).
 *
 * A rota é protegida pelo guard do layout do /painel; a interatividade (mapa de
 * mesas, sessões e lançamento de pedidos no salão) vive em <PainelMesas>.
 *
 * O cookie do **modo garçom** (`lib/waiterMode.ts`) é httpOnly, então só o
 * servidor sabe se o aparelho está restrito ao salão: o valor desce como prop e
 * esconde o cadastro de mesas (criar/gerar/renomear/excluir), que a API também
 * recusa nesse modo.
 */
export const instant = false;

export default async function PainelMesasPage() {
  const cookieStore = await cookies();
  const isWaiterMode = isWaiterModeActive(
    cookieStore.get(WAITER_MODE_COOKIE)?.value
  );

  return <PainelMesas isWaiterMode={isWaiterMode} />;
}
