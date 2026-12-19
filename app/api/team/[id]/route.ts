import { NextResponse } from "next/server";
import { isPermissionKey, sanitizePermissions } from "@/lib/permissions";
import { createAdminClient } from "@/lib/supabase/server";
import { requireTeamManager } from "@/lib/supabase/teamGuard";
import {
  readTeamMember,
  TEAM_DEFAULT_ROLE_LABEL,
  TEAM_NAME_MAX_LENGTH,
  TEAM_ROLE_LABEL_MAX_LENGTH,
} from "@/lib/team";

/**
 * Equipe e Permissões — `/api/team/[id]`.
 *
 * PATCH  → atualiza nome, cargo (`role_label`), permissões e/ou `active`.
 * DELETE → **desativa** o membro (`active = false`, sem apagar a conta nem o
 *          histórico de pedidos). Com `?purge=1` remove o vínculo e devolve a
 *          conta ao papel `cliente` (a conta Auth continua existindo).
 *
 * Autorização: `requireTeamManager` (admin dono, super admin ou membro com a
 * permissão `equipe`; este último só concede módulos que já possui). O membro
 * alvo precisa pertencer à loja do ator — qualquer outro id responde 404.
 *
 * Atualizações refletidas fora de `establishment_members` (best effort):
 *  - nome → `profiles.name` e `user_metadata.name`;
 *  - `active` → `profiles.status` (`ativo`/`inativo`).
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Colunas devolvidas nas atualizações. */
const MEMBER_COLUMNS =
  "id, user_id, name, email, role_label, permissions, active, created_at, updated_at";

/** Erro JSON padronizado (sem cache). */
function fail(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE });
}

/** Contexto de rota dinâmica (Next 15: `params` é uma Promise). */
type TeamMemberRouteContext = { params: Promise<{ id: string }> };

/** Corpo aceito no PATCH. */
interface TeamPatchBody {
  establishment_id?: unknown;
  name?: unknown;
  role_label?: unknown;
  permissions?: unknown;
  active?: unknown;
}

/** Papel da linha de `establishment_members` antes da atualização. */
interface MemberSnapshot {
  id: string;
  user_id: string;
  name: string;
  role_label: string;
  permissions: unknown;
  active: boolean;
}

/** Busca o vínculo garantindo que ele pertence à loja do ator. */
async function loadMember(
  adminClient: ReturnType<typeof createAdminClient>,
  memberId: string,
  establishmentId: string
): Promise<{ member: MemberSnapshot } | { response: NextResponse }> {
  const { data, error } = await adminClient
    .from("establishment_members")
    .select("id, user_id, name, role_label, permissions, active")
    .eq("id", memberId)
    .eq("establishment_id", establishmentId)
    .maybeSingle();

  if (error) {
    console.error("[team] falha ao carregar o membro", error, {
      memberId,
      establishmentId,
    });
    return { response: fail("Não foi possível carregar o membro agora.", 500) };
  }

  const row = data as MemberSnapshot | null;
  if (!row?.id) {
    return { response: fail("Membro não encontrado nesta loja.", 404) };
  }

  return { member: row };
}

/** Sincroniza o nome do membro em `profiles` e `user_metadata` (best effort). */
async function syncMemberName(
  adminClient: ReturnType<typeof createAdminClient>,
  userId: string,
  name: string
): Promise<void> {
  const { error: profileError } = await adminClient
    .from("profiles")
    .update({ name })
    .eq("id", userId);

  if (profileError) {
    console.error("[team] falha ao sincronizar o nome no perfil", profileError, {
      userId,
    });
  }

  try {
    const { data: authUser } = await adminClient.auth.admin.getUserById(userId);
    await adminClient.auth.admin.updateUserById(userId, {
      user_metadata: {
        ...(authUser.user?.user_metadata ?? {}),
        name,
      },
    });
  } catch (metadataError) {
    console.error("[team] falha ao sincronizar o nome nos metadados", metadataError, {
      userId,
    });
  }
}

