/**
 * Copia o instalador do agente de impressão Windows para `public/downloads/`.
 *
 * O painel (**Configurações → Impressão & Agente Local**) expõe o botão
 * "Baixar agente para Windows (.exe)", que aponta para
 * `/downloads/iPepperPrintAgentSetup.exe` (ver `printAgentDownloadUrl()` em
 * `lib/printSettings.ts`). O `.exe` é gerado por `npm run print-agent:build
 * -- --installer` em `agent-windows/dist/` — pasta fora do Git por ser pesada
 * (~15 MB), portanto este script publica uma cópia em `public/downloads/`,
 * também ignorada pelo Git.
 *
 * Rodado no `postinstall` e no `prebuild` (ver package.json). Sem o instalador
 * gerado localmente (ex.: build na Vercel) o script apenas avisa e não falha:
 * nesse caso configure `NEXT_PUBLIC_PRINT_AGENT_DOWNLOAD_URL` apontando para um
 * link externo (Supabase Storage, CDN etc.).
 */

import { copyFile, mkdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const INSTALLER_FILE = "iPepperPrintAgentSetup.exe";

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const sourcePath = path.join(rootDir, "agent-windows", "dist", INSTALLER_FILE);
const targetDir = path.join(rootDir, "public", "downloads");
const targetPath = path.join(targetDir, INSTALLER_FILE);

if (!existsSync(sourcePath)) {
  // Não falha o install/build: o botão continua aparecendo e, em produção, o
  // download deve vir de NEXT_PUBLIC_PRINT_AGENT_DOWNLOAD_URL.
  console.warn(
    `[sync-print-agent] ${INSTALLER_FILE} não encontrado em agent-windows/dist; instalador não publicado em public/downloads.`,
  );
  process.exit(0);
}

await mkdir(targetDir, { recursive: true });

const [sourceStat, targetStat] = await Promise.all([
  stat(sourcePath),
  stat(targetPath).catch(() => null),
]);

if (
  targetStat &&
  targetStat.size === sourceStat.size &&
  targetStat.mtimeMs >= sourceStat.mtimeMs
) {
  console.log(
    "[sync-print-agent] instalador do agente já está atualizado em public/downloads.",
  );
  process.exit(0);
}

await copyFile(sourcePath, targetPath);

const sizeMb = (sourceStat.size / (1024 * 1024)).toFixed(2);
console.log(
  `[sync-print-agent] ${INSTALLER_FILE} (${sizeMb} MB) copiado para public/downloads/.`,
);