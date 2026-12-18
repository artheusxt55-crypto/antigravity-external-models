'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFile } = require('child_process');

const BASE_DIR = __dirname;
const PROFILE_DIR = path.join(BASE_DIR, 'browser-profile');
const CDP_PORT = 9444;
const CDP_HTTP = `http://127.0.0.1:${CDP_PORT}`;

let chromeProc = null;
let cdpWsUrl = null;

function log(msg) {
  const line = `${new Date().toISOString()} [browser] ${msg}`;
  try { fs.appendFileSync(path.join(BASE_DIR, 'bridge.log'), line + '\n'); } catch (_) {}
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch (e) { reject(new Error('bad json from ' + url)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 5000, () => { req.destroy(new Error('timeout ' + url)); });
  });
}

async function ensureChrome() {
  if (chromeProc && !chromeProc.killed) {
    try {
      const v = await httpGetJson(`${CDP_HTTP}/json/version`, 3000);
      cdpWsUrl = v.webSocketDebuggerUrl;
      return;
    } catch (_) {}
  }
  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome/Edge not found. Set CHROME_PATH.');
  if (!fs.existsSync(PROFILE_DIR)) fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--disable-session-crashed-bubble',
    '--window-size=1280,800',
    'https://chat.deepseek.com/',
  ];
  chromeProc = spawn(chrome, args, { detached: true, stdio: 'ignore', windowsHide: false });
  chromeProc.unref();
  let lastErr = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const v = await httpGetJson(`${CDP_HTTP}/json/version`, 2000);
      cdpWsUrl = v.webSocketDebuggerUrl;
      log(`chrome ready`);
      return;
    } catch (e) {
      lastErr = e;
      if (chromeProc.exitCode !== null && chromeProc.exitCode !== 0) {
        log(`chrome exited code=${chromeProc.exitCode}`);
        throw new Error('Chrome exited during startup');
      }
    }
  }
  throw new Error('Chrome CDP did not come up: ' + (lastErr && lastErr.message));
}

// ---- CDP client over a browser-level WebSocket ----
// Messages are dispatched: replies by id -> pending; events -> eventHooks.

function makeCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const eventHooks = [];
    let nextId = 0;
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.id != null && pending.has(msg.id)) {
        const cb = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) cb.reject(new Error(JSON.stringify(msg.error)));
        else cb.resolve(msg.result);
        return;
      }
      for (const h of eventHooks) {
        try { h(msg); } catch (_) {}
      }
    };
    ws.onerror = () => {
      for (const cb of pending.values()) cb.reject(new Error('ws error'));
      pending.clear();
    };
    ws.onopen = () => {
      const call = (method, params, sid) => {
        const id = ++nextId;
        return new Promise((resolve2, reject2) => {
          pending.set(id, { resolve: resolve2, reject: reject2 });
          const obj = { id, method, params: params || {} };
          if (sid) obj.sessionId = sid;
          ws.send(JSON.stringify(obj));
          setTimeout(() => {
            if (pending.has(id)) { pending.delete(id); reject2(new Error('cdp timeout ' + method)); }
          }, 45000);
        });
      };
      resolve({ ws, call, onEvent: (fn) => eventHooks.push(fn), close: () => { try { ws.close(); } catch (_) {} } });
    };
    ws.onerror = (e) => reject(e);
  });
}

