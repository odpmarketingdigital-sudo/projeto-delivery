import { NextResponse, type NextRequest } from "next/server";
import { isAsaasWebhookPath } from "@/lib/asaasWebhookPaths";
import { updateSession } from "@/lib/supabase/middleware";

/**
 * Middleware raiz: delega a renovação de sessão e a proteção de rotas
 * do painel ao helper `updateSession`.
 *
 * Webhook do Asaas (`/api/asaas/webhook` e `/api/webhooks/asaas`) é público:
 * sai daqui com `NextResponse.next()` sem sequer instanciar o cliente do
 * Supabase. Um erro/redirect nesta camada faria o Asaas considerar a entrega
 * falha e pausar o webhook ("Interrompido").
 */
export async function middleware(request: NextRequest) {
  if (isAsaasWebhookPath(request.nextUrl.pathname)) {
    return NextResponse.next();
  }

  return updateSession(request);
}

export const config = {
  matcher: [
    /*
     * Aplica a todas as rotas exceto arquivos estáticos e imagens.
     * Mantém a sessão do Supabase sempre atualizada.
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
