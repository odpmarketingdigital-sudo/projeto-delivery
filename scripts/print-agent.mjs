/**
 * Agente local de impressão ESC/POS (Linux / Fedora) — sem dependências.
 *
 * Consome `public.print_jobs` via REST do Supabase e envia os bytes
 * (`payload_base64`) para a impressora configurada em cada job:
 *   - `escpos_tcp`: TCP RAW em `printer_host:printer_port` (padrão 9100);
 *   - `escpos_usb`: escrita direta no dispositivo em `printer_host`
 *     (ex.: `/dev/usb/lp0`).
 * Depois atualiza o job para `printed` (+ `printed_at`) ou `error`
 * (+ `error_message`).
 *
 * Requisitos: Node.js 20+ (usa `fetch` global) e a migration
 * `supabase/migrations/20261214000001_create_print_jobs.sql` aplicada.
 *
 * Variáveis de ambiente:
 *   SUPABASE_URL               URL do projeto Supabase (fallback:
 *                              NEXT_PUBLIC_SUPABASE_URL)
 *   SUPABASE_SERVICE_ROLE_KEY  chave service role (SECRETA — nunca no navegador)
 *   ESTABLISHMENT_ID           opcional: processa apenas jobs desta loja
 *   POLL_INTERVAL_MS           opcional: intervalo do polling (padrão 2000)
 *   PRINT_BATCH_SIZE           opcional: jobs por ciclo (padrão 20)
 *   PRINT_TCP_TIMEOUT_MS       opcional: timeout TCP em ms (padrão 5000)
 *
 * Como rodar no Fedora:
 *   export SUPABASE_URL="https://SEU-PROJETO.supabase.co"
 *   export SUPABASE_SERVICE_ROLE_KEY="sua-service-role-key"
 *   export ESTABLISHMENT_ID="uuid-da-loja"   # opcional
 *   node scripts/print-agent.mjs
 *
 * Também é possível reaproveitar o `.env.local` do projeto (o fallback
 * NEXT_PUBLIC_SUPABASE_URL é aceito):
 *   set -a; source .env.local; set +a
 *   node scripts/print-agent.mjs
 *
 * Opções de CLI: `--once` executa um único ciclo e sai; `--help` mostra a ajuda.
 *
 * Permissão USB (ex.: /dev/usb/lp0):
 *   ls -l /dev/usb/lp0
 *   sudo usermod -aG lp "$USER"   # faça logout/login depois
 *   # ou crie uma regra udev para o fabricante; rode o agente com acesso ao device
 *
 * Teste com o Thermal Printer Emulador na porta 9100:
 *   1. Suba o emulador escutando em TCP `127.0.0.1:9100`.
 *   2. No painel do iPepper, configure um setor com modo `escpos_tcp`,
 *      host `127.0.0.1` e porta `9100`.
 *   3. Rode o agente e clique em "Testar impressão ESC/POS" no card
 *      "Impressão & Agente Local". O cupom deve aparecer no emulador e o job
 *      deve virar `status = printed` em `public.print_jobs`.
 *   Alternativa sem emulador (captura os bytes crus em hexa):
 *      nc -l 127.0.0.1 9100 | xxd
 *
 * Futuro serviço systemd (exemplo):
 *   # /etc/systemd/system/ipepper-print-agent.service
 *   [Unit]
 *   Description=iPepper Print Agent (ESC/POS)
 *   After=network-online.target
 *   Wants=network-online.target
 *
 *   [Service]
 *   Type=simple
 *   WorkingDirectory=/opt/projeto-delivery
 *   EnvironmentFile=/etc/ipepper-print-agent.env
 *   ExecStart=/usr/bin/node /opt/projeto-delivery/scripts/print-agent.mjs
 *   Restart=always
 *   RestartSec=3
 *   User=ipepper
 *
 *   [Install]
 *   WantedBy=multi-user.target
 *
 *   sudo systemctl daemon-reload
 *   sudo systemctl enable --now ipepper-print-agent
 *   journalctl -u ipepper-print-agent -f
 *
 * Observação: o schema não possui status `processing`; execute uma única
 * instância do agente por fila/estabelecimento para evitar reimpressão
 * concorrente do mesmo job.
 */

import net from "node:net";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_TCP_TIMEOUT_MS = 5000;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_PRINTER_PORT = 9100;
const SUPABASE_TIMEOUT_MS = 15000;
const MAX_ERROR_MESSAGE_LENGTH = 1000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {Object} PrintJob
 * @property {string} id
 * @property {string | null} [establishment_id]
 * @property {string | null} [station_key]
 * @property {string} mode
 * @property {string | null} [printer_host]
 * @property {number | string | null} [printer_port]
 * @property {string | null} [job_type]
 * @property {string} payload_base64
 * @property {string | null} [created_at]
 */

