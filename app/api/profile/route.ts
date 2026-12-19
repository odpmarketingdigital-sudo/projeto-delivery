import { NextResponse } from "next/server";
import { createAdminClient, createClient } from "@/lib/supabase/server";

/**
 * Perfil do usuário autenticado (`GET`/`PATCH /api/profile`).
 *
 * Alimenta a página `/painel/perfil`: mostra quem é o usuário da sessão
 * (nome, e-mail, papel e loja vinculada) e permite alterar o único campo
 * editável hoje — o **nome** exibido no painel (sidebar, saudações e e-mails).
 *
 * Segurança:
 *  - o usuário é sempre resolvido pela sessão dos cookies
 *    (`supabase.auth.getUser()`), nunca por um `id` enviado no corpo — então
 *    só dá para ler/alterar a própria conta;
 *  - as escritas usam a **service role** (`createAdminClient`) porque a tabela
 *    `profiles` não tem política de UPDATE garantida para o próprio usuário e
 *    o super admin precisa do mesmo caminho nas rotas de administração (ver
 *    `app/api/admin/update-user/route.ts`);
 *  - e-mail, papel e loja não são editáveis por aqui: papel/loja são
 *    atribuições administrativas (super admin) e o e-mail é a identidade de
 *    login no Supabase Auth.
 *
 * A troca de senha NÃO passa por esta rota: com a sessão ativa o próprio
 * navegador chama `supabase.auth.updateUser({ password })` (mesmo fluxo de
 * `/nova-senha`), e o reenvio do link usa `resetPasswordForEmail`.
 */

/** Tamanho máximo aceito para o nome exibido no painel. */
const MAX_NAME_LENGTH = 80;

/** Linha de `profiles` usada por esta rota (todas as colunas podem faltar). */
interface ProfileRow {
  id?: string | null;
  name?: string | null;
  email?: string | null;
  role?: string | null;
  establishment?: string | null;
}

/** Perfil devolvido ao cliente. */
interface SessionProfile {
  id: string;
  name: string;
  email: string;
  role: string;
  establishment: string | null;
  emailConfirmed: boolean;
}

/** Lê um metadado textual do `user_metadata`, se existir. */
function metaString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Resposta sempre sem cache: o perfil muda assim que o usuário salva. */
const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * GET /api/profile
 *
 * Devolve o perfil do usuário da sessão. `profiles` é a fonte primária; os
 * metadados do Auth entram como fallback (contas antigas sem linha na tabela,
 * mesmo critério do `AuthContext`).
 *
 * Resposta: `{ profile: { id, name, email, role, establishment, emailConfirmed } }`
 */
export async function GET() {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json(
      { error: "Não autenticado. Faça login para continuar." },
      { status: 401, headers: NO_STORE }
    );
  }

  const adminClient = createAdminClient();
  const { data } = await adminClient
    .from("profiles")
    .select("id, name, email, role, establishment")
    .eq("id", user.id)
    .maybeSingle();

  const profile = (data as ProfileRow | null) ?? null;

  const body: { profile: SessionProfile } = {
    profile: {
      id: user.id,
      name: profile?.name ?? metaString(user.user_metadata?.name) ?? "",
      email: profile?.email ?? user.email ?? "",
      role: profile?.role ?? metaString(user.user_metadata?.role) ?? "",
      establishment:
        profile?.establishment ??
        metaString(user.user_metadata?.establishment),
      emailConfirmed: Boolean(user.email_confirmed_at ?? user.confirmed_at),
    },
  };

  return NextResponse.json(body, { headers: NO_STORE });
}

/**
 * PATCH /api/profile
 *
 * Atualiza o nome do próprio usuário.
 *
 * Body: `{ name: string }`
 *  - grava em `profiles.name` (o que o painel exibe) e sincroniza
 *    `user_metadata.name` (fallback do `AuthContext` e dos e-mails
 *    transacionais), preservando os demais metadados;
 *  - se a gravação no Auth falhar, responde 207 com `warning` — o nome já foi
 *    salvo no perfil e não vale a pena desfazer por causa do metadado.
 */
export async function PATCH(request: Request) {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json(
      { error: "Não autenticado. Faça login para continuar." },
      { status: 401, headers: NO_STORE }
    );
  }

  let body: { name?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400, headers: NO_STORE }
    );
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";

  if (!name) {
    return NextResponse.json(
      { error: "Informe o seu nome." },
      { status: 400, headers: NO_STORE }
    );
  }

  if (name.length > MAX_NAME_LENGTH) {
    return NextResponse.json(
      { error: `O nome deve ter no máximo ${MAX_NAME_LENGTH} caracteres.` },
      { status: 400, headers: NO_STORE }
    );
  }

  const adminClient = createAdminClient();

  // 1) Nome exibido no painel (fonte primária lida pelo AuthContext).
  const { error: profileError } = await adminClient
    .from("profiles")
    .update({ name })
    .eq("id", user.id);

  if (profileError) {
    return NextResponse.json(
      { error: profileError.message || "Falha ao atualizar o perfil." },
      { status: 400, headers: NO_STORE }
    );
  }

  // 2) Metadados do Auth: espalha os existentes para não perder role/
  //    establishment/onboarding_complete.
  const { error: metaError } = await adminClient.auth.admin.updateUserById(
    user.id,
    {
      user_metadata: { ...(user.user_metadata ?? {}), name },
    }
  );

  const profile: SessionProfile = {
    id: user.id,
    name,
    email: user.email ?? "",
    role: metaString(user.user_metadata?.role) ?? "",
    establishment: metaString(user.user_metadata?.establishment),
    emailConfirmed: Boolean(user.email_confirmed_at ?? user.confirmed_at),
  };

  if (metaError) {
    return NextResponse.json(
      {
        success: true,
        warning:
          "Nome atualizado no perfil, mas não foi possível sincronizar os metadados da conta.",
        profile,
      },
      { status: 207, headers: NO_STORE }
    );
  }

  return NextResponse.json(
    { success: true, profile },
    { status: 200, headers: NO_STORE }
  );
}
