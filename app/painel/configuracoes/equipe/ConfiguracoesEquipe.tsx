"use client";

import { useCallback, useEffect, useState } from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import { useAuth } from "@/context/AuthContext";
import { permissionsLabels, sanitizePermissions } from "@/lib/permissions";
import { memberInitials, type TeamMember } from "@/lib/team";
import { SettingsEstablishmentSelect } from "../components/SettingsEstablishmentSelect";
import { SettingsFeedback } from "../components/SettingsFeedback";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { SettingsToast } from "../components/SettingsToast";
import { TeamMemberModal } from "./TeamMemberModal";

/**
 * Página **Equipe** (`/painel/configuracoes/equipe`).
 *
 * Evolui o antigo "Modo garçom" (PIN por aparelho) para uma equipe de verdade:
 * o dono cadastra vários membros (cargo + módulos liberados) e cada um entra
 * com o próprio login. A lista mostra nome, e-mail, cargo, status e badges das
 * permissões; o modal cria/edita o membro com checkboxes agrupados por seção
 * (Operação, Cardápio, Clientes e Marketing, Configurações).
 *
 * Conversa com `/api/team` (GET/POST) e `/api/team/[id]` (PATCH/DELETE):
 *  - `DELETE` desativa o membro (o histórico de pedidos da loja é preservado);
 *  - `PATCH { active: true }` reativa; `PATCH` também salva nome/cargo/módulos.
 *
 * A loja alvo vem de `useEstablishment` (admin = única loja pela RLS;
 * super admin escolhe no seletor). A API repete a autorização no servidor —
 * esconder botões aqui é só usabilidade.
 */

type ModalState = { mode: "create" } | { mode: "edit"; member: TeamMember } | null;

