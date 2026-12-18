'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const BASE_DIR = __dirname;
const CONFIG_PATH = process.env.AGY_BRIDGE_CONFIG || path.join(BASE_DIR, 'config.json');
const LOG_PATH = process.env.AGY_BRIDGE_LOG || path.join(BASE_DIR, 'bridge.log');
const DEBUG = process.env.AGY_BRIDGE_DEBUG === '1';

let browserProvider = null;
try {
  browserProvider = require(path.join(BASE_DIR, 'deepseek-browser.js'));
} catch (e) {
  log(`BROWSER_MODULE_ERR ${e.message}`);
}

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch (_) {}
  if (DEBUG) console.log(line);
}

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

let config = loadConfig();

function readOpencodeKey(provider) {
  const candidates = [
    path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json'),
    path.join(os.homedir(), '.config', 'opencode', 'auth.json'),
  ];
  for (const p of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      const entry = j[provider];
      if (entry && typeof entry.key === 'string' && entry.key) return entry.key;
    } catch (_) {}
  }
  return null;
}

function resolveKey(providerName) {
  const p = config.providers[providerName];
  if (!p) return null;
  if (p.apiKey) return p.apiKey;
  if (p.apiKeyEnv && process.env[p.apiKeyEnv]) return process.env[p.apiKeyEnv];
  if (p.apiKeyFromOpencodeAuth) return readOpencodeKey(p.apiKeyFromOpencodeAuth);
  if (p.apiKeyFromOpencodeAuth === undefined) {
    const k = readOpencodeKey(providerName);
    if (k) return k;
  }
  return null;
}

const MAX_TOOLS = (config && parseInt(config.maxToolsPerRequest || 24, 10)) || 24;
const MAX_REQUEST_BYTES = (config && parseInt(config.maxRequestBytes || 1100000, 10)) || 1100000;

const TOOL_PRIORITY = ['invoke_subagent','define_subagent','manage_subagents','run_command','read_file','write_file','edit_file','apply_patch','list_dir','search_files','find_files','open_browser','search_web','list_browser','get_project_tree','get_file_info','open_file','read_large_file','search_code','view_diff','create_file','append_file','patch_file','rename_file','copy_file','move_file','delete_file','grep_files','manage_task','update_focus','update_steps','run_workflow','ask_question','call_mcp_tool','list_resources','read_resource','send_message','schedule','swarm','list_plugin_accounts','search_marketplace','read_directory','get_file_content','read_text_file','list_directory','execute_shell_command','shell_command','run_shell','write_text_file','create_directory','make_directory','remove_file','delete_file_or_folder','move_file_or_folder','rename_file_or_folder','copy_file_or_folder','find_in_files','global_search','semantic_search','agent','subagent','use_mcp_tool','mcp_call','wait_for_user_input','prompt_user']; 

function toolPriority(name) {
  const i = TOOL_PRIORITY.indexOf(name);
  return i === -1 ? 999 : i;
}

function limitTools(tools) {
  if (!Array.isArray(tools)) return tools;
  if (tools.length <= MAX_TOOLS) return tools;
  const sorted = [...tools].sort((a, b) => toolPriority(a && a.function ? a.function.name : '') - toolPriority(b && b.function ? b.function.name : ''));
  const kept = sorted.slice(0, MAX_TOOLS);
  log(`TOOLS_LIMIT before=${tools.length} after=${kept.length}`);
  return kept;
}

function truncateMessages(messages, maxBytes) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const budget = (maxBytes || MAX_REQUEST_BYTES) - 2048;
  let total = 0;
  const trimmed = [];
  for (const m of messages) {
    let msg = m;
    if (typeof m.content === 'string') {
      const maxLen = m.role === 'system' ? 60000 : 30000;
      if (m.content.length > maxLen) {
        msg = { ...m, content: m.content.slice(0, maxLen) + '\n[conteudo truncado pelo bridge para caber no limite do provedor]' };
      }
    }
    total += JSON.stringify(msg).length;
    trimmed.push(msg);
  }
  if (total <= budget) return trimmed;
  const out = [];
  let acc = 0;
  const sys = trimmed.filter((m) => m.role === 'system');
  const rest = trimmed.filter((m) => m.role !== 'system');
  for (const s of sys) { acc += JSON.stringify(s).length; out.push(s); }
  for (const r of rest) {
    if (acc + JSON.stringify(r).length > budget) continue;
    acc += JSON.stringify(r).length;
    out.push(r);
  }
  log(`MSGS_TRUNC before=${messages.length} after=${out.length} bytes=${acc}`);
  return out.length ? out : messages.slice(-1);
}

function getMapping(modelId) {
  if (!modelId) return null;
  const models = config.models || {};
  if (models[modelId]) return models[modelId];
  for (const m of Object.values(models)) {
    if (m && (m.alias === modelId || m._aliasId === modelId)) return m;
  }
  const internal = config.internalModels || {};
  if (internal[modelId]) {
    const target = internal[modelId];
    if (typeof target === 'string') return { provider: 'nvidia', model: target, label: modelId, internal: true };
    if (target && target.provider) return { ...target, label: modelId, internal: true };
  }
  return null;
}

function getProvider(mapping) {
  if (!mapping) return null;
  const p = config.providers && config.providers[mapping.provider];
  if (!p) return null;
  return p;
}

// ---------- Gemini -> OpenAI translation ----------

