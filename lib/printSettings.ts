/**
 * Configuração de impressão térmica e agente local ESC/POS.
 *
 * Módulo **puro** (sem Supabase/Next): é importado pelo card de
 * `/painel/configuracoes`, pelas rotas de API e pelo helper da fila
 * `print_jobs`. A configuração fica em `establishments.print_settings` (jsonb)
 * e a fila em `public.print_jobs` (migração `20261214000001_create_print_jobs`).
 *
 * Modos suportados:
 *  - `escpos_tcp`  → impressora de rede (IP/host + porta, padrão 9100);
 *  - `escpos_usb`  → impressora USB/local: no Windows é o **nome exato da fila**
 *    em *Configurações > Impressoras e scanners* (pode ter espaços e acentos,
 *    ex.: `EPSON TM-T20II`); em Linux, o dispositivo (ex.: `/dev/usb/lp0`);
 *  - `browser`     → fallback pelo navegador (`window.print()`), sem job.
 */

/** Larguras de bobina suportadas (mesmas do cupom HTML atual). */
export const PRINT_PAPER_WIDTHS = ["58", "80"] as const;
export type PrintPaperWidth = (typeof PRINT_PAPER_WIDTHS)[number];

/** Modos de saída de uma estação de impressão. */
export const PRINT_MODES = ["escpos_tcp", "escpos_usb", "browser"] as const;
export type PrintMode = (typeof PRINT_MODES)[number];

/** Rótulos dos modos para o painel e para os payloads de teste. */
export const PRINT_MODE_LABELS: Record<PrintMode, string> = {
  escpos_tcp: "Rede (ESC/POS TCP)",
  escpos_usb: "USB (impressora do Windows)",
  browser: "Navegador (fallback)",
};

/** Chaves fixas dos setores padrão (podem ser complementadas por custom). */
export const PRINT_FIXED_STATION_KEYS = ["counter", "kitchen"] as const;
export type PrintFixedStationKey = (typeof PRINT_FIXED_STATION_KEYS)[number];

/** Padrão de porta das impressoras térmicas de rede (RAW/JetDirect). */
export const DEFAULT_PRINTER_PORT = 9100;

/** Nome do instalador do agente Windows publicado em `public/downloads/`. */
export const PRINT_AGENT_INSTALLER_FILE_NAME = "iPepperPrintAgentSetup.exe";

/** Caminho público padrão do instalador (servido pela própria aplicação). */
export const PRINT_AGENT_INSTALLER_PUBLIC_PATH = `/downloads/${PRINT_AGENT_INSTALLER_FILE_NAME}`;

/**
 * URL do instalador do agente Windows usada pelo botão de download do painel.
 *
 * Prioridade:
 * 1. `NEXT_PUBLIC_PRINT_AGENT_DOWNLOAD_URL` — link externo (Supabase Storage,
 *    CDN, release no GitHub etc.), útil quando o `.exe` (~15 MB) não deve ir
 *    para o repositório/deploy;
 * 2. arquivo estático `public/downloads/iPepperPrintAgentSetup.exe`, servido
 *    pelo próprio domínio da aplicação (fallback padrão).
 */
export function printAgentDownloadUrl(): string {
  const configured = process.env.NEXT_PUBLIC_PRINT_AGENT_DOWNLOAD_URL?.trim();
  return configured || PRINT_AGENT_INSTALLER_PUBLIC_PATH;
}

/** Limite de setores por estabelecimento (evita payload/UI absurdos). */
export const MAX_PRINT_STATIONS = 8;

/** Tamanho máximo do nome do setor exibido no painel/cupom. */
export const MAX_PRINT_STATION_LABEL_LENGTH = 40;

/** Uma estação/setor de impressão (ex.: Balcão/Caixa, Cozinha, Bar). */
export interface PrintStation {
  /** Identificador estável usado em `print_jobs.station_key`. */
  key: string;
  /** Nome exibido no painel e no cabeçalho da ficha. */
  label: string;
  /** Estação ativa: só ela recebe jobs automáticos/manuais. */
  enabled: boolean;
  mode: PrintMode;
  /**
   * IP/host (`escpos_tcp`) ou destino local (`escpos_usb`: nome exato da fila no
   * Windows, que pode conter espaços, ou dispositivo em Linux). Vazio em
   * `browser`.
   */
  host: string;
  /** Porta TCP (`escpos_tcp`); mantida no padrão 9100 para as demais. */
  port: number;
}