/** PATCH — atualiza nome, cargo, permissões e/ou status do membro. */
export async function PATCH(request: Request, context: TeamMemberRouteContext) {
  const { id } = await context.params;

  let body: TeamPatchBody;
  try {
    body = (await request.json()) as TeamPatchBody;
  } catch {
    return fail("Corpo da requisição inválido (JSON esperado).", 400);
  }

  const guard = await requireTeamManager(
    typeof body.establishment_id === "string" ? body.establishment_id : null
  );
  if (!guard.ok) return guard.response;
  const actor = guard.actor;

  const adminClient = createAdminClient();
  const loaded = await loadMember(adminClient, id, actor.establishmentId);
  if ("response" in loaded) return loaded.response;
  const existing = loaded.member;

  /* ------------------------------ Validação ------------------------------ */

  const update: {
    name?: string;
    role_label?: string;
    permissions?: string[];
    active?: boolean;
  } = {};

  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return fail("Informe o nome do membro.", 400);
    if (name.length > TEAM_NAME_MAX_LENGTH) {
      return fail(
        `O nome deve ter no máximo ${TEAM_NAME_MAX_LENGTH} caracteres.`,
        400
      );
    }
    update.name = name;
  }

  if (body.role_label !== undefined) {
    const roleLabel =
      typeof body.role_label === "string" ? body.role_label.trim() : "";
    if (roleLabel.length > TEAM_ROLE_LABEL_MAX_LENGTH) {
      return fail(
        `O cargo deve ter no máximo ${TEAM_ROLE_LABEL_MAX_LENGTH} caracteres.`,
        400
      );
    }
    update.role_label = roleLabel || TEAM_DEFAULT_ROLE_LABEL;
  }

  if (body.permissions !== undefined) {
    if (!Array.isArray(body.permissions) || body.permissions.length === 0) {
      return fail("Selecione ao menos um módulo para o membro.", 400);
    }
    if (!body.permissions.every((item) => isPermissionKey(item))) {
      return fail("Há permissões inválidas na lista enviada.", 400);
    }
    const permissions = sanitizePermissions(body.permissions);
    if (permissions.length === 0) {
      return fail("Selecione ao menos um módulo para o membro.", 400);
    }
    if (!actor.canGrant(permissions)) {
      return fail(
        "Você não pode conceder módulos que não estão liberados para você.",
        403
      );
    }
    update.permissions = permissions;
  }

  if (body.active !== undefined) {
    if (typeof body.active !== "boolean") {
      return fail("O campo 'active' deve ser booleano.", 400);
    }
    // Reativar um membro exige ao menos um módulo liberado (o banco aceita
    // lista vazia, mas o painel não teria para onde levá-lo).
    const nextPermissions =
      update.permissions ?? sanitizePermissions(existing.permissions);
    if (body.active && nextPermissions.length === 0) {
      return fail(
        "Selecione ao menos um módulo antes de reativar o membro.",
        400
      );
    }
    update.active = body.active;
  }

  if (Object.keys(update).length === 0) {
    return fail("Informe ao menos um campo para atualizar.", 400);
  }

  /* ------------------------------ Persistência ---------------------------- */

  const { data: updated, error: updateError } = await adminClient
    .from("establishment_members")
    .update(update)
    .eq("id", id)
    .eq("establishment_id", actor.establishmentId)
    .select(MEMBER_COLUMNS)
    .single();

  if (updateError || !updated) {
    console.error("[team] falha ao atualizar o membro", updateError, {
      memberId: id,
      establishmentId: actor.establishmentId,
    });
    return fail(
      updateError?.message || "Não foi possível atualizar o membro.",
      500
    );
  }

  // Reflexos fora de `establishment_members` (best effort: o vínculo já foi
  // salvo; uma falha aqui não desfaz a atualização).
  if (update.name) {
    await syncMemberName(adminClient, existing.user_id, update.name);
  }
  if (update.active !== undefined) {
    const { error: profileError } = await adminClient
      .from("profiles")
      .update({ status: update.active ? "ativo" : "inativo" })
      .eq("id", existing.user_id);
    if (profileError) {
      console.error(
        "[team] falha ao atualizar o status no perfil",
        profileError,
        { userId: existing.user_id }
      );
    }
  }

  return NextResponse.json(
    { member: readTeamMember(updated) },
    { status: 200, headers: NO_STORE }
  );
}

