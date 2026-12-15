#!/usr/bin/env node
"use strict";

/**
 * iPepper Print Agent — agente local de impressão ESC/POS para Windows.
 *
 * - Sem terminal, sem `.env.local` e sem chaves do Supabase no PC da loja:
 *   a configuração fica em `%APPDATA%\iPepperPrintAgent\config.json`
 *   (ou em `IPEPPER_AGENT_DATA_DIR` para testes/desenvolvimento).
 * - Autentica com o token da loja (`Authorization: Bearer`) nas rotas
 *   `POST /api/print/agent/poll` e `POST /api/print/agent/ack`.
 * - Envia o `payload_base64` do job:
 *     - `escpos_tcp`: TCP RAW para `printer_host:printer_port` (padrão 9100);
 *     - `escpos_usb`: spooler RAW do Windows pelo nome da impressora
 *       (via Win32 `winspool.drv`, sem dependências nativas no executável).
 * - Confirma cada job como `printed` ou `error`; se a confirmação falhar por
 *   rede, guarda o ack pendente em `agent-state.json` e reenvia sem imprimir de
 *   novo (evita cupom duplicado em queda de rede/reinício).
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { execFile } = require("node:child_process");

const AGENT_VERSION = "1.0.0";
const APP_DIR_NAME = "iPepperPrintAgent";
const CONFIG_FILE = "config.json";
const STATE_FILE = "agent-state.json";
const LOG_FILE = "agent.log";
const RAW_PRINT_SCRIPT_FILE = "print-raw.ps1";
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_PRINTED_HISTORY = 200;
const DEFAULT_POLL_INTERVAL_MS = 3000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_PRINTER_TIMEOUT_MS = 15000;

function getDataDir() {
  if (process.env.IPEPPER_AGENT_DATA_DIR) {
    return path.resolve(process.env.IPEPPER_AGENT_DATA_DIR);
  }
  const appData =
    process.env.APPDATA ||
    path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, APP_DIR_NAME);
}

const DATA_DIR = getDataDir();
const CONFIG_PATH = path.join(DATA_DIR, CONFIG_FILE);
const STATE_PATH = path.join(DATA_DIR, STATE_FILE);
const LOG_PATH = path.join(DATA_DIR, LOG_FILE);

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function clampInt(value, fallback, min, max) {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function normalizeApiUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  const withoutTrailingSlash = raw.replace(/\/+$/, "");
  try {
    const parsed = new URL(withoutTrailingSlash);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return withoutTrailingSlash;
  } catch {
    return "";
  }
}

function normalizeConfig(raw) {
  const row = raw && typeof raw === "object" ? raw : {};
  const apiUrl = normalizeApiUrl(row.api_url);
  const token =
    typeof row.agent_token === "string" ? row.agent_token.trim() : "";
  return {
    api_url: apiUrl,
    agent_token: token,
    poll_interval_ms: clampInt(
      row.poll_interval_ms,
      DEFAULT_POLL_INTERVAL_MS,
      1000,
      60000
    ),
    request_timeout_ms: clampInt(
      row.request_timeout_ms,
      DEFAULT_REQUEST_TIMEOUT_MS,
      3000,
      60000
    ),
    printer_timeout_ms: clampInt(
      row.printer_timeout_ms,
      DEFAULT_PRINTER_TIMEOUT_MS,
      1000,
      60000
    ),
  };
}

// ---------------------------------------------------------------------------
// Log e configuração local
// ---------------------------------------------------------------------------

function rotateLogIfNeeded() {
  try {
    if (!fs.existsSync(LOG_PATH)) return;
    const stat = fs.statSync(LOG_PATH);
    if (stat.size < MAX_LOG_BYTES) return;
    const previous = `${LOG_PATH}.1`;
    fs.rmSync(previous, { force: true });
    fs.renameSync(LOG_PATH, previous);
  } catch {
    // Falha de rotação não pode derrubar o agente.
  }
}

function log(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  try {
    ensureDataDir();
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_PATH, `${line}\n`, "utf8");
  } catch {
    // Sem log em disco, continua operando.
  }
  if (process.stdout && process.stdout.isTTY) {
    console.log(line);
  }
}

function showWindowsMessageBox(message) {
  if (process.platform !== "win32") return;
  const safeMessage = String(message).replace(/'/g, "''");
  const command =
    "Add-Type -AssemblyName PresentationFramework; " +
    `[System.Windows.MessageBox]::Show('${safeMessage}', 'iPepper Print Agent', 'OK', 'Warning') | Out-Null`;
  try {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        command,
      ],
      { windowsHide: true },
      () => {}
    );
  } catch {
    // Sem UI disponível; fica registrado no log.
  }
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const text = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function loadConfig() {
  const fileConfig = readJsonFile(CONFIG_PATH, {});
  const merged = {
    ...(fileConfig && typeof fileConfig === "object" ? fileConfig : {}),
  };

  const envUrl =
    process.env.IPEPPER_PRINT_API_URL ?? process.env.PRINT_AGENT_API_URL;
  const envToken =
    process.env.IPEPPER_PRINT_AGENT_TOKEN ?? process.env.PRINT_AGENT_TOKEN;
  const envPoll =
    process.env.IPEPPER_PRINT_POLL_INTERVAL_MS ??
    process.env.PRINT_AGENT_POLL_INTERVAL_MS;

  if (typeof envUrl === "string" && envUrl.trim()) merged.api_url = envUrl;
  if (typeof envToken === "string" && envToken.trim()) {
    merged.agent_token = envToken;
  }
  if (typeof envPoll === "string" && envPoll.trim()) {
    merged.poll_interval_ms = envPoll;
  }

  return normalizeConfig(merged);
}

function writeJsonAtomic(filePath, value) {
  ensureDataDir();
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      fs.copyFileSync(tempPath, filePath);
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Estado local (acks pendentes / histórico de impressos)
// ---------------------------------------------------------------------------

function loadState() {
  const raw = readJsonFile(STATE_PATH, {});
  const pendingAcks = {};
  if (raw && typeof raw === "object" && raw.pending_acks) {
    const entries =
      typeof raw.pending_acks === "object" ? raw.pending_acks : {};
    for (const [id, value] of Object.entries(entries)) {
      if (!value || typeof value !== "object") continue;
      const status =
        value.status === "printed" || value.status === "error"
          ? value.status
          : null;
      if (!status) continue;
      pendingAcks[id] = {
        status,
        error_message:
          typeof value.error_message === "string"
            ? value.error_message
            : null,
        updated_at:
          typeof value.updated_at === "string" ? value.updated_at : null,
      };
    }
  }
  const printedIds = Array.isArray(raw?.printed_ids)
    ? raw.printed_ids
        .filter((id) => typeof id === "string" && id)
        .slice(-MAX_PRINTED_HISTORY)
    : [];
  return { pending_acks: pendingAcks, printed_ids: printedIds };
}

function saveState(state) {
  try {
    writeJsonAtomic(STATE_PATH, state);
  } catch (err) {
    log(
      "warn",
      `Não foi possível salvar o estado local: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

function isRememberedPrinted(state, jobId) {
  return state.printed_ids.includes(jobId);
}

function rememberPrinted(state, jobId) {
  state.printed_ids = state.printed_ids.filter((id) => id !== jobId);
  state.printed_ids.push(jobId);
  if (state.printed_ids.length > MAX_PRINTED_HISTORY) {
    state.printed_ids = state.printed_ids.slice(-MAX_PRINTED_HISTORY);
  }
}

// ---------------------------------------------------------------------------
// Cliente HTTP (http/https nativos — compatível com pkg/Node SEA)
// ---------------------------------------------------------------------------

function requestJson(config, endpointPath, options) {
  const method = options?.method ?? "GET";
  const body = options?.body;
  return new Promise((resolve, reject) => {
    let endpoint;
    try {
      endpoint = new URL(
        endpointPath.replace(/^\/+/, ""),
        `${config.api_url}/`
      );
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
      reject(
        new Error("A URL do sistema deve começar com http:// ou https://.")
      );
      return;
    }

    const payload =
      body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = {
      Accept: "application/json",
      Authorization: `Bearer ${config.agent_token}`,
      "User-Agent": `iPepperPrintAgent/${AGENT_VERSION}`,
    };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.length);
    }

    const transport = endpoint.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port || undefined,
        path: `${endpoint.pathname}${endpoint.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > 4 * 1024 * 1024) {
            req.destroy(new Error("Resposta do servidor muito grande."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          if (text.trim()) {
            try {
              data = JSON.parse(text);
            } catch {
              data = { raw: text.slice(0, 500) };
            }
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
      }
    );

    req.setTimeout(config.request_timeout_ms, () => {
      req.destroy(
        new Error(
          `Tempo esgotado ao chamar ${endpoint.pathname} (${config.request_timeout_ms} ms).`
        )
      );
    });
    req.on("error", (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

function readErrorMessage(data, fallback) {
  if (data && typeof data === "object") {
    if (typeof data.error === "string" && data.error.trim()) {
      return data.error.trim();
    }
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Envio para a impressora: TCP RAW (rede) e spooler RAW (Windows/USB local)
// ---------------------------------------------------------------------------

function sendTcpRaw(host, port, buffer, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    socket.setNoDelay(true);
    socket.setTimeout(timeoutMs, () => {
      finish(
        new Error(
          `Tempo esgotado ao conectar/enviar para ${host}:${port} (${timeoutMs} ms).`
        )
      );
    });
    socket.once("connect", () => {
      socket.end(buffer, () => finish(null));
    });
    socket.once("error", (err) => finish(err));
    socket.once("close", () => {
      if (!settled) finish(null);
    });
  });
}

const WINDOWS_RAW_PRINT_SCRIPT = [
  "param(",
  "  [Parameter(Mandatory=$true)][string]$PrinterName,",
  "  [Parameter(Mandatory=$true)][string]$FilePath",
  ")",
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class RawPrinterHelper {",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
  "  public struct DOCINFOW {",
  "    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;",
  "    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;",
  "    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;",
  "  }",
  "  [DllImport(\"winspool.drv\", CharSet = CharSet.Unicode, SetLastError = true)]",
  "  public static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);",
  "  [DllImport(\"winspool.drv\", SetLastError = true)]",
  "  public static extern bool ClosePrinter(IntPtr hPrinter);",
  "  [DllImport(\"winspool.drv\", CharSet = CharSet.Unicode, SetLastError = true)]",
  "  public static extern bool StartDocPrinter(IntPtr hPrinter, int Level, ref DOCINFOW pDocInfo);",
  "  [DllImport(\"winspool.drv\", SetLastError = true)]",
  "  public static extern bool EndDocPrinter(IntPtr hPrinter);",
  "  [DllImport(\"winspool.drv\", SetLastError = true)]",
  "  public static extern bool StartPagePrinter(IntPtr hPrinter);",
  "  [DllImport(\"winspool.drv\", SetLastError = true)]",
  "  public static extern bool EndPagePrinter(IntPtr hPrinter);",
  "  [DllImport(\"winspool.drv\", SetLastError = true)]",
  "  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);",
  "  public static void SendBytes(string printerName, byte[] bytes) {",
  "    IntPtr hPrinter;",
  "    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero))",
  "      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
  "    try {",
  "      DOCINFOW doc = new DOCINFOW();",
  "      doc.pDocName = \"iPepper Print Agent\";",
  "      doc.pDataType = \"RAW\";",
  "      if (!StartDocPrinter(hPrinter, 1, ref doc))",
  "        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
  "      try {",
  "        if (!StartPagePrinter(hPrinter))",
  "          throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
  "        try {",
  "          IntPtr pUnmanaged = Marshal.AllocCoTaskMem(bytes.Length);",
  "          try {",
  "            Marshal.Copy(bytes, 0, pUnmanaged, bytes.Length);",
  "            int written;",
  "            if (!WritePrinter(hPrinter, pUnmanaged, bytes.Length, out written))",
  "              throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
  "          } finally { Marshal.FreeCoTaskMem(pUnmanaged); }",
  "        } finally { EndPagePrinter(hPrinter); }",
  "      } finally { EndDocPrinter(hPrinter); }",
  "    } finally { ClosePrinter(hPrinter); }",
  "  }",
  "}",
  "'@",
  "$bytes = [System.IO.File]::ReadAllBytes($FilePath)",
  "[RawPrinterHelper]::SendBytes($PrinterName, $bytes)",
  "",
].join("\r\n");

function ensureWindowsRawPrintScript() {
  ensureDataDir();
  const scriptPath = path.join(DATA_DIR, RAW_PRINT_SCRIPT_FILE);
  const current = fs.existsSync(scriptPath)
    ? fs.readFileSync(scriptPath, "utf8")
    : "";
  if (current !== WINDOWS_RAW_PRINT_SCRIPT) {
    fs.writeFileSync(scriptPath, WINDOWS_RAW_PRINT_SCRIPT, "utf8");
  }
  return scriptPath;
}

function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || "").trim();
        reject(new Error(detail || error.message));
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

async function sendWindowsRawPrinter(printerName, buffer, timeoutMs) {
  const scriptPath = ensureWindowsRawPrintScript();
  const tempFile = path.join(
    os.tmpdir(),
    `ipepper-print-${process.pid}-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}.bin`
  );
  fs.writeFileSync(tempFile, buffer);
  try {
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
        scriptPath,
        "-PrinterName",
        printerName,
        "-FilePath",
        tempFile,
      ],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }
    );
  } catch (err) {
    throw new Error(
      `Falha ao imprimir na impressora local "${printerName}": ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  } finally {
    fs.rmSync(tempFile, { force: true });
  }
}

async function sendLocalPrinter(host, buffer, timeoutMs) {
  if (process.platform === "win32") {
    await sendWindowsRawPrinter(host, buffer, timeoutMs);
    return;
  }
  // Fallback para desenvolvimento/teste fora do Windows (ex.: arquivo/dispositivo).
  if (!host.startsWith("/") && !fs.existsSync(host)) {
    throw new Error(
      `Impressora local "${host}" só pode ser usada via spooler RAW no Windows.`
    );
  }
  await fs.promises.writeFile(host, buffer);
}

function normalizePort(value) {
  const port =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : 9100;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 9100;
  return port;
}

async function printJob(job, config) {
  const mode = typeof job.mode === "string" ? job.mode : "";
  const host =
    typeof job.printer_host === "string" ? job.printer_host.trim() : "";
  const payloadBase64 =
    typeof job.payload_base64 === "string" ? job.payload_base64 : "";
  if (!payloadBase64) {
    throw new Error("Job sem payload_base64.");
  }
  const buffer = Buffer.from(payloadBase64, "base64");
  if (!buffer || buffer.length === 0) {
    throw new Error("payload_base64 inválido ou vazio.");
  }
  if (!host) {
    throw new Error(
      mode === "escpos_tcp"
        ? "Job escpos_tcp sem printer_host (IP/host)."
        : "Job escpos_usb sem nome/dispositivo da impressora local."
    );
  }

  if (mode === "escpos_tcp") {
    const port = normalizePort(job.printer_port);
    await sendTcpRaw(host, port, buffer, config.printer_timeout_ms);
    return { mode, host, port };
  }
  if (mode === "escpos_usb") {
    await sendLocalPrinter(host, buffer, config.printer_timeout_ms);
    return { mode, host, port: null };
  }
  throw new Error(`Modo de impressão "${mode}" não suportado pelo agente.`);
}

// ---------------------------------------------------------------------------
// Poll / Ack / impressão
// ---------------------------------------------------------------------------

function buildAck(status, errorMessage) {
  const cleanError =
    status === "error"
      ? String(errorMessage || "Falha na impressão.")
          .trim()
          .slice(0, 500) || "Falha na impressão."
      : null;
  return {
    status,
    error_message: cleanError,
    updated_at: new Date().toISOString(),
  };
}

function sendAck(config, id, ack) {
  const body = { id, status: ack.status };
  if (ack.status === "error") {
    body.error_message = ack.error_message || "Falha na impressão.";
  }
  return requestJson(config, "api/print/agent/ack", {
    method: "POST",
    body,
  });
}

async function confirmJob(config, state, id, status, errorMessage) {
  const ack = buildAck(status, errorMessage);
  state.pending_acks[id] = ack;
  if (status === "printed") rememberPrinted(state, id);
  saveState(state);

  try {
    const res = await sendAck(config, id, ack);
    if (res.status === 401) {
      log("warn", `Token recusado ao confirmar o job ${id}.`);
      return { unauthorized: true };
    }
    if (res.status === 404) {
      delete state.pending_acks[id];
      saveState(state);
      log(
        "warn",
        `Job ${id} não encontrado no servidor; confirmação descartada.`
      );
      return { unauthorized: false };
    }
    if (res.status >= 200 && res.status < 300) {
      delete state.pending_acks[id];
      saveState(state);
      return { unauthorized: false };
    }
    log(
      "warn",
      `Servidor recusou a confirmação do job ${id} (HTTP ${
        res.status
      }): ${readErrorMessage(res.data, "sem detalhes")}`
    );
    return { unauthorized: false };
  } catch (err) {
    log(
      "warn",
      `Falha de rede ao confirmar o job ${id}; ack ficou pendente: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return { unauthorized: false };
  }
}

async function flushPendingAcks(config, state) {
  const ids = Object.keys(state.pending_acks);
  if (ids.length === 0) return { unauthorized: false };

  for (const id of ids) {
    const ack = state.pending_acks[id];
    if (!ack) continue;
    try {
      const res = await sendAck(config, id, ack);
      if (res.status === 401) {
        log("warn", "Token recusado ao reenviar confirmação pendente.");
        return { unauthorized: true };
      }
      if (res.status === 404) {
        delete state.pending_acks[id];
        saveState(state);
        log("warn", `Job ${id} não encontrado ao reenviar ack; descartado.`);
        continue;
      }
      if (res.status >= 200 && res.status < 300) {
        delete state.pending_acks[id];
        if (ack.status === "printed") rememberPrinted(state, id);
        saveState(state);
        log(
          "info",
          `Confirmação pendente do job ${id} reenviada (${ack.status}).`
        );
        continue;
      }
      log(
        "warn",
        `Ack pendente do job ${id} recusado (HTTP ${res.status}); será retentado.`
      );
    } catch (err) {
      log(
        "warn",
        `Falha de rede ao reenviar ack do job ${id}; será retentado: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      break;
    }
  }
  return { unauthorized: false };
}

async function pollJobs(config) {
  const res = await requestJson(config, "api/print/agent/poll", {
    method: "POST",
    body: { limit: 20 },
  });
  if (res.status === 401) {
    return { unauthorized: true, jobs: [] };
  }
  if (res.status !== 200) {
    throw new Error(
      `Polling recusado (HTTP ${res.status}): ${readErrorMessage(
        res.data,
        "sem detalhes"
      )}`
    );
  }
  const jobs =
    res.data && typeof res.data === "object" && Array.isArray(res.data.jobs)
      ? res.data.jobs
      : [];
  return { unauthorized: false, jobs };
}

async function processCycle(config, state) {
  const flushed = await flushPendingAcks(config, state);
  if (flushed.unauthorized) return { unauthorized: true };

  let poll;
  try {
    poll = await pollJobs(config);
  } catch (err) {
    log(
      "error",
      `Falha ao consultar a fila: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return { unauthorized: false };
  }
  if (poll.unauthorized) {
    log(
      "warn",
      "Token do agente inválido ou revogado. Gere um novo token no painel e atualize a configuração do agente."
    );
    return { unauthorized: true };
  }

  for (const rawJob of poll.jobs) {
    if (!rawJob || typeof rawJob !== "object") continue;
    const job = rawJob;
    const id = typeof job.id === "string" ? job.id.trim() : "";
    if (!id) continue;

    // Já tentamos confirmar este job no início do ciclo; não reimprimir.
    if (state.pending_acks[id]) continue;

    if (isRememberedPrinted(state, id)) {
      log(
        "info",
        `Job ${id} já consta como impresso localmente; reenviando confirmação sem reimprimir.`
      );
      const ack = await confirmJob(config, state, id, "printed", null);
      if (ack.unauthorized) return { unauthorized: true };
      continue;
    }

    try {
      const target = await printJob(job, config);
      log(
        "info",
        `Job ${id} impresso (${job.job_type || "?"} / setor ${
          job.station_key || "?"
        } → ${target.host}${target.port ? `:${target.port}` : ""}).`
      );
      const ack = await confirmJob(config, state, id, "printed", null);
      if (ack.unauthorized) return { unauthorized: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", `Falha ao imprimir o job ${id}: ${message}`);
      const ack = await confirmJob(config, state, id, "error", message);
      if (ack.unauthorized) return { unauthorized: true };
    }
  }

  return { unauthorized: false };
}

// ---------------------------------------------------------------------------
// Configuração via CLI (--setup) e loop principal
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(
    [
      `iPepper Print Agent ${AGENT_VERSION}`,
      "",
      "Uso: iPepperPrintAgent.exe [--once] [--check-config] [--version] [--help]",
      "     iPepperPrintAgent.exe --setup [--api-url=URL] [--token=TOKEN]",
      "",
      "Configuração (em %APPDATA%\\iPepperPrintAgent\\config.json):",
      '  { "api_url": "https://seu-dominio.com.br", "agent_token": "ipra_..." }',
      "",
      "Variáveis de ambiente opcionais (sobrescrevem o arquivo):",
      "  IPEPPER_PRINT_API_URL",
      "  IPEPPER_PRINT_AGENT_TOKEN",
      "  IPEPPER_PRINT_POLL_INTERVAL_MS",
      "  IPEPPER_AGENT_DATA_DIR (testes/desenvolvimento)",
      "",
      "Log: %APPDATA%\\iPepperPrintAgent\\agent.log",
    ].join("\n")
  );
}

function findCliOption(args, name) {
  const prefix = `--${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (
      arg === `--${name}` &&
      i + 1 < args.length &&
      !args[i + 1].startsWith("--")
    ) {
      return args[i + 1];
    }
  }
  return null;
}

function promptLine(question) {
  const readline = require("node:readline");
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function runSetup(args) {
  const interactive = Boolean(process.stdin && process.stdin.isTTY);
  let apiUrl = normalizeApiUrl(
    findCliOption(args, "api-url") ??
      process.env.IPEPPER_PRINT_API_URL ??
      process.env.PRINT_AGENT_API_URL ??
      ""
  );
  let token = String(
    findCliOption(args, "token") ??
      process.env.IPEPPER_PRINT_AGENT_TOKEN ??
      process.env.PRINT_AGENT_TOKEN ??
      ""
  ).trim();
  const pollRaw = findCliOption(args, "poll-interval-ms");

  if (!apiUrl && interactive) {
    apiUrl = normalizeApiUrl(
      await promptLine("URL do sistema (ex.: https://seu-dominio.com.br): ")
    );
  }
  if (!apiUrl) {
    console.error(
      "Informe uma URL válida (http:// ou https://) com --api-url=... ou IPEPPER_PRINT_API_URL."
    );
    process.exitCode = 1;
    return;
  }

  if (!token && interactive) {
    token = (await promptLine("Token do agente (ipra_...): ")).trim();
  }
  if (!token) {
    console.error(
      "Informe o token do agente com --token=... ou IPEPPER_PRINT_AGENT_TOKEN."
    );
    process.exitCode = 1;
    return;
  }
  if (token.length > 512) {
    console.error("Token do agente inválido (muito longo).");
    process.exitCode = 1;
    return;
  }

  const existing = readJsonFile(CONFIG_PATH, {});
  const nextConfig = normalizeConfig({
    ...(existing && typeof existing === "object" ? existing : {}),
    api_url: apiUrl,
    agent_token: token,
    ...(pollRaw ? { poll_interval_ms: pollRaw } : {}),
  });
  writeJsonAtomic(CONFIG_PATH, nextConfig);
  console.log(`Configuração salva em ${CONFIG_PATH}`);

  try {
    const poll = await pollJobs(nextConfig);
    if (poll.unauthorized) {
      console.error(
        "Token do agente inválido ou revogado (HTTP 401). Gere/copie o token novamente no painel."
      );
      process.exitCode = 1;
      return;
    }
    console.log("Conexão validada: o servidor aceitou o token do agente.");
  } catch (err) {
    console.warn(
      `Não foi possível validar a conexão agora: ${
        err instanceof Error ? err.message : String(err)
      }. A configuração foi salva e o agente tentará novamente ao iniciar.`
    );
  }
}

function acquireSingleInstanceLock() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve({ ok: true, server: null });
      return;
    }
    const server = net.createServer((socket) => {
      socket.end();
    });
    server.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        resolve({ ok: false, server: null });
      } else {
        // Se o named pipe falhar por outro motivo, segue sem bloquear.
        resolve({ ok: true, server: null });
      }
    });
    server.listen("\\\\.\\pipe\\iPepperPrintAgent", () => {
      resolve({ ok: true, server });
    });
  });
}

async function sleepInterruptible(ms, isStopping) {
  const end = Date.now() + ms;
  while (!isStopping() && Date.now() < end) {
    const remaining = Math.min(500, Math.max(0, end - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    console.log(`iPepper Print Agent ${AGENT_VERSION}`);
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }
  if (args.includes("--setup")) {
    await runSetup(args);
    return;
  }

  const once = args.includes("--once");
  const checkConfig = args.includes("--check-config");
  const config = loadConfig();

  if (!config.api_url || !config.agent_token) {
    const message = `Configuração ausente ou inválida em ${CONFIG_PATH}. Informe a URL do sistema e o token do agente no instalador (ou nas variáveis IPEPPER_PRINT_API_URL e IPEPPER_PRINT_AGENT_TOKEN).`;
    log("error", message);
    if (process.platform === "win32") showWindowsMessageBox(message);
    process.exitCode = 1;
    return;
  }

  if (checkConfig) {
    console.log(`API configurada: ${config.api_url}`);
    console.log("Token do agente: configurado");
    console.log(`Intervalo de polling: ${config.poll_interval_ms} ms`);
    console.log(`Log: ${LOG_PATH}`);
    return;
  }

  const lock = await acquireSingleInstanceLock();
  if (!lock.ok) {
    log("warn", "Já existe uma instância do iPepper Print Agent em execução.");
    return;
  }

  const state = loadState();
  log(
    "info",
    `Agente ${AGENT_VERSION} iniciado em ${config.api_url} (polling ${config.poll_interval_ms} ms).`
  );

  let running = true;
  const stop = () => {
    running = false;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  let unauthorized = false;
  while (running) {
    let result = { unauthorized: false };
    try {
      result = await processCycle(config, state);
    } catch (err) {
      log(
        "error",
        `Ciclo do agente falhou: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    if (result.unauthorized && !unauthorized) {
      log("warn", "Entrando em espera de 30 s por token inválido/revogado.");
    } else if (!result.unauthorized && unauthorized) {
      log("info", "Comunicação com o servidor restabelecida.");
    }
    unauthorized = result.unauthorized;

    if (once) {
      if (result.unauthorized) process.exitCode = 2;
      break;
    }
    const delay = result.unauthorized ? 30000 : config.poll_interval_ms;
    await sleepInterruptible(delay, () => !running);
  }

  if (lock.server) {
    try {
      lock.server.close();
    } catch {
      // Ignora erro ao fechar o named pipe.
    }
  }
  log("info", "Agente encerrado.");
}

if (require.main === module) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    log("error", `Falha fatal do agente: ${message}`);
    if (process.platform === "win32") {
      showWindowsMessageBox(`Falha fatal do iPepper Print Agent: ${message}`);
    }
    process.exitCode = 1;
  });
}
