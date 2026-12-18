#!/usr/bin/env node
"use strict";

/**
 * iPepper Print Agent — agente local de impressão ESC/POS para Windows.
 *
 * Experience "zero-config" para o usuário final:
 * - Sem terminal, sem `.env.local` e sem chaves do Supabase no PC da loja:
 *   a configuração fica em `%APPDATA%\iPepperPrintAgent\config.json`
 *   (ou em `IPEPPER_AGENT_DATA_DIR` para testes/desenvolvimento).
 * - Se `config.json` não existir (ou estiver inválido), o agente abre uma
 *   janela simples pedindo só o **Token do agente** (a URL do sistema já vem
 *   preenchida em "Avançado") e grava o arquivo em UTF-8.
 * - Depois de configurado roda na **bandeja do sistema** (ícone perto do
 *   relógio), sem janela preta de console, com o menu
 *   Status / Testar impressão / Trocar token / Abrir logs / Sair.
 * - Autentica com o token da loja (`Authorization: Bearer`) nas rotas
 *   `POST /api/print/agent/poll`, `POST /api/print/agent/ack` e
 *   `POST /api/print/agent/test` (cupom de teste da bandeja).
 * - Envia o `payload_base64` do job:
 *     - `escpos_tcp`: TCP RAW para `printer_host:printer_port` (padrão 9100);
 *     - `escpos_usb`: spooler RAW do Windows pelo nome da impressora
 *       (via Win32 `winspool.drv`, sem dependências nativas no executável).
 * - Confirma cada job como `printed` ou `error`; se a confirmação falhar por
 *   rede, guarda o ack pendente em `agent-state.json` e reenvia sem imprimir de
 *   novo (evita cupom duplicado em queda de rede/reinício).
 * - Resiliência: reconexão automática com backoff exponencial, log rotativo em
 *   `%APPDATA%\iPepperPrintAgent\logs\agent.log` e janela de "Trocar token"
 *   quando o token for inválido/revogado (HTTP 401), sem travar o processo.
 * - As janelas (configuração e bandeja) são WinForms via `powershell.exe`
 *   usando scripts `.ps1` gerados em runtime na pasta de dados (mesmo padrão
 *   do `print-raw.ps1`), então o `.exe` é standalone.
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { execFile, spawn } = require("node:child_process");

const AGENT_VERSION = "1.1.0";
const APP_DIR_NAME = "iPepperPrintAgent";
const CONFIG_FILE = "config.json";
const STATE_FILE = "agent-state.json";
const LOGS_DIR_NAME = "logs";
const LOG_FILE = "agent.log";
const LOG_ROTATED_FILES = 3;
const RAW_PRINT_SCRIPT_FILE = "print-raw.ps1";
const SETUP_GUI_SCRIPT_FILE = "ui-setup.ps1";
const TRAY_GUI_SCRIPT_FILE = "ui-tray.ps1";
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_PRINTED_HISTORY = 200;
const DEFAULT_POLL_INTERVAL_MS = 3000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_PRINTER_TIMEOUT_MS = 15000;
const DEFAULT_SETUP_TIMEOUT_MS = 8000;
const DEFAULT_API_URL = "https://www.ipepper.com.br";
const BACKOFF_MAX_MS = 30000;
const TOKEN_ERROR_RETRY_MS = 30000;
const INSTANCE_PIPE_NAME = "iPepperPrintAgent";
const CONTROL_PIPE_NAME = "iPepperPrintAgent-control";
const MIN_TOKEN_LENGTH = 16;
const MAX_TOKEN_LENGTH = 512;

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
const LOGS_DIR = path.join(DATA_DIR, LOGS_DIR_NAME);
const CONFIG_PATH = path.join(DATA_DIR, CONFIG_FILE);
const STATE_PATH = path.join(DATA_DIR, STATE_FILE);
const LOG_PATH = path.join(LOGS_DIR, LOG_FILE);

let dataDirReady = false;

function ensureDataDir() {
  if (dataDirReady) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  dataDirReady = true;
}

function isWindows() {
  return process.platform === "win32";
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

/**
 * Rotação do log: `agent.log` → `agent.log.1` → `agent.log.2` → `agent.log.3`
 * (o mais antigo é descartado). Mantém o tamanho total em ~8 MB.
 */
function rotateLogIfNeeded() {
  try {
    if (!fs.existsSync(LOG_PATH)) return;
    const stat = fs.statSync(LOG_PATH);
    if (stat.size < MAX_LOG_BYTES) return;
    for (let index = LOG_ROTATED_FILES; index >= 1; index -= 1) {
      const from = index === 1 ? LOG_PATH : `${LOG_PATH}.${index - 1}`;
      const to = `${LOG_PATH}.${index}`;
      if (!fs.existsSync(from)) continue;
      if (index === LOG_ROTATED_FILES) fs.rmSync(to, { force: true });
      fs.renameSync(from, to);
    }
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
    // Sem log em disco, continua operando (tenta recriar a pasta no próximo log).
    dataDirReady = false;
  }
  if (process.stdout && process.stdout.isTTY) {
    console.log(line);
  }
}

