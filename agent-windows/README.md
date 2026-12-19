# iPepper Print Agent (Windows)

Agente local que roda no PC da loja, consulta a fila `print_jobs` pelo servidor
e envia os bytes ESC/POS diretamente às impressoras (rede ou USB/local).

- **Zero-config:** na primeira execução sem `config.json` o agente abre uma
  janela pedindo **só o token** (a URL do sistema já vem preenchida com
  `https://ipepper.com.br`).
- **Sem terminal, sem `.env.local`, sem chave do Supabase no PC da loja.**
- Roda em segundo plano com **ícone na bandeja do sistema** (status, testar
  impressão, trocar token, abrir logs, sair).
- Resiliência: backoff exponencial em falhas de rede, log rotativo
  (`logs\agent.log` → `.1` → `.2` → `.3`) e troca de token pelo próprio ícone
  quando o servidor responde 401.
- Autentica com o **token do agente** (`ipra_...`) gerado no painel em
  **Painel → Configurações → Impressão & Agente Local**.
- Conversa apenas com `POST /api/print/agent/poll`, `POST /api/print/agent/ack`
  e `POST /api/print/agent/test` usando `Authorization: Bearer <token>`.
- Um token por estabelecimento; gerar um novo token no painel invalida o
  anterior (o agente avisa na bandeja e abre a janela de troca de token).

## Arquivos

| Arquivo | Função |
| --- | --- |
| `ipepper-print-agent.cjs` | Código do agente (Node.js sem dependências externas; apenas builtins). |
| `build.cjs` | Build do `.exe` Windows com `@yao-pkg/pkg` e, opcionalmente, do instalador Inno Setup. |
| `installer/ipepper-print-agent.iss` | Script do instalador Inno Setup 6 (token opcional, atalhos, autostart, inicia o agente oculto). |
| `start-hidden.vbs` | Inicia o agente em segundo plano (sem janela de console), repassando os argumentos (ex.: `--gui`). |

> Os arquivos `.vbs` devem ficar em **ASCII puro**: o Windows Script Host lê
> `.vbs` com a página de código ANSI do Windows (não UTF-8), então nada de
> acentos nesses arquivos.

> As janelas (configuração e bandeja) são WinForms executados por
> `powershell.exe`; os scripts `ui-setup.ps1` e `ui-tray.ps1` são gerados em
> runtime em `%APPDATA%\iPepperPrintAgent` **com BOM UTF-8** (o PowerShell 5.1
> lê `.ps1` sem BOM como ANSI). Assim o `.exe` continua standalone: só usa
> builtins do Node e o PowerShell já presente no Windows 10/11.

`dist/`, `out/` e `build/` são gerados pelo build e ignorados pelo Git.

## Pré-requisitos do build

- Node.js 20+ (para rodar `build.cjs`).
- Acesso ao npm (`npx` baixa `@yao-pkg/pkg` na primeira execução).
- Para o instalador: **Inno Setup 6** instalado no Windows (ou compile o `.iss`
  manualmente em outra máquina Windows / com `--iscc=<caminho>`).

O `.exe` do agente pode ser gerado em Linux/macOS/Windows (cross-compile do
pkg). Já o instalador Inno Setup precisa ser compilado no Windows.

### Bytecode V8 e build cruzado

Por padrão o build passa `--no-bytecode --public --public-packages "*"` para o
`@yao-pkg/pkg`: o `.exe` embute o JavaScript fonte em vez do bytecode V8. Isso
evita o erro `V8 rejected the bytecode cache` ao compilar para Windows em
Linux/macOS (o bytecode gerado no host fica preso à versão do V8 do host e é
rejeitado no alvo). Como o agente só usa builtins do Node, embutir o fonte é
seguro e o `.exe` continua compatível com Windows x64. Use `--bytecode` somente
se estiver compilando no mesmo SO/versão do Node do alvo.

## Build