/**
 * @typedef {Object} AgentConfig
 * @property {string} supabaseUrl
 * @property {string} serviceKey
 * @property {string | null} establishmentId
 * @property {number} pollIntervalMs
 * @property {number} batchSize
 * @property {number} tcpTimeoutMs
 */

function timestamp() {
  return new Date().toISOString();
}

function log(message) {
  console.log(`${timestamp()} [print-agent] ${message}`);
}

function logWarn(message) {
  console.warn(`${timestamp()} [print-agent] AVISO ${message}`);
}

function logError(message) {
  console.error(`${timestamp()} [print-agent] ERRO ${message}`);
}

/** @param {unknown} error */
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * @param {string} value
 * @param {number} [max]
 */
function truncate(value, max = MAX_ERROR_MESSAGE_LENGTH) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

/**
 * @param {string} name
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function parseIntegerEnv(name, fallback, min, max) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    logWarn(
      `${name} inválido (${raw}); usando padrão ${fallback} (faixa ${min}-${max}).`
    );
    return fallback;
  }
  return parsed;
}

/** @returns {AgentConfig} */
function loadConfig() {
  const rawUrl = (
    process.env.SUPABASE_URL ??
    process.env.NEXT_PUBLIC_SUPABASE_URL ??
    ""
  ).trim();

  if (!rawUrl) {
    throw new Error(
      "SUPABASE_URL (ou NEXT_PUBLIC_SUPABASE_URL) não configurada. " +
        "Ex.: export SUPABASE_URL=\"https://SEU-PROJETO.supabase.co\""
    );
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`SUPABASE_URL inválida: "${rawUrl}".`);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error(
      `SUPABASE_URL deve usar http(s), recebido: "${parsedUrl.protocol}".`
    );
  }

  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  if (!serviceKey) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY não configurada. Use a service role key " +
        "do Supabase (Project Settings -> API)."
    );
  }

  const establishmentId =
    (process.env.ESTABLISHMENT_ID ?? "").trim() || null;
  if (establishmentId && !UUID_PATTERN.test(establishmentId)) {
    throw new Error(
      `ESTABLISHMENT_ID inválido: "${establishmentId}" (UUID esperado).`
    );
  }

  return {
    supabaseUrl: rawUrl.replace(/\/+$/, ""),
    serviceKey,
    establishmentId,
    pollIntervalMs: parseIntegerEnv(
      "POLL_INTERVAL_MS",
      DEFAULT_POLL_INTERVAL_MS,
      250,
      3600000
    ),
    batchSize: parseIntegerEnv(
      "PRINT_BATCH_SIZE",
      DEFAULT_BATCH_SIZE,
      1,
      100
    ),
    tcpTimeoutMs: parseIntegerEnv(
      "PRINT_TCP_TIMEOUT_MS",
      DEFAULT_TCP_TIMEOUT_MS,
      500,
      120000
    ),
  };
}

/** @param {string[]} args */
function parseCliArgs(args) {
  let help = false;
  let once = false;

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--once") {
      once = true;
    } else {
      throw new Error(
        `Argumento desconhecido: "${arg}". Use --help para ver as opções.`
      );
    }
  }

  return { help, once };
}

function printUsage() {
  console.log(`Uso: node scripts/print-agent.mjs [--once] [--help]

Variáveis de ambiente:
  SUPABASE_URL               URL do projeto Supabase (ou NEXT_PUBLIC_SUPABASE_URL)
  SUPABASE_SERVICE_ROLE_KEY  chave service role (secreta — apenas servidor/agente)
  ESTABLISHMENT_ID           opcional: processa apenas jobs deste estabelecimento
  POLL_INTERVAL_MS           opcional: intervalo entre ciclos em ms (padrão 2000)
  PRINT_BATCH_SIZE           opcional: máximo de jobs por ciclo (padrão 20)
  PRINT_TCP_TIMEOUT_MS       opcional: timeout TCP em ms (padrão 5000)

Opções:
  --once    executa apenas um ciclo e sai
  --help    mostra esta ajuda`);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/**
 * @param {unknown} value
 * @returns {value is PrintJob}
 */
function isPrintJob(value) {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.mode === "string" &&
    typeof value.payload_base64 === "string"
  );
}

/**
 * @param {AgentConfig} config
 * @param {Record<string, string>} [extra]
 */
function supabaseHeaders(config, extra = {}) {
  return {
    apikey: config.serviceKey,
    Authorization: `Bearer ${config.serviceKey}`,
    Accept: "application/json",
    ...extra,
  };
}

/**
 * @param {AgentConfig} config
 * @returns {Promise<PrintJob[]>}
 */
