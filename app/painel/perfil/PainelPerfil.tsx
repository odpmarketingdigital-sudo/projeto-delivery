"use client";

import { useCallback, useMemo, useState, type FormEvent } from "react";
import { LogoutButton } from "@/app/components/LogoutButton";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import { useAuth, type AuthUser } from "@/context/AuthContext";
import { createClient } from "@/lib/supabase/client";
import { SettingsCard } from "../configuracoes/components/SettingsCard";
import { SettingsFeedback } from "../configuracoes/components/SettingsFeedback";
import { SettingsToast } from "../configuracoes/components/SettingsToast";
import { useUnsavedChangesGuard } from "../configuracoes/components/useUnsavedChangesGuard";

/**
 * Página **Meu perfil** (`/painel/perfil`).
 *
 * Reúne o que é da conta do usuário logado — e não da loja:
 *  - **Dados da conta**: avatar (iniciais), nome (editável), e-mail (somente
 *    leitura), papel no painel e loja vinculada. O nome é gravado por
 *    `PATCH /api/profile` (que atualiza `profiles` e `user_metadata`); os
 *    demais campos são atribuições administrativas (super admin).
 *  - **Senha e acesso**: troca de senha com a sessão ativa
 *    (`supabase.auth.updateUser({ password })`, mesmo fluxo de `/nova-senha`)
 *    e reenvio do link de redefinição (`resetPasswordForEmail`) para quem
 *    entrou por outro provedor ou não lembra a senha atual.
 *  - **Sessão**: o mesmo botão "Sair" do painel (`LogoutButton`).
 *
 * O visual reutiliza os componentes das configurações (`SettingsCard`,
 * `SettingsToast`, `SettingsFeedback` e o guard de alterações não salvas) para
 * manter a página idêntica às demais telas do painel.
 */

/** Regras mínimas da senha (espelham o mínimo aceito pelo Supabase Auth). */
const MIN_PASSWORD_LENGTH = 6;
/** bcrypt ignora bytes acima de 72 — evita erro silencioso no Supabase. */
const MAX_PASSWORD_LENGTH = 72;
/** Limite do nome gravado por `PATCH /api/profile`. */
const MAX_NAME_LENGTH = 80;

const INPUT_CLASS =
  "w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 transition focus:border-amber-400 focus:outline-none focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500";

/** Iniciais do nome (mesmo critério do cartão da sidebar). */
function initialsOf(name: string): string {
  return (
    name
      .split(" ")
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? "")
      .join("") || "IP"
  );
}

/** Rótulo do papel exibido no painel (membro da equipe mostra o cargo). */
function roleLabelOf(user: AuthUser): string {
  if (user.role === "super_admin") return "Super Admin";
  if (user.role === "member") return user.roleLabel?.trim() || "Equipe";
  return "Administrador";
}

/**
 * Campo de senha com botão "Mostrar/Ocultar" (mesmo padrão da tela de login,
 * adaptado ao tema claro do painel).
 */
function PasswordField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  hint,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  hint?: string;
  disabled?: boolean;
}) {
  const [visible, setVisible] = useState(false);

  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1.5 block text-sm font-semibold text-slate-700"
      >
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          name={id}
          type={visible ? "text" : "password"}
          autoComplete={autoComplete}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder="••••••••"
          minLength={MIN_PASSWORD_LENGTH}
          maxLength={MAX_PASSWORD_LENGTH}
          disabled={disabled}
          className={`${INPUT_CLASS} pr-20`}
          aria-describedby={hint ? `${id}-hint` : undefined}
        />
        <button
          type="button"
          onClick={() => setVisible((current) => !current)}
          className="absolute inset-y-0 right-2 my-1 rounded-lg px-2.5 text-xs font-semibold text-slate-500 transition hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
          aria-label={visible ? `Ocultar ${label}` : `Mostrar ${label}`}
        >
          {visible ? "Ocultar" : "Mostrar"}
        </button>
      </div>
      {hint && (
        <p id={`${id}-hint`} className="mt-1.5 text-xs text-slate-500">
          {hint}
        </p>
      )}
    </div>
  );
}

