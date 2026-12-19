import { PainelPerfil } from "./PainelPerfil";

/**
 * Rota `/painel/perfil` (Server Component).
 *
 * Página **Meu perfil** do painel: dados da conta logada (nome editável,
 * e-mail, papel e loja vinculada), troca de senha e saída da sessão. O acesso
 * principal é o card do usuário no rodapé da sidebar (logo acima de "Sair").
 *
 * A rota é protegida pelo guard do layout do /painel (sessão + e-mail
 * confirmado + assinatura) e não pertence a `/painel/admin/*`, então vale para
 * admin de loja e super admin. O conteúdo interativo vive no Client Component
 * <PainelPerfil>.
 */
export const instant = false;

export default function PerfilPage() {
  return <PainelPerfil />;
}