```bash
# Gera agent-windows/dist/iPepperPrintAgent.exe
npm run print-agent:build

# Equivalente com opções:
node agent-windows/build.cjs
node agent-windows/build.cjs --target=node22-win-x64
node agent-windows/build.cjs --bytecode   # só no mesmo SO/versão do alvo

# Gera o .exe e o instalador (no Windows, com Inno Setup 6)
node agent-windows/build.cjs --installer

# Reaproveita o .exe já gerado e só compila o instalador
node agent-windows/build.cjs --skip-exe --installer
```

Saídas em `agent-windows/dist/`:

- `iPepperPrintAgent.exe` — agente standalone;
- `iPepperPrintAgentSetup.exe` — instalador (quando compilado com `--installer`).

Opções/variáveis úteis:

- `--target=<triple>`: alvo do pkg (padrão `node22-win-x64`);
- `--bytecode`: reativa o bytecode V8 (padrão é JS fonte, ver acima);
- `--iscc=<caminho>` ou `ISCC_EXE`: caminho do `ISCC.exe` do Inno Setup 6;
- `PKG_SPEC`: pacote do pkg (padrão `@yao-pkg/pkg`).

Comando exato para compilar só o instalador no Windows (com o `.exe` já gerado
em `agent-windows/dist/iPepperPrintAgent.exe`):

```bat
ISCC.exe /DMyAppVersion=1.1.0 agent-windows\installer\ipepper-print-agent.iss
```

Ou, usando o build (detecta o ISCC.exe do Inno Setup 6 automaticamente):

```bat
node agent-windows\build.cjs --skip-exe --installer
```

### Botão de download no painel

O botão **Baixar agente para Windows (.exe)** (em **Configurações → Impressão &
Agente Local**, ao lado de **Copiar token**) resolve a URL por
`printAgentDownloadUrl()` de [`lib/printSettings.ts`](../lib/printSettings.ts):

1. `NEXT_PUBLIC_PRINT_AGENT_DOWNLOAD_URL`, quando definida — use para apontar
   para um link externo (Supabase Storage, CDN, release) e manter o `.exe`
   (~15 MB) fora do repositório/deploy;
2. senão `/downloads/iPepperPrintAgentSetup.exe`, cópia estática gerada por
   [`scripts/sync-print-agent-installer.mjs`](../scripts/sync-print-agent-installer.mjs)
   a partir de `agent-windows/dist/` no `postinstall`/`prebuild`.

`agent-windows/dist/` e `public/downloads/` ficam fora do Git. Em ambientes que
não geram o instalador (ex.: Vercel), defina
`NEXT_PUBLIC_PRINT_AGENT_DOWNLOAD_URL`; caso contrário o botão aponta para um
arquivo inexistente e responde 404.

## Instalação na loja

1. No painel, abra **Configurações → Impressão & Agente Local**. O bloco
   **Agente de impressão (Windows)** mostra os 3 passos e o botão
   **Baixar agente para Windows (.exe)** ao lado de **Copiar token**. Gere/copie
   o **token do agente** (`ipra_...`) e configure a bobina e as estações (modo
   **Rede** = IP + porta, ou modo **USB** = nome da impressora no Windows).
2. Execute `iPepperPrintAgentSetup.exe` no PC da loja (não precisa de admin;
   instala em `%LOCALAPPDATA%\Programs\iPepperPrintAgent`).
3. Na página **Token do Agente** do instalador, cole o token copiado do painel
   e clique em **Avançar**. A URL do sistema já vem preenchida com
   `https://ipepper.com.br` — só aparece uma página para trocá-la se a opção
   **Usar outro endereço do sistema (testes locais)** for marcada. Se ainda não
   tiver o token, **deixe em branco**: o próprio agente abre a janela pedindo só
   o token na primeira execução.
4. O instalador grava `%APPDATA%\iPepperPrintAgent\config.json` (quando o token
   foi informado) e, ao clicar em **Concluir**, inicia o agente em segundo plano
   via `start-hidden.vbs` (sem janela preta de CMD), com o ícone na bandeja. O
   autostart é criado em `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`,
   também oculto.