async function fetchPendingJobs(config) {
  const url = new URL(`${config.supabaseUrl}/rest/v1/print_jobs`);
  url.searchParams.set(
    "select",
    "id,establishment_id,station_key,mode,printer_host,printer_port,job_type,payload_base64,status,created_at"
  );
  url.searchParams.set("status", "eq.pending");
  url.searchParams.set("order", "created_at.asc");
  url.searchParams.set("limit", String(config.batchSize));
  if (config.establishmentId) {
    url.searchParams.set(
      "establishment_id",
      `eq.${config.establishmentId}`
    );
  }

  const response = await fetch(url, {
    headers: supabaseHeaders(config),
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const details = truncate(
      body || response.statusText || "sem detalhes",
      500
    );
    const hint = /print_jobs|does not exist|schema/i.test(details)
      ? " Verifique se a migration 20261214000001_create_print_jobs.sql foi aplicada."
      : "";
    throw new Error(
      `GET print_jobs falhou (${response.status}): ${details}.${hint}`
    );
  }

  const data = await response.json();
  if (!Array.isArray(data)) {
    throw new Error(
      "GET print_jobs retornou um JSON inesperado (array esperado)."
    );
  }

  const jobs = [];
  for (const row of data) {
    if (isPrintJob(row)) {
      jobs.push(row);
      continue;
    }
    logWarn(
      `Job ignorado por formato inesperado: ${truncate(
        JSON.stringify(row) ?? String(row),
        200
      )}`
    );
  }
  return jobs;
}

/**
 * @param {AgentConfig} config
 * @param {string} jobId
 * @param {Record<string, unknown>} patch
 */
async function updateJob(config, jobId, patch) {
  const url = new URL(`${config.supabaseUrl}/rest/v1/print_jobs`);
  url.searchParams.set("id", `eq.${jobId}`);

  const response = await fetch(url, {
    method: "PATCH",
    headers: supabaseHeaders(config, {
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    }),
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `PATCH print_jobs (${jobId}) falhou (${response.status}): ${truncate(
        body || response.statusText || "sem detalhes",
        500
      )}`
    );
  }
}

/**
 * @param {PrintJob} job
 * @returns {Buffer}
 */
function decodePayload(job) {
  const raw = job.payload_base64.trim();
  if (!raw) {
    throw new Error("payload_base64 vazio.");
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(raw)) {
    throw new Error("payload_base64 não parece ser base64 válido.");
  }
  const buffer = Buffer.from(raw, "base64");
  if (buffer.length === 0) {
    throw new Error("payload_base64 decodificado ficou vazio.");
  }
  return buffer;
}

/**
 * @param {number | string | null | undefined} value
 * @returns {number}
 */
function normalizePort(value) {
  if (value === null || value === undefined || value === "") {
    return DEFAULT_PRINTER_PORT;
  }
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`printer_port inválido: "${String(value)}".`);
  }
  return port;
}

/**
 * @param {string} host
 * @param {number} port
 * @param {Buffer} buffer
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function sendViaTcp(host, port, buffer, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let finished = false;
    let ending = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      socket.removeAllListeners();
    };

    /** @param {unknown} error */
    const fail = (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    const succeed = () => {
      if (finished) return;
      finished = true;
      cleanup();
      socket.destroy();
      resolve();
    };

    timer = setTimeout(() => {
      fail(new Error(`timeout de ${timeoutMs} ms em ${host}:${port}.`));
    }, timeoutMs);

    socket.setNoDelay(true);
    socket.once("connect", () => {
      ending = true;
      socket.end(buffer, () => succeed());
    });
    socket.once("error", (error) => {
      fail(new Error(`falha TCP em ${host}:${port}: ${error.message}`));
    });
    socket.once("close", () => {
      if (finished) return;
      if (ending) {
        succeed();
        return;
      }
      fail(
        new Error(
          `conexão TCP encerrada antes do envio para ${host}:${port}.`
        )
      );
    });
  });
}

/**
 * @param {string} devicePath
 * @param {Buffer} buffer
 * @returns {Promise<void>}
 */