/** Configuração persistida em `establishments.print_settings`. */
export interface PrintSettings {
  /** Largura padrão da bobina usada no ESC/POS e como sugestão no painel. */
  paper_width: PrintPaperWidth;
  /** Setores/impressoras configurados (Balcão, Cozinha e customizados). */
  stations: PrintStation[];
  /** Imprime o cupom do cliente ao criar pedido no balcão/PDV. */
  auto_print_counter: boolean;
  /** Envia a ficha para a Cozinha ao criar pedido/aceitar (entrar em produção). */
  auto_print_kitchen: boolean;
}

/** Configuração inicial exibida em bases novas/legadas (nada ativo por padrão). */
export const DEFAULT_PRINT_SETTINGS: PrintSettings = {
  paper_width: "80",
  stations: [
    {
      key: "counter",
      label: "Balcão / Caixa",
      enabled: false,
      mode: "escpos_tcp",
      host: "",
      port: DEFAULT_PRINTER_PORT,
    },
    {
      key: "kitchen",
      label: "Cozinha",
      enabled: false,
      mode: "escpos_tcp",
      host: "",
      port: DEFAULT_PRINTER_PORT,
    },
  ],
  auto_print_counter: false,
  auto_print_kitchen: false,
};

/** `true` quando a chave é uma das duas estações padrão. */
export function isFixedPrintStationKey(key: string): boolean {
  return (PRINT_FIXED_STATION_KEYS as readonly string[]).includes(key);
}

/** Normaliza a largura de bobina (`58`/`80`; inválida cai em `80`). */
export function normalizePrintPaperWidth(value: unknown): PrintPaperWidth {
  if (value === 58 || value === "58") return "58";
  if (value === 80 || value === "80") return "80";
  return "80";
}

/** Normaliza o modo de saída; inválido cai em `escpos_tcp`. */
export function normalizePrintMode(value: unknown): PrintMode {
  if (typeof value !== "string") return "escpos_tcp";
  const normalized = value.trim().toLowerCase();
  if (normalized === "escpos_usb" || normalized === "browser") {
    return normalized;
  }
  return "escpos_tcp";
}

/** Porta TCP válida (1–65535) ou o padrão 9100. */
export function normalizePrinterPort(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return DEFAULT_PRINTER_PORT;
  }
  return parsed;
}

/** Sanitiza uma chave de setor (`a-z`, `0-9`, `_`, `-`). */
export function sanitizePrintStationKey(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
}

/**
 * Gera uma chave de setor a partir do nome digitado, única na lista informada.
 * Ex.: "Bar" → `bar`; se já existir, `bar-2`, `bar-3`...
 */
export function makePrintStationKey(
  label: string,
  existingKeys: readonly string[]
): string {
  const base = sanitizePrintStationKey(label) || "setor";
  const taken = new Set(existingKeys);
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${base}-${suffix}`.slice(0, 32);
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`.slice(0, 32);
}

function readObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeStation(
  raw: unknown,
  index: number,
  usedKeys: Set<string>
): PrintStation | null {
  const row = readObject(raw);
  if (!row) return null;

  const fallbackDefault =
    DEFAULT_PRINT_SETTINGS.stations.find(
      (station) => station.key === row.key
    ) ?? null;
  const rawKey =
    typeof row.key === "string" && row.key.trim()
      ? row.key
      : (fallbackDefault?.key ?? `setor-${index + 1}`);
  let key = sanitizePrintStationKey(rawKey);
  if (!key) key = `setor-${index + 1}`;
  if (usedKeys.has(key)) {
    let suffix = 2;
    while (usedKeys.has(`${key}-${suffix}`)) suffix += 1;
    key = `${key}-${suffix}`.slice(0, 32);
  }
  usedKeys.add(key);

  const label =
    typeof row.label === "string" && row.label.trim()
      ? row.label.trim().slice(0, MAX_PRINT_STATION_LABEL_LENGTH)
      : (fallbackDefault?.label ?? `Setor ${index + 1}`);
  const mode = normalizePrintMode(row.mode);
  const host =
    mode === "browser"
      ? ""
      : typeof row.host === "string"
        ? row.host.trim().slice(0, 255)
        : "";

  return {
    key,
    label,
    enabled: row.enabled === true,
    mode,
    host,
    port: normalizePrinterPort(row.port),
  };
}

/**
 * Normaliza qualquer jsonb vindo do banco/API para `PrintSettings`, sempre com
 * as duas estações padrão disponíveis. Base vazia/legada devolve o padrão.
 */
