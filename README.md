# Antigravity External Models Bridge

Ponte local para usar provedores externos **OpenAI-compatible** (NVIDIA NIM, OpenRouter, Ollama, llama.cpp, etc.) dentro do **Antigravity** sem remover nem alterar os modelos nativos (Gemini Neon/Carbon/Hydrogen, Claude, etc.).

A ideia: um pequeno proxy local faz o papel dos endpoints internos do Google e traduz o protocolo proprietário do `language_server` do Antigravity para chamadas `POST /chat/completions` em qualquer API compatível com OpenAI. Modelos externos aparecem no seletor de modelos do Antigravity como se fossem modelos nativos, com tool calling funcionando normalmente.

Testado com Antigravity `2.41.1` no Windows, usando NVIDIA NIM (`integrate.api.nvidia.com`).

> Aviso: isso modifica o `app.asar` do Antigravity. Atualizações do app substituem o arquivo. O script guarda um backup `app.asar.orig` e pode ser executado novamente após atualizar o Antigravity.

---

## Arquitetura

```
┌──────────────────────────────┐
│ Antigravity (UI Electron)    │
│  seletor de modelos, chat    │
└──────────────┬───────────────┘
               │ IPC / protocolo interno
┌──────────────▼───────────────┐
│ language_server.exe          │
│ (dist/lsDefaults.js)         │
│  API   -> 127.0.0.1:8765     │
│  Cloud -> 127.0.0.1:8766     │
└──────────────┬───────────────┘
               │ HTTP local
┌──────────────▼───────────────┐
│ bridge.js (Node, localhost)  │
│                              │
│ 1. fetchAvailableModels      │
│    └─ injeta modelos ext.    │
│ 2. streamGenerateContent     │
│    ├─ modelo nativo?         │──────► Google (proxy transparente)
│    └─ modelo externo?        │
│         Gemini req → OpenAI  │──────► Provedor OpenAI-compatible
│         OpenAI SSE → Gemini  │◄──────
│ 3. checkpoint (títulos)      │──────► modelo externo (opcional)
└──────────────────────────────┘
```

### 1. Redirecionamento dos endpoints

O app guarda as URLs do Google em `resources/app.asar` → `dist/lsDefaults.js`:

```js
exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';
exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
```

O `scripts/patch-files.js` troca esses valores por:

```js
exports.LS_API_SERVER_URL = 'http://127.0.0.1:8765';
exports.LS_CLOUD_CODE_ENDPOINT = 'http://127.0.0.1:8766';
```

O bridge escuta em `127.0.0.1` e encaminha todo o tráfego desconhecido para os upstreams originais do Google. Ou seja, o app continua funcionando normalmente quando a cota nativa estiver disponível; os modelos nativos são um proxy transparente.

### 2. Injeção no catálogo de modelos

Quando o `language_server` chama `v1internal:fetchAvailableModels`, a resposta JSON contém `models`, `agentModelSorts`, `groupedModels`, etc. O bridge (`injectCatalog`) adiciona os modelos de `config.models`:

- clona o modelo template `gemini-4-neon-medium`;
- troca `displayName` pelo label configurado;
- coloca `quotaInfo: { remainingFraction: 1 }` (remove o banner "Insufficient AI Credits" e libera o botão de enviar para o modelo externo);
- usa um `placeholder` de um modelo que já existe no catálogo (ver abaixo);
- adiciona o novo id em `agentModelSorts`, para aparecer no menu de modelos.

Os modelos nativos não são removidos nem renomeados; apenas os ids configurados em `config.models` são adicionados (ou atualizados, se o id já existir).

#### Por que `placeholder` + `alias`?

O `language_server` não aceita um `model` inventado no request de geração: ele precisa que o placeholder exista no catálogo e resolva para um enum interno válido (os valores que vimos são na faixa `1000 + número` do placeholder, por exemplo `MODEL_PLACEHOLDER_M578` → enum `1578`). Quando o usuário escolhe o modelo custom na UI, o request sai com o `model` igual ao **id do modelo de catálogo dono daquele placeholder**, não com o id custom.

Por isso cada modelo externo tem dois campos:

| Campo | Exemplo | Papel |
|---|---|---|
| `placeholder` | `MODEL_PLACEHOLDER_M578` | valor colocado na entrada custom do catálogo; garante um enum válido na UI |
| `alias` | `gemini-4-hydrogen-sonar` | id do modelo do catálogo que possui esse placeholder; é o `model` que chega no bridge e é mapeado de volta para o provedor externo |

Regras práticas para escolher placeholders:

- use modelos internos/ocultos não selecionáveis pelo usuário (sem `displayName` ou com nome duplicado/legado);
- não reutilize o mesmo placeholder em dois modelos externos;
- evite `tab_flash_lite_preview` / `tab_jump_flash_lite_preview` (são usados pelo autocomplete do editor) e modelos de imagem;
- evite modelos que aparecem em `agentModelSorts` ou usados como checkpoint (`gemini-3.5-flash-lite`).

Exemplos usados e testados nesta versão (`2.41.1`):

| Modelo externo | `placeholder` | `alias` |
|---|---|---|
| Nemotron 3 Ultra | `MODEL_PLACEHOLDER_M578` | `gemini-4-hydrogen-sonar` |
| Qwen4 35B | `MODEL_PLACEHOLDER_M322` | `gemini-3.8-flash-tiered` |
| GLM 5.3 Flash | `MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE` | `gemini-2.5-flash-lite` |
| Nemotron Super VL | `MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING` | `gemini-2.5-flash-thinking` |

O bridge descobre o alias automaticamente: ao injetar o catálogo, ele procura qual modelo existente tem `model === mapping.placeholder` e guarda isso em `mapping._aliasId`. Assim, tanto `alias` quanto o id do placeholder funcionam no roteamento.

### 3. Tradução do protocolo de geração

`streamGenerateContent` recebe um body no formato interno Gemini:

```json
{
  "project": "...",
  "requestId": "...",
  "requestType": "agent",
  "model": "MODEL_PLACEHOLDER_M578",
  "request": {
    "contents": [{ "role": "user", "parts": [{ "text": "..." }] }],
    "systemInstruction": { "parts": [{ "text": "..." }] },
    "tools": [{ "functionDeclarations": [{ "name": "...", "description": "...", "parameters": {...} }] }],
    "generationConfig": { "maxOutputTokens": 262144, "temperature": 0.5 },
    "sessionId": "..."
  }
}
```

O bridge traduz (`translateRequest`):

- `systemInstruction` → `messages: [{ role: "system", content }]`;
- `contents` → mensagens `user` / `assistant` / `tool`;
- `parts[].functionCall` → `assistant.tool_calls` (com ids sintéticos `call_<nome>_<seq>`);
- `parts[].functionResponse` → `role: "tool"` com `tool_call_id` correlacionado pelo nome/ordem;
- `parts[].inlineData` → `image_url` data URI;
- `tools[].functionDeclarations[]` → `tools: [{ type: "function", function: {...} }]`;
- `generationConfig.maxOutputTokens` é limitado por `maxOutputTokens` do modelo/config (default `16384`), configuração `toolConfig` vira `tool_choice`.

Schemas de ferramentas passam por `normalizeSchema`: tipos Gemini em maiúsculas viram minúsculas e apenas palavras-chave suportadas são mantidas (`type`, `description`, `properties`, `items`, `required`, `enum`, `title`). Isso evita erros de provedores como `Invalid structured-output constraint` (Qwen/NVIDIA) causados por `minItems`, `minLength`, `additionalProperties`, `anyOf`, `nullable`, etc.

A resposta SSE do provedor é convertida de volta para SSE Gemini:

| OpenAI | Gemini interno |
|---|---|
| `delta.content` | `parts: [{ text }]` |
| `delta.reasoning_content` / `delta.reasoning` | `parts: [{ thought: true, text }]` |
| `delta.tool_calls` | `parts: [{ functionCall: { name, args } }]` |
| `finish_reason` | `finishReason` (`STOP`, `MAX_TOKENS`, `SAFETY`) |
| `usage` | `usageMetadata` |
| resposta final | chunk com `finishReason` + `usageMetadata` |

Por fim o bridge envia os eventos `data: {"response": {...}, "traceId", "metadata": {}}` no mesmo formato do Google. O `language_server` executa as ferramentas normalmente (testado com `run_command`: o modelo emite `functionCall`, o LS executa, a saída volta como `functionResponse`, e o modelo continua a resposta).

### 4. Modelos nativos e checkpoint

- Se o `model` recebido não está em `config.models` nem é `alias` de nenhum, o request é repassado ao Google sem alteração (proxy transparente).
- Requests com `requestType: "checkpoint"` (títulos/resumos gerados automaticamente pelo app, que usam `gemini-3.5-flash-lite`) podem ser roteados para um modelo externo com `routeCheckpoint: true` e o bloco `checkpoint`. Isso evita erros de cota em segundo plano quando a cota Gemini acabou.

---

## Estrutura do repositório

