#!/usr/bin/env node
"use strict";

/**
 * Build do iPepper Print Agent para Windows.
 *
 * 1. Gera o executável `dist/iPepperPrintAgent.exe` com `@yao-pkg/pkg`
 *    (baixado sob demanda via npx; não precisa estar no package.json).
 * 2. Com `--installer`, compila o instalador Inno Setup
 *    `dist/iPepperPrintAgentSetup.exe` a partir de
 *    `installer/ipepper-print-agent.iss` (requer Inno Setup 6 no Windows).
 *
 * Sobre o bytecode V8:
 *   Por padrão o build usa `--no-bytecode --public --public-packages "*"`.
 *   O `.exe` passa a embutir o JavaScript fonte em vez do bytecode V8.
 *   Isso elimina o erro `V8 rejected the bytecode cache` em build cruzado
 *   (Linux/macOS -> Windows ou Node diferente do alvo), porque o bytecode
 *   gerado no host fica preso à versão/flags do V8 do host e é rejeitado no
 *   Windows. O agente usa apenas builtins do Node, então embutir o fonte é
 *   seguro e mantém o `.exe` compatível com Windows x64.
 *   Use `--bytecode` apenas se estiver compilando no mesmo SO/versão do alvo.
 *
 * Uso:
 *   node agent-windows/build.cjs
 *   node agent-windows/build.cjs --target=node22-win-x64
 *   node agent-windows/build.cjs --bytecode
 *   node agent-windows/build.cjs --installer
 *   node agent-windows/build.cjs --installer --iscc="C:\...\ISCC.exe"
 *   node agent-windows/build.cjs --skip-exe --installer
 *
 * Variáveis opcionais:
 *   PKG_SPEC  pacote do pkg (padrão: "@yao-pkg/pkg")
 *   ISCC_EXE  caminho do ISCC.exe do Inno Setup 6
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const ROOT = __dirname;
const ENTRY = path.join(ROOT, "ipepper-print-agent.cjs");
const DIST_DIR = path.join(ROOT, "dist");
const EXE_NAME = "iPepperPrintAgent.exe";
const EXE_PATH = path.join(DIST_DIR, EXE_NAME);
const SETUP_PATH = path.join(DIST_DIR, "iPepperPrintAgentSetup.exe");
const ISS_PATH = path.join(ROOT, "installer", "ipepper-print-agent.iss");
const DEFAULT_TARGET = "node22-win-x64";
const PKG_SPEC = process.env.PKG_SPEC || "@yao-pkg/pkg";

function printUsage() {
  console.log(
    [
      "Uso: node agent-windows/build.cjs [opções]",
      "",
      "  --target=<triple>   alvo do pkg (padrão: node22-win-x64)",
      "  --bytecode          compila bytecode V8 (só use no mesmo SO/versão do alvo)",
      "  --skip-exe          não reconstrói o .exe (reaproveita dist/)",
      "  --installer         compila também o instalador Inno Setup",
      "  --iscc=<caminho>    caminho do ISCC.exe do Inno Setup 6",
      "  --help              mostra esta ajuda",
    ].join("\n")
  );
}

function parseArgs(argv) {
  const options = {
    target: DEFAULT_TARGET,
    bytecode: false,
    skipExe: false,
    installer: false,
    iscc: null,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--bytecode") {
      options.bytecode = true;
    } else if (arg === "--skip-exe") {
      options.skipExe = true;
    } else if (arg === "--installer") {
      options.installer = true;
    } else if (arg.startsWith("--target=")) {
      options.target = arg.slice("--target=".length).trim() || DEFAULT_TARGET;
    } else if (arg === "--target") {
      throw new Error("Use --target=<triple> (ex.: --target=node22-win-x64).");
    } else if (arg.startsWith("--iscc=")) {
      options.iscc = arg.slice("--iscc=".length).trim() || null;
    } else if (arg === "--iscc") {
      throw new Error("Use --iscc=<caminho do ISCC.exe>.");
    } else {
      throw new Error(`Argumento desconhecido: "${arg}". Use --help.`);
    }
  }
  return options;
}

function readAgentVersion() {
  const source = fs.readFileSync(ENTRY, "utf8");
  const match = /const AGENT_VERSION = "([^"]+)"/.exec(source);
  if (!match || !match[1]) {
    throw new Error(
      "Não foi possível ler AGENT_VERSION em ipepper-print-agent.cjs."
    );
  }
  return match[1];
}

function quoteWindowsArg(value) {
  const text = String(value);
  if (!/[\s"&|<>^]/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function runCommand(command, args, options = {}) {
  console.log(`\n> ${command} ${args.join(" ")}`);
  const cwd = options.cwd || ROOT;
  let result;
  if (process.platform === "win32" && /\.cmd$/i.test(command)) {
    const line = [command, ...args].map(quoteWindowsArg).join(" ");
    result = spawnSync(line, {
      shell: true,
      stdio: "inherit",
      cwd,
      env: process.env,
    });
  } else {
    result = spawnSync(command, args, {
      stdio: "inherit",
      cwd,
      env: process.env,
    });
  }
  if (result.error) {
    throw new Error(
      `Falha ao executar "${command}": ${result.error.message}`
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Comando falhou com código ${result.status ?? "desconhecido"}: ${command} ${args.join(" ")}`
    );
  }
}

function resolveIscc(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.ISCC_EXE) candidates.push(process.env.ISCC_EXE);
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 =
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    candidates.push(
      path.join(programFilesX86, "Inno Setup 6", "ISCC.exe"),
      path.join(programFiles, "Inno Setup 6", "ISCC.exe")
    );
  } else {
    const which = spawnSync("which", ["iscc"], { encoding: "utf8" });
    if (which.status === 0 && which.stdout.trim()) {
      candidates.push(which.stdout.trim());
    }
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function describeFile(filePath) {
  const stat = fs.statSync(filePath);
  const hash = crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
  const mb = (stat.size / (1024 * 1024)).toFixed(2);
  console.log(`Arquivo: ${filePath}`);
  console.log(`Tamanho: ${mb} MB`);
  console.log(`SHA-256: ${hash}`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  if (!fs.existsSync(ENTRY)) {
    throw new Error(`Entrypoint não encontrado: ${ENTRY}`);
  }
  const version = readAgentVersion();
  fs.mkdirSync(DIST_DIR, { recursive: true });
  console.log(`iPepper Print Agent ${version} — build para Windows`);
  console.log(`Alvo: ${options.target}`);

  if (!options.skipExe) {
    fs.rmSync(EXE_PATH, { force: true });
    const npxCommand = process.platform === "win32" ? "npx.cmd" : "npx";
    const pkgArgs = [
      "--yes",
      PKG_SPEC,
      ENTRY,
      "--targets",
      options.target,
      "--output",
      EXE_PATH,
      "--compress",
      "GZip",
    ];
    if (options.bytecode) {
      console.log(
        "Bytecode V8: ativado (use somente se o host for igual ao alvo)."
      );
    } else {
      console.log(
        "Bytecode V8: desativado (JS fonte embutido; evita o erro \"V8 rejected the bytecode cache\" em build cruzado)."
      );
      // Sem bytecode o pkg embute o JavaScript fonte. `--public` e
      // `--public-packages "*"` são exigidos pelo pkg nesse modo e liberam os
      // arquivos do próprio app e de qualquer pacote.
      pkgArgs.push("--no-bytecode", "--public", "--public-packages", "*");
    }
    runCommand(npxCommand, pkgArgs);
    if (!fs.existsSync(EXE_PATH)) {
      throw new Error(`O pkg terminou sem gerar ${EXE_PATH}.`);
    }
    describeFile(EXE_PATH);
  } else {
    console.log("--skip-exe: reaproveitando o executável existente.");
    if (!fs.existsSync(EXE_PATH)) {
      throw new Error(
        `${EXE_PATH} não existe; rode sem --skip-exe para gerar o executável.`
      );
    }
  }

  if (options.installer) {
    if (!fs.existsSync(ISS_PATH)) {
      throw new Error(`Script do Inno Setup não encontrado: ${ISS_PATH}`);
    }
    const iscc = resolveIscc(options.iscc);
    if (!iscc) {
      throw new Error(
        "ISCC.exe (Inno Setup 6) não encontrado. Instale o Inno Setup 6 ou informe --iscc=<caminho> / ISCC_EXE."
      );
    }
    fs.rmSync(SETUP_PATH, { force: true });
    runCommand(iscc, [`/DMyAppVersion=${version}`, ISS_PATH]);
    if (!fs.existsSync(SETUP_PATH)) {
      throw new Error(`O Inno Setup terminou sem gerar ${SETUP_PATH}.`);
    }
    describeFile(SETUP_PATH);
  }

  console.log("\nBuild concluído.");
}

try {
  main();
} catch (err) {
  console.error(
    `\nERRO: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exitCode = 1;
}
