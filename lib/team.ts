/**
 * Equipe — tipos e regras compartilhados entre as APIs (`/api/team*`) e a tela
 * de gestão (`/painel/configuracoes/equipe`).
 *
 * Módulo puro (sem imports de Node/React/Supabase): pode ser lido por Client
 * Components e pelo servidor. As chaves de módulo vivem em `lib/permissions.ts`.
 */

import { sanitizePermissions, type PermissionKey } from "@/lib/permissions";

/** Tamanho máximo do nome do membro. */
export const TEAM_NAME_MAX_LENGTH = 80;

/** Tamanho máximo do cargo (`role_label`, ex.: "Garçom"). */
export const TEAM_ROLE_LABEL_MAX_LENGTH = 40;

/** Cargo padrão quando o dono não informa nenhum. */
export const TEAM_DEFAULT_ROLE_LABEL = "Equipe";

/** Regras da senha inicial (mesmo mínimo do Supabase Auth). */
export const TEAM_PASSWORD_MIN_LENGTH = 6;
/** bcrypt ignora bytes acima de 72 — evita erro silencioso no Supabase. */
export const TEAM_PASSWORD_MAX_LENGTH = 72;

/** Membro da equipe como o painel consome (linha de `establishment_members`). */
export interface TeamMember {
  id: string;
  user_id: string;
  name: string;
  email: string;
  role_label: string;
  permissions: PermissionKey[];
  active: boolean;
  created_at: string | null;
  updated_at: string | null;
}

/** `true` quando o texto tem formato plausível de e-mail. */
export function isValidTeamEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** Normaliza a linha crua do PostgREST no `TeamMember` tipado. */
export function readTeamMember(row: unknown): TeamMember | null {
  if (!row || typeof row !== "object") return null;
  const data = row as Record<string, unknown>;

  const id = typeof data.id === "string" ? data.id : "";
  const userId = typeof data.user_id === "string" ? data.user_id : "";
  if (!id || !userId) return null;

  return {
    id,
    user_id: userId,
    name: typeof data.name === "string" ? data.name : "",
    email: typeof data.email === "string" ? data.email : "",
    role_label: typeof data.role_label === "string" ? data.role_label : "",
    permissions: sanitizePermissions(data.permissions),
    active: data.active !== false,
    created_at: typeof data.created_at === "string" ? data.created_at : null,
    updated_at: typeof data.updated_at === "string" ? data.updated_at : null,
  };
}

/** Iniciais do membro (mesmo critério do avatar da sidebar). */
export function memberInitials(name: string): string {
  return (
    name
      .split(" ")
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? "")
      .join("") || "IP"
  );
}