```
bridge/
  bridge.js               # proxy + tradução + injeção de catálogo
  config.example.json     # configuração de exemplo (sem chaves)
scripts/
  setup.ps1               # instala bridge em ~/.antigravity-bridge e patcheia o app.asar
  patch-files.js          # patch de dist/lsDefaults.js e dist/main.js (autostart)
.gitignore
README.md
```

## Instalação (clonar e aplicar)

Requisitos: Windows, Node.js 18+ (para `npx`/`@electron/asar` e para o bridge), Antigravity instalado, e uma API key de algum provedor compatível com OpenAI.

1. Feche o Antigravity completamente.
2. Clone o repositório e execute o setup:

```powershell
git clone https://github.com/artheusxt55-crypto/antigravity-external-models.git
cd antigravity-external-models
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
```

O script:

- copia `bridge.js` e `config.example.json` para `%USERPROFILE%\.antigravity-bridge` (cria `config.json` se não existir; não sobrescreve um existente);
- localiza o `resources/app.asar` do Antigravity (ou use `-AppAsar "C:\caminho\app.asar"`);
- salva o original como `app.asar.orig` (ao lado do `app.asar`);
- extrai, aplica o patch de `dist/lsDefaults.js` e `dist/main.js`, e reempacota;
- instala um autostart no `main.js`: ao abrir o Antigravity, ele verifica `http://127.0.0.1:8766/_bridge/health` e inicia o bridge com o próprio runtime Node do Electron (`ELECTRON_RUN_AS_NODE=1`) se ainda não estiver rodando.

Opções úteis:

```powershell
# usar uma instalação em local diferente
.\scripts\setup.ps1 -AppAsar "D:\Apps\Antigravity\resources\app.asar"
# não patchear o app (só instalar/atualizar o bridge)
.\scripts\setup.ps1 -SkipPatch
# restaurar o app.asar original
.\scripts\setup.ps1 -Restore
# abrir porta de debug do Electron (9222) para desenvolvimento
.\scripts\setup.ps1 -DebugPort 9222
```

3. Configure a API key e os modelos em `%USERPROFILE%\.antigravity-bridge\config.json`.
   Por padrão o exemplo usa `"apiKeyEnv": "NVIDIA_API_KEY"`. Outras opções suportadas por provedor:

```json
"nvidia": {
  "type": "openai",
  "baseUrl": "https://integrate.api.nvidia.com/v1",
  "apiKeyEnv": "NVIDIA_API_KEY",
  "timeoutMs": 600000
}
```

| Campo da chave | Como funciona |
|---|---|
| `apiKey` | string literal no config (menos seguro; não commite `config.json`) |
| `apiKeyEnv` | lê de uma variável de ambiente (recomendado; ex. `setx NVIDIA_API_KEY "nvapi-..."` e reabra o Antigravity) |
| `apiKeyFromOpencodeAuth` | lê `key` do provedor em `~/.local/share/opencode/auth.json` ou `~/.config/opencode/auth.json` (funciona também sem esse campo, usando o nome do provedor) |

4. Abra o Antigravity. O menu de modelos deve mostrar seus modelos nativos + os modelos externos definidos em `config.models`. Selecione um deles e envie uma mensagem.
5. Log de diagnóstico: `%USERPROFILE%\.antigravity-bridge\bridge.log`. Health check: `http://127.0.0.1:8766/_bridge/health`.

> Dica: se mudar `placeholder`/modelos no config, reinicie o Antigravity para o catálogo ser buscado de novo. Não grave `config.json` com BOM (UTF-8 com BOM quebra o `JSON.parse`); no PowerShell 5 use o editor/Node, ou `[IO.File]::WriteAllText($path, $json, [Text.UTF8Encoding]::new($false))`.

---

## Configuração

Exemplo completo em [`bridge/config.example.json`](bridge/config.example.json). Campos:

### Topo

| Campo | Default | Descrição |
|---|---|---|
| `listenHost` | `127.0.0.1` | host de escuta do bridge (mantenha local) |
| `apiPort` | `8765` | porta correspondente a `LS_API_SERVER_URL` |
| `cloudPort` | `8766` | porta correspondente a `LS_CLOUD_CODE_ENDPOINT` |
| `upstreamApi` | `https://generativelanguage.googleapis.com` | upstream original da API |
| `upstreamCloud` | `https://daily-cloudcode-pa.googleapis.com` | upstream original do Cloud Code |
| `routeCheckpoint` | `false` | roteia requests `requestType: "checkpoint"` para `checkpoint` |
| `maxOutputTokens` | `16384` | teto global de `max_tokens` enviado ao provedor externo |
| `routeAll` | `false` | se `true`, roteia qualquer modelo não mapeado para `defaultModel`/`fallbackModel` |
| `checkpoint` | — | `{ "provider": "...", "model": "..." }` usado pelos checkpoints |