/** Monta a URL com `establishment_id` quando há loja selecionada. */
function withEstablishment(path: string, establishmentId: string | null): string {
  if (!establishmentId) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}establishment_id=${encodeURIComponent(establishmentId)}`;
}

export function ConfiguracoesEquipe() {
  const { currentUser } = useAuth();
  const {
    establishments,
    selectedId,
    isSuperAdmin,
    isLoading: isEstablishmentLoading,
    error: establishmentError,
    select,
  } = useEstablishment();

  const [members, setMembers] = useState<TeamMember[]>([]);
  const [isLoadingMembers, setIsLoadingMembers] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [feedback, setFeedback] = useState<{
    error?: string;
    success?: string;
  }>({});
  const [toast, setToast] = useState<string | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);

  /**
   * Membro logado com a permissão `equipe` só concede os módulos que possui.
   * `null` = admin dono/super admin (acesso total no formulário).
   */
  const allowedPermissions =
    currentUser?.role === "member"
      ? sanitizePermissions(currentUser.permissions ?? [])
      : null;

  /** GET /api/team — recarrega a lista da loja selecionada. */
  const loadMembers = useCallback(async () => {
    if (!selectedId) {
      setMembers([]);
      setIsLoadingMembers(false);
      return;
    }

    setIsLoadingMembers(true);
    setLoadError(null);

    try {
      const response = await fetch(withEstablishment("/api/team", selectedId), {
        cache: "no-store",
        credentials: "same-origin",
      });
      const data = (await response.json().catch(() => ({}))) as {
        members?: TeamMember[];
        error?: string;
      };

      if (!response.ok) {
        throw new Error(data.error ?? "Não foi possível carregar a equipe.");
      }

      setMembers(Array.isArray(data.members) ? data.members : []);
    } catch (error) {
      setMembers([]);
      setLoadError(
        error instanceof Error
          ? error.message
          : "Erro inesperado ao carregar a equipe."
      );
    } finally {
      setIsLoadingMembers(false);
    }
  }, [selectedId]);

  // Carrega ao montar e sempre que a loja selecionada muda (IIFE assíncrona:
  // evita `setState` síncrono no corpo do efeito).
  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await loadMembers();
    })();
    return () => {
      active = false;
    };
  }, [loadMembers]);

  /** Callback do modal: fecha, avisa e recarrega a lista. */
  const handleSaved = useCallback(
    async (message: string) => {
      setModal(null);
      setFeedback({});
      setToast(message);
      await loadMembers();
    },
    [loadMembers]
  );

  /** Reativa o membro (`PATCH { active: true }`). */
  const handleReactivate = useCallback(
    async (member: TeamMember) => {
      setBusyMemberId(member.id);
      setFeedback({});
      try {
        const response = await fetch(`/api/team/${member.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            ...(selectedId ? { establishment_id: selectedId } : {}),
            active: true,
          }),
        });
        const data = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        if (!response.ok) {
          throw new Error(data.error ?? "Não foi possível reativar o membro.");
        }
        setToast(
          "Membro reativado. O acesso volta no próximo carregamento do painel dele."
        );
        await loadMembers();
      } catch (error) {
        setFeedback({
          error:
            error instanceof Error
              ? error.message
              : "Erro inesperado ao reativar o membro.",
        });
      } finally {
        setBusyMemberId(null);
      }
    },
    [loadMembers, selectedId]
  );

  /** DELETE /api/team/[id] — desativa (sem apagar o histórico de pedidos). */
  const handleDeactivate = useCallback(
    async (member: TeamMember) => {
      const confirmed = window.confirm(
        `Desativar ${member.name || member.email}? O membro perde o acesso ao painel, mas o histórico de pedidos da loja é preservado.`
      );
      if (!confirmed) return;

      setBusyMemberId(member.id);
      setFeedback({});
      try {
        const response = await fetch(
          withEstablishment(`/api/team/${member.id}`, selectedId),
          { method: "DELETE", credentials: "same-origin" }
        );
        const data = (await response.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        if (!response.ok) {
          throw new Error(data.error ?? "Não foi possível desativar o membro.");
        }
        setToast(data.message ?? "Membro desativado.");
        await loadMembers();
      } catch (error) {
        setFeedback({
          error:
            error instanceof Error
              ? error.message
              : "Erro inesperado ao desativar o membro.",
        });
      } finally {
        setBusyMemberId(null);
      }
    },
    [loadMembers, selectedId]
  );

  const isLoading = isEstablishmentLoading || isLoadingMembers;
  const activeCount = members.filter((member) => member.active).length;

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <SettingsPageHeader
          title="Equipe"
          description="Cadastre os membros da sua equipe e escolha, módulo por módulo, o que cada um pode acessar. Cada pessoa entra com o próprio e-mail e senha; o que não estiver marcado fica oculto no menu e bloqueado nas APIs."
        >
          {isSuperAdmin && (
            <SettingsEstablishmentSelect
              establishments={establishments}
              selectedId={selectedId}
              isLoading={isEstablishmentLoading}
              onSelect={select}
              fieldId="team-establishment"
            />
          )}
        </SettingsPageHeader>

        {establishmentError && (
          <p
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
          >
            {establishmentError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-slate-500">
            {selectedId
              ? `${members.length} ${
                  members.length === 1
                    ? "membro cadastrado"
                    : "membros cadastrados"
                } · ${activeCount} ${activeCount === 1 ? "ativo" : "ativos"}`
              : "Escolha um estabelecimento para gerenciar a equipe."}
          </p>
          <button
            type="button"
            onClick={() => {
              setFeedback({});
              setModal({ mode: "create" });
            }}
            disabled={!selectedId || isLoadingMembers}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-4 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <svg
              aria-hidden="true"
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.4}
              strokeLinecap="round"
              viewBox="0 0 24 24"
            >
              <path d="M12 5v14M5 12h14" />
            </svg>
            Novo membro
          </button>
        </div>

        <SettingsFeedback error={feedback.error} success={feedback.success} />

        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <span
              aria-hidden="true"
              className="h-5 w-5 animate-spin rounded-full border-2 border-amber-400 border-t-transparent"
            />
            <span className="sr-only">Carregando a equipe...</span>
          </div>
        ) : loadError ? (
          <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            <p role="alert">{loadError}</p>
            <button
              type="button"
              onClick={() => void loadMembers()}
              className="mt-3 rounded-xl border border-red-300 px-3 py-2 text-xs font-semibold text-red-700 transition hover:bg-red-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
            >
              Tentar novamente
            </button>
          </div>
        ) : members.length === 0 ? (
          <section className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
            <span
              aria-hidden="true"
              className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-100 text-2xl"
            >
              👥
            </span>
            <h2 className="mt-3 text-base font-bold text-slate-900">
              Nenhum membro cadastrado ainda
            </h2>
            <p className="mx-auto mt-1 max-w-md text-sm text-slate-600">
              Crie o primeiro acesso da equipe (garçom, caixa, marketing...) e
              escolha os módulos que cada pessoa pode abrir.
            </p>
            <button
              type="button"
              onClick={() => {
                setFeedback({});
                setModal({ mode: "create" });
              }}
              disabled={!selectedId}
              className="mt-5 inline-flex items-center justify-center rounded-xl bg-yellow-400 px-4 py-2.5 text-sm font-bold text-slate-950 transition hover:bg-yellow-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Cadastrar o primeiro membro
            </button>
          </section>
        ) : (
          <ul className="space-y-3">
            {members.map((member) => {
              const labels = permissionsLabels(member.permissions);
              const isBusy = busyMemberId === member.id;
              return (
                <li
                  key={member.id}
                  className={`rounded-2xl border bg-white p-4 sm:p-5 ${
                    member.active
                      ? "border-slate-200"
                      : "border-slate-200 bg-slate-50/70"
                  }`}
                >
                  <div className="flex flex-wrap items-start gap-3">
                    <span
                      aria-hidden="true"
                      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
                        member.active
                          ? "bg-amber-400/15 text-amber-700"
                          : "bg-slate-200 text-slate-500"
                      }`}
                    >
                      {memberInitials(member.name || member.email)}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="min-w-0 truncate text-sm font-bold text-slate-900">
                          {member.name || "Sem nome"}
                        </p>
                        <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                          {member.role_label || "Equipe"}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                            member.active
                              ? "bg-emerald-100 text-emerald-700"
                              : "bg-slate-200 text-slate-600"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`h-1.5 w-1.5 rounded-full ${
                              member.active ? "bg-emerald-500" : "bg-slate-400"
                            }`}
                          />
                          {member.active ? "Ativo" : "Inativo"}
                        </span>
                      </div>

                      <p className="mt-0.5 truncate text-xs text-slate-500">
                        {member.email}
                      </p>

                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {labels.length === 0 ? (
                          <span className="text-[11px] font-medium text-slate-400">
                            Sem módulos liberados
                          </span>
                        ) : (
                          labels.map((label) => (
                            <span
                              key={label}
                              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                member.active
                                  ? "bg-slate-100 text-slate-700"
                                  : "bg-slate-100 text-slate-500 line-through"
                              }`}
                            >
                              {label}
                            </span>
                          ))
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setFeedback({});
                          setModal({ mode: "edit", member });
                        }}
                        disabled={isBusy}
                        className="rounded-xl border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        Editar
                      </button>
                      {member.active ? (
                        <button
                          type="button"
                          onClick={() => void handleDeactivate(member)}
                          disabled={isBusy}
                          className="rounded-xl border border-red-200 px-3 py-2 text-xs font-semibold text-red-600 transition hover:bg-red-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {isBusy ? "Desativando..." : "Desativar"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleReactivate(member)}
                          disabled={isBusy}
                          className="rounded-xl border border-emerald-200 px-3 py-2 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {isBusy ? "Reativando..." : "Reativar"}
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}

          </ul>
        )}
        <p className="text-xs leading-relaxed text-slate-500">
          O antigo <strong>Modo garçom</strong> (PIN por aparelho, em
          Configurações › Salão) continua funcionando como recurso legado,
          restrito ao salão do aparelho. Para liberar módulos por pessoa, use a
          equipe acima. Desativar um membro não apaga o histórico de pedidos da
          loja.
        </p>
      </main>

      {modal && (
        <TeamMemberModal
          key={modal.mode === "edit" ? modal.member.id : "create"}
          mode={modal.mode}
          member={modal.mode === "edit" ? modal.member : undefined}
          establishmentId={selectedId}
          allowedPermissions={allowedPermissions}
          onClose={() => setModal(null)}
          onSaved={(message) => void handleSaved(message)}
        />
      )}

      <SettingsToast message={toast} onDismiss={dismissToast} />
    </div>
  );
}
