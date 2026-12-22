/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Diagnóstico das notificações automáticas de pedido pelo WhatsApp.
 *
 * Rode para descobrir, em UM comando, por que a notificação não chegou:
 *
 *   node scripts/check-whatsapp-order-notify.cjs              (só leitura)
 *   node scripts/check-whatsapp-order-notify.cjs --send       (envia de verdade)
 *   node scripts/check-whatsapp-order-notify.cjs --order=<uuid>
 *   node scripts/check-whatsapp-order-notify.cjs --slug=restaurante-teste
 *
 * Para apontar para a Evolution de produção sem editar `.env.local`:
 *
 *   EVOLUTION_API_URL=https://wa.ipepper.com.br EVOLUTION_API_KEY=<chave> \
 *     node scripts/check-whatsapp-order-notify.cjs --send
 *
 * O que ele mostra, na ordem em que a notificação acontece:
 *  1. `EVOLUTION_API_URL` em uso e se a chave está definida (nunca a imprime);
 *  2. estado da instância em `GET /instance/connectionState/{instance}`;
 *  3. instâncias existentes na Evolution (nome + estado + dono);
 *  4. a loja do pedido: `whatsapp`, `phone` e `whatsapp_instance_name`;
 *  5. o pedido: status e `customer_phone`;
 *  6. os números de destino já normalizados (loja e cliente) — os MESMOS que
 *     `lib/whatsapp/orderNotifications.ts` manda para a Evolution;
 *  7. com `--send`: o `POST /message/sendText/{instance}` com o payload real
 *     (`{ number, text, linkPreview }`), o status HTTP e o corpo da resposta.
 *
 * Somente leitura por padrão: nada é gravado no banco e nenhuma mensagem é
 * enviada sem `--send`. A `EVOLUTION_API_KEY` não é impressa em nenhum log.
 *
 * O aviso `MODULE_TYPELESS_PACKAGE_JSON` do Node é esperado: os módulos reais
 * do app (`lib/whatsappPhone.ts`, `lib/whatsapp/evolution.ts`) são TypeScript e
 * o Node 22+ os carrega direto (type stripping), sem precisar compilar.
 */
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const root = path.join(__dirname, "..");
const out = [];
function log(...a) {
  const line = a.join(" ");
  out.push(line);
  console.log(line);
}

/** Grava o relatório em arquivo (útil quando o terminal não captura a saída). */
function flush() {
  try {
    fs.writeFileSync("/tmp/check-whatsapp-order-notify.txt", out.join("\n"));
  } catch {
    /* relatório em arquivo é opcional */
  }
}

/** Lê um `.env` simples (`CHAVE=valor`), ignorando comentários. */
function readEnvFile(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return env;
}

/** Argumento `--nome=valor` (string vazia quando ausente). */
function arg(name) {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : "";
}

/** `true` quando a flag seca (`--send`) está presente. */
function flag(name) {
  return process.argv.includes(`--${name}`);
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* corpo não-JSON: mantém o texto bruto */
  }
  return { status: res.status, body, text };
}