async function setupChatPage(client) {
  const { targetInfos } = await client.call('Target.getTargets');
  log('SETUP getTargets pages=' + (targetInfos || []).filter((t) => t.type === 'page').map((t) => (t.url || '').slice(0, 40)).join(' | '));
  // Close extra chat tabs to avoid duplicates
  const chatTabs = (targetInfos || []).filter((t) => t.type === 'page' && t.url && t.url.includes('chat.deepseek.com'));
  for (let i = 0; i < chatTabs.length; i++) {
    try { await client.call('Target.closeTarget', { targetId: chatTabs[i].targetId }); } catch (_) {}
  }
  await new Promise((r) => setTimeout(r, 800));
  // Always create a fresh tab and navigate it
  const created = await client.call('Target.createTarget', { url: 'https://chat.deepseek.com/' });
  const targetId = created.targetId;
  log('SETUP created target=' + targetId);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 700));
    try {
      const { targetInfos: t2 } = await client.call('Target.getTargets');
      const found = t2.find((t) => t.type === 'page' && t.targetId === targetId);
      if (found && (found.url.includes('chat.deepseek.com') || found.url.includes('accounts.google.com'))) break;
    } catch (_) {}
  }
  const attach = await client.call('Target.attachToTarget', { targetId, flatten: true });
  const sid = attach.sessionId;
  await client.call('Page.enable', {}, sid);
  await client.call('Runtime.enable', {}, sid);
  // Ensure the page is on chat.deepseek.com regardless of current URL
  const cur = await client.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sid);
  const curUrl = cur && cur.result && cur.result.value;
  if (!curUrl || (!curUrl.includes('chat.deepseek.com') && !curUrl.includes('accounts.google.com'))) {
    await client.call('Page.navigate', { url: 'https://chat.deepseek.com/' }, sid);
    log('SETUP navigated to chat.deepseek.com');
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const c = await client.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sid);
      const u = c && c.result && c.result.value;
      if (u && (u.includes('chat.deepseek.com') || u.includes('accounts.google.com'))) break;
    }
  }
  return sid;
}

async function isLoggedIn(client, sid) {
  const res = await client.call('Runtime.evaluate', {
    expression: `(function(){
      const t = document.body ? document.body.innerText : '';
      if (location.hostname === 'accounts.google.com') return 'login';
      return (t.includes('Entrar') || t.includes('Cadastre-se')) && !t.includes('Bem-vindo') ? 'login' : 'app';
    })()`,
    returnByValue: true,
  }, sid);
  const v = res && res.result && res.result.value;
  return v === 'app';
}

async function waitForApp(client, sid, timeoutSec) {
  const start = Date.now();
  while (Date.now() - start < timeoutSec * 1000) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      if (await isLoggedIn(client, sid)) return true;
    } catch (_) {}
  }
  return false;
}