function normalizeSchema(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(normalizeSchema);
  const typeMap = {
    OBJECT: 'object', STRING: 'string', INTEGER: 'integer', NUMBER: 'number',
    BOOLEAN: 'boolean', ARRAY: 'array', NULL: 'null',
  };
  const keep = new Set(['type', 'description', 'properties', 'items', 'required', 'enum', 'title']);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (!keep.has(k)) continue;
    if (k === 'type') {
      if (typeof v === 'string') out.type = typeMap[v.toUpperCase()] || v.toLowerCase();
      else if (Array.isArray(v)) out.type = v.map((x) => typeMap[String(x).toUpperCase()] || String(x).toLowerCase());
      else out.type = v;
    } else if (k === 'properties' && v && typeof v === 'object') {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = normalizeSchema(pv);
      out.properties = props;
    } else if (k === 'items') {
      out.items = normalizeSchema(v);
    } else if (k === 'required') {
      if (Array.isArray(v) && v.length > 0) out.required = v;
    } else {
      out[k] = v;
    }
  }
  if (out.type === 'object' && !out.properties) out.properties = {};
  if (out.type === 'array' && !out.items) out.items = { type: 'string' };
  return out;
}

function extractSystem(systemInstruction) {
  if (!systemInstruction) return '';
  const parts = systemInstruction.parts || [];
  return parts.filter((p) => p && typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n');
}

function convertTools(tools) {
  const out = [];
  if (!Array.isArray(tools)) return undefined;
  for (const t of tools) {
    if (!t || !Array.isArray(t.functionDeclarations)) continue;
    for (const fd of t.functionDeclarations) {
      if (!fd || !fd.name) continue;
      out.push({
        type: 'function',
        function: {
          name: fd.name,
          description: fd.description || '',
          parameters: normalizeSchema(fd.parameters || { type: 'object', properties: {} }),
        },
      });
    }
  }
  return out.length ? out : undefined;
}

function sanitizeHistory(messages) {
  if (!Array.isArray(messages)) return messages;
  const out = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      if (out.length && out[out.length - 1].role === 'tool') continue;
      const hasPending = out.some((x) => x.role === 'assistant' && Array.isArray(x.tool_calls) && x.tool_calls.length && x.tool_calls.some((tc) => tc.id === m.tool_call_id));
      if (!hasPending) continue;
      out.push(m);
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const nextIsUser = false;
      if (out.length && out[out.length - 1].role === 'assistant') {
        const prev = out[out.length - 1];
        if (Array.isArray(prev.tool_calls) && prev.tool_calls.length) {
          prev.tool_calls = prev.tool_calls.concat(m.tool_calls);
          if (m.content && !prev.content) prev.content = m.content;
          continue;
        }
      }
      out.push(m);
      continue;
    }
    if (m.role === 'assistant') {
      if (out.length && out[out.length - 1].role === 'assistant') {
        const prev = out[out.length - 1];
        if (Array.isArray(prev.tool_calls) && prev.tool_calls.length) continue;
        prev.content = ((prev.content || '') + (m.content || ''));
        continue;
      }
      out.push(m);
      continue;
    }
    if (out.length && out[out.length - 1].role === m.role) {
      const prev = out[out.length - 1];
      if (prev.role === 'user') {
        prev.content = (typeof prev.content === 'string' ? prev.content : '') + '\n' + (typeof m.content === 'string' ? m.content : '');
        continue;
      }
    }
    out.push(m);
  }
  const result = out.filter((m, i, arr) => {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const resolved = arr.slice(i + 1).some((x) => x.role === 'tool' && x.tool_call_id && m.tool_calls.some((tc) => tc.id === x.tool_call_id));
      if (!resolved) {
        if (m.content) m.tool_calls = undefined;
        else return false;
      }
    }
    return true;
  });
  if (!result.length) result.push({ role: 'user', content: 'Continue.' });
  return result;
}