Atalhos criados no Menu Iniciar:

- **Configurar Token - iPepper Impressão** — abre a mesma janela de
  configuração do agente (`start-hidden.vbs --gui`) para colar um novo token,
  sem terminal;
- **Iniciar iPepper Impressão agora** — inicia o agente sem janela;
- **Abrir pasta de configuração e logs** — abre `%APPDATA%\iPepperPrintAgent`.

Bandeja do sistema (ícone perto do relógio): **Status**, **Testar impressão**,
**Trocar token**, **Abrir logs** e **Sair**. O ícone fica verde quando conectado,
vermelho quando o token foi recusado, cinza enquanto conecta ou sem conexão
com o sistema e âmbar quando o servidor responde com erro.

Para desinstalar: Configurações do Windows → Aplicativos → **iPepper Print
Agent** (remove atalhos, autostart e a pasta de configuração/logs).

Instalação silenciosa/desatendida (parâmetros `APIURL` e `TOKEN`; a URL padrão é
`https://ipepper.com.br`; sem `TOKEN` o agente pede o token na primeira vez):

```powershell
iPepperPrintAgentSetup.exe /VERYSILENT /TOKEN="ipra_..."
iPepperPrintAgentSetup.exe /VERYSILENT
# ou, para testes locais:
iPepperPrintAgentSetup.exe /VERYSILENT /APIURL="http://localhost:3000" /TOKEN="ipra_..."
```

## Configuração e estado local

Pasta padrão: `%APPDATA%\iPepperPrintAgent` (pode ser sobrescrita em
testes/desenvolvimento com `IPEPPER_AGENT_DATA_DIR`).

- `config.json` — `api_url`, `agent_token` e parâmetros opcionais
  (`poll_interval_ms`, `request_timeout_ms`, `printer_timeout_ms`).
- `agent-state.json` — confirmações pendentes (`pending_acks`) e histórico de
  jobs já impressos (`printed_ids`, até 200) para evitar reimpressão quando o
  ack falha por rede.
- `logs\agent.log` — log de ciclos, impressões e erros, com rotação automática
  (`logs\agent.log` → `logs\agent.log.1` → `.2` → `.3`, mantendo 4 arquivos de
  até 2 MB cada).
- `print-raw.ps1` — script PowerShell/C# gerado para envio RAW ao spooler do
  Windows (modo `escpos_usb`).
- `ui-setup.ps1` / `ui-tray.ps1` — janelas WinForms geradas em runtime
  (configuração do token e ícone da bandeja).

O `config.json` pode ser criado/alterado também por:

```bash
iPepperPrintAgent.exe --setup --api-url=https://seu-dominio.com.br --token=ipra_...
iPepperPrintAgent.exe --setup
iPepperPrintAgent.exe --gui
```

O agente em execução detecta a alteração do `config.json` (inclusive a gravada
pela janela do token) e recarrega a configuração sem precisar reiniciar.

Variáveis de ambiente que sobrescrevem o arquivo (úteis em testes):

- `IPEPPER_PRINT_API_URL`
- `IPEPPER_PRINT_AGENT_TOKEN`
- `IPEPPER_PRINT_POLL_INTERVAL_MS`
- `IPEPPER_AGENT_DATA_DIR`

## Modos de impressão

A configuração vem do servidor (cada job traz `mode`, `printer_host`,
`printer_port`, `paper_width` e `payload_base64`):

- `escpos_tcp` — envia os bytes via TCP RAW para `printer_host:printer_port`
  (porta padrão `9100`). Ex.: `192.168.0.50`.
- `escpos_usb` — no Windows envia RAW ao spooler (`winspool.drv` /
  `WritePrinter`) usando o nome da fila de impressão exatamente como aparece
  em **Impressoras e scanners** (pode conter espaços e acentos, ex.:
  `EPSON TM-T20 Receipt`). No painel esse campo é o **Nome da impressora no
  Windows**; a regra de "sem espaços" vale só para o modo rede. Em Linux o
  mesmo campo aceita o dispositivo (ex.: `/dev/usb/lp0`).
