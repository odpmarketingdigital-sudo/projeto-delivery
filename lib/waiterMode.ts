/**
 * Modo Garçom — restrição operacional do painel ao salão (`/painel/mesas`).
 *
 * O garçom usa o MESMO login do estabelecimento (não é uma conta nova), mas
 * dentro de uma "sessão de garçom" marcada por cookie httpOnly, liberada com o
 * PIN definido pelo dono em `/painel/configuracoes`. Enquanto o cookie existir,
 * o painel mostra apenas Mesas/Balcão:
 *
 *  - `lib/supabase/middleware.ts` devolve 307 para `/painel/mesas` em qualquer
 *    outra rota do painel e 403 nas escritas de API fora do salão (o servidor é
 *    a fonte da verdade — a UI é só conveniência);
 *  - `app/painel/PainelGuard.tsx` repete a checagem no cliente (navegação
 *    instantânea não passa pelo middleware de novo);
 *  - `app/painel/components/PanelShell.tsx` esconde os itens do menu.
 *
 * Importante: isto é uma trava de *operação*, não de segurança de dados. Quem
 * recebeu o PIN pode sair do modo garçom — por isso toda checagem real de
 * permissão continua acontecendo no servidor, com a sessão do Supabase.
 *
 * Módulo puro (sem imports de Node/Supabase) porque é lido pelo middleware
 * (Edge Runtime) e por Client Components.
 */

/** Cookie que marca a sessão de garçom (httpOnly: só a API escreve). */
export const WAITER_MODE_COOKIE = "ipepper_modo_garcom";

/** Valor gravado no cookie quando o modo está ativo. */
export const WAITER_MODE_COOKIE_VALUE = "1";

/** Duração da sessão de garçom: 12 h, o suficiente para um turno. */
export const WAITER_MODE_MAX_AGE_SECONDS = 12 * 60 * 60;

/** Para onde o garçom é levado ao pedir uma rota fora do salão. */
export const WAITER_HOME_PATH = "/painel/mesas";

/** Tela de entrada/saída do modo garçom (pede o PIN). */
export const WAITER_GATE_PATH = "/painel/garcom";

/** Quantidade mínima de dígitos do PIN. */
export const WAITER_PIN_MIN_LENGTH = 4;

/** Quantidade máxima de dígitos do PIN. */
export const WAITER_PIN_MAX_LENGTH = 6;

/** PIN válido: apenas dígitos, dentro do tamanho aceito. */
const WAITER_PIN_PATTERN = /^\d{4,6}$/;

/**
 * Rotas do painel liberadas no modo garçom.
 *
 * `/painel/garcom` precisa estar aqui, senão o próprio garçom não conseguiria
 * sair do modo restrito (o middleware o devolveria para as mesas em laço).
 */
const WAITER_PANEL_PATHS = [WAITER_HOME_PATH, WAITER_GATE_PATH] as const;

/**
 * Escritas de API liberadas no modo garçom.
 *
 * `/api/tables*` cobre mesas, comanda, lançamento de pedido, quitação e
 * fechamento; `/api/waiter` cobre a entrada/saída do próprio modo. Leituras
 * (`GET`/`HEAD`) seguem liberadas para as telas do salão carregarem produtos e
 * cardápio.
 */
const WAITER_API_PREFIXES = ["/api/tables", "/api/waiter"] as const;

/** `true` quando o cookie informado marca a sessão de garçom. */
export function isWaiterModeActive(value: string | null | undefined): boolean {
  return value === WAITER_MODE_COOKIE_VALUE;
}

/** Normaliza o PIN digitado (remove espaços e caracteres de controle). */
export function normalizeWaiterPinInput(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, "") : "";
}

/**
 * Valida o PIN informado.
 * Retorna a mensagem de erro (pt-BR) ou `null` quando está tudo certo.
 */
export function waiterPinValidationError(pin: string): string | null {
  if (!pin) return "Informe o PIN.";
  if (!/^\d+$/.test(pin)) return "O PIN deve conter apenas números.";
  if (!WAITER_PIN_PATTERN.test(pin)) {
    return `O PIN deve ter entre ${WAITER_PIN_MIN_LENGTH} e ${WAITER_PIN_MAX_LENGTH} dígitos.`;
  }
  return null;
}

/** `true` quando o caminho pertence (ou está sob) o prefixo informado. */
function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** `true` quando a rota do painel pode ser aberta no modo garçom. */
export function isWaiterAllowedPanelPath(pathname: string): boolean {
  return WAITER_PANEL_PATHS.some((path) => matchesPrefix(pathname, path));
}

/**
 * `true` quando a requisição de API pode seguir no modo garçom.
 *
 * Leitura é sempre liberada; escrita (`POST`/`PUT`/`PATCH`/`DELETE`) só nas
 * rotas do salão. Configurações, cardápio, assinatura e dados da loja ficam
 * bloqueados até o dono sair do modo com o PIN.
 */
export function isWaiterAllowedApiRequest(
  pathname: string,
  method: string
): boolean {
  const normalized = method.toUpperCase();
  const isRead =
    normalized === "GET" || normalized === "HEAD" || normalized === "OPTIONS";
  if (isRead) return true;

  return WAITER_API_PREFIXES.some((prefix) =>
    matchesPrefix(pathname, prefix)
  );
}
