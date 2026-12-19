import { NextResponse } from "next/server";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { sanitizePermissions, type PermissionKey } from "@/lib/permissions";
import { getOwnedEstablishmentId } from "@/lib/supabase/menuGuard";
import { createAdminClient, createClient } from "@/lib/supabase/server";

/**
 * Autorização das rotas `/api/team*` (Equipe e Permissões).
 *
 * Quem pode gerenciar a equipe de uma loja:
 *  - `super_admin` → qualquer loja (precisa informar `establishment_id`);
 *  - `admin` dono da loja (`establishments.user_id`) → apenas a própria loja;
 *  - `member` com a permissão `equipe` (e vínculo ativo) → apenas a própria
 *    loja, e só pode conceder/editar módulos que ele próprio possui (evita
 *    escalonamento de privilégio). A RLS de `establishment_members` continua
 *    restrita ao dono/super admin — a API roda com service role e repete a
 *    checagem aqui.
 *
 * Qualquer outro caso (sem sessão, papel `cliente`, membro sem a chave
 * `equipe`, loja de terceiros) recebe 401/403.
 */

/** Papel resolvido no servidor (metadados do JWT + `profiles`). */
type TeamRole = "super_admin" | "admin" | "member" | "cliente" | "unknown";

/** Ator autorizado a operar a equipe de uma loja. */
export interface TeamActor {
  user: User;
  role: TeamRole;
  isSuperAdmin: boolean;
  isOwner: boolean;
  establishmentId: string;
  /** Nome da loja (usado em `profiles`/`user_metadata` do novo membro). */
  establishmentName: string;
  /** `true` para admin dono e super admin (concedem qualquer permissão). */
  hasFullAccess: boolean;
  /** Permissões do próprio membro (vazio para admin/super admin). */
  permissions: PermissionKey[];
  /** O ator pode conceder/exigir esta lista de permissões? */
  canGrant: (permissions: readonly PermissionKey[]) => boolean;
}

export type TeamGuard =
  | { ok: true; actor: TeamActor }
  | { ok: false; response: NextResponse };

/** Mensagem padrão de 403 para quem não administra a loja. */
const TEAM_DENIED_MESSAGE =
  "Acesso negado. Apenas o administrador da loja pode gerenciar a equipe.";