async function sendViaUsb(devicePath, buffer) {
  let handle;
  try {
    handle = await open(devicePath, fsConstants.O_WRONLY);
  } catch (error) {
    throw new Error(
      `não foi possível abrir "${devicePath}": ${errorMessage(error)}`
    );
  }

  try {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(
        buffer,
        offset,
        buffer.length - offset,
        null
      );
      if (bytesWritten <= 0) {
        throw new Error(
          `escrita retornou ${bytesWritten} bytes em "${devicePath}".`
        );
      }
      offset += bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

/**
 * @param {PrintJob} job
 * @param {AgentConfig} config
 * @returns {Promise<{ bytes: number; target: string }>}
 */
async function deliverJob(job, config) {
  const buffer = decodePayload(job);
  const mode = job.mode.trim();

  if (mode === "escpos_tcp") {
    const host = (job.printer_host ?? "").trim();
    if (!host) {
      throw new Error('printer_host não informado para mode="escpos_tcp".');
    }
    const port = normalizePort(job.printer_port);
    await sendViaTcp(host, port, buffer, config.tcpTimeoutMs);
    return { bytes: buffer.length, target: `${host}:${port}` };
  }

  if (mode === "escpos_usb") {
    const devicePath = (job.printer_host ?? "").trim();
    if (!devicePath) {
      throw new Error('printer_host não informado para mode="escpos_usb".');
    }
    if (!devicePath.startsWith("/")) {
      throw new Error(
        `caminho de dispositivo USB inválido: "${devicePath}" ` +
          "(use caminho absoluto, ex.: /dev/usb/lp0)."
      );
    }
    await sendViaUsb(devicePath, buffer);
    return { bytes: buffer.length, target: devicePath };
  }

  throw new Error(
    `modo de impressão "${mode}" não suportado pelo agente local ` +
      "(use escpos_tcp ou escpos_usb)."
  );
}

/**
 * @param {AgentConfig} config
 * @param {string} jobId
 * @param {string} message
 */
async function markJobAsError(config, jobId, message) {
  try {
    await updateJob(config, jobId, {
      status: "error",
      error_message: message,
    });
  } catch (error) {
    logError(
      `Falha ao atualizar job ${jobId} para status=error: ${errorMessage(error)}`
    );
  }
}

/**
 * @param {PrintJob} job
 * @param {AgentConfig} config
 * @returns {Promise<boolean>}
 */
async function processJob(job, config) {
  const label =
    `job ${job.id} [${job.job_type ?? "?"}/${job.station_key ?? "?"}] ` +
    `(${job.mode})`;
  log(`Processando ${label}...`);

  let result;
  try {
    result = await deliverJob(job, config);
  } catch (error) {
    const message = truncate(errorMessage(error));
    logError(`Falha ${label}: ${message}`);
    await markJobAsError(config, job.id, message);
    return false;
  }

  const printedAt = new Date().toISOString();
  try {
    await updateJob(config, job.id, {
      status: "printed",
      printed_at: printedAt,
      error_message: null,
    });
    log(`OK ${label}: ${result.bytes} bytes enviados para ${result.target}.`);
    return true;
  } catch (error) {
    logError(
      `Impressão de ${label} enviada para ${result.target}, mas falhou ao ` +
        `atualizar status=printed: ${errorMessage(error)}`
    );
    return false;
  }
}

let stopping = false;
let sleepTimer = null;
let sleepResolver = null;

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => {
    sleepTimer = setTimeout(() => {
      sleepTimer = null;
      sleepResolver = null;
      resolve();
    }, ms);
    sleepResolver = resolve;
  });
}

function installSignalHandlers() {
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    log(`Recebido ${signal}; encerrando após o job atual...`);
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (sleepResolver) {
      const resolve = sleepResolver;
      sleepResolver = null;
      resolve();
    }
  };

  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
}

/**
 * @param {AgentConfig} config
 */
async function pollOnce(config) {
  const jobs = await fetchPendingJobs(config);
  if (jobs.length === 0) {
    return { found: 0, printed: 0 };
  }

  log(`${jobs.length} job(s) pendente(s) encontrado(s).`);
  let printed = 0;
  for (const job of jobs) {
    if (stopping) break;
    if (await processJob(job, config)) {
      printed += 1;
    }
  }
  return { found: jobs.length, printed };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  const config = loadConfig();

  if (cli.once) {
    const result = await pollOnce(config);
    if (result.found === 0) {
      log("Nenhum job pendente.");
    } else {
      log(
        `Ciclo único concluído: ${result.printed}/${result.found} job(s) impresso(s).`
      );
    }
    return;
  }

  installSignalHandlers();
  log(
    `Agente iniciado (poll=${config.pollIntervalMs}ms, batch=${config.batchSize}, ` +
      `estabelecimento=${config.establishmentId ?? "todos"}, ` +
      `tcpTimeout=${config.tcpTimeoutMs}ms).`
  );

  while (!stopping) {
    try {
      await pollOnce(config);
    } catch (error) {
      logError(`Falha no ciclo de polling: ${errorMessage(error)}`);
    }
    if (stopping) break;
    await sleep(config.pollIntervalMs);
  }

  log("Agente encerrado.");
}

main().catch((error) => {
  logError(errorMessage(error));
  process.exitCode = 1;
});