async function main() {
  const env = readEnvFile(path.join(root, ".env.local"));

  // A Evolution configurada no shell tem prioridade sobre o `.env.local`.
  const evoUrl = (process.env.EVOLUTION_API_URL || env.EVOLUTION_API_URL || "")
    .trim()
    .replace(/\/+$/, "");
  const evoKey = (
    process.env.EVOLUTION_API_KEY ||
    env.EVOLUTION_API_KEY ||
    ""
  ).trim();
  process.env.EVOLUTION_API_URL = evoUrl;
  process.env.EVOLUTION_API_KEY = evoKey;

  log("== ambiente ==");
  log("EVOLUTION_API_URL:", evoUrl || "(vazio)");
  log(
    "EVOLUTION_API_KEY:",
    evoKey ? `definida (${evoKey.length} chars)` : "(vazia)"
  );

  // Módulos reais da aplicação: o envio usa o MESMO código do app.
  const phoneLib = await import(
    pathToFileURL(path.join(root, "lib/whatsappPhone.ts")).href
  );
  const evoLib = await import(
    pathToFileURL(path.join(root, "lib/whatsapp/evolution.ts")).href
  );

  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    log(
      "\nERRO: NEXT_PUBLIC_SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY ausentes no .env.local."
    );
    return;
  }
  const supaHeaders = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    Accept: "application/json",
  };

  // ------------------------------------------------------------------ loja
  const slug = arg("slug") || "burger-gourmet";
  const storeRes = await getJson(
    `${supabaseUrl}/rest/v1/establishments?select=id,name,slug,whatsapp,phone,whatsapp_instance_name,whatsapp_connected,ai_enabled&slug=eq.${encodeURIComponent(
      slug
    )}&limit=1`,
    supaHeaders
  );
  const store = Array.isArray(storeRes.body) ? storeRes.body[0] : null;
  log("\n== loja ==");
  log("slug:", slug, "| HTTP", storeRes.status);
  log(JSON.stringify(store, null, 1));

  if (!store) {
    log("\nERRO: loja não encontrada. Use --slug=<slug>.");
    return;
  }

  // Instância: mesma normalização de `normalizeWhatsappInstanceName`
  // (minúsculas, sem espaços, só `a-z0-9._-`).
  const instanceName = String(store.whatsapp_instance_name ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9._-]/g, "")
    .replace(/^-+|-+$/g, "");
  log("\n== instância ==");
  log("normalizada:", instanceName || "(vazia — nada seria enviado)");

  if (instanceName && evoUrl && evoKey) {
    const state = await evoLib.fetchEvolutionConnectionState(instanceName);
    log(
      "connectionState:",
      JSON.stringify({
        state: state.state,
        connected: state.connected,
        error: state.error ?? null,
      })
    );

    const listRes = await getJson(`${evoUrl}/instance/fetchInstances`, {
      apikey: evoKey,
      Accept: "application/json",
    });
    log("fetchInstances HTTP", listRes.status);
    if (listRes.status === 200 && Array.isArray(listRes.body)) {
      log(
        "instâncias:",
        JSON.stringify(
          listRes.body.map((item) => ({
            name: item.name ?? item.instance?.instanceName ?? null,
            state: item.connectionStatus ?? item.instance?.state ?? null,
            owner: item.ownerJid ?? item.instance?.ownerJid ?? null,
          })),
          null,
          1
        )
      );
    } else {
      log("fetchInstances corpo:", String(listRes.text).slice(0, 500));
    }
  }

  // ---------------------------------------------------------------- pedido
  const orderId = arg("order");
  const orderQuery = orderId
    ? `id=eq.${orderId}`
    : `establishment_id=eq.${store.id}&customer_phone=not.is.null&order=created_at.desc`;
  const orderRes = await getJson(
    `${supabaseUrl}/rest/v1/orders?select=id,status,customer_name,customer_phone,delivery_type,created_at,updated_at&${orderQuery}&limit=1`,
    supaHeaders
  );
  const order = Array.isArray(orderRes.body) ? orderRes.body[0] : null;
  log("\n== pedido ==");
  log("HTTP", orderRes.status, "| id:", orderId || "(último com telefone)");
  log(JSON.stringify(order, null, 1));

  if (!order) {
    log("\nNenhum pedido com telefone encontrado para esta loja.");
    return;
  }

  // ------------------------------------------------------- números destino
  // `resolveStoreWhatsAppNumber` = `whatsapp` com fallback para `phone`, ambos
  // passando por `normalizeWhatsAppNumber` (`lib/whatsappPhone.ts`).
  const storeNumber =
    phoneLib.normalizeWhatsAppNumber(store.whatsapp) ||
    phoneLib.normalizeWhatsAppNumber(store.phone);
  const customerNumber = phoneLib.normalizeWhatsAppMobileNumber(
    order.customer_phone
  );

  log("\n== destinos (mesma regra das notificações) ==");
  log(
    "loja (novo pedido):",
    JSON.stringify({
      bruto: store.whatsapp ?? store.phone ?? null,
      normalizado: storeNumber,
      celular_valido: phoneLib.isWhatsAppMobileNumber(storeNumber),
    })
  );
  log(
    "cliente (mudança de status):",
    JSON.stringify({
      bruto: order.customer_phone ?? null,
      normalizado: customerNumber,
      celular_valido: customerNumber !== null,
    })
  );

  if (storeNumber && storeNumber === customerNumber) {
    log(
      "\nATENÇÃO: loja e cliente têm o MESMO número. Se ele for o número conectado à instância, a mensagem cai na conversa \"Você\" do próprio WhatsApp (comportamento normal do app)."
    );
  }

  // ------------------------------------------------------------- envio real
  if (!flag("send")) {
    log("\n(--send não informado: nenhuma mensagem foi enviada)");
    return;
  }

  if (!instanceName) {
    log("\nERRO: a loja não tem instância — nada a enviar.");
    return;
  }
  if (!evoUrl || !evoKey) {
    log("\nERRO: EVOLUTION_API_URL/EVOLUTION_API_KEY não configuradas.");
    return;
  }

  const text =
    `Teste de notificação iPepper — pedido ${String(order.id).slice(0, 8)} ` +
    `(${order.status}). Se você recebeu esta mensagem, o envio pela instância ` +
    `${instanceName} está funcionando.`;

  log("\n== envio (--send) ==");
  const result = await evoLib.sendWhatsappText({
    instanceName,
    phone: customerNumber ?? storeNumber ?? "",
    text,
    // Mesmo limite usado pelas notificações automáticas.
    timeoutMs: 6_000,
  });
  log(
    "resultado:",
    JSON.stringify(
      {
        ok: result.ok,
        status: result.status ?? null,
        error: result.error ?? null,
        messageId: result.messageId ?? null,
        payload: result.payload ?? null,
        responseBody: result.responseBody
          ? String(result.responseBody).slice(0, 800)
          : null,
      },
      null,
      1
    )
  );
}

main()
  .catch((error) => {
    log("\nERRO:", error && error.stack ? error.stack : String(error));
  })
  .finally(flush);