/** Erro JSON pronto (sem cache). */
function errorResponse(message: string, status: number): NextResponse {
  return NextResponse.json(
    { error: message },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

/** `true` quando o valor é um dos papéis conhecidos. */
function isTeamRole(value: unknown): value is TeamRole {
  return (
    value === "super_admin" ||
    value === "admin" ||
    value === "member" ||
    value === "cliente"
  );
}

/** Papel textual do usuário: metadados do JWT primeiro, depois `profiles`. */
async function resolveRole(
  adminClient: SupabaseClient,
  user: User
): Promise<TeamRole> {
  const meta = user.user_metadata?.role;
  if (isTeamRole(meta)) return meta;

  const { data, error } = await adminClient
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .maybeSingle();

  if (error) return "unknown";

  const role = (data as { role?: unknown } | null)?.role;
  return isTeamRole(role) ? role : "unknown";
}

/** Loja + nome (usados no ator e na criação do membro). */
async function readEstablishment(
  adminClient: SupabaseClient,
  establishmentId: string
): Promise<{ id: string; name: string } | null> {
  const { data, error } = await adminClient
    .from("establishments")
    .select("id, name")
    .eq("id", establishmentId)
    .maybeSingle();

  if (error || !data) return null;

  const row = data as { id?: string; name?: string };
  if (!row.id) return null;
  return { id: row.id, name: typeof row.name === "string" ? row.name : "" };
}

/**
 * Resolve e autoriza o ator da requisição.
 *
 * @param requestedEstablishmentId `establishment_id` vindo da query/body.
 *   Obrigatório para `super_admin`; para admin/membro é opcional e, quando
 *   informado, precisa ser o da própria loja (senão 403).
 */
export async function requireTeamManager(
  requestedEstablishmentId: string | null
): Promise<TeamGuard> {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      ok: false,
      response: errorResponse(
        "Não autenticado. Faça login para continuar.",
        401
      ),
    };
  }

  const adminClient = createAdminClient();
  const role = await resolveRole(adminClient, user);
  const requested = requestedEstablishmentId?.trim() || null;

  // Super admin: gerencia qualquer loja (alvo explícito na requisição).
  if (role === "super_admin") {
    if (!requested) {
      return {
        ok: false,
        response: errorResponse(
          "Parâmetro establishment_id é obrigatório.",
          400
        ),
      };
    }

    const establishment = await readEstablishment(adminClient, requested);
    if (!establishment) {
      return {
        ok: false,
        response: errorResponse("Estabelecimento não encontrado.", 404),
      };
    }

    return {
      ok: true,
      actor: {
        user,
        role,
        isSuperAdmin: true,
        isOwner: true,
        establishmentId: establishment.id,
        establishmentName: establishment.name,
        hasFullAccess: true,
        permissions: [],
        canGrant: () => true,
      },
    };
  }

  // Admin dono da loja: sempre a própria loja, nunca a de terceiros.
  if (role === "admin") {
    const ownedId = await getOwnedEstablishmentId(user.id);
    if (!ownedId) {
      return {
        ok: false,
        response: errorResponse(
          "Sua conta não possui um estabelecimento associado.",
          403
        ),
      };
    }

    if (requested && requested !== ownedId) {
      return {
        ok: false,
        response: errorResponse(
          "Você não tem acesso a este estabelecimento.",
          403
        ),
      };
    }

    const establishment = await readEstablishment(adminClient, ownedId);
    if (!establishment) {
      return {
        ok: false,
        response: errorResponse("Estabelecimento não encontrado.", 404),
      };
    }

    return {
      ok: true,
      actor: {
        user,
        role,
        isSuperAdmin: false,
        isOwner: true,
        establishmentId: establishment.id,
        establishmentName: establishment.name,
        hasFullAccess: true,
        permissions: [],
        canGrant: () => true,
      },
    };
  }

  // Membro da equipe: só com a permissão `equipe` e vínculo ativo.
  if (role === "member") {
    const { data, error } = await adminClient
      .from("establishment_members")
      .select("establishment_id, permissions, active")
      .eq("user_id", user.id)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error("[team] falha ao ler o vínculo do membro", error, {
        userId: user.id,
      });
      return {
        ok: false,
        response: errorResponse(
          "Não foi possível validar o seu acesso agora. Tente novamente.",
          500
        ),
      };
    }

    const link = data as {
      establishment_id?: string | null;
      permissions?: unknown;
      active?: boolean | null;
    } | null;

    if (!link?.establishment_id || link.active === false) {
      return {
        ok: false,
        response: errorResponse(
          "Seu acesso está desativado. Fale com o administrador da loja.",
          403
        ),
      };
    }

    const permissions = sanitizePermissions(link.permissions);
    if (!permissions.includes("equipe")) {
      return {
        ok: false,
        response: errorResponse(
          "Você não tem permissão para gerenciar a equipe.",
          403
        ),
      };
    }

    if (requested && requested !== link.establishment_id) {
      return {
        ok: false,
        response: errorResponse(
          "Você não tem acesso a este estabelecimento.",
          403
        ),
      };
    }

    const establishment = await readEstablishment(
      adminClient,
      link.establishment_id
    );
    if (!establishment) {
      return {
        ok: false,
        response: errorResponse("Estabelecimento não encontrado.", 404),
      };
    }

    return {
      ok: true,
      actor: {
        user,
        role,
        isSuperAdmin: false,
        isOwner: false,
        establishmentId: establishment.id,
        establishmentName: establishment.name,
        hasFullAccess: false,
        permissions,
        canGrant: (candidate) =>
          candidate.every((key) => permissions.includes(key)),
      },
    };
  }

  return { ok: false, response: errorResponse(TEAM_DENIED_MESSAGE, 403) };
}

