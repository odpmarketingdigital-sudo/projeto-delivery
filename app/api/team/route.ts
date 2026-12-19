import { NextResponse } from "next/server";
import {
  isPermissionKey,
  sanitizePermissions,
} from "@/lib/permissions";
import { createAdminClient } from "@/lib/supabase/server";
import { requireTeamManager } from "@/lib/supabase/teamGuard";
import {
  isValidTeamEmail,
  readTeamMember,
  TEAM_DEFAULT_ROLE_LABEL,
  TEAM_NAME_MAX_LENGTH,
  TEAM_PASSWORD_MAX_LENGTH,
  TEAM_PASSWORD_MIN_LENGTH,
  TEAM_ROLE_LABEL_MAX_LENGTH,
} from "@/lib/team";

/**
 * Equipe e Permissões — `/api/team`.
 *
 * GET  /api/team?establishment_id=… → lista os membros da loja.
 * POST /api/team                    → cria um membro (conta no Supabase Auth
 *                                     com senha inicial definida pelo dono +
 *                                     vínculo em `establishment_members`).
 *
 * Autorização (ver `lib/supabase/teamGuard.ts`):
 *  - `super_admin` → qualquer loja (exige `establishment_id`);
 *  - `admin` dono da loja → sempre a própria loja (ignora o body);
 *  - `member` com a permissão `equipe` → própria loja, só concede módulos que
 *    ele próprio possui;
 *  - qualquer outro → 401/403.
 *
 * A resposta nunca inclui senha; as escritas usam a service role (bypass de
 * RLS) depois da checagem acima. Membro inativo continua existindo (histórico
 * de pedidos preservado), apenas perde as permissões.
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Erro JSON padronizado (sem cache). */
function fail(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE });
}

/** Corpo aceito no POST (todos validados abaixo). */
interface TeamCreateBody {
  establishment_id?: unknown;
  name?: unknown;
  email?: unknown;
  password?: unknown;
  role_label?: unknown;
  permissions?: unknown;
}

/** Colunas devolvidas pela listagem/criação. */
const MEMBER_COLUMNS =
  "id, user_id, name, email, role_label, permissions, active, created_at, updated_at";

/** GET — membros da equipe da loja (mais antigos primeiro). */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const guard = await requireTeamManager(params.get("establishment_id"));
  if (!guard.ok) return guard.response;

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("establishment_members")
    .select(MEMBER_COLUMNS)
    .eq("establishment_id", guard.actor.establishmentId)
    .order("created_at", { ascending: true });

  if (error) {
    console.error("[team] falha ao listar a equipe", error, {
      establishmentId: guard.actor.establishmentId,
    });
    const migrationPending =
      /establishment_members/i.test(error.message ?? "") &&
      /(does not exist|could not find|relation)/i.test(error.message ?? "");
    return fail(
      migrationPending
        ? "A tabela de equipe ainda não existe no banco. Execute a migração 20261218000001_create_establishment_members.sql no SQL Editor do Supabase."
        : "Não foi possível carregar a equipe agora.",
      500
    );
  }

  const members = (Array.isArray(data) ? data : [])
    .map(readTeamMember)
    .filter((member): member is NonNullable<typeof member> => member !== null);

  return NextResponse.json(
    { members, establishmentId: guard.actor.establishmentId },
    { headers: NO_STORE }
  );
}

