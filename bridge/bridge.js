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

function getMapping(modelId) {
  if (!modelId) return null;
  const models = config.models || {};
  if (models[modelId]) return models[modelId];
  for (const m of Object.values(models)) {
    if (m && (m.alias === modelId || m._aliasId === modelId)) return m;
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

function translateRequest(inner, mapping, traceId) {
  const openaiModel = mapping.model;
  const request = inner.request || {};
  const messages = [];
  const systemText = extractSystem(request.systemInstruction);
  if (systemText) messages.push({ role: 'system', content: systemText });

  const contents = Array.isArray(request.contents) ? request.contents : [];
  const pendingCalls = new Map(); // name -> [{id, used}]
  let callSeq = 0;
  const nextId = (name) => `call_${sanitizeId(name)}_${callSeq++}`;
  const sanitizeId = (s) => String(s || 'fn').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);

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
          inlineParts.push({ type: 'image_url', image_url: { url: `data:${inl.mimeType};base64,${inl.data}` } });
        }
      } else if (typeof part.text === 'string' && !part.thought) {
        if (part.text) userParts.push({ type: 'text', text: part.text });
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

  const gen = request.generationConfig || {};
  const tools = convertTools(request.tools);
  const payload = {
    model: openaiModel,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  const maxCap = mapping.maxOutputTokens || config.maxOutputTokens || 16384;
  payload.max_tokens = Math.min(gen.maxOutputTokens || maxCap, maxCap);
  if (typeof gen.temperature === 'number') payload.temperature = gen.temperature;
  if (typeof gen.topP === 'number') payload.top_p = gen.topP;
  if (tools) payload.tools = tools;
  if (typeof request.toolConfig?.functionCallingConfig?.mode === 'string') {
    const mode = request.toolConfig.functionCallingConfig.mode;
    if (mode === 'NONE') payload.tool_choice = 'none';
    else if (mode === 'ANY') payload.tool_choice = 'required';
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

async function handleExternal(req, res, rawBody, inner, mapping, providerName) {
  const provider = getProvider(mapping);
  if (!provider) {
    return sendError(res, 502, `provider ${mapping.provider} not configured`);
  }
  const traceId = crypto.randomBytes(8).toString('hex');
  const openaiModel = mapping.model;
  const key = resolveKey(mapping.provider);
  if (!key) {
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

  const baseUrl = (provider.baseUrl || '').replace(/\/$/, '');
  const url = `${baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timeoutMs = provider.timeoutMs || 600000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let clientClosed = false;
  res.on('close', () => { if (!res.writableEnded) { clientClosed = true; controller.abort(); } });

  let upstream;
  try {
    upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream, application/json',
        'Authorization': `Bearer ${key}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    log(`EXT_ERR connect provider=${mapping.provider} ${e.message}`);
    if (!clientClosed) sendError(res, 502, `upstream connect error: ${e.message}`);
    return;
  }
  clearTimeout(timer);

  if (!upstream.ok) {
    let bodyText = '';
    try { bodyText = await upstream.text(); } catch (_) {}
    log(`EXT_HTTP ${upstream.status} provider=${mapping.provider} body=${bodyText.slice(0, 300).replace(/\s+/g, ' ')}`);
    if (!clientClosed) sendError(res, upstream.status === 429 ? 429 : 502, extractUpstreamError(bodyText) || `upstream HTTP ${upstream.status}`);
    return;
  }

  const responseId = `ext-${crypto.randomUUID()}`;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
  });

  let totalText = '';
  let totalThought = '';
  let toolCalls = [];
  let usage = null;
  let finish = 'STOP';

  const send = (obj) => { if (!clientClosed) res.write(obj); };

  const processOpenAIJson = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (obj.usage) usage = obj.usage;
    if (obj.id && !responseId) responseId = obj.id;
    const choices = obj.choices || [];
    for (const choice of choices) {
      const delta = choice.delta || choice.message || {};
      const reasoning = delta.reasoning_content || delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        totalThought += reasoning;
        send(makeGeminiChunk({ parts: [{ thought: true, text: reasoning }], model: openaiModel, responseId, traceId }));
      }
      if (typeof delta.content === 'string' && delta.content) {
        totalText += delta.content;
        send(makeGeminiChunk({ parts: [{ text: delta.content }], model: openaiModel, responseId, traceId }));
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : toolCalls.length;
          if (!toolCalls[idx]) toolCalls[idx] = { id: tc.id || '', name: '', arguments: '' };
          if (tc.id) toolCalls[idx].id = tc.id;
          if (tc.function) {
            if (tc.function.name) toolCalls[idx].name += tc.function.name;
            if (typeof tc.function.arguments === 'string') toolCalls[idx].arguments += tc.function.arguments;
          }
        }
      }
      if (choice.finish_reason) finish = mapFinishReason(choice.finish_reason);
    }
  };

  const emitToolCallsAndFinish = () => {
    const calls = toolCalls.filter((c) => c && c.name);
    for (const c of calls) {
      let args = {};
      try {
        if (c.arguments && c.arguments.trim()) args = JSON.parse(c.arguments);
      } catch (_) {
        args = { _raw: c.arguments };
      }
      send(makeGeminiChunk({ parts: [{ functionCall: { name: c.name, args } }], model: openaiModel, responseId, traceId }));
      log(`EXT_TOOLCALL ${c.name} argsBytes=${c.arguments.length}`);
    }
    send(makeGeminiChunk({
      parts: [{ text: '' }],
      finishReason: calls.length ? 'STOP' : finish,
      usage,
      model: openaiModel,
      responseId,
      traceId,
    }));
    log(`EXT_OUT provider=${mapping.provider} model=${openaiModel} textChars=${totalText.length} thoughtChars=${totalThought.length} toolCalls=${calls.length} finish=${finish}`);
    if (!clientClosed) res.end();
  };

  const contentType = upstream.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    try {
      const json = await upstream.json();
      if (json.error) {
        log(`EXT_ERR_JSON ${JSON.stringify(json.error).slice(0, 300)}`);
        send(makeGeminiChunk({ parts: [{ text: '' }], finishReason: 'OTHER', model: openaiModel, responseId, traceId }));
        res.end();
        return;
      }
      processOpenAIJson(json);
      emitToolCallsAndFinish();
    } catch (e) {
      log(`EXT_PARSE_ERR ${e.message}`);
      if (!clientClosed) sendError(res, 502, `upstream parse error: ${e.message}`);
      else res.end();
    }
    return;
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;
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
        if (data === '[DONE]') { sawDone = true; continue; }
        let obj;
        try { obj = JSON.parse(data); } catch (_) { continue; }
        if (obj.error) {
          log(`EXT_STREAM_ERR ${JSON.stringify(obj.error).slice(0, 300)}`);
          continue;
        }
        processOpenAIJson(obj);
      }
      if (clientClosed) break;
    }
    if (!clientClosed) emitToolCallsAndFinish();
    else {
      try { await reader.cancel(); } catch (_) {}
    }
  } catch (e) {
    log(`EXT_STREAM_ERR ${e.message}`);
    if (!clientClosed) {
      try { emitToolCallsAndFinish(); } catch (_) { try { res.end(); } catch (_) {} }
    }
  }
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
        log(`STREAM model=${inner.model} type=${inner.requestType || '-'} bytes=${bodyBuf.length} route=${mapping ? mapping.provider + '/' + mapping.model : 'google'}`);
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