### `providers`

Cada provedor é OpenAI-compatible; o bridge chama `{baseUrl}/chat/completions`.

| Campo | Descrição |
|---|---|
| `type` | `"openai"` (único tipo implementado) |
| `baseUrl` | ex.: `https://integrate.api.nvidia.com/v1`, `http://127.0.0.1:8080/v1` |
| `apiKey` / `apiKeyEnv` / `apiKeyFromOpencodeAuth` | origem da chave Bearer |
| `timeoutMs` | timeout de conexão/abort (default `600000`) |

### `models`

A chave do objeto (ex.: `ext-qwen4-35b-medium`) é o id do modelo custom no app. Campos:

| Campo | Descrição |
|---|---|
| `provider` | nome de uma entrada em `providers` |
| `model` | id do modelo no provedor externo (ex.: `qwen/qwen4-35b-a3b`) |
| `label` | nome exibido no seletor de modelos |
| `placeholder` | `model` do modelo de catálogo usado como molde do enum (ver acima) |
| `alias` | id do modelo de catálogo que possui aquele placeholder |
| `description` | texto exibido como descrição/tag |
| `maxOutputTokens` | teto de `max_tokens` específico deste modelo (sobrepõe o global) |
| `maxTokens` / `vision` / `supportsThinking` | sobrescrevem metadados da entrada clonada do catálogo |
| `base` / `suffix` | opcional; controlam agrupamento no menu (default: id sem `-low/-medium/-high/-xhigh` e sufixo do id) |

### Adicionando um provedor/modelo novo

1. Adicione o provedor em `providers` (ex.: `openrouter` com `baseUrl: "https://openrouter.ai/api/v1"` e `apiKeyEnv: "OPENROUTER_API_KEY"`).
2. Escolha um placeholder/alias livre (veja a lista de modelos do `fetchAvailableModels` no log do probe ou use os exemplos seguros acima).
3. Adicione a entrada em `models`:

```json
"ext-deepseek-medium": {
  "provider": "openrouter",
  "model": "deepseek/deepseek-chat",
  "label": "DeepSeek V3 (OpenRouter)",
  "placeholder": "MODEL_PLACEHOLDER_M578",
  "alias": "gemini-4-hydrogen-sonar",
  "description": "External via local bridge (OpenRouter)"
}
```

Cada placeholder só pode ser usado por **um** modelo externo por vez. Se o modelo escolhido na UI cair no modelo anteriormente selecionado, provavelmente o placeholder não gerou enum válido (veja o log / teste outro placeholder).

4. Reinicie o Antigravity (ou o language_server) para o catálogo ser recarregado.

---

## Status dos testes (Antigravity 2.41.1 + NVIDIA NIM)

| Modelo | Resultado |
|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b` | OK (~4–9s), responde e faz reasoning |
| `qwen/qwen4-35b-a3b` | OK (~3s), tool calling validado |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | OK (~3–5s), tool calling (`run_command`) validado ponta a ponta |
| `z-ai/glm-5.3-flash` | OK, porém lento com contexto grande (~60s de fila/TTFT no NIM); bom para checkpoint/uso leve |

Também foi testado: modelos nativos continuam aparecendo no seletor e requests não mapeados seguem para o Google; checkpoint `gemini-3.5-flash-lite` foi roteado para o modelo externo configurado.

## Limitações e avisos

- O bridge só fala texto/ferramentas/imagem de entrada via `image_url`; recursos específicos do Gemini (grounding/search nativo, code execution, vídeo, áudio, etc.) não são traduzidos para provedores externos.
- Schemas de ferramentas são simplificados; restrições avançadas de JSON Schema são descartadas.
- `reasoning_content` é convertido em partes `thought: true`; o app pode ou não exibi-las dependendo da UI.
- O provedor precisa suportar stream SSE e tool calling no formato OpenAI.
- O bridge escuta apenas em localhost e não tem autenticação; não exponha as portas `8765/8766` na rede.
- Atualizações do Antigravity substituem o `app.asar`; feche o app e rode o setup novamente (o backup `app.asar.orig` é preservado; para voltar ao original, use `-Restore`).
- Este projeto é uma modificação local não oficial do cliente; use conforme os termos dos provedores que você conectar.

## Desinstalar

```powershell
# feche o Antigravity antes
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -Restore
# opcional: remover o bridge e logs
Remove-Item -Recurse -Force "$env:USERPROFILE\.antigravity-bridge"
```