/**
 * DELETE — desativa o membro (padrão) ou remove o vínculo (`?purge=1`).
 *
 * Em nenhum dos casos a conta Auth é apagada nem o histórico de pedidos da loja
 * é tocado. Desativado, o membro continua existindo e pode ser reativado pelo
 * PATCH (`active: true`); com `purge=1`, o vínculo some e a conta volta ao papel
 * `cliente` (sem acesso ao painel).
 */
export async function DELETE(
  request: Request,
  context: TeamMemberRouteContext
) {
  const { id } = await context.params;
  const params = new URL(request.url).searchParams;

  const guard = await requireTeamManager(params.get("establishment_id"));
  if (!guard.ok) return guard.response;
  const actor = guard.actor;

  const adminClient = createAdminClient();
  const loaded = await loadMember(adminClient, id, actor.establishmentId);
  if ("response" in loaded) return loaded.response;
  const existing = loaded.member;

  const purge = params.get("purge") === "1";

  if (!purge) {
    // Desativação (soft delete): perde as permissões, mantém o cadastro.
    const { data: updated, error: updateError } = await adminClient
      .from("establishment_members")
      .update({ active: false })
      .eq("id", id)
      .eq("establishment_id", actor.establishmentId)
      .select(MEMBER_COLUMNS)
      .single();

    if (updateError || !updated) {
      console.error("[team] falha ao desativar o membro", updateError, {
        memberId: id,
        establishmentId: actor.establishmentId,
      });
      return fail(
        updateError?.message || "Não foi possível desativar o membro.",
        500
      );
    }

    const { error: profileError } = await adminClient
      .from("profiles")
      .update({ status: "inativo" })
      .eq("id", existing.user_id);
    if (profileError) {
      console.error(
        "[team] falha ao atualizar o status no perfil",
        profileError,
        { userId: existing.user_id }
      );
    }

    return NextResponse.json(
      {
        member: readTeamMember(updated),
        deactivated: true,
        message: "Membro desativado. O histórico de pedidos foi preservado.",
      },
      { status: 200, headers: NO_STORE }
    );
  }

  // Remoção definitiva do vínculo (conta Auth continua existindo).
  const { error: deleteError } = await adminClient
    .from("establishment_members")
    .delete()
    .eq("id", id)
    .eq("establishment_id", actor.establishmentId);

  if (deleteError) {
    console.error("[team] falha ao remover o vínculo do membro", deleteError, {
      memberId: id,
      establishmentId: actor.establishmentId,
    });
    return fail(
      deleteError.message || "Não foi possível remover o membro.",
      500
    );
  }

  // Devolve a conta ao papel `cliente` (somente se ainda era `member`).
  const { error: profileError } = await adminClient
    .from("profiles")
    .update({ role: "cliente", status: "inativo" })
    .eq("id", existing.user_id)
    .eq("role", "member");
  if (profileError) {
    console.error("[team] falha ao rebaixar o perfil do membro", profileError, {
      userId: existing.user_id,
    });
  }

  try {
    const { data: authUser } = await adminClient.auth.admin.getUserById(
      existing.user_id
    );
    await adminClient.auth.admin.updateUserById(existing.user_id, {
      user_metadata: {
        ...(authUser.user?.user_metadata ?? {}),
        role: "cliente",
      },
    });
  } catch (metadataError) {
    console.error(
      "[team] falha ao rebaixar os metadados do membro",
      metadataError,
      { userId: existing.user_id }
    );
  }

  return NextResponse.json(
    {
      removed: true,
      message: "Vínculo removido. A conta continua existindo, sem acesso ao painel.",
    },
    { status: 200, headers: NO_STORE }
  );
}