function translateRequest(inner, mapping, traceId) {
  const openaiModel = mapping.model;
  const request = inner.request || {};
  let messages = [];
  let systemText = extractSystem(request.systemInstruction);  if (mapping.toolSystemPrompt) {
    systemText = (systemText ? systemText + '\n\n' : '') + mapping.toolSystemPrompt;
  }
  if (systemText) messages.push({ role: 'system', content: systemText });

  const contents = Array.isArray(request.contents) ? request.contents : [];
  const pendingCalls = new Map(); // name -> [{id, used}]
  let callSeq = 0;
  const nextId = (name) => `call_${sanitizeId(name)}_${callSeq++}`;
  const sanitizeId = (s) => String(s || 'fn').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  const isLoopError = (text) => typeof text === 'string' && /model output error|model output must contain|these cannot both be empty/i.test(text);

  const takeToolCallId = (name, explicitId) => {
    if (explicitId) return explicitId;
    const arr = pendingCalls.get(name);
    if (arr) {
      for (const c of arr) {
        if (!c.used) { c.used = true; return c.id; }
      }
    }
    return `call_${sanitizeId(name)}_unknown`;
  };

  for (const content of contents) {
    if (!content) continue;
    const parts = Array.isArray(content.parts) ? content.parts : [];
    const role = content.role === 'model' ? 'assistant' : (content.role === 'user' ? 'user' : (content.role || 'user'));

    if (role === 'assistant') {
      const texts = [];
      const toolCalls = [];
      for (const part of parts) {
        if (!part) continue;
        if (part.functionCall) {
          const fc = part.functionCall;
          const id = nextId(fc.name);
          const list = pendingCalls.get(fc.name) || [];
          list.push({ id, used: false });
          pendingCalls.set(fc.name, list);
          toolCalls.push({
            id,
            type: 'function',
            function: { name: fc.name, arguments: fc.args !== undefined ? JSON.stringify(fc.args) : '{}' },
          });
        } else if (typeof part.text === 'string' && !part.thought) {
          if (part.text) texts.push(part.text);
        }
      }
      if (role !== 'assistant' && content.role && content.role !== 'model') {
        // treat unknown non-user role as assistant only if it has functionCall
      }
      if (!toolCalls.length && !texts.length) continue;
      const msg = { role: 'assistant', content: texts.length ? texts.join('') : null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }

    // user role (may carry function responses + regular parts)
    const toolMsgs = [];
    const userParts = [];
    const inlineParts = [];
    for (const part of parts) {
      if (!part) continue;
      if (part.functionResponse) {
        const fr = part.functionResponse;
        const callId = takeToolCallId(fr.name, fr.id);
        let payload;
        try { payload = JSON.stringify(fr.response !== undefined ? fr.response : {}); }
        catch (_) { payload = '{}'; }
        toolMsgs.push({ role: 'tool', tool_call_id: callId, content: payload });
      } else if (part.inlineData) {
        const inl = part.inlineData;
        if (inl.mimeType && inl.data) {
          const mt = String(inl.mimeType || '').toLowerCase();
          if (mt.startsWith('text/') || mt.includes('json') || mt.includes('xml') || mt.includes('markdown') || mt.includes('csv')) {
            try {
              const decoded = Buffer.from(inl.data, 'base64').toString('utf8');
              if (decoded) userParts.push({ type: 'text', text: decoded });
            } catch (_) {
              inlineParts.push({ type: 'image_url', image_url: { url: `data:${inl.mimeType};base64,${inl.data}` } });
            }
          } else {
            inlineParts.push({ type: 'image_url', image_url: { url: `data:${inl.mimeType};base64,${inl.data}` } });
          }
        }
      } else if (typeof part.text === 'string' && !part.thought) {
        if (part.text && !isLoopError(part.text)) userParts.push({ type: 'text', text: part.text });
      }
    }
    for (const tm of toolMsgs) messages.push(tm);
    if (userParts.length || inlineParts.length) {
      const textOnly = userParts.length > 0 && inlineParts.length === 0;
      if (textOnly) {
        messages.push({ role: 'user', content: userParts.map((p) => p.text).join('\n') });
      } else {
        const contentArr = [];
        for (const p of userParts) contentArr.push(p);
        for (const p of inlineParts) contentArr.push(p);
        messages.push({ role: 'user', content: contentArr });
      }
    }
  }

  messages = sanitizeHistory(messages);

  const gen = request.generationConfig || {};
  let tools = convertTools(request.tools);
  if (tools) tools = limitTools(tools);
  const payload = {
    model: openaiModel,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  const maxCap = mapping.maxOutputTokens || config.maxOutputTokens || 8192;
  payload.max_tokens = Math.min(gen.maxOutputTokens || maxCap, maxCap);
  if (typeof gen.temperature === 'number') payload.temperature = gen.temperature;
  if (typeof gen.topP === 'number') payload.top_p = gen.topP;
  if (tools) payload.tools = tools;
  if (typeof request.toolConfig?.functionCallingConfig?.mode === 'string') {
    const mode = request.toolConfig.functionCallingConfig.mode;
    if (mode === 'NONE') payload.tool_choice = 'none';
    else if (mode === 'ANY') payload.tool_choice = 'required';
  }
  payload.messages = truncateMessages(payload.messages, MAX_REQUEST_BYTES);
  const lastRole = payload.messages.length ? payload.messages[payload.messages.length - 1].role : null;
  if (lastRole && lastRole !== 'user') {
    payload.messages.push({ role: 'user', content: 'Continue.' });
  }
  return payload;
}

// ---------- OpenAI SSE -> Gemini SSE translation ----------

function sseEvent(responseObj, traceId) {
  return `data: ${JSON.stringify({ response: responseObj, traceId, metadata: {} })}\n\n`;
}

function makeGeminiChunk({ parts, finishReason, usage, model, responseId, traceId }) {
  const candidate = { content: { role: 'model', parts: parts || [] } };
  if (finishReason) candidate.finishReason = finishReason;
  const response = { candidates: [candidate] };
  if (usage) {
    response.usageMetadata = {
      promptTokenCount: usage.prompt_tokens || 0,
      candidatesTokenCount: usage.completion_tokens || 0,
      totalTokenCount: usage.total_tokens || 0,
    };
  }
  response.modelVersion = model;
  response.responseId = responseId;
  return sseEvent(response, traceId);
}

function mapFinishReason(reason) {
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  return 'STOP';
}

const toolLoopState = new Map();

function trackToolCalls(providerKey, sessionId, calls) {
  if (!sessionId || !calls.length) return calls;
  let state = toolLoopState.get(providerKey);
  if (!state) { state = new Map(); toolLoopState.set(providerKey, state); }
  for (const c of calls) {
    let args = {};
    try {
      if (c.arguments && String(c.arguments).trim()) args = JSON.parse(String(c.arguments));
    } catch (_) { args = { _raw: c.arguments }; }
    const fp = `${c.name}|${JSON.stringify(args)}`;
    const count = (state.get(fp) || 0) + 1;
    state.set(fp, count);
    if (count % 8 === 0) {
      log(`TOOL_LOOP_WATCH session=${sessionId} tool=${c.name} seen=${count} argsBytes=${String(c.arguments || '').length}`);
    }
  }
  return calls;
}

async function handleExternal(req, res, rawBody, inner, mapping, providerName) {
  const provider = getProvider(mapping);
  if (!provider) {
    return sendError(res, 502, `provider ${mapping.provider} not configured`);
  }
  const traceId = crypto.randomBytes(8).toString('hex');
  const sessionId = (inner.request && inner.request.sessionId) || inner.sessionId || 'anon';
  const openaiModel = mapping.model;
  const key = provider.type === 'browser' ? null : resolveKey(mapping.provider);
  if (!key && provider.type !== 'browser') {
    log(`NO_KEY provider=${mapping.provider}`);
    return sendError(res, 500, `missing API key for provider ${mapping.provider}`);
  }
  let payload;
  try {
    payload = translateRequest(inner, mapping, traceId);
  } catch (e) {
    log(`TRANSLATE_ERR ${e.message}`);
    return sendError(res, 400, `translate error: ${e.message}`);
  }

  log(`EXT_IN model=${inner.model} -> ${mapping.provider}/${openaiModel} msgs=${payload.messages.length} tools=${payload.tools ? payload.tools.length : 0} max_tokens=${payload.max_tokens || '-'} bytes=${rawBody.length}`);
  log(`EXT_MSGROLES ${payload.messages.map((m) => m.role + (m.tool_calls ? '*' + m.tool_calls.length : '') + (typeof m.content === 'string' ? ':' + m.content.length : '') ).join(' | ')}`);

  if (provider.type === 'browser') {
    if (!browserProvider) {
      log(`BROWSER_PROVIDER_UNAVAILABLE provider=${mapping.provider}`);
      return sendError(res, 500, `browser provider module unavailable for ${mapping.provider}`);
    }
    const responseId = `ext-${crypto.randomUUID()}`;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    });
    const send = (obj) => { if (!res.writableEnded) res.write(obj); };
    let result;
    try {
      result = await browserProvider.chatCompletions(payload, { defaultSession: mapping.defaultSession });
    } catch (e) {
      log(`BROWSER_ERR provider=${mapping.provider} ${e.message}`);
      send(makeGeminiChunk({ parts: [{ text: '' }], finishReason: 'OTHER', model: openaiModel, responseId, traceId }));
      res.end();
      return;
    }
    const choice = result.choices && result.choices[0];
    const content = (choice && choice.message && choice.message.content) || '';
    const toolCalls = (choice && choice.message && choice.message.tool_calls) || [];
    if (toolCalls.length) {
      for (const tc of toolCalls) {
        let args = {};
        try {
          if (tc.function && tc.function.arguments && tc.function.arguments.trim()) args = JSON.parse(tc.function.arguments);
        } catch (_) {
          args = { _raw: tc.function.arguments };
        }
        send(makeGeminiChunk({
          parts: [{ functionCall: { name: tc.function.name, args } }],
          model: openaiModel,
          responseId,
          traceId,
        }));
        log(`EXT_TOOLCALL ${tc.function.name} (browser)`);
      }
      send(makeGeminiChunk({
        parts: [{ text: '' }],
        finishReason: 'STOP',
        model: openaiModel,
        responseId,
        traceId,
      }));
      log(`EXT_OUT provider=${mapping.provider} model=${openaiModel} textChars=${content.length} toolCalls=${toolCalls.length} finish=STOP (browser)`);
      res.end();
      return;
    }
    for (const line of content.split(/(?<=\n)/)) {
      if (!line) continue;
      send(makeGeminiChunk({ parts: [{ text: line }], model: openaiModel, responseId, traceId }));
    }
    send(makeGeminiChunk({
      parts: [{ text: '' }],
      finishReason: 'STOP',
      usage: result.usage,
      model: openaiModel,
      responseId,
      traceId,
    }));
    log(`EXT_OUT provider=${mapping.provider} model=${openaiModel} textChars=${content.length} toolCalls=0 finish=STOP (browser)`);
    res.end();
    return;
  }

  const baseUrl = (provider.baseUrl || '').replace(/\/$/, '');
  const url = `${baseUrl}/chat/completions`;

  const controller = new AbortController();
  const timeoutMs = provider.timeoutMs || 600000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let clientClosed = false;
  res.on('close', () => { if (!res.writableEnded) { clientClosed = true; controller.abort(); } });

  const backoffMs = (provider.backoffMs !== undefined ? provider.backoffMs : 4000);
  const maxRetries429 = (provider.maxRetries429 !== undefined ? provider.maxRetries429 : 4);
  let retries429 = 0;
  const retryable = new Set([429, 500, 502, 503]);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
  });

  const runAttempt = async (attemptPayload, attemptLabel) => {
    const attemptController = new AbortController();
    const attemptTimer = setTimeout(() => attemptController.abort(), timeoutMs);
    let attemptUpstream = null;
    let attemptBodyText = '';
    let attemptStatus = 0;
    const attemptVariants = [attemptPayload];
    const atoolsFull = attemptPayload.tools ? [...attemptPayload.tools] : [];
    if (atoolsFull.length > 4) {
      attemptVariants.push({ ...attemptPayload, tools: atoolsFull.slice(0, 4), tool_choice: 'none' });
    }
    if (atoolsFull.length > 0) {
      attemptVariants.push({ ...attemptPayload, tools: undefined, tool_choice: 'none' });
    }
    for (let vi = 0; vi < attemptVariants.length; vi++) {
      if (clientClosed) return { empty: false, error: 'client closed' };
      const body = JSON.stringify(attemptVariants[vi]);
      try {
        attemptUpstream = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'text/event-stream, application/json',
            'Authorization': `Bearer ${key}`,
          },
          body,
          signal: attemptController.signal,
        });
      } catch (e) {
        clearTimeout(attemptTimer);
        log(`EXT_ERR connect provider=${mapping.provider} attempt=${attemptLabel} ${e.message}`);
        return { empty: false, error: `upstream connect error: ${e.message}` };
      }
      if (attemptUpstream.ok) break;
      attemptStatus = attemptUpstream.status;
      try { attemptBodyText = await attemptUpstream.text(); } catch (_) {}
      log(`EXT_HTTP ${attemptStatus} provider=${mapping.provider} attempt=${attemptLabel} tools=${attemptVariants[vi].tools ? attemptVariants[vi].tools.length : 0} body=${attemptBodyText.slice(0, 200).replace(/\s+/g, ' ')}`);
      if (retryable.has(attemptStatus) && retries429 < maxRetries429) {
        retries429++;
        const waitMs = backoffMs * retries429;
        log(`EXT_RETRY_BUSY status=${attemptStatus} waiting=${waitMs}ms retry=${retries429} of ${maxRetries429}`);
        await new Promise((r) => setTimeout(r, waitMs));
        vi--;
        continue;
      }
      if (attemptStatus === 422 && vi < attemptVariants.length - 1) {
        log(`EXT_RETRY will retry with reduced tools (attempt=${attemptLabel})`);
        continue;
      }
      break;
    }
    clearTimeout(attemptTimer);

    if (!attemptUpstream || !attemptUpstream.ok) {
      if (attemptStatus === 422) {
        try {
          const dump = path.join(BASE_DIR, 'debug-payload-422.json');
          fs.writeFileSync(dump, JSON.stringify({ when: new Date().toISOString(), model: openaiModel, attemptLabel, upstreamError: attemptBodyText, translated: attemptPayload, rawRequest: rawBody.toString('utf8') }, null, 2));
          log(`EXT_422_DUMP saved=${dump}`);
        } catch (_) {}
      }
      return { empty: false, error: extractUpstreamError(attemptBodyText) || `upstream HTTP ${attemptStatus}` };
    }

    const attemptResponseId = `ext-${crypto.randomUUID()}`;
    let attemptText = '';
    let attemptThought = '';
    let attemptCalls = [];
    let attemptUsage = null;
    let attemptFinish = 'STOP';

    const attemptSend = (obj) => { if (!clientClosed) res.write(obj); };

    const attemptProcess = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      if (obj.usage) attemptUsage = obj.usage;
      const choices = obj.choices || [];
      for (const choice of choices) {
        const delta = choice.delta || choice.message || {};
        const reasoning = delta.reasoning_content || delta.reasoning;
        if (typeof reasoning === 'string' && reasoning) {
          attemptThought += reasoning;
        }
        if (typeof delta.content === 'string' && delta.content) {
          attemptText += delta.content;
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === 'number' ? tc.index : attemptCalls.length;
            if (!attemptCalls[idx]) attemptCalls[idx] = { id: tc.id || '', name: '', arguments: '' };
            if (tc.id) attemptCalls[idx].id = tc.id;
            if (tc.function) {
              if (tc.function.name) attemptCalls[idx].name += tc.function.name;
              if (typeof tc.function.arguments === 'string') attemptCalls[idx].arguments += tc.function.arguments;
            }
          }
        }
        if (choice.finish_reason) attemptFinish = mapFinishReason(choice.finish_reason);
      }
    };

    const attemptEmit = () => {
      const calls = trackToolCalls(`${mapping.provider}/${openaiModel}`, sessionId, attemptCalls.filter((c) => c && c.name));
      const isEmpty = attemptText.length === 0 && attemptThought.length === 0 && calls.length === 0;
      if (calls.length) {
        const callParts = calls.map((c) => {
          let args = {};
          try {
            if (c.arguments && c.arguments.trim()) args = JSON.parse(c.arguments);
          } catch (_) {
            args = { _raw: c.arguments };
          }
          return { functionCall: { name: c.name, args } };
        });
        for (let ci = 0; ci < callParts.length; ci++) {
          const isLast = ci === callParts.length - 1;
          attemptSend(makeGeminiChunk({
            parts: [callParts[ci]],
            finishReason: isLast ? (attemptFinish === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'STOP') : undefined,
            usage: isLast ? attemptUsage : undefined,
            model: openaiModel,
            responseId: attemptResponseId,
            traceId,
          }));
          log(`EXT_TOOLCALL ${calls[ci].name} argsBytes=${calls[ci].arguments.length}`);
        }
      } else {
        if (attemptThought.length > 0) {
          attemptSend(makeGeminiChunk({ parts: [{ thought: true, text: attemptThought }], model: openaiModel, responseId: attemptResponseId, traceId }));
        }
        if (attemptText.length > 0) {
          attemptSend(makeGeminiChunk({ parts: [{ text: attemptText }], model: openaiModel, responseId: attemptResponseId, traceId }));
        }
        attemptSend(makeGeminiChunk({
          parts: [{ text: '' }],
          finishReason: attemptFinish,
          usage: attemptUsage,
          model: openaiModel,
          responseId: attemptResponseId,
          traceId,
        }));
      }
      log(`EXT_OUT provider=${mapping.provider} model=${openaiModel} textChars=${attemptText.length} thoughtChars=${attemptThought.length} toolCalls=${calls.length} finish=${attemptFinish} attempt=${attemptLabel}`);
      return { empty: isEmpty, textChars: attemptText.length, toolCalls: calls.length };
    };

    const attemptContentType = attemptUpstream.headers.get('content-type') || '';
    if (!attemptContentType.includes('text/event-stream')) {
      try {
        const json = await attemptUpstream.json();
        if (json.error) {
          log(`EXT_ERR_JSON ${JSON.stringify(json.error).slice(0, 300)}`);
          attemptSend(makeGeminiChunk({ parts: [{ text: '' }], finishReason: 'OTHER', model: openaiModel, responseId: attemptResponseId, traceId }));
          return { empty: false, error: JSON.stringify(json.error).slice(0, 300) };
        }
        attemptProcess(json);
        return attemptEmit();
      } catch (e) {
        log(`EXT_PARSE_ERR ${e.message}`);
        return { empty: false, error: `upstream parse error: ${e.message}` };
      }
    }

    const reader = attemptUpstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === '[DONE]') continue;
          let obj;
          try { obj = JSON.parse(data); } catch (_) { continue; }
          if (obj.error) {
            log(`EXT_STREAM_ERR ${JSON.stringify(obj.error).slice(0, 300)}`);
            continue;
          }
          attemptProcess(obj);
        }
        if (clientClosed) break;
      }
      if (!clientClosed) return attemptEmit();
      else {
        try { await reader.cancel(); } catch (_) {}
        return { empty: false, error: 'client closed' };
      }
    } catch (e) {
      log(`EXT_STREAM_ERR ${e.message}`);
      if (!clientClosed) {
        try { return attemptEmit(); } catch (_) { return { empty: false, error: e.message }; }
      }
      return { empty: false, error: e.message };
    }
  };

  const firstResult = await runAttempt(payload, '1');
  if (clientClosed) return;
  if (firstResult && firstResult.empty) {
    try {
      const dump = path.join(BASE_DIR, 'debug-empty-payload.json');
      fs.writeFileSync(dump, JSON.stringify({ when: new Date().toISOString(), model: openaiModel, translated: payload }, null, 2));
      log(`EXT_EMPTY_DETECTED provider=${mapping.provider} model=${openaiModel} dump=${dump} -> retrying without tools`);
    } catch (_) {
      log(`EXT_EMPTY_DETECTED provider=${mapping.provider} model=${openaiModel} -> retrying without tools`);
    }
    const retryPayload = JSON.parse(JSON.stringify(payload));
    retryPayload.tools = undefined;
    retryPayload.tool_choice = 'none';
    const retryResult = await runAttempt(retryPayload, '2-nosw');
    if (clientClosed) return;
    if (!retryResult || retryResult.empty) {
      log(`EXT_EMPTY_FALLBACK provider=${mapping.provider} model=${openaiModel} attempt2 also empty`);
    }
  } else if (firstResult && firstResult.error) {
    log(`EXT_ERR_FINAL provider=${mapping.provider} model=${openaiModel} ${firstResult.error}`);
    if (!res.writableEnded) res.end();
  }
  if (!res.writableEnded) res.end();
  try { clearTimeout(timer); } catch (_) {}
}