export function normalizePrintSettings(value: unknown): PrintSettings {
  const row = readObject(value);
  if (!row) {
    return {
      ...DEFAULT_PRINT_SETTINGS,
      stations: DEFAULT_PRINT_SETTINGS.stations.map((station) => ({
        ...station,
      })),
    };
  }

  const rawStations = Array.isArray(row.stations) ? row.stations : [];
  const usedKeys = new Set<string>();
  const stations: PrintStation[] = [];
  rawStations.slice(0, MAX_PRINT_STATIONS).forEach((entry, index) => {
    const station = normalizeStation(entry, index, usedKeys);
    if (station) stations.push(station);
  });

  if (stations.length === 0) {
    DEFAULT_PRINT_SETTINGS.stations.forEach((station, index) => {
      const normalized = normalizeStation(station, index, usedKeys);
      if (normalized) stations.push(normalized);
    });
  }

  return {
    paper_width: normalizePrintPaperWidth(row.paper_width),
    stations,
    auto_print_counter: row.auto_print_counter === true,
    auto_print_kitchen: row.auto_print_kitchen === true,
  };
}

/** Validação usada no cliente e revalidada no PUT da API. */
export function validatePrintSettings(settings: PrintSettings): string | null {
  if (!PRINT_PAPER_WIDTHS.includes(settings.paper_width)) {
    return "Largura de bobina inválida. Use 58 mm ou 80 mm.";
  }
  if (settings.stations.length === 0) {
    return "Configure ao menos um setor de impressão.";
  }
  if (settings.stations.length > MAX_PRINT_STATIONS) {
    return `Configure no máximo ${MAX_PRINT_STATIONS} setores de impressão.`;
  }

  const seen = new Set<string>();
  for (const station of settings.stations) {
    const key = sanitizePrintStationKey(station.key);
    if (!key) {
      return "Há um setor com chave inválida. Remova-o e cadastre novamente.";
    }
    if (seen.has(key)) {
      return `A chave do setor "${station.label}" está duplicada.`;
    }
    seen.add(key);

    if (!station.label.trim()) {
      return "Informe o nome de todos os setores de impressão.";
    }
    if (station.label.trim().length > MAX_PRINT_STATION_LABEL_LENGTH) {
      return `O nome do setor deve ter até ${MAX_PRINT_STATION_LABEL_LENGTH} caracteres.`;
    }
    if (!station.enabled) continue;

    if (!PRINT_MODES.includes(station.mode)) {
      return `Modo inválido no setor "${station.label}".`;
    }
    if (station.mode === "browser") continue;

    const host = station.host.trim();
    if (!host) {
      return station.mode === "escpos_tcp"
        ? `Informe o IP/host da impressora do setor "${station.label}".`
        : `Informe o nome da impressora do setor "${station.label}" (no Windows, o nome exato exibido em Impressoras e scanners).`;
    }

    if (station.mode === "escpos_tcp") {
      // IP/host de rede: um hostname/IP nunca contém espaços.
      if (/\s/.test(host)) {
        return `O IP/host do setor "${station.label}" não pode conter espaços.`;
      }
      if (
        !Number.isInteger(station.port) ||
        station.port < 1 ||
        station.port > 65535
      ) {
        return `A porta do setor "${station.label}" deve estar entre 1 e 65535.`;
      }
      continue;
    }

    // `escpos_usb`: no Windows o destino é o nome da fila de impressão, que
    // normalmente TEM espaços (ex.: "EPSON TM-T20II") — por isso a regra de
    // "sem espaços" vale só para rede. O que não faz sentido aqui é um
    // endereço de rede digitado por engano ao trocar o modo do setor.
    if (
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
      /^https?:\/\//i.test(host)
    ) {
      return `O setor "${station.label}" está no modo USB, mas o valor informado parece um endereço de rede. Use o modo Rede (ESC/POS TCP) ou informe o nome da impressora no Windows.`;
    }
  }

  return null;
}

/** Busca uma estação pela chave (case-insensitive na borda). */
export function findPrintStation(
  settings: PrintSettings,
  key: string
): PrintStation | null {
  const normalized = sanitizePrintStationKey(key);
  if (!normalized) return null;
  return (
    settings.stations.find((station) => station.key === normalized) ?? null
  );
}

/** Estações habilitadas (ordem preservada da configuração). */
export function enabledPrintStations(settings: PrintSettings): PrintStation[] {
  return settings.stations.filter((station) => station.enabled);
}

/** Resumo textual do destino de uma estação (usado em logs/telas). */
export function printStationTargetLabel(station: PrintStation): string {
  if (station.mode === "browser") return "Navegador (window.print)";
  if (station.mode === "escpos_usb") return station.host || "USB não informado";
  const host = station.host || "host não informado";
  return `${host}:${station.port}`;
}