/** POST — cria a conta do membro e o vínculo com a loja. */
export async function POST(request: Request) {
  let body: TeamCreateBody;
  try {
    body = (await request.json()) as TeamCreateBody;
  } catch {
    return fail("Corpo da requisição inválido (JSON esperado).", 400);
  }

  const guard = await requireTeamManager(
    typeof body.establishment_id === "string" ? body.establishment_id : null
  );
  if (!guard.ok) return guard.response;
  const actor = guard.actor;

  /* ------------------------------ Validação ------------------------------ */

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email =
    typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const roleLabelRaw =
    typeof body.role_label === "string" ? body.role_label.trim() : "";
  const roleLabel = roleLabelRaw || TEAM_DEFAULT_ROLE_LABEL;

  if (!name) return fail("Informe o nome do membro.", 400);
  if (name.length > TEAM_NAME_MAX_LENGTH) {
    return fail(
      `O nome deve ter no máximo ${TEAM_NAME_MAX_LENGTH} caracteres.`,
      400
    );
  }
  if (!email || !isValidTeamEmail(email)) {
    return fail("Informe um e-mail válido para o membro.", 400);
  }
  if (!password) {
    return fail("Defina uma senha inicial para o membro.", 400);
  }
  if (password.length < TEAM_PASSWORD_MIN_LENGTH) {
    return fail(
      `A senha inicial deve ter ao menos ${TEAM_PASSWORD_MIN_LENGTH} caracteres.`,
      400
    );
  }
  if (password.length > TEAM_PASSWORD_MAX_LENGTH) {
    return fail(
      `A senha inicial deve ter no máximo ${TEAM_PASSWORD_MAX_LENGTH} caracteres.`,
      400
    );
  }
  if (roleLabel.length > TEAM_ROLE_LABEL_MAX_LENGTH) {
    return fail(
      `O cargo deve ter no máximo ${TEAM_ROLE_LABEL_MAX_LENGTH} caracteres.`,
      400
    );
  }

  const rawPermissions = body.permissions;
  if (!Array.isArray(rawPermissions) || rawPermissions.length === 0) {
    return fail("Selecione ao menos um módulo para o membro.", 400);
  }
  if (!rawPermissions.every((item) => isPermissionKey(item))) {
    return fail("Há permissões inválidas na lista enviada.", 400);
  }
  const permissions = sanitizePermissions(rawPermissions);
  if (permissions.length === 0) {
    return fail("Selecione ao menos um módulo para o membro.", 400);
  }
  if (!actor.canGrant(permissions)) {
    return fail(
      "Você não pode conceder módulos que não estão liberados para você.",
      403
    );
  }

  /* ------------------------------ Persistência ---------------------------- */

  const adminClient = createAdminClient();

  // 1) Conta no Supabase Auth (o trigger handle_new_user cria o profile).
  const { data: created, error: createError } =
    await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        name,
        role: "member",
        establishment: actor.establishmentName,
        establishment_id: actor.establishmentId,
      },
    });

  if (createError || !created.user) {
    const message = createError?.message ?? "";
    const alreadyExists = /already|registered|exists/i.test(message);
    console.warn("[team] falha ao criar a conta do membro", {
      establishmentId: actor.establishmentId,
      code: (createError as { code?: string } | null)?.code,
    });
    return fail(
      alreadyExists
        ? "Este e-mail já possui uma conta na plataforma. Use outro e-mail para o membro."
        : message || "Não foi possível criar a conta do membro.",
      alreadyExists ? 409 : 400
    );
  }

  const userId = created.user.id;

  /** Reverte a conta Auth quando o vínculo/perfil falha (best effort). */
  const rollbackUser = async () => {
    try {
      await adminClient.auth.admin.deleteUser(userId);
    } catch (rollbackError) {
      console.error("[team] falha ao reverter a conta do membro", rollbackError, {
        userId,
      });
    }
  };

  // 2) Perfil com papel `member` (fonte lida pelo middleware/AuthContext).
  const { error: profileError } = await adminClient
    .from("profiles")
    .upsert(
      {
        id: userId,
        name,
        email,
        role: "member",
        establishment: actor.establishmentName,
      },
      { onConflict: "id" }
    );

  if (profileError) {
    await rollbackUser();
    const roleConstraint = /profiles_role_check|role/i.test(
      profileError.message ?? ""
    );
    console.error("[team] falha ao salvar o perfil do membro", profileError, {
      userId,
    });
    return fail(
      roleConstraint
        ? "O banco ainda não aceita o papel 'member'. Execute a migração 20261218000001_create_establishment_members.sql no SQL Editor do Supabase."
        : profileError.message || "Não foi possível salvar o perfil do membro.",
      500
    );
  }

  // 3) Vínculo com a loja (cargo + permissões).
  const { data: inserted, error: insertError } = await adminClient
    .from("establishment_members")
    .insert({
      establishment_id: actor.establishmentId,
      user_id: userId,
      name,
      email,
      role_label: roleLabel,
      permissions,
      active: true,
    })
    .select(MEMBER_COLUMNS)
    .single();

  if (insertError || !inserted) {
    await rollbackUser();
    console.error("[team] falha ao vincular o membro à loja", insertError, {
      userId,
      establishmentId: actor.establishmentId,
    });
    return fail(
      insertError?.message ||
        "Não foi possível vincular o membro à loja.",
      500
    );
  }

  return NextResponse.json(
    { member: readTeamMember(inserted) },
    { status: 201, headers: NO_STORE }
  );
}