function buildUserPrompt(payload) {
  const msgs = payload.messages || [];
  const lines = [];
  for (const m of msgs) {
    if (m.role === 'system') lines.push('[System] ' + (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    else if (m.role === 'user') {
      if (typeof m.content === 'string') lines.push('[User] ' + m.content);
      else lines.push('[User] ' + JSON.stringify(m.content));
    } else if (m.role === 'assistant') {
      if (m.content) lines.push('[Assistant] ' + (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
      if (m.tool_calls) {
        for (const tc of m.tool_calls) lines.push('[ToolCall] ' + tc.function.name + '(' + tc.function.arguments + ')');
      }
    } else if (m.role === 'tool') {
      lines.push('[ToolResult] ' + (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    }
  }
  return lines.join('\n');
}

async function typeAndSend(client, sid, prompt) {
  const typed = await client.call('Runtime.evaluate', {
    expression: `(() => {
      const ta = document.querySelector('textarea, div[contenteditable="true"][role="textbox"], div[contenteditable="true"]');
      if (!ta) return 'no-input';
      ta.focus();
      if (ta.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(prompt)});
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(prompt)} }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        ta.textContent = ${JSON.stringify(prompt)};
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(prompt)} }));
      }
      return 'typed';
    })()`,
    returnByValue: true,
  }, sid);
  if ((typed.result && typed.result.value) !== 'typed') throw new Error('chat input not found');
  await new Promise((r) => setTimeout(r, 1500));
  const pressed = await client.call('Runtime.evaluate', {
    expression: `(() => {
      const ta = document.querySelector('textarea, div[contenteditable="true"][role="textbox"], div[contenteditable="true"]');
      if (!ta) return 'no-input';
      ta.focus();
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      ta.dispatchEvent(new KeyboardEvent('keydown', opts));
      ta.dispatchEvent(new KeyboardEvent('keypress', opts));
      ta.dispatchEvent(new KeyboardEvent('keyup', opts));
      return 'sent';
    })()`,
    returnByValue: true,
  }, sid);
  return (pressed.result && pressed.result.value) === 'sent';
}

async function getLastText(client, sid) {
  const res = await client.call('Runtime.evaluate', {
    expression: `(() => {
      // Capture the full latest assistant message: all sibling blocks after the last user turn.
      const cands = Array.from(document.querySelectorAll('div[class*="markdown"], div[class*="ds-markdown"], div[class*="md"], article'));
      const texts = cands.map((el) => el.innerText.trim()).filter((t) => t && t.length > 1 && !/^(Nova conversa|Hoje|Ontem)$/.test(t));
      if (!texts.length) {
        const main = document.querySelector('main');
        if (main) {
          const items = Array.from(main.querySelectorAll('*')).filter((el) => {
            const t = el.textContent.trim();
            return t.length > 5 && !el.querySelector('textarea') && !el.querySelector('div[class*="markdown"], div[class*="md"]');
          });
          const last = items[items.length - 1];
          if (last) return last.innerText.trim().slice(0, 20000);
        }
        return '';
      }
      // Join consecutive trailing blocks (the answer may span text + code blocks).
      let joined = texts[texts.length - 1];
      for (let i = texts.length - 2; i >= 0; i--) {
        if (joined.length + texts[i].length < 20000) joined = texts[i] + '\n' + joined;
        else break;
      }
      return joined.slice(0, 20000);
    })()`,
    returnByValue: true,
  }, sid);
  return (res && res.result && res.result.value) || '';
}

async function detectCaptcha(client, sid) {
  const res = await client.call('Runtime.evaluate', {
    expression: `(function(){
      const hcap = document.querySelector('iframe[src*="hcaptcha"], iframe[src*="recaptcha"], #captcha, .hcaptcha, .g-recaptcha');
      const overlay = Array.from(document.querySelectorAll('div')).find((d) => {
        const cls = (d.className || '').toString().toLowerCase();
        const t = (d.innerText || '').trim();
        return (cls.includes('captcha') || /confirm.*human|verifica[çc]..o.*human|humano.*verifica/.test(t));
      });
      return (hcap && (hcap.offsetParent !== null || hcap.getBoundingClientRect().width > 0)) || !!overlay ? 'captcha' : '';
    })()`,
    returnByValue: true,
  }, sid);
  return (res && res.result && res.result.value) || '';
}

async function waitForReply(client, sid, beforeText, timeoutSec) {
  const start = Date.now();
  await new Promise((r) => setTimeout(r, 1500));
  let lastValue = '';
  let stableSince = 0;
  while (Date.now() - start < timeoutSec * 1000) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const cap = await detectCaptcha(client, sid);
      if (cap === 'captcha') {
        log('CAPTCHA_DETECTED waiting for user to solve');
        return '[DeepSeek pediu uma verificacao de seguranca (captcha) na janela do navegador. Resolva o captcha na janela do Chrome que abriu e reenvie a mensagem.]';
      }
      const v = await getLastText(client, sid);
      if (v && v.trim() && v.trim() !== beforeText.trim()) {
        if (v === lastValue) {
          if (Date.now() - stableSince > 4000) return v.trim();
        } else {
          lastValue = v;
          stableSince = Date.now();
        }
      }
    } catch (_) {}
  }
  return lastValue && lastValue.trim() !== beforeText.trim() ? lastValue.trim() : null;
}

async function openSession(client, sid, sessionKey) {
  // sessionKey can be a conversation title or a partial href (/a/chat/s/<id>)
  const res = await client.call('Runtime.evaluate', {
    expression: `(function(){
      const links = Array.from(document.querySelectorAll('a[href*="/a/chat/s/"]'));
      const key = ${JSON.stringify(sessionKey)};
      let target = null;
      if (key.startsWith('/a/chat/s/') || key.includes('/a/chat/s/')) {
        target = links.find(a => a.getAttribute('href').includes(key.replace('https://chat.deepseek.com','')));
      } else {
        target = links.find(a => a.textContent.trim() === key);
        if (!target) target = links.find(a => a.textContent.trim().toLowerCase().includes(key.toLowerCase()));
      }
      if (target) { target.click(); return target.getAttribute('href'); }
      return null;
    })()`,
    returnByValue: true,
  }, sid);
  const href = res && res.result && res.result.value;
  if (href) {
    log(`SESSION open key=${sessionKey} -> ${href}`);
    const beforeText = await getLastText(client, sid);
    let navigated = false;
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const cur = await client.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sid);
      const u = cur && cur.result && cur.result.value;
      const targetId = href.split('/').pop();
      if (u && u.includes(targetId)) { navigated = true; break; }
      const nowText = await getLastText(client, sid);
      if (nowText && nowText !== beforeText) { navigated = true; break; }
    }
    if (!navigated) await new Promise((r) => setTimeout(r, 3000));
    return href;
  }
  log(`SESSION not-found key=${sessionKey}`);
  return null;
}

const TOOL_PROMPT = `Voce esta operando como um agente que pode usar ferramentas externas. Use o formato exato abaixo para chamar uma ferramenta:

[[tool_call]]{"name":"NOME","arguments":{...}}[[/tool_call]]

Ferramentas disponiveis:
- run_command: { "command": "comando shell completo" } - executa comando no terminal do usuario (npm, git, python, node, testes, compilacao etc.)
- read_file: { "path": "caminho absoluto" } - le o conteudo de um arquivo
- write_file: { "path": "caminho absoluto", "content": "conteudo" } - escreve/escreve arquivo
- list_dir: { "path": "caminho absoluto" } - lista arquivos de um diretorio
- search_web: { "query": "termos de busca" } - pesquisa na web e retorna resumo

REGRAS:
- Para chamar uma ferramenta, responda APENAS com a chamada [[tool_call]] no seu texto, sem prosa extra.
- Depois que o resultado da ferramenta voltar (como [ToolResult]), analise-o e continue: ou chame outra ferramenta, ou dê a resposta final em texto normal.
- Nao invente resultados. Use o resultado fornecido.
- Quando terminar, responda com o resultado/razao final em texto normal, sem [[tool_call]].`;

function buildToolCallsText(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const names = tools.map((t) => {
    const fn = t.function || {};
    return `- ${fn.name}: ${(fn.description || '').slice(0, 120)}`;
  });
  return 'Ferramentas adicionais expostas pelo sistema:\n' + names.join('\n');
}

function runCommand(cmd, cwd) {
  return new Promise((resolve) => {
    const opts = { maxBuffer: 16 * 1024 * 1024, timeout: 120000, windowsHide: true };
    if (cwd) opts.cwd = cwd;
    execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmd], opts, (err, stdout, stderr) => {
      const out = String(stdout || '');
      const errOut = String(stderr || '');
      if (err) resolve(`exit=${err.code} error=${err.message}\nstdout:\n${out}\nstderr:\n${errOut}`.slice(0, 8000));
      else resolve((out || errOut || '(sem saida)').slice(0, 8000));
    });
  });
}

