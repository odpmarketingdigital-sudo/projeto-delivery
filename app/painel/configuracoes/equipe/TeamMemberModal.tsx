"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  PERMISSION_GROUPS,
  PERMISSION_MODULES,
  type PermissionKey,
} from "@/lib/permissions";
import {
  TEAM_DEFAULT_ROLE_LABEL,
  TEAM_NAME_MAX_LENGTH,
  TEAM_PASSWORD_MAX_LENGTH,
  TEAM_PASSWORD_MIN_LENGTH,
  TEAM_ROLE_LABEL_MAX_LENGTH,
  type TeamMember,
} from "@/lib/team";
import { SettingsFeedback } from "../components/SettingsFeedback";

/**
 * Modal de **Novo membro / Editar** da tela de equipe.
 *
 * Cria o membro via `POST /api/team` (conta no Supabase Auth com a senha
 * inicial definida pelo dono + vínculo com a loja) ou atualiza via
 * `PATCH /api/team/[id]` (nome, cargo e módulos — o e-mail de login não muda).
 *
 * As permissões aparecem em checkboxes agrupados por seção (Operação, Cardápio,
 * Clientes e Marketing, Configurações) a partir de `PERMISSION_GROUPS` /
 * `PERMISSION_MODULES` (lib/permissions.ts). Quando quem está logado é um
 * membro com a permissão `equipe`, só os módulos que ele próprio possui ficam
 * disponíveis (`allowedPermissions`) — o servidor repete a regra.
 */

const INPUT_CLASS =
  "w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 transition focus:border-amber-400 focus:outline-none focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500";

/** Cargos sugeridos no campo (o dono ainda pode digitar outro). */
const ROLE_SUGGESTIONS = [
  "Garçom",
  "Caixa",
  "Atendente",
  "Marketing",
  "Gerente",
] as const;

export interface TeamMemberModalProps {
  mode: "create" | "edit";
  /** Membro editado (obrigatório em `mode = "edit"`). */
  member?: TeamMember;
  /** Loja alvo (enviada apenas para o super admin; admin usa a própria). */
  establishmentId: string | null;
  /** `null` = pode conceder qualquer módulo (admin/super admin). */
  allowedPermissions: readonly string[] | null;
  onClose: () => void;
  /** Chamado após o sucesso da API (a lista é recarregada pelo pai). */
  onSaved: (message: string) => void;
}

/** Inverte a presença da chave na lista selecionada. */
function toggleKey(list: PermissionKey[], key: PermissionKey): PermissionKey[] {
  return list.includes(key)
    ? list.filter((item) => item !== key)
    : [...list, key];
}

