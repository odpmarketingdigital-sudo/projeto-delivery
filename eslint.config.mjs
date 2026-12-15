import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Assets gerados por scripts/sync-pdfjs-worker.mjs (não versionados).
    "public/pdf.worker.min.mjs",
    "public/pdfjs/**",
  ]),
  {
    // Agente/instalador Windows: CJS puro com builtins do Node (pkg/SEA).
    files: ["agent-windows/**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
]);

export default eslintConfig;