async function runTool(name, args, tools) {
  args = args || {};
  try {
    switch (name) {
      case 'run_command':
      case 'runCommand': {
        const cmd = args.command || args.cmd;
        if (!cmd) return 'ERRO: falta argumento "command"';
        return await runCommand(cmd, args.cwd || os.homedir());
      }
      case 'read_file':
      case 'readFile': {
        const p = args.path || args.file;
        if (!p) return 'ERRO: falta argumento "path"';
        if (!fs.existsSync(p)) return `ERRO: arquivo nao encontrado: ${p}`;
        const s = fs.statSync(p);
        if (s.size > 500000) return `ARQUIVO GRANDE (${s.size} bytes). Use list_dir ou um comando para ler em partes.`;
        return fs.readFileSync(p, 'utf8').slice(0, 16000);
      }
      case 'write_file':
      case 'writeFile': {
        const p = args.path || args.file;
        const c = args.content || '';
        if (!p) return 'ERRO: falta argumento "path"';
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, c, 'utf8');
        return `OK, escrito ${p} (${Buffer.byteLength(c, 'utf8')} bytes)`;
      }
      case 'list_dir':
      case 'listDir': {
        const p = args.path || args.dir || os.homedir();
        if (!fs.existsSync(p)) return `ERRO: diretorio nao encontrado: ${p}`;
        return fs.readdirSync(p).slice(0, 300).join('\n');
      }
      case 'search_web':
      case 'searchWeb': {
        const q = args.query || args.q || '';
        if (!q) return 'ERRO: falta argumento "query"';
        const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q);
        const txt = await new Promise((resolve) => {
          http.get(url, (res) => {
            let d = '';
            res.on('data', (c) => d += c);
            res.on('end', () => resolve(d));
          }).on('error', (e) => resolve('ERRO: ' + e.message));
        });
        const snippets = [];
        const re = /<a[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
        let m;
        let n = 0;
        while ((m = re.exec(txt)) && n < 5) {
          const strip = (s) => s.replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, ' ').trim();
          snippets.push(strip(m[1]) + ': ' + strip(m[2]));
          n++;
        }
        return snippets.length ? snippets.join('\n') : 'Sem resultados claros. Tente outra query.';
      }
      default:
        return `ERRO: ferramenta desconhecida "${name}". Ferramentas disponiveis: run_command, read_file, write_file, list_dir, search_web.`;
    }
  } catch (e) {
    return `ERRO ao executar ${name}: ${e.message}`;
  }
}