function extractUpstreamError(text) {
  try {
    const j = JSON.parse(text);
    if (j && j.error) return j.error.message || JSON.stringify(j.error);
    if (j && j.message) return j.message;
  } catch (_) {}
  return text ? text.slice(0, 500) : '';
}

function sendError(res, status, message) {
  if (res.headersSent) { try { res.end(); } catch (_) {} return; }
  const body = JSON.stringify({
    error: {
      code: status,
      message,
      status: status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE',
    },
  });
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// ---------- Catalog injection ----------

function injectCatalog(json) {
  if (!json || !json.models || typeof json.models !== 'object') return false;
  let changed = false;
  const mappings = config.models || {};
  const mappedIds = new Set();
  const renamedBases = new Map(); // base -> {label, suffixes:Set}
  const addedIds = [];
  const templateId = json.models['gemini-4-neon-medium'] ? 'gemini-4-neon-medium' : Object.keys(json.models)[0];
  const template = templateId ? JSON.parse(JSON.stringify(json.models[templateId])) : null;

  for (const [id, mapping] of Object.entries(mappings)) {
    if (!mapping || !mapping.provider) continue;
    const base = mapping.base || id.replace(/-(low|medium|high|xhigh)$/, '');
    const suffix = mapping.suffix || (id.startsWith(base + '-') ? id.slice(base.length + 1) : 'medium');
    const suffixLabel = suffix.charAt(0).toUpperCase() + suffix.slice(1);
    const label = mapping.label || base;

    if (!json.models[id] && template) {
      const entry = JSON.parse(JSON.stringify(template));
      entry.displayName = label;
      entry.supportsImages = mapping.vision !== false;
      entry.supportsThinking = mapping.supportsThinking === true;
      entry.quotaInfo = { remainingFraction: 1 };
      delete entry.tagTitle;
      entry.tagDescription = mapping.description || 'External model via local bridge';
      entry.model = mapping.placeholder || template.model;
      entry.apiProvider = 'API_PROVIDER_GOOGLE_GEMINI';
      entry.modelProvider = 'MODEL_PROVIDER_GOOGLE';
      if (mapping.maxOutputTokens) entry.maxOutputTokens = mapping.maxOutputTokens;
      if (mapping.maxTokens) entry.maxTokens = mapping.maxTokens;
      if (mapping.thinkingLevel) entry.thinkingLevel = mapping.thinkingLevel;
      json.models[id] = entry;
      addedIds.push(id);
      if (mapping.placeholder) {
        for (const [origId, origModel] of Object.entries(json.models)) {
          if (origId !== id && origModel && origModel.model === mapping.placeholder) {
            mapping._aliasId = origId;
            break;
          }
        }
      }
    } else if (json.models[id]) {
      const m = json.models[id];
      if (mapping.description) m.tagDescription = mapping.description;
      m.quotaInfo = { remainingFraction: 1 };
      if (mapping.label) m.displayName = label;
      if (mapping.disableThinking) m.supportsThinking = false;
      if (mapping.maxOutputTokens) m.maxOutputTokens = mapping.maxOutputTokens;
      if (mapping.maxTokens) m.maxTokens = mapping.maxTokens;
    }
    mappedIds.add(id);

    const e = renamedBases.get(base) || { label, suffixes: new Set() };
    e.label = label;
    e.suffixes.add(suffix);
    renamedBases.set(base, e);
    changed = true;
  }

  if (json.groupedModels && typeof json.groupedModels === 'object') {
    for (const [base, info] of renamedBases.entries()) {
      if (!json.groupedModels[base]) {
        json.groupedModels[base] = { displayName: info.label, supportedThinkingLevels: [] };
      }
      const g = json.groupedModels[base];
      g.displayName = info.label;
      const existing = Array.isArray(g.supportedThinkingLevels) ? g.supportedThinkingLevels : [];
      const kept = existing.filter((l) => l && info.suffixes.has(l.thinkingSuffix));
      const missing = [...info.suffixes].filter((s) => !kept.some((l) => l.thinkingSuffix === s));
      for (const s of missing) kept.push({ thinkingSuffix: s, thinkingDisplayName: s.charAt(0).toUpperCase() + s.slice(1) });
      if (missing.length || kept.length !== existing.length) changed = true;
      g.supportedThinkingLevels = kept;
    }
  }

  if (Array.isArray(json.agentModelSorts)) {
    for (const sort of json.agentModelSorts) {
      if (!sort || !Array.isArray(sort.groups)) continue;
      for (const group of sort.groups) {
        if (!group || !Array.isArray(group.modelIds)) continue;
        const before = group.modelIds.length;
        group.modelIds = group.modelIds.filter((id) => {
          const base = id.replace(/-(low|medium|high|xhigh)$/, '');
          if (renamedBases.has(base)) return mappedIds.has(id);
          return true;
        });
        for (const id of addedIds) {
          if (!group.modelIds.includes(id)) group.modelIds.push(id);
        }
        if (group.modelIds.length !== before) changed = true;
      }
    }
  }
  if (changed) {
    json.externalModels = Object.keys(mappings).filter((k) => json.models[k]);
    log(`CATALOG_INJECT added=[${addedIds.join(',')}] totalMapped=${json.externalModels.length}`);
  }
  return changed;
}

// ---------- Proxy plumbing ----------

function filterRequestHeaders(headers, upstreamHost) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'connection' || lk === 'accept-encoding') continue;
    out[k] = v;
  }
  out['host'] = upstreamHost;
  out['accept-encoding'] = 'identity';
  return out;
}

function filterResponseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === 'content-length' || lk === 'transfer-encoding' || lk === 'connection') continue;
    out[k] = v;
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function proxyRequest(req, res, upstreamUrl, bodyBuffer, transformResponse) {
  const u = new URL(upstreamUrl);
  const headers = filterRequestHeaders(req.headers, u.host);
  if (bodyBuffer) headers['content-length'] = String(bodyBuffer.length);
  const options = {
    hostname: u.hostname,
    port: u.port || 443,
    path: u.pathname + u.search,
    method: req.method,
    headers,
  };
  const preq = https.request(options, (pres) => {
    if (transformResponse) {
      const chunks = [];
      pres.on('data', (c) => chunks.push(c));
      pres.on('end', () => {
        const buf = Buffer.concat(chunks);
        try {
          const transformed = transformResponse(buf, pres);
          if (transformed) {
            const outHeaders = filterResponseHeaders(pres.headers);
            delete outHeaders['content-encoding'];
            delete outHeaders['Content-Encoding'];
            outHeaders['content-length'] = String(transformed.length);
            res.writeHead(pres.statusCode, outHeaders);
            res.end(transformed);
            return;
          }
        } catch (e) {
          log(`TRANSFORM_ERR ${e.message}`);
        }
        const outHeaders = filterResponseHeaders(pres.headers);
        outHeaders['content-length'] = String(buf.length);
        res.writeHead(pres.statusCode, outHeaders);
        res.end(buf);
      });
    } else {
      res.writeHead(pres.statusCode, filterResponseHeaders(pres.headers));
      pres.pipe(res);
    }
  });
  preq.on('error', (e) => {
    log(`PROXY_ERR ${req.method} ${u.hostname}${u.pathname} ${e.message}`);
    if (!res.headersSent) sendError(res, 502, `bridge proxy error: ${e.message}`);
    else res.end();
  });
  res.on('close', () => { if (!res.writableEnded) preq.destroy(); });
  if (bodyBuffer) preq.end(bodyBuffer);
  else req.pipe(preq);
}