function showWindowsMessageBox(message) {
  if (!isWindows()) return;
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
    const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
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

/**
 * Grava (quando necessário) um script auxiliar em `DATA_DIR` e devolve o
 * caminho. Scripts com acento são gravados em UTF-8 **com BOM** para que o
 * Windows PowerShell 5.1 (que lê `.ps1` sem BOM como ANSI) interprete os
 * caracteres corretamente.
 */
function ensureScriptFile(fileName, content, options) {
  ensureDataDir();
  const scriptPath = path.join(DATA_DIR, fileName);
  const desired = options && options.bom ? `\uFEFF${content}` : content;
  try {
    const current = fs.existsSync(scriptPath)
      ? fs.readFileSync(scriptPath, "utf8")
      : "";
    if (current !== desired) fs.writeFileSync(scriptPath, desired, "utf8");
  } catch (err) {
    log(
      "warn",
      `Não foi possível gravar ${fileName} em ${DATA_DIR}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return scriptPath;
}

function ensureWindowsRawPrintScript() {
  return ensureScriptFile(RAW_PRINT_SCRIPT_FILE, WINDOWS_RAW_PRINT_SCRIPT);
}
/**
 * Janela de configuração (WinForms). Pede apenas o **token do agente**;
 * a URL do sistema vem preenchida em "Avançado". Ao salvar, o próprio script
 * chama o agente com `--setup --api-url=... --token=...` para validar o token
 * no servidor e gravar o `config.json` (código 0 = ok, 3 = salvo mas sem
 * conexão, 2 = token inválido, 1 = outro erro).
 */
const SETUP_GUI_SCRIPT = `param(
  [Parameter(Mandatory = $true)][string]$ExePath,
  [string]$Mode = 'first-run',
  [string]$DefaultApiUrl = 'https://ipepper.com.br',
  [string]$InitialApiUrl = '',
  [string]$ErrorText = '',
  [string[]]$PreArgs = @()
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$isFirstRun = ($Mode -ne 'change-token')
if ([string]::IsNullOrWhiteSpace($DefaultApiUrl)) { $DefaultApiUrl = 'https://ipepper.com.br' }
if ([string]::IsNullOrWhiteSpace($InitialApiUrl)) { $InitialApiUrl = $DefaultApiUrl }

$formFont = New-Object System.Drawing.Font('Segoe UI', 9)
$boldFont = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
$titleFont = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold)
$monoFont = New-Object System.Drawing.Font('Consolas', 9.5)
$slate = [System.Drawing.Color]::FromArgb(71, 85, 105)
$ink = [System.Drawing.Color]::FromArgb(49, 46, 129)
$red = [System.Drawing.Color]::FromArgb(185, 28, 28)
$green = [System.Drawing.Color]::FromArgb(4, 120, 87)
$white = [System.Drawing.Color]::White

$form = New-Object System.Windows.Forms.Form
$form.Text = 'iPepper Impressão'
$form.ClientSize = New-Object System.Drawing.Size(472, 304)
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.TopMost = $true
$form.Font = $formFont
$form.BackColor = $white

$titleLabel = New-Object System.Windows.Forms.Label
$titleLabel.Location = New-Object System.Drawing.Point(20, 18)
$titleLabel.Size = New-Object System.Drawing.Size(432, 26)
$titleLabel.Font = $titleFont
$titleLabel.ForeColor = $ink
$titleLabel.Text = 'Conectar o agente à sua loja'
if (-not $isFirstRun) { $titleLabel.Text = 'Trocar o token do agente' }
$form.Controls.Add($titleLabel)

$hintLabel = New-Object System.Windows.Forms.Label
$hintLabel.Location = New-Object System.Drawing.Point(20, 48)
$hintLabel.Size = New-Object System.Drawing.Size(432, 34)
$hintLabel.ForeColor = $slate
$hintLabel.UseMnemonic = $false
$hintLabel.Text = 'Cole o token copiado no painel do iPepper (Configurações > Impressão e Agente local > Copiar token).'
$form.Controls.Add($hintLabel)

$tokenLabel = New-Object System.Windows.Forms.Label
$tokenLabel.Location = New-Object System.Drawing.Point(20, 88)
$tokenLabel.Size = New-Object System.Drawing.Size(432, 18)
$tokenLabel.Font = $boldFont
$tokenLabel.ForeColor = $ink
$tokenLabel.Text = 'Token do agente'
$form.Controls.Add($tokenLabel)

$tokenBox = New-Object System.Windows.Forms.TextBox
$tokenBox.Location = New-Object System.Drawing.Point(20, 108)
$tokenBox.Size = New-Object System.Drawing.Size(432, 26)
$tokenBox.Font = $monoFont
$tokenBox.Text = ''
$form.Controls.Add($tokenBox)

$advancedLink = New-Object System.Windows.Forms.LinkLabel
$advancedLink.Location = New-Object System.Drawing.Point(20, 142)
$advancedLink.Size = New-Object System.Drawing.Size(280, 18)
$advancedLink.TabStop = $false
$advancedLink.Text = 'Avançado (endereço do sistema)'
$form.Controls.Add($advancedLink)

$urlLabel = New-Object System.Windows.Forms.Label
$urlLabel.Location = New-Object System.Drawing.Point(20, 168)
$urlLabel.Size = New-Object System.Drawing.Size(432, 16)
$urlLabel.ForeColor = $slate
$urlLabel.Text = 'URL do sistema'
$urlLabel.Visible = $false
$form.Controls.Add($urlLabel)

$urlBox = New-Object System.Windows.Forms.TextBox
$urlBox.Location = New-Object System.Drawing.Point(20, 186)
$urlBox.Size = New-Object System.Drawing.Size(432, 24)
$urlBox.Text = $InitialApiUrl
$urlBox.Visible = $false
$form.Controls.Add($urlBox)

$messageLabel = New-Object System.Windows.Forms.Label
$messageLabel.Location = New-Object System.Drawing.Point(20, 218)
$messageLabel.Size = New-Object System.Drawing.Size(432, 36)
$messageLabel.ForeColor = $red
$messageLabel.Text = $ErrorText
$form.Controls.Add($messageLabel)

$cancelButton = New-Object System.Windows.Forms.Button
$cancelButton.Location = New-Object System.Drawing.Point(146, 260)
$cancelButton.Size = New-Object System.Drawing.Size(96, 30)
$cancelButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$cancelButton.BackColor = [System.Drawing.Color]::FromArgb(241, 245, 249)
$cancelButton.ForeColor = $slate
$cancelButton.Text = 'Sair'
if (-not $isFirstRun) { $cancelButton.Text = 'Cancelar' }
$form.Controls.Add($cancelButton)

$saveButton = New-Object System.Windows.Forms.Button
$saveButton.Location = New-Object System.Drawing.Point(252, 260)
$saveButton.Size = New-Object System.Drawing.Size(200, 30)
$saveButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$saveButton.FlatAppearance.BorderSize = 0
$saveButton.BackColor = [System.Drawing.Color]::FromArgb(99, 102, 241)
$saveButton.ForeColor = $white
$saveButton.Font = $boldFont
$saveButton.Text = 'Salvar e conectar'
$form.Controls.Add($saveButton)

$form.AcceptButton = $saveButton
$form.CancelButton = $cancelButton

$script:ExitCode = 1
$script:Busy = $false
$advancedLink.Add_LinkClicked({
  $urlLabel.Visible = -not $urlLabel.Visible
  $urlBox.Visible = $urlLabel.Visible
  if ($urlBox.Visible) {
    $advancedLink.Text = 'Ocultar endereço do sistema'
  } else {
    $advancedLink.Text = 'Avançado (endereço do sistema)'
  }
})

$saveButton.Add_Click({
  if ($script:Busy) { return }

  $token = $tokenBox.Text.Trim()
  if ([string]::IsNullOrWhiteSpace($token)) {
    $messageLabel.ForeColor = $red
    $messageLabel.Text = 'Informe o token do agente para continuar.'
    $tokenBox.Focus()
    return
  }
  if (($token.Length -lt 16) -or ($token.Length -gt 512)) {
    $messageLabel.ForeColor = $red
    $messageLabel.Text = 'Token incompleto. Copie o token inteiro no painel do iPepper e cole aqui.'
    $tokenBox.Focus()
    $tokenBox.SelectAll()
    return
  }

  $apiUrl = $DefaultApiUrl
  if ($urlBox.Visible) {
    $candidate = $urlBox.Text.Trim()
    if ($candidate -ne '') {
      if ($candidate -notmatch '^[Hh][Tt][Tt][Pp][Ss]?://') {
        $messageLabel.ForeColor = $red
        $messageLabel.Text = 'O endereço do sistema deve começar com http:// ou https://.'
        $urlBox.Focus()
        return
      }
      $apiUrl = $candidate.TrimEnd('/')
    }
  }

  $script:Busy = $true
  $saveButton.Enabled = $false
  $cancelButton.Enabled = $false
  $tokenBox.Enabled = $false
  $urlBox.Enabled = $false
  $advancedLink.Enabled = $false
  $messageLabel.ForeColor = $slate
  $messageLabel.Text = 'Validando o token com o sistema...'
  $form.Refresh()

  $arguments = @()
  if ($null -ne $PreArgs) { $arguments += $PreArgs }
  $arguments += @('--setup', "--api-url=$apiUrl", "--token=$token", '--timeout-ms=8000')

  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $output = & $ExePath @arguments 2>&1 | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previousEap

  if ($code -eq 0) {
    $messageLabel.ForeColor = $green
    $messageLabel.Text = 'Token aceito! Configuração salva.'
    $form.Refresh()
    $script:ExitCode = 0
    $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $form.Close()
    return
  }

  if ($code -eq 3) {
    $script:ExitCode = 0
    $warning = 'Sem conexão com o sistema agora.' + [char]13 + [char]10 + [char]13 + [char]10 + 'O token foi salvo e o agente vai reconectar automaticamente.'
    [void][System.Windows.Forms.MessageBox]::Show($form, $warning, 'iPepper Impressão', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information)
    $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $form.Close()
    return
  }

  $detail = ''
  if ($null -ne $output) {
    $lines = @($output -split "\\r?\\n" | Where-Object { $_.Trim() -ne '' })
    if ($lines.Count -gt 0) { $detail = $lines[$lines.Count - 1].Trim() }
  }
  if ($code -eq 2) {
    $messageLabel.Text = 'Token inválido ou revogado. Gere ou copie o token atual no painel do iPepper e tente novamente.'
  } elseif ($detail -ne '') {
    $messageLabel.Text = $detail
  } else {
    $messageLabel.Text = 'Não foi possível salvar a configuração. Tente novamente.'
  }
  $messageLabel.ForeColor = $red
  $script:Busy = $false
  $saveButton.Enabled = $true
  $cancelButton.Enabled = $true
  $tokenBox.Enabled = $true
  $urlBox.Enabled = $true
  $advancedLink.Enabled = $true
  $tokenBox.Focus()
  $tokenBox.SelectAll()
})

$cancelButton.Add_Click({
  $script:ExitCode = 1
  $form.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
  $form.Close()
})

$form.Add_Shown({
  $form.Activate()
  $tokenBox.Focus()
  if ($ErrorText -ne '') { $tokenBox.SelectAll() }
})

[void]$form.ShowDialog()
exit $script:ExitCode
`.replace(/\n/g, "\r\n");

/**
 * Ícone da bandeja do sistema (WinForms NotifyIcon). Conversa com o agente
 * pelo named pipe `\\\\.\\pipe\\iPepperPrintAgent-control` (JSON por linha) e
 * se encerra sozinho se o agente desaparecer.
 */
const TRAY_GUI_SCRIPT = `param(
  [Parameter(Mandatory = $true)][string]$PipeName,
  [string]$LogsDir = '',
  [string]$Version = ''
)

$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\\iPepperPrintAgentTray', [ref]$created)
if (-not $created) { exit 0 }

$appTitle = 'iPepper Impressão'
if (-not [string]::IsNullOrWhiteSpace($Version)) { $appTitle = 'iPepper Impressão ' + $Version }

function Invoke-AgentCommand {
  param([string]$Command, [int]$TimeoutMs = 2500)
  $pipe = $null
  try {
    $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', $PipeName, [System.IO.Pipes.PipeDirection]::InOut)
    $pipe.Connect($TimeoutMs)
    $utf8 = [System.Text.UTF8Encoding]::new($false)
    $writer = New-Object System.IO.StreamWriter($pipe, $utf8)
    $writer.AutoFlush = $true
    $reader = New-Object System.IO.StreamReader($pipe, [System.Text.Encoding]::UTF8)
    $writer.WriteLine('{"cmd":"' + $Command + '"}')
    $line = $reader.ReadLine()
    if ([string]::IsNullOrWhiteSpace($line)) { return $null }
    return ($line | ConvertFrom-Json)
  } catch {
    return $null
  } finally {
    if ($null -ne $pipe) { try { $pipe.Dispose() } catch { } }
  }
}

$icons = @{}
function New-StatusIcon {
  param([string]$ColorHex)
  if ($icons.ContainsKey($ColorHex)) { return $icons[$ColorHex] }
  $bitmap = New-Object System.Drawing.Bitmap(16, 16)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.Clear([System.Drawing.Color]::Transparent)
  $circle = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($ColorHex))
  $paper = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $graphics.FillEllipse($circle, 0, 0, 15, 15)
  $graphics.FillRectangle($paper, 5, 3, 6, 7)
  $graphics.FillRectangle($paper, 4, 9, 8, 4)
  $circle.Dispose()
  $paper.Dispose()
  $graphics.Dispose()
  $icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
  $bitmap.Dispose()
  $icons[$ColorHex] = $icon
  return $icon
}

$iconConnected = New-StatusIcon -ColorHex '#16A34A'
$iconTokenError = New-StatusIcon -ColorHex '#DC2626'
$iconOffline = New-StatusIcon -ColorHex '#9CA3AF'
$iconError = New-StatusIcon -ColorHex '#D97706'

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem
$statusItem.Text = 'Status: conectando...'
$statusItem.Font = New-Object System.Drawing.Font($statusItem.Font, [System.Drawing.FontStyle]::Bold)
$testItem = New-Object System.Windows.Forms.ToolStripMenuItem
$testItem.Text = 'Testar impressão'
$tokenItem = New-Object System.Windows.Forms.ToolStripMenuItem
$tokenItem.Text = 'Trocar token'
$logsItem = New-Object System.Windows.Forms.ToolStripMenuItem
$logsItem.Text = 'Abrir logs'
$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem
$exitItem.Text = 'Sair'
$separatorOne = New-Object System.Windows.Forms.ToolStripSeparator
$separatorTwo = New-Object System.Windows.Forms.ToolStripSeparator
[void]$menu.Items.Add($statusItem)
[void]$menu.Items.Add($separatorOne)
[void]$menu.Items.Add($testItem)
[void]$menu.Items.Add($tokenItem)
[void]$menu.Items.Add($logsItem)
[void]$menu.Items.Add($separatorTwo)
[void]$menu.Items.Add($exitItem)

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = $iconOffline
$notifyIcon.Text = 'iPepper Impressão - conectando...'
$notifyIcon.ContextMenuStrip = $menu
$notifyIcon.Visible = $true

$script:LastState = ''
$script:LastDetail = ''
$script:Failures = 0
function Show-Balloon {
  param([string]$Message, [string]$Kind = 'Info')
  $icon = [System.Windows.Forms.ToolTipIcon]::Info
  if ($Kind -eq 'Warning') { $icon = [System.Windows.Forms.ToolTipIcon]::Warning }
  if ($Kind -eq 'Error') { $icon = [System.Windows.Forms.ToolTipIcon]::Error }
  try { $notifyIcon.ShowBalloonTip(6000, $appTitle, $Message, $icon) } catch { }
}

function Get-StatusLabel {
  param([string]$State)
  if ($State -eq 'connected') { return 'Conectado' }
  if ($State -eq 'token_error') { return 'Erro de token' }
  if ($State -eq 'offline') { return 'Sem internet' }
  if ($State -eq 'error') { return 'Erro no servidor' }
  return 'Conectando...'
}

function Update-Status {
  $response = Invoke-AgentCommand -Command 'status'
  if ($null -eq $response) {
    $script:Failures = $script:Failures + 1
    if ($script:Failures -ge 2) {
      $timer.Stop()
      $notifyIcon.Visible = $false
      [System.Windows.Forms.Application]::Exit()
    }
    return
  }
  $script:Failures = 0

  $state = [string]$response.state
  if ([string]::IsNullOrWhiteSpace($state)) { $state = 'starting' }
  $script:LastDetail = [string]$response.detail

  $label = Get-StatusLabel -State $state
  $statusItem.Text = 'Status: ' + $label
  $notifyIcon.Text = 'iPepper Impressão - ' + $label

  if ($state -eq 'connected') { $notifyIcon.Icon = $iconConnected }
  elseif ($state -eq 'token_error') { $notifyIcon.Icon = $iconTokenError }
  elseif ($state -eq 'error') { $notifyIcon.Icon = $iconError }
  else { $notifyIcon.Icon = $iconOffline }

  $previous = $script:LastState
  if ($state -ne $previous) {
    $script:LastState = $state
    if ($state -eq 'token_error') {
      Show-Balloon -Message 'Token inválido ou revogado. Clique no ícone do iPepper e escolha "Trocar token".' -Kind Warning
    } elseif ($state -eq 'connected' -and $previous -ne '') {
      Show-Balloon -Message 'Conectado. O agente voltou a imprimir os pedidos.' -Kind Info
    } elseif ($state -eq 'offline' -and $previous -eq 'connected') {
      Show-Balloon -Message 'Sem conexão com o sistema. O agente vai tentar reconectar sozinho.' -Kind Warning
    }
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1500
$timer.Add_Tick({ Update-Status })

$statusItem.Add_Click({
  $lines = @()
  $lines += 'Status: ' + (Get-StatusLabel -State $script:LastState)
  if ($script:LastDetail -ne '') { $lines += $script:LastDetail }
  $response = Invoke-AgentCommand -Command 'status'
  if ($null -eq $response) {
    $lines += 'O agente não respondeu. Use "Sair" e abra o iPepper Impressão novamente.'
  } else {
    if ($response.api_url) { $lines += 'Sistema: ' + [string]$response.api_url }
    if ($response.last_success_at) { $lines += 'Último contato: ' + [string]$response.last_success_at }
    if ($response.last_print_at) { $lines += 'Última impressão: ' + [string]$response.last_print_at }
    if ($response.log_path) { $lines += 'Log: ' + [string]$response.log_path }
  }
  [void][System.Windows.Forms.MessageBox]::Show(($lines -join [Environment]::NewLine), $appTitle, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information)
})

$testItem.Add_Click({
  $response = Invoke-AgentCommand -Command 'test-print' -TimeoutMs 25000
  if ($null -eq $response) {
    Show-Balloon -Message 'O agente não respondeu ao teste. Use "Sair" e abra o iPepper Impressão novamente.' -Kind Error
    return
  }
  $message = [string]$response.message
  if ([string]::IsNullOrWhiteSpace($message)) {
    if ($response.ok) { $message = 'Cupom de teste enviado para a impressora.' } else { $message = 'Não foi possível enviar o cupom de teste.' }
  }
  if ($response.ok) { Show-Balloon -Message $message -Kind Info } else { Show-Balloon -Message $message -Kind Warning }
})

$tokenItem.Add_Click({
  $response = Invoke-AgentCommand -Command 'change-token'
  if ($null -eq $response) {
    Show-Balloon -Message 'O agente não respondeu. Use "Sair" e abra o iPepper Impressão novamente.' -Kind Error
  } else {
    Show-Balloon -Message 'Janela aberta: cole o novo token e clique em "Salvar e conectar".' -Kind Info
  }
})

$logsItem.Add_Click({
  $target = $LogsDir
  if ([string]::IsNullOrWhiteSpace($target)) { $target = Join-Path $env:APPDATA 'iPepperPrintAgent\\logs' }
  try {
    if (-not (Test-Path -LiteralPath $target)) { [void](New-Item -ItemType Directory -Path $target -Force) }
    $logFile = Join-Path $target 'agent.log'
    if (Test-Path -LiteralPath $logFile) {
      Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + $logFile + '"')
    } else {
      Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $target + '"')
    }
  } catch {
    Show-Balloon -Message ('Não foi possível abrir a pasta de logs: ' + $target) -Kind Warning
  }
})

$exitItem.Add_Click({
  [void](Invoke-AgentCommand -Command 'quit' -TimeoutMs 1500)
  $timer.Stop()
  $notifyIcon.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})

$notifyIcon.Add_MouseClick({
  param($sender, $eventArgs)
  if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    $menu.Show([System.Windows.Forms.Cursor]::Position)
  }
})

Update-Status
$timer.Start()
[System.Windows.Forms.Application]::Run()
try { $notifyIcon.Visible = $false } catch { }
`.replace(/\n/g, "\r\n");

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
    const error = new Error(
      `Polling recusado (HTTP ${res.status}): ${readErrorMessage(
        res.data,
        "sem detalhes"
      )}`
    );
    error.httpStatus = res.status;
    throw error;
  }
  const jobs =
    res.data && typeof res.data === "object" && Array.isArray(res.data.jobs)
      ? res.data.jobs
      : [];
  return { unauthorized: false, jobs };
}

/**
 * Um ciclo completo: reenvia acks pendentes, consulta a fila e imprime.
 * Retorna `{ unauthorized, ok, error, httpStatus }` (usado para o backoff e
 * para o status exibido na bandeja).
 */
async function processCycle(config, state) {
  const tokenRejected = () => ({
    unauthorized: true,
    ok: false,
    error: "Token do agente inválido ou revogado.",
    httpStatus: null,
  });

  const flushed = await flushPendingAcks(config, state);
  if (flushed.unauthorized) return tokenRejected();

  let poll;
  try {
    poll = await pollJobs(config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log("error", `Falha ao consultar a fila: ${message}`);
    return {
      unauthorized: false,
      ok: false,
      error: message,
      httpStatus:
        err && typeof err.httpStatus === "number" ? err.httpStatus : null,
    };
  }
  if (poll.unauthorized) return tokenRejected();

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
      if (ack.unauthorized) return tokenRejected();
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
      agentStatus.last_print_at = new Date().toISOString();
      const ack = await confirmJob(config, state, id, "printed", null);
      if (ack.unauthorized) return tokenRejected();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", `Falha ao imprimir o job ${id}: ${message}`);
      const ack = await confirmJob(config, state, id, "error", message);
      if (ack.unauthorized) return tokenRejected();
    }
  }

  return { unauthorized: false, ok: true, error: null, httpStatus: null };
}

// ---------------------------------------------------------------------------
// Status do agente, IPC da bandeja e janelas do Windows
// ---------------------------------------------------------------------------

/**
 * Estado resumido lido pela bandeja (named pipe) — não persiste em disco.
 */
const agentStatus = {
  state: "starting",
  detail: "Iniciando...",
  api_url: "",
  version: AGENT_VERSION,
  updated_at: new Date().toISOString(),
  last_success_at: null,
  last_print_at: null,
  log_path: LOG_PATH,
};

function setAgentStatus(state, detail) {
  const nextDetail = typeof detail === "string" ? detail : "";
  if (agentStatus.state === state && agentStatus.detail === nextDetail) {
    return false;
  }
  agentStatus.state = state;
  agentStatus.detail = nextDetail;
  agentStatus.updated_at = new Date().toISOString();
  return true;
}

function readConfigStamp() {
  try {
    const stat = fs.statSync(CONFIG_PATH);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

/**
 * Monta o comando que reexecuta o próprio agente (funciona tanto no `.exe`
 * gerado pelo pkg quanto em `node ipepper-print-agent.cjs` em dev).
 */
function buildSelfCommand(extraArgs) {
  if (process.pkg) return { file: process.execPath, preArgs: [] };
  return { file: process.execPath, preArgs: [path.resolve(__filename)] };
}

function runPowerShellScript(scriptPath, scriptArgs, options) {
  return new Promise((resolve) => {
    execFile(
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
        ...scriptArgs,
      ],
      { windowsHide: true, maxBuffer: 1024 * 1024, ...(options || {}) },
      (error, stdout, stderr) => {
        const code =
          error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        resolve({
          code,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      }
    );
  });
}

let setupDialogOpen = false;

/**
 * Abre a janela WinForms de configuração (`ui-setup.ps1`) e espera fechar.
 * Retorna `{ code, cancelled }` — `code === 0` significa token validado (ou
 * salvo sem conexão) e `config.json` gravado.
 */
async function runGraphicalSetup(options) {
  const opts = options || {};
  if (!isWindows()) {
    log("warn", "A janela gráfica de configuração só existe no Windows.");
    return { code: 1, cancelled: true };
  }
  if (setupDialogOpen) return { code: 1, cancelled: true };
  setupDialogOpen = true;
  try {
    const mode = opts.mode === "change-token" ? "change-token" : "first-run";
    const scriptPath = ensureScriptFile(
      SETUP_GUI_SCRIPT_FILE,
      SETUP_GUI_SCRIPT,
      { bom: true }
    );
    const self = buildSelfCommand();
    const current = loadConfig();
    const scriptArgs = [
      "-ExePath",
      self.file,
      "-Mode",
      mode,
      "-DefaultApiUrl",
      DEFAULT_API_URL,
      "-InitialApiUrl",
      current.api_url || DEFAULT_API_URL,
    ];
    if (opts.errorText) scriptArgs.push("-ErrorText", String(opts.errorText));
    if (self.preArgs.length > 0) scriptArgs.push("-PreArgs", ...self.preArgs);

    log(
      "info",
      mode === "change-token"
        ? "Abrindo a janela de troca de token."
        : "Abrindo a janela de configuração inicial (token do agente)."
    );
    const result = await runPowerShellScript(scriptPath, scriptArgs);
    const errOut = result.stderr.trim();
    if (errOut) {
      log("warn", `Janela de configuração: ${errOut.slice(0, 600)}`);
    }
    return { code: result.code, cancelled: result.code !== 0 };
  } finally {
    setupDialogOpen = false;
  }
}

function spawnTrayHelper() {
  if (!isWindows()) return null;
  const scriptPath = ensureScriptFile(TRAY_GUI_SCRIPT_FILE, TRAY_GUI_SCRIPT, {
    bom: true,
  });
  const child = spawn(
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
      "-PipeName",
      CONTROL_PIPE_NAME,
      "-LogsDir",
      LOGS_DIR,
      "-Version",
      AGENT_VERSION,
    ],
    { windowsHide: true, stdio: "ignore" }
  );
  child.on("error", (err) => {
    log(
      "warn",
      `Não foi possível abrir o ícone da bandeja: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  });
  return child;
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", () => finish(true));
  });
}