function extractToolCalls(text) {
  const calls = [];
  const re = /\[\[tool_call\]\]([\s\S]*?)\[\[\/tool_call\]\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      const obj = JSON.parse(m[1]);
      if (obj && obj.name) calls.push({ name: obj.name, arguments: obj.arguments || {} });
    } catch (_) {}
  }
  return calls;
}

async function chatCompletions(payload, options) {
  const sessionKey = (options && options.defaultSession) || null;
  const maxLoops = (options && options.maxToolLoops) || 8;
  await ensureChrome();
  const client = await makeCdpClient(cdpWsUrl);
  try {
    const sid = await setupChatPage(client);
    const logged = await waitForApp(client, sid, 25);
    if (!logged) {
      log('NOT_LOGGED_IN');
      return {
        choices: [{ message: { role: 'assistant', content: 'O navegador DeepSeek ainda nao esta logado. Abra a janela do Chrome que foi iniciada, faca login no chat.deepseek.com com sua conta Google (artheusxt55@gmail.com) uma unica vez, e tente novamente.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        id: 'deepseek-browser-' + Date.now(),
        model: 'deepseek/deepseek-chat-web',
        object: 'chat.completion',
      };
    }
    if (sessionKey) {
      await openSession(client, sid, sessionKey);
      await new Promise((r) => setTimeout(r, 2000));
    }

    let prompt = buildUserPrompt(payload);
    prompt = TOOL_PROMPT + '\n\n' + buildToolCallsText(payload.tools) + '\n\n' + prompt;
    let finalContent = '';
    let toolCalls = [];
    for (let loop = 0; loop < maxLoops; loop++) {
      const beforeText = await getLastText(client, sid);
      await typeAndSend(client, sid, prompt);
      const answer = await waitForReply(client, sid, beforeText, 240);
      const content = answer || '';
      const calls = extractToolCalls(content);
      if (!calls.length) {
        finalContent = content;
        log(`AGENT done loops=${loop + 1} finalChars=${content.length}`);
        break;
      }
      // Return tool calls to the Antigravity language_server for execution
      // (mapped through the tools declared in the request payload).
      toolCalls = calls.map((c, i) => ({
        id: `call_dsw_${Date.now()}_${i}`,
        type: 'function',
        function: {
          name: c.name,
          arguments: JSON.stringify(c.arguments || {}),
        },
      }));
      log(`AGENT_TOOLCALLS ${calls.map((c) => c.name).join(',')}`);
      break; // one batch of tool calls per round-trip
    }
    const choice = { role: 'assistant', finish_reason: 'tool_calls', message: { role: 'assistant', content: finalContent } };
    if (toolCalls.length) choice.message.tool_calls = toolCalls;
    if (!toolCalls.length) choice.finish_reason = 'stop';
    log(`REPLY chars=${finalContent.length} toolCalls=${toolCalls.length}`);
    return {
      choices: [choice],
      usage: { prompt_tokens: prompt.length >> 2, completion_tokens: finalContent.length >> 2, total_tokens: (prompt.length + finalContent.length) >> 2 },
      id: 'deepseek-browser-' + Date.now(),
      model: 'deepseek/deepseek-chat-web',
      object: 'chat.completion',
    };
  } finally {
    try { client.close(); } catch (_) {}
  }
}

module.exports = { chatCompletions, ensureChrome, PROFILE_DIR, CDP_PORT };