/**
 * Tela do perfil.
 *
 * Separa o acesso ao usuário da sessão (`useAuth`) do formulário: o guard do
 * painel garante `currentUser`, mas o tipo é anulável — o wrapper devolve uma
 * tela neutra enquanto a sessão não está disponível, mantendo os hooks do
 * formulário sempre na mesma ordem.
 */
export function PainelPerfil() {
  const { currentUser } = useAuth();

  if (!currentUser) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-16">
        <p className="text-sm font-medium text-slate-500">Carregando perfil...</p>
      </div>
    );
  }

  return <PerfilScreen user={currentUser} />;
}

function PerfilScreen({ user }: { user: AuthUser }) {
  const supabase = useMemo(() => createClient(), []);
  const { establishments, selectedId, isSuperAdmin } = useEstablishment();

  /* ----------------------------- Dados da conta ---------------------------- */

  const [savedName, setSavedName] = useState(user.name ?? "");
  /** Rascunho do nome (null = campo intacto, exibindo o valor salvo). */
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileWarning, setProfileWarning] = useState<string | null>(null);
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  const [toast, setToast] = useState<string | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);

  const nameValue = nameDraft ?? savedName;
  const isProfileDirty =
    nameDraft !== null && nameDraft.trim() !== savedName.trim();

  useUnsavedChangesGuard(isProfileDirty);

  /* ------------------------------ Senha e acesso --------------------------- */

  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  const [resetError, setResetError] = useState<string | null>(null);
  const [isSendingReset, setIsSendingReset] = useState(false);
  /** E-mail para o qual o link de redefinição acabou de ser enviado. */
  const [resetSentTo, setResetSentTo] = useState<string | null>(null);

  /** Loja vinculada exibida no card (super admin acessa todas). */
  const storeLabel = isSuperAdmin
    ? "Acesso a todas as lojas"
    : establishments.find((item) => item.id === selectedId)?.name ||
      establishments[0]?.name ||
      user.establishment ||
      "Nenhuma loja vinculada";

  /** Salva o nome via `PATCH /api/profile`. */
  const handleSaveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSavingProfile) return;

    const name = nameValue.trim();
    if (!name) {
      setProfileError("Informe o seu nome.");
      return;
    }
    if (name.length > MAX_NAME_LENGTH) {
      setProfileError(
        `O nome deve ter no máximo ${MAX_NAME_LENGTH} caracteres.`
      );
      return;
    }

    setProfileError(null);
    setProfileWarning(null);
    setIsSavingProfile(true);

    try {
      const response = await fetch("/api/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ name }),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        warning?: string;
      };

      if (!response.ok) {
        setProfileError(
          payload.error ?? "Não foi possível salvar o perfil agora."
        );
        return;
      }

      setSavedName(name);
      setNameDraft(null);
      if (payload.warning) setProfileWarning(payload.warning);
      setToast("Perfil atualizado.");

      /**
       * Sincroniza a sidebar: o `AuthContext` relê `profiles` a cada evento de
       * auth, e o PATCH no servidor não gera evento no navegador. Reenviar o
       * mesmo nome por `auth.updateUser` só dispara esse evento (o valor real
       * já está gravado no banco). Falha aqui não desfaz o salvamento.
       */
      try {
        await supabase.auth.updateUser({ data: { name } });
      } catch {
        /* A sidebar assume o novo nome no próximo carregamento. */
      }
    } catch {
      setProfileError(
        "Não foi possível salvar o perfil agora. Verifique sua conexão e tente novamente."
      );
    } finally {
      setIsSavingProfile(false);
    }
  };

  /** Troca a senha da conta usando a sessão ativa. */
  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isChangingPassword) return;

    if (password.length < MIN_PASSWORD_LENGTH) {
      setPasswordError(
        `A nova senha deve ter ao menos ${MIN_PASSWORD_LENGTH} caracteres.`
      );
      return;
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      setPasswordError(
        `A nova senha deve ter no máximo ${MAX_PASSWORD_LENGTH} caracteres.`
      );
      return;
    }
    if (password !== confirmation) {
      setPasswordError("A confirmação não confere com a nova senha.");
      return;
    }

    setPasswordError(null);
    setIsChangingPassword(true);

    try {
      const { error } = await supabase.auth.updateUser({ password });

      if (error) {
        const code = (error as { code?: string }).code ?? "";
        if (
          code === "same_password" ||
          /should be different|same as the old/i.test(error.message ?? "")
        ) {
          setPasswordError("A nova senha deve ser diferente da senha atual.");
        } else if (code === "weak_password") {
          setPasswordError(
            "Senha muito fraca. Use ao menos 6 caracteres e evite senhas comuns."
          );
        } else {
          setPasswordError(
            "Não foi possível alterar a senha agora. Tente novamente."
          );
        }
        return;
      }

      setPassword("");
      setConfirmation("");
      setResetSentTo(null);
      setToast("Senha atualizada.");
    } catch {
      setPasswordError(
        "Não foi possível alterar a senha agora. Verifique sua conexão e tente novamente."
      );
    } finally {
      setIsChangingPassword(false);
    }
  };

  /** Envia o link de redefinição para o e-mail da conta (fluxo `/nova-senha`). */
  const handleSendResetLink = async () => {
    if (isSendingReset || !user.email) return;

    setResetError(null);
    setIsSendingReset(true);

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(user.email, {
        redirectTo: `${window.location.origin}/nova-senha`,
      });

      if (error) {
        setResetError(
          error.status === 429
            ? "Muitas solicitações em pouco tempo. Aguarde alguns minutos e tente novamente."
            : "Não foi possível enviar o e-mail agora. Tente novamente em instantes."
        );
        return;
      }

      setResetSentTo(user.email);
    } catch {
      setResetError(
        "Não foi possível enviar o e-mail agora. Verifique sua conexão e tente novamente."
      );
    } finally {
      setIsSendingReset(false);
    }
  };

  const primaryButtonClass =
    "inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60";
  const secondaryButtonClass =
    "inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-60";

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Minha conta
          </p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Perfil
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-slate-600">
            Seus dados de acesso ao painel. O nome aparece na sidebar, nas
            saudações e nos e-mails da loja.
          </p>
        </div>

        <SettingsCard
          title="Dados da conta"
          description="O nome é editável. E-mail, papel e loja vinculada são definidos pelo administrador da plataforma."
          aside={
            <span className="ml-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
              {roleLabelOf(user)}
            </span>
          }
        >
          <form
            onSubmit={handleSaveProfile}
            noValidate
            className="flex flex-col gap-4"
          >
            <div className="flex items-center gap-3">
              <span
                aria-hidden="true"
                className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-amber-100 text-sm font-bold text-amber-700"
              >
                {initialsOf(nameValue.trim() || user.name || "")}
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900">
                  {nameValue.trim() || "Usuário"}
                </p>
                <p className="truncate text-xs text-slate-500">
                  {user.email || "Sem e-mail cadastrado"}
                </p>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label
                  htmlFor="profile-name"
                  className="mb-1.5 block text-sm font-semibold text-slate-700"
                >
                  Nome
                </label>
                <input
                  id="profile-name"
                  name="name"
                  type="text"
                  autoComplete="name"
                  maxLength={MAX_NAME_LENGTH}
                  value={nameValue}
                  onChange={(event) => {
                    setNameDraft(event.target.value);
                    setProfileError(null);
                    setProfileWarning(null);
                  }}
                  disabled={isSavingProfile}
                  className={INPUT_CLASS}
                />
                <p className="mt-1.5 text-xs text-slate-500">
                  Até {MAX_NAME_LENGTH} caracteres.
                </p>
              </div>

              <div>
                <label
                  htmlFor="profile-email"
                  className="mb-1.5 block text-sm font-semibold text-slate-700"
                >
                  E-mail de acesso
                </label>
                <input
                  id="profile-email"
                  type="email"
                  value={user.email || ""}
                  readOnly
                  disabled
                  className={INPUT_CLASS}
                />
                <p className="mt-1.5 text-xs text-slate-500">
                  O e-mail identifica a sua conta e não pode ser alterado por
                  aqui.
                </p>
              </div>

              <div>
                <label
                  htmlFor="profile-store"
                  className="mb-1.5 block text-sm font-semibold text-slate-700"
                >
                  Loja vinculada
                </label>
                <input
                  id="profile-store"
                  type="text"
                  value={storeLabel}
                  readOnly
                  disabled
                  className={INPUT_CLASS}
                />
                <p className="mt-1.5 text-xs text-slate-500">
                  Para mudar de loja, fale com o administrador da plataforma.
                </p>
              </div>
            </div>

            <SettingsFeedback error={profileError} warning={profileWarning} />

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="submit"
                disabled={!isProfileDirty || isSavingProfile}
                className={primaryButtonClass}
              >
                {isSavingProfile ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/30 border-t-transparent"
                    />
                    Salvando...
                  </>
                ) : (
                  "Salvar alterações"
                )}
              </button>
            </div>
          </form>
        </SettingsCard>

        <SettingsCard
          title="Senha e acesso"
          description="Altere a senha da sua conta ou receba no e-mail um link para criar uma nova."
          dotClassName="bg-sky-400"
        >
          <div className="flex flex-col gap-5">
            <form
              onSubmit={handleChangePassword}
              noValidate
              className="flex flex-col gap-4"
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <PasswordField
                  id="profile-password"
                  label="Nova senha"
                  value={password}
                  onChange={(value) => {
                    setPassword(value);
                    setPasswordError(null);
                  }}
                  autoComplete="new-password"
                  hint={`Mínimo de ${MIN_PASSWORD_LENGTH} caracteres.`}
                  disabled={isChangingPassword}
                />
                <PasswordField
                  id="profile-password-confirmation"
                  label="Confirmar nova senha"
                  value={confirmation}
                  onChange={(value) => {
                    setConfirmation(value);
                    setPasswordError(null);
                  }}
                  autoComplete="new-password"
                  disabled={isChangingPassword}
                />
              </div>

              <SettingsFeedback error={passwordError} />

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="submit"
                  disabled={
                    isChangingPassword || !password || !confirmation
                  }
                  className={primaryButtonClass}
                >
                  {isChangingPassword ? "Alterando..." : "Alterar senha"}
                </button>
              </div>
            </form>

            <div className="border-t border-slate-100 pt-4">
              <p className="text-xs leading-relaxed text-slate-600">
                Não lembra a senha atual ou entrou com outro provedor? Enviamos
                um link de redefinição para{" "}
                <span className="font-semibold text-slate-800">
                  {user.email || "o e-mail da sua conta"}
                </span>
                .
              </p>

              {resetSentTo && (
                <p
                  role="status"
                  className="mt-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs leading-relaxed text-emerald-700"
                >
                  Link enviado para{" "}
                  <span className="font-semibold">{resetSentTo}</span>. Abra o
                  e-mail no mesmo navegador para concluir a troca.
                </p>
              )}

              <SettingsFeedback error={resetError} className="mt-2" />

              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  onClick={handleSendResetLink}
                  disabled={isSendingReset || !user.email}
                  className={secondaryButtonClass}
                >
                  {isSendingReset
                    ? "Enviando..."
                    : resetSentTo
                      ? "Reenviar link de redefinição"
                      : "Enviar link de redefinição"}
                </button>
              </div>
            </div>
          </div>
        </SettingsCard>

        <SettingsCard
          title="Sessão"
          description="Encerra a sessão neste navegador e volta para a tela de login. Use para entrar com outra conta."
          dotClassName="bg-slate-400"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs leading-relaxed text-slate-600">
              A sessão fica ativa neste dispositivo até você sair.
            </p>
            <LogoutButton />
          </div>
        </SettingsCard>
      </main>

      <SettingsToast message={toast} onDismiss={dismissToast} />
    </div>
  );
}