- `browser` — não gera job no agente; o cupom é impresso pelo navegador.

## Linha de comando

```text
iPepperPrintAgent.exe [--once] [--check-config] [--no-tray] [--version] [--help]
iPepperPrintAgent.exe --setup [--api-url=URL] [--token=TOKEN] [--timeout-ms=8000]
iPepperPrintAgent.exe --gui
```

- `--once`: executa um único ciclo (reenvia acks pendentes, busca e processa
  jobs) e encerra. Roda mesmo com o agente em execução (ignora o lock) e usa o
  código de saída para diagnóstico: `0` ok, `2` token recusado (401), `3` sem
  conexão/erro.
- `--check-config`: valida se `config.json`/ambiente está preenchido.
- `--setup`: salva URL/token e testa `POST /api/print/agent/poll`
  (`0` ok, `2` token recusado, `3` sem conexão).
- `--gui`: abre a janela de configuração do token (mesma da primeira execução).
- `--no-tray`: roda em primeiro plano sem o ícone da bandeja (útil em suporte).
- `--version` / `--help`: versão e ajuda.

Sem argumentos, no Windows, roda em loop contínuo (intervalo padrão de 3 s) com
o ícone na bandeja do sistema e lock de instância única (um agente por máquina).

Comportamento relevante:

- primeira execução sem `config.json`: abre a janela pedindo só o token; se o
  usuário cancelar, encerra sem erro e tenta de novo no próximo início;
- HTTP 401 (token inválido/revogado): o agente avisa na bandeja, abre uma única
  vez a janela **Trocar token** e aguarda ~30 s entre tentativas, sem imprimir;
- falha de rede/erro HTTP: backoff exponencial (dobra o intervalo até 30 s) e
  volta ao intervalo normal assim que um ciclo der certo;
- falha de rede no ack: o ack fica em `agent-state.json` e é reenviado antes
  de buscar novos jobs (não reimprime);
- job já presente em `printed_ids`: apenas reenvia a confirmação `printed`.

## Diagnóstico

1. Confira `%APPDATA%\iPepperPrintAgent\logs\agent.log` (ou clique em
   **Abrir logs** no ícone da bandeja).
2. Rode `iPepperPrintAgent.exe --check-config` e depois
   `iPepperPrintAgent.exe --once` em um terminal para ver o ciclo completo
   (códigos de saída: `0` ok, `2` token recusado, `3` sem conexão).
3. Gere um cupom de teste no painel (**Impressão & Agente Local**) ou pelo
   ícone da bandeja (**Testar impressão**, que chama
   `POST /api/print/agent/test`) e confira o status na fila.
4. Se o token foi regenerado no painel: o agente avisa na bandeja e abre a
   janela **Trocar token**; também é possível abrir pelo Menu Iniciar
   (**Configurar Token - iPepper Impressão**) ou rodar `--gui`/`--setup`.
5. Verifique se o PC da loja consegue acessar a URL do sistema e, no modo rede,
   a impressora na porta 9100 (firewall/rede local).

## Desenvolvimento / teste rápido (sem gerar o .exe)

O código roda direto no Node:

```bash
node --check agent-windows/ipepper-print-agent.cjs
node agent-windows/ipepper-print-agent.cjs --version
node agent-windows/ipepper-print-agent.cjs --help

# Setup + validação contra o servidor local (usa pasta temporária)
IPEPPER_AGENT_DATA_DIR=/tmp/ipepper-test \
  node agent-windows/ipepper-print-agent.cjs --setup \
  --api-url=http://localhost:3000 --token=ipra_seu_token

# Um único ciclo de polling
IPEPPER_AGENT_DATA_DIR=/tmp/ipepper-test \
  node agent-windows/ipepper-print-agent.cjs --once
```

> O agente Windows não usa Supabase diretamente. As migrações necessárias no
> servidor são `20261214000001_create_print_jobs.sql` e
> `20261214000002_create_print_agent_tokens.sql`.