function createServer(upstreamBase, role) {
  return http.createServer(async (req, res) => {
    try {
      const urlPath = req.url || '/';
      const origin = `${role === 'cloud' ? 'cloud' : 'api'}`;

      if (urlPath.startsWith('/_bridge/health')) {
        const body = JSON.stringify({
          ok: true,
          role,
          models: Object.keys(config.models || {}),
          providers: Object.keys(config.providers || {}).map((p) => ({ name: p, hasKey: !!resolveKey(p) })),
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }

      if (urlPath.startsWith('/v1internal:streamGenerateContent')) {
        const bodyBuf = await readBody(req);
        let inner;
        try { inner = JSON.parse(bodyBuf.toString('utf8')); }
        catch (e) { return sendError(res, 400, `invalid json: ${e.message}`); }
        let mapping = getMapping(inner.model);
        if (!mapping && inner.requestType === 'checkpoint' && config.routeCheckpoint) {
          mapping = config.checkpoint || config.models[config.checkpointModel || ''];
        }
        if (!mapping && config.routeAll) {
          mapping = config.defaultModel || config.models[config.fallbackModel || ''];
        }
        {
          const toolNames = [];
          const rq = inner.request || {};
          if (Array.isArray(rq.tools)) {
            for (const t of rq.tools) {
              if (t && Array.isArray(t.functionDeclarations)) {
                for (const fd of t.functionDeclarations) if (fd && fd.name) toolNames.push(fd.name);
              }
            }
          }
          log(`STREAM model=${inner.model} type=${inner.requestType || '-'} bytes=${bodyBuf.length} route=${mapping ? mapping.provider + '/' + mapping.model : 'google'} tools=[${toolNames.join(',')}]`);
          if (mapping && DEBUG) {
            const hist = [];
            if (Array.isArray(rq.contents)) {
              for (const c of rq.contents) {
                const parts = Array.isArray(c.parts) ? c.parts : [];
                const fc = parts.filter((p) => p && p.functionCall);
                const fr = parts.filter((p) => p && p.functionResponse);
                const txt = parts.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('').length;
                if (fc.length || fr.length || txt) {
                  hist.push(`${c.role}:fc=[${fc.map((p) => p.functionCall.name + ':' + JSON.stringify(p.functionCall.args).slice(0, 100)).join('|')}] fr=[${fr.map((p) => p.functionResponse.name + ':' + JSON.stringify(p.functionResponse.response).slice(0, 80)).join('|')}] txt=${txt}`);
                }
              }
            }
            log(`STREAM_HIST ${hist.join(' => ')}`);
          }
        }
        if (mapping) {
          return handleExternal(req, res, bodyBuf, inner, mapping, mapping.provider);
        }
        return proxyRequest(req, res, upstreamBase + urlPath, bodyBuf, null);
      }

      if (role === 'cloud' && urlPath.startsWith('/v1internal:fetchAvailableModels')) {
        const bodyBuf = await readBody(req);
        return proxyRequest(req, res, upstreamBase + urlPath, bodyBuf, (buf, pres) => {
          if (pres.statusCode !== 200) return null;
          const ct = String(pres.headers['content-type'] || '');
          if (!ct.includes('json')) return null;
          const json = JSON.parse(buf.toString('utf8'));
          const ok = injectCatalog(json);
          log(`CATALOG injected=${ok} count=${(json.externalModels || []).length}`);
          if (!ok) return null;
          return Buffer.from(JSON.stringify(json), 'utf8');
        });
      }

      if (role === 'api') {
        return proxyRequest(req, res, upstreamBase + urlPath, null, null);
      }
      return proxyRequest(req, res, upstreamBase + urlPath, null, null);
    } catch (e) {
      log(`SERVER_ERR ${e.stack || e.message}`);
      if (!res.headersSent) sendError(res, 500, e.message);
      else try { res.end(); } catch (_) {}
    }
  });
}

const apiPort = config.apiPort || 8765;
const cloudPort = config.cloudPort || 8766;
const apiServer = createServer(config.upstreamApi || 'https://generativelanguage.googleapis.com', 'api');
const cloudServer = createServer(config.upstreamCloud || 'https://daily-cloudcode-pa.googleapis.com', 'cloud');

if (require.main === module) {
  apiServer.listen(apiPort, config.listenHost || '127.0.0.1', () => log(`LISTEN api ${config.listenHost || '127.0.0.1'}:${apiPort}`));
  cloudServer.listen(cloudPort, config.listenHost || '127.0.0.1', () => log(`LISTEN cloud ${config.listenHost || '127.0.0.1'}:${cloudPort}`));

  process.on('SIGINT', () => { log('SIGINT'); process.exit(0); });
  process.on('SIGTERM', () => { log('SIGTERM'); process.exit(0); });
}

module.exports = { translateRequest, normalizeSchema, injectCatalog, resolveKey, getMapping, loadConfig };