export function TeamMemberModal({
  mode,
  member,
  establishmentId,
  allowedPermissions,
  onClose,
  onSaved,
}: TeamMemberModalProps) {
  const isEdit = mode === "edit" && Boolean(member);

  const [name, setName] = useState(member?.name ?? "");
  const [email, setEmail] = useState(member?.email ?? "");
  const [roleLabel, setRoleLabel] = useState(
    member?.role_label ?? (isEdit ? "" : TEAM_DEFAULT_ROLE_LABEL)
  );
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [selected, setSelected] = useState<PermissionKey[]>(
    member?.permissions ?? []
  );
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Esc fecha o modal e a rolagem do documento fica travada atrás dele.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  /**
   * Módulos oferecidos no formulário: todos, exceto quando o ator é um membro
   * sem permissão para conceder aquele módulo (`allowedPermissions`).
   */
  const isModuleAllowed = (key: PermissionKey): boolean =>
    allowedPermissions === null || allowedPermissions.includes(key);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSaving) return;

    const trimmedName = name.trim();
    const trimmedEmail = email.trim().toLowerCase();

    if (!trimmedName) {
      setError("Informe o nome do membro.");
      return;
    }
    if (trimmedName.length > TEAM_NAME_MAX_LENGTH) {
      setError(`O nome deve ter no máximo ${TEAM_NAME_MAX_LENGTH} caracteres.`);
      return;
    }
    if (!isEdit && !trimmedEmail) {
      setError("Informe o e-mail do membro.");
      return;
    }
    if (!isEdit) {
      if (password.length < TEAM_PASSWORD_MIN_LENGTH) {
        setError(
          `A senha inicial deve ter ao menos ${TEAM_PASSWORD_MIN_LENGTH} caracteres.`
        );
        return;
      }
      if (password.length > TEAM_PASSWORD_MAX_LENGTH) {
        setError(
          `A senha inicial deve ter no máximo ${TEAM_PASSWORD_MAX_LENGTH} caracteres.`
        );
        return;
      }
    }
    if (selected.length === 0) {
      setError("Selecione ao menos um módulo para o membro.");
      return;
    }

    setError(null);
    setIsSaving(true);

    try {
      const url = isEdit && member ? `/api/team/${member.id}` : "/api/team";
      const payload = isEdit
        ? {
            ...(establishmentId ? { establishment_id: establishmentId } : {}),
            name: trimmedName,
            role_label: roleLabel.trim() || TEAM_DEFAULT_ROLE_LABEL,
            permissions: selected,
          }
        : {
            ...(establishmentId ? { establishment_id: establishmentId } : {}),
            name: trimmedName,
            email: trimmedEmail,
            password,
            role_label: roleLabel.trim() || TEAM_DEFAULT_ROLE_LABEL,
            permissions: selected,
          };

      const response = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });

      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
      };

      if (!response.ok) {
        setError(
          data.error ??
            (isEdit
              ? "Não foi possível salvar as alterações do membro."
              : "Não foi possível cadastrar o membro.")
        );
        return;
      }

      onSaved(
        isEdit
          ? "Membro atualizado. As novas permissões valem no próximo carregamento do painel dele."
          : "Membro cadastrado. Ele já pode entrar no painel com o e-mail e a senha inicial."
      );
    } catch {
      setError(
        "Não foi possível salvar agora. Verifique sua conexão e tente novamente."
      );
    } finally {
      setIsSaving(false);
    }
  };

  const visibleGroups = PERMISSION_GROUPS.map((group) => ({
    group,
    modules: PERMISSION_MODULES.filter(
      (module) => module.group === group.id && isModuleAllowed(module.key)
    ),
  })).filter((entry) => entry.modules.length > 0);

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-slate-950/60 backdrop-blur-sm sm:items-center sm:p-4">
      <button
        type="button"
        aria-label="Fechar formulário"
        onClick={onClose}
        tabIndex={-1}
        className="absolute inset-0 h-full w-full cursor-default"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="team-modal-title"
        className="relative flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-slate-200 bg-white shadow-2xl sm:rounded-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2
              id="team-modal-title"
              className="text-lg font-bold text-slate-900"
            >
              {isEdit ? "Editar membro" : "Novo membro"}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {isEdit
                ? "Atualize nome, cargo e os módulos que este membro pode acessar."
                : "Crie o acesso do membro e escolha os módulos que ele pode abrir."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar formulário"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
          >
            <svg
              aria-hidden="true"
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              viewBox="0 0 24 24"
            >
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          noValidate
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="team-name"
                  className="mb-1.5 block text-sm font-semibold text-slate-700"
                >
                  Nome
                </label>
                <input
                  id="team-name"
                  name="team-name"
                  type="text"
                  autoComplete="off"
                  maxLength={TEAM_NAME_MAX_LENGTH}
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setError(null);
                  }}
                  placeholder="Ex.: Ana Souza"
                  className={INPUT_CLASS}
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="team-role"
                  className="mb-1.5 block text-sm font-semibold text-slate-700"
                >
                  Cargo
                </label>
                <input
                  id="team-role"
                  name="team-role"
                  type="text"
                  list="team-role-options"
                  autoComplete="off"
                  maxLength={TEAM_ROLE_LABEL_MAX_LENGTH}
                  value={roleLabel}
                  onChange={(event) => {
                    setRoleLabel(event.target.value);
                    setError(null);
                  }}
                  placeholder="Ex.: Garçom"
                  className={INPUT_CLASS}
                />
                <datalist id="team-role-options">
                  {ROLE_SUGGESTIONS.map((suggestion) => (
                    <option key={suggestion} value={suggestion} />
                  ))}
                </datalist>
              </div>
            </div>

            {!isEdit && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="team-email"
                    className="mb-1.5 block text-sm font-semibold text-slate-700"
                  >
                    E-mail de acesso
                  </label>
                  <input
                    id="team-email"
                    name="team-email"
                    type="email"
                    autoComplete="off"
                    inputMode="email"
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      setError(null);
                    }}
                    placeholder="membro@loja.com"
                    className={INPUT_CLASS}
                    required
                  />
                </div>

                <div>
                  <label
                    htmlFor="team-password"
                    className="mb-1.5 block text-sm font-semibold text-slate-700"
                  >
                    Senha inicial
                  </label>
                  <div className="relative">
                    <input
                      id="team-password"
                      name="team-password"
                      type={showPassword ? "text" : "password"}
                      autoComplete="new-password"
                      minLength={TEAM_PASSWORD_MIN_LENGTH}
                      maxLength={TEAM_PASSWORD_MAX_LENGTH}
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value);
                        setError(null);
                      }}
                      placeholder="••••••••"
                      className={`${INPUT_CLASS} pr-20`}
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((current) => !current)}
                      aria-label={
                        showPassword
                          ? "Ocultar senha inicial"
                          : "Mostrar senha inicial"
                      }
                      className="absolute inset-y-0 right-2 my-1 rounded-lg px-2.5 text-xs font-semibold text-slate-500 transition hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
                    >
                      {showPassword ? "Ocultar" : "Mostrar"}
                    </button>
                  </div>
                  <p className="mt-1.5 text-xs text-slate-500">
                    {TEAM_PASSWORD_MIN_LENGTH} a {TEAM_PASSWORD_MAX_LENGTH}{" "}
                    caracteres. O membro pode trocar depois em “Meu perfil”.
                  </p>
                </div>
              </div>
            )}

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">
                    Módulos liberados
                  </h3>
                  <p className="text-xs text-slate-500">
                    Marque o que este membro pode abrir no painel. O menu e as
                    APIs respeitam esta seleção.
                  </p>
                </div>
                <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                  {selected.length}{" "}
                  {selected.length === 1 ? "módulo" : "módulos"}
                </span>
              </div>

              {allowedPermissions !== null && (
                <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-700">
                  Você está logado como membro da equipe: só pode conceder os
                  módulos que também estão liberados para a sua conta.
                </p>
              )}

              <div className="mt-3 space-y-3">
                {visibleGroups.map(({ group, modules }) => {
                  const groupKeys = modules.map((module) => module.key);
                  const selectedInGroup = selected.filter((key) =>
                    groupKeys.includes(key)
                  );
                  const allSelected =
                    selectedInGroup.length === groupKeys.length;

                  return (
                    <fieldset
                      key={group.id}
                      className="rounded-xl border border-slate-200 p-3.5"
                    >
                      <legend className="px-1 text-xs font-bold uppercase tracking-wide text-slate-500">
                        {group.label}
                      </legend>
                      <p className="mb-2 text-xs text-slate-500">
                        {group.description}
                      </p>
                      <div className="mb-2 flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={allSelected}
                          onClick={() =>
                            setSelected((current) => {
                              const next = new Set<PermissionKey>(current);
                              for (const key of groupKeys) next.add(key);
                              return [...next];
                            })
                          }
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Marcar todos
                        </button>
                        <button
                          type="button"
                          disabled={selectedInGroup.length === 0}
                          onClick={() =>
                            setSelected((current) =>
                              current.filter((key) => !groupKeys.includes(key))
                            )
                          }
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Limpar seção
                        </button>
                      </div>

                      <div className="grid gap-2 sm:grid-cols-2">
                        {modules.map((module) => {
                          const checked = selected.includes(module.key);
                          return (
                            <label
                              key={module.key}
                              className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 transition ${
                                checked
                                  ? "border-amber-300 bg-amber-50/60"
                                  : "border-slate-200 hover:border-slate-300"
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {
                                  setSelected((current) =>
                                    toggleKey(current, module.key)
                                  );
                                  setError(null);
                                }}
                                className="mt-0.5 h-4 w-4 shrink-0 accent-amber-500"
                              />
                              <span className="min-w-0">
                                <span className="block text-sm font-medium text-slate-800">
                                  {module.label}
                                </span>
                                <span className="block text-xs leading-snug text-slate-500">
                                  {module.description}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>
                  );
                })}

              </div>
            </div>

            <SettingsFeedback error={error} />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3.5">
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              className="inline-flex items-center justify-center rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isSaving ? (
                <>
                  <span
                    aria-hidden="true"
                    className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/30 border-t-transparent"
                  />
                  Salvando...
                </>
              ) : isEdit ? (
                "Salvar alterações"
              ) : (
                "Cadastrar membro"
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}


