/**
 * Copia os arquivos estáticos do `pdfjs-dist` para `public/`.
 *
 * O PDF.js roda no navegador e precisa de:
 * - `pdf.worker.min.mjs` — worker que faz o parse/renderização do PDF;
 * - `pdfjs/wasm/*.wasm` — decodificadores de imagens JBIG2/JPEG2000 usados por
 *   alguns PDFs digitalizados (sem eles essas páginas saem em branco).
 *
 * Rodado no `postinstall` e no `prebuild` (ver package.json). Os destinos são
 * gerados e ficam fora do Git — em produção a Vercel executa o `postinstall`
 * antes do build.
 */

import { copyFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const pdfjsDir = path.join(rootDir, "node_modules", "pdfjs-dist");
const buildDir = path.join(pdfjsDir, "build");
const publicDir = path.join(rootDir, "public");

if (!existsSync(path.join(buildDir, "pdf.worker.min.mjs"))) {
  // Não falha o install: sem o pacote (ex.: `npm ci --omit=optional`) o build
  // ainda funciona, apenas a conversão de PDF fica indisponível no modal.
  console.warn(
    "[sync-pdfjs] pdfjs-dist não encontrado em node_modules; worker não copiado.",
  );
  process.exit(0);
}

await mkdir(publicDir, { recursive: true });
await copyFile(
  path.join(buildDir, "pdf.worker.min.mjs"),
  path.join(publicDir, "pdf.worker.min.mjs"),
);

const wasmSourceDir = path.join(pdfjsDir, "wasm");
if (existsSync(wasmSourceDir)) {
  const wasmTargetDir = path.join(publicDir, "pdfjs", "wasm");
  await mkdir(wasmTargetDir, { recursive: true });

  const wasmFiles = (await readdir(wasmSourceDir)).filter((file) =>
    file.endsWith(".wasm"),
  );
  await Promise.all(
    wasmFiles.map((file) =>
      copyFile(path.join(wasmSourceDir, file), path.join(wasmTargetDir, file)),
    ),
  );
}

console.log("[sync-pdfjs] worker e wasm do PDF.js copiados para public/.");