/**
 * Espera cancelável usada entre ciclos: `wake()` interrompe o sono (ex.: o
 * usuário salvou um token novo ou pediu teste de impressão pela bandeja).
 */
function createSleeper() {
  let timer = null;
  let resolver = null;
  let pending = false;
  return {
    sleep(ms) {
      if (pending) {
        pending = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        resolver = resolve;
        timer = setTimeout(() => {
          timer = null;
          resolver = null;
          resolve();
        }, ms);
      });
    },
    wake() {
      if (!timer || !resolver) {
        pending = true;
        return;
      }
      clearTimeout(timer);
      const resolve = resolver;
      timer = null;
      resolver = null;
      resolve();
    },
  };
}

/**
 * Enfileira um cupom de teste na loja do token (`POST /api/print/agent/test`).
 * Usado pelo item "Testar impressão" da bandeja.
 */
async function enqueueTestPrint(config) {
  let res;
  try {
    res = await requestJson(config, "api/print/agent/test", {
      method: "POST",
      body: {},
    });
  } catch (err) {
    return {
      ok: false,
      message: `Sem conexão com o sistema: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  if (res.status === 401) {
    return {
      ok: false,
      unauthorized: true,
      message:
        'Token inválido ou revogado. Use "Trocar token" para colar o token atual.',
    };
  }
  if (res.status < 200 || res.status >= 300) {
    return {
      ok: false,
      message: readErrorMessage(
        res.data,
        `Não foi possível enviar o cupom de teste (HTTP ${res.status}).`
      ),
    };
  }
  const data = res.data && typeof res.data === "object" ? res.data : {};
  if (!data.queued) {
    return {
      ok: false,
      message: readErrorMessage(
        res.data,
        "Nenhum setor de impressão ativo na loja. Configure em Impressão e Agente local."
      ),
    };
  }
  const label =
    typeof data.station_label === "string" && data.station_label.trim()
      ? data.station_label.trim()
      : typeof data.station_key === "string" && data.station_key.trim()
        ? data.station_key.trim()
        : "setor configurado";
  return { ok: true, message: `Cupom de teste enviado para "${label}".` };
}

/**
 * Canal de controle da bandeja: named pipe com JSON por linha.
 * Comandos: `status`, `test-print`, `change-token`, `quit`.
 */
function startControlServer(handler) {
  return new Promise((resolve) => {
    if (!isWindows()) {
      resolve(null);
      return;
    }
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
          if (!line) continue;
          void answerControlRequest(line, socket, handler);
        }
      });
      socket.on("error", () => {
        // Bandeja desconectou; nada a fazer.
      });
    });
    server.once("error", (err) => {
      log(
        "warn",
        `Canal de controle da bandeja indisponível (${
          err && err.code ? err.code : "erro"
        }).`
      );
      resolve(null);
    });
    server.listen(`\\\\.\\pipe\\${CONTROL_PIPE_NAME}`, () => resolve(server));
  });
}

async function answerControlRequest(line, socket, handler) {
  let request = null;
  try {
    request = JSON.parse(line);
  } catch {
    request = null;
  }
  const command =
    request && typeof request.cmd === "string" ? request.cmd.trim() : "";
  let response;
  try {
    response = await handler(command);
  } catch (err) {
    response = {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (!response || typeof response !== "object") response = { ok: false };
  try {
    socket.write(`${JSON.stringify(response)}\n`);
  } catch {
    // Bandeja fechou no meio da resposta; ignora.
  }
  if (command === "quit") {
    try {
      socket.end();
    } catch {
      // Ignora.
    }
  }
}

// ---------------------------------------------------------------------------
// Configuração via CLI (--setup) e loop principal
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(
    [
      `iPepper Print Agent ${AGENT_VERSION}`,
      "",
      "Uso: iPepperPrintAgent.exe [--once] [--check-config] [--no-tray] [--version] [--help]",
      "     iPepperPrintAgent.exe --gui                 (janela para trocar o token)",
      "     iPepperPrintAgent.exe --setup [--api-url=URL] [--token=TOKEN] [--timeout-ms=8000]",
      "",
      "Sem argumentos o agente roda na bandeja do sistema; na primeira execução",
      "(sem config.json) ele abre a janela pedindo apenas o token do agente.",
      "",
      "Configuração (em %APPDATA%\\iPepperPrintAgent\\config.json):",
      '  { "api_url": "https://ipepper.com.br", "agent_token": "ipra_..." }',
      "",
      "Códigos de saída:",
      "  0  sucesso",
      "  1  erro de uso / configuração não salva",
      "  2  token do agente inválido ou revogado (HTTP 401)",
      "  3  configuração salva, mas sem conexão para validar agora",
      "",
      "Variáveis de ambiente opcionais (sobrescrevem o arquivo):",
      "  IPEPPER_PRINT_API_URL",
      "  IPEPPER_PRINT_AGENT_TOKEN",
      "  IPEPPER_PRINT_POLL_INTERVAL_MS",
      "  IPEPPER_AGENT_DATA_DIR (testes/desenvolvimento)",
      "",
      "Log: %APPDATA%\\iPepperPrintAgent\\logs\\agent.log (rotativo, 2 MB x 4)",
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
    const fallbackUrl =
      normalizeApiUrl(readJsonFile(CONFIG_PATH, {}).api_url) || DEFAULT_API_URL;
    const typed = (await promptLine(`URL do sistema [${fallbackUrl}]: `)).trim();
    apiUrl = normalizeApiUrl(typed) || fallbackUrl;
  }
  if (!apiUrl) {
    apiUrl = normalizeApiUrl(readJsonFile(CONFIG_PATH, {}).api_url) || DEFAULT_API_URL;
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
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) {
    console.error(
      `Token do agente inválido: esperado entre ${MIN_TOKEN_LENGTH} e ${MAX_TOKEN_LENGTH} caracteres (copie o token inteiro no painel do iPepper).`
    );
    process.exitCode = 1;
    return;
  }

  const validationTimeout = clampInt(
    findCliOption(args, "timeout-ms"),
    DEFAULT_SETUP_TIMEOUT_MS,
    2000,
    60000
  );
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
    const poll = await pollJobs({
      ...nextConfig,
      request_timeout_ms: validationTimeout,
    });
    if (poll.unauthorized) {
      console.error(
        "Token do agente inválido ou revogado (HTTP 401). Gere/copie o token novamente no painel do iPepper."
      );
      process.exitCode = 2;
      return;
    }
    console.log("Conexão validada: o servidor aceitou o token do agente.");
  } catch (err) {
    console.warn(
      `Não foi possível validar a conexão agora (${
        err instanceof Error ? err.message : String(err)
      }). O token foi salvo e o agente tentará novamente ao iniciar.`
    );
    process.exitCode = 3;
  }
}

function acquireSingleInstanceLock() {
  return new Promise((resolve) => {
    if (!isWindows()) {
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
    server.listen(`\\\\.\\pipe\\${INSTANCE_PIPE_NAME}`, () => {
      resolve({ ok: true, server });
    });
  });
}

function isConfigured(config) {
  return Boolean(config && config.api_url && config.agent_token);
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
  if (args.includes("--gui")) {
    await runGraphicalSetup({ mode: "change-token" });
    return;
  }

  const once = args.includes("--once");
  const checkConfig = args.includes("--check-config");
  const useTray =
    isWindows() && !once && !checkConfig && !args.includes("--no-tray");

  let config = loadConfig();

  if (!isConfigured(config)) {
    if (useTray) {
      // Primeira execução: em vez de morrer com erro, pede só o token do
      // agente numa janela (a URL do sistema já vem preenchida).
      log(
        "info",
        "Configuração não encontrada; abrindo a janela de configuração inicial."
      );
      await runGraphicalSetup({ mode: "first-run" });
      config = loadConfig();
      if (!isConfigured(config)) {
        log(
          "info",
          "Configuração inicial não concluída; encerrando. Abra o iPepper Impressão quando tiver o token em mãos."
        );
        return;
      }
    } else {
      const message = `Configuração ausente ou inválida em ${CONFIG_PATH}. Use "iPepperPrintAgent.exe --gui" (ou "--setup --token=...") para informar o token do agente.`;
      log("error", message);
      console.error(message);
      if (isWindows() && !once && !checkConfig) showWindowsMessageBox(message);
      process.exitCode = 1;
      return;
    }
  }

  if (checkConfig) {
    console.log(`API configurada: ${config.api_url}`);
    console.log("Token do agente: configurado");
    console.log(`Intervalo de polling: ${config.poll_interval_ms} ms`);
    console.log(`Log: ${LOG_PATH}`);
    return;
  }

  // `--once` roda mesmo com o agente em execução (útil para diagnóstico).
  const lock = once
    ? { ok: true, server: null }
    : await acquireSingleInstanceLock();
  if (!lock.ok) {
    log("warn", "Já existe uma instância do iPepper Print Agent em execução.");
    return;
  }

  const state = loadState();
  const sleeper = createSleeper();
  let running = true;
  let stopReason = "";
  let trayChild = null;
  let trayRestarts = 0;
  let configStamp = readConfigStamp();
  let tokenDialogAutoOpened = false;
  let backoffMs = Math.min(config.poll_interval_ms, BACKOFF_MAX_MS);
  let lastRetryDelay = 0;

  agentStatus.api_url = config.api_url;
  agentStatus.log_path = LOG_PATH;

  const resetBackoff = () => {
    backoffMs = Math.min(config.poll_interval_ms, BACKOFF_MAX_MS);
  };

  const requestStop = (reason) => {
    if (!running) return;
    stopReason = reason;
    running = false;
    sleeper.wake();
  };

  const startTray = () => {
    trayChild = spawnTrayHelper();
    if (!trayChild) return;
    trayChild.once("exit", (code) => {
      trayChild = null;
      if (!useTray || !running) return;
      trayRestarts += 1;
      if (trayRestarts > 5) {
        log(
          "warn",
          "O ícone da bandeja encerrou várias vezes; o agente segue rodando em segundo plano."
        );
        return;
      }
      log(
        "warn",
        `Ícone da bandeja encerrado (código ${code ?? "?"}); reabrindo em 3 s.`
      );
      const restartTimer = setTimeout(() => {
        if (running) startTray();
      }, 3000);
      if (typeof restartTimer.unref === "function") restartTimer.unref();
    });
  };

  const openTokenDialog = async () => {
    const before = config;
    const result = await runGraphicalSetup({ mode: "change-token" });
    const after = loadConfig();
    if (result.code !== 0 || !isConfigured(after)) {
      log("info", "Troca de token cancelada; mantendo o token atual.");
      return;
    }
    const changed =
      after.agent_token !== before.agent_token ||
      after.api_url !== before.api_url;
    config = after;
    agentStatus.api_url = config.api_url;
    resetBackoff();
    configStamp = readConfigStamp();
    tokenDialogAutoOpened = false;
    if (changed) {
      setAgentStatus("starting", "Token atualizado. Reconectando...");
      log("info", "Novo token salvo; reconectando ao sistema.");
    }
    sleeper.wake();
  };

  const controlServer = useTray
    ? await startControlServer(async (command) => {
        if (command === "status") return { ok: true, ...agentStatus };
        if (command === "test-print") {
          const result = await enqueueTestPrint(config);
          if (result.ok) {
            log("info", "Cupom de teste enfileirado pela bandeja.");
            sleeper.wake();
          } else {
            log(
              "warn",
              `Teste de impressão pela bandeja falhou: ${result.message}`
            );
            if (result.unauthorized) tokenDialogAutoOpened = false;
          }
          return {
            ok: result.ok,
            unauthorized: Boolean(result.unauthorized),
            message: result.message,
          };
        }
        if (command === "change-token") {
          void openTokenDialog();
          return { ok: true, message: "Janela de troca de token aberta." };
        }
        if (command === "quit") {
          requestStop("bandeja");
          return { ok: true, message: "Encerrando o agente." };
        }
        return {
          ok: false,
          message: `Comando desconhecido: ${command || "vazio"}`,
        };
      })
    : null;

  if (useTray) startTray();
  process.on("SIGINT", () => requestStop("SIGINT"));
  process.on("SIGTERM", () => requestStop("SIGTERM"));

  log(
    "info",
    `Agente ${AGENT_VERSION} iniciado em ${config.api_url} (polling ${
      config.poll_interval_ms
    } ms${useTray ? ", bandeja ativa" : ""}).`
  );
  setAgentStatus("starting", "Conectando ao sistema...");

  while (running) {
    // Se o config.json mudou por fora (janela da bandeja ou CLI), recarrega.
    const stamp = readConfigStamp();
    if (stamp !== configStamp) {
      configStamp = stamp;
      const reloaded = loadConfig();
      if (isConfigured(reloaded)) {
        config = reloaded;
        agentStatus.api_url = config.api_url;
        resetBackoff();
        tokenDialogAutoOpened = false;
        log("info", `Configuração recarregada de ${CONFIG_PATH}.`);
        sleeper.wake();
      } else {
        log(
          "warn",
          `Configuração em ${CONFIG_PATH} ficou inválida; mantendo a última configuração válida.`
        );
      }
    }

    let cycle;
    try {
      cycle = await processCycle(config, state);
    } catch (err) {
      cycle = {
        unauthorized: false,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        httpStatus: null,
      };
      log("error", `Ciclo do agente falhou: ${cycle.error}`);
    }

    let stateChanged = false;
    if (cycle.ok) {
      resetBackoff();
      tokenDialogAutoOpened = false;
      agentStatus.last_success_at = new Date().toISOString();
      stateChanged = setAgentStatus("connected", "Conectado.");
    } else if (cycle.unauthorized) {
      stateChanged = setAgentStatus(
        "token_error",
        'Token inválido ou revogado. Use "Trocar token".'
      );
    } else {
      stateChanged = setAgentStatus(
        cycle.httpStatus ? "error" : "offline",
        cycle.error || "Sem conexão com o sistema."
      );
    }

    if (once) {
      if (cycle.unauthorized) process.exitCode = 2;
      else if (!cycle.ok) process.exitCode = 3;
      break;
    }

    let delay = config.poll_interval_ms;
    if (cycle.unauthorized) {
      delay = TOKEN_ERROR_RETRY_MS;
    } else if (!cycle.ok) {
      delay = backoffMs;
      backoffMs = Math.min(
        BACKOFF_MAX_MS,
        Math.max(config.poll_interval_ms, backoffMs) * 2
      );
    }

    if (stateChanged) {
      if (agentStatus.state === "connected") {
        log("info", "Conectado ao sistema; aguardando pedidos.");
      } else if (agentStatus.state === "token_error") {
        log(
          "warn",
          'Token do agente inválido ou revogado. Gere um novo token no painel e use "Trocar token".'
        );
      } else if (agentStatus.state === "offline") {
        log("warn", `Sem conexão com o sistema: ${agentStatus.detail}`);
      } else if (agentStatus.state === "error") {
        log("error", `Servidor respondeu com erro: ${agentStatus.detail}`);
      }
    }

    if (cycle.ok) {
      lastRetryDelay = 0;
    } else if (delay !== lastRetryDelay) {
      // Loga apenas quando o intervalo muda (evita repetir a mesma linha em
      // cada tentativa durante uma queda longa de rede).
      lastRetryDelay = delay;
      log("info", `Próxima tentativa em ${Math.round(delay / 1000)} s.`);
    }

    if (cycle.unauthorized && useTray && !tokenDialogAutoOpened) {
      tokenDialogAutoOpened = true;
      log(
        "info",
        "Abrindo a janela de troca de token (token recusado pelo servidor)."
      );
      void openTokenDialog();
    }

    await sleeper.sleep(delay);
  }

  if (controlServer) {
    try {
      controlServer.close();
    } catch {
      // Ignora erro ao fechar o canal de controle.
    }
  }
  if (trayChild) {
    const exited = await waitForExit(trayChild, 6000);
    if (!exited) {
      try {
        trayChild.kill();
      } catch {
        // Ignora.
      }
    }
  }
  if (lock.server) {
    try {
      lock.server.close();
    } catch {
      // Ignora erro ao fechar o named pipe.
    }
  }
  log("info", `Agente encerrado${stopReason ? ` (${stopReason})` : ""}.`);
  process.exit();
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
