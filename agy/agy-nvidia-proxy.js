'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = parseInt(process.env.AGY_NVIDIA_PORT || 34568, 10);
const NVIDIA_BASE = process.env.AGY_NVIDIA_BASE || 'https://integrate.api.nvidia.com/v1';
const DEFAULT_MODEL = process.env.AGY_NVIDIA_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const MAX_OUT = parseInt(process.env.AGY_NVIDIA_MAX_TOKENS || 16384, 10);

function nvidiaKey() {
  if (process.env.NVIDIA_API_KEY) return process.env.NVIDIA_API_KEY;
  const candidates = [
    path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json'),
    path.join(os.homedir(), '.config', 'opencode', 'auth.json'),
  ];
  for (const p of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j.nvidia && typeof j.nvidia.key === 'string' && j.nvidia.key) return j.nvidia.key;
    } catch (_) {}
  }
  return null;
}

const TYPE_MAP = { OBJECT: 'object', STRING: 'string', INTEGER: 'integer', NUMBER: 'number', BOOLEAN: 'boolean', ARRAY: 'array', NULL: 'null' };

function normalizeSchema(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(normalizeSchema);
  const keep = new Set(['type', 'description', 'properties', 'items', 'required', 'enum', 'title']);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (!keep.has(k)) continue;
    if (k === 'type') {
      if (typeof v === 'string') out.type = TYPE_MAP[v.toUpperCase()] || v.toLowerCase();
      else if (Array.isArray(v)) out.type = v.map((x) => TYPE_MAP[String(x).toUpperCase()] || String(x).toLowerCase());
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

function convertTools(tools) {
  const out = [];
  if (!Array.isArray(tools)) return undefined;
  for (const t of tools) {
    if (!t || !Array.isArray(t.functionDeclarations)) continue;
    for (const fd of t.functionDeclarations) {
      if (!fd || !fd.name) continue;
      let params = fd.parameters || fd.parametersJsonSchema;
      if (!params && fd.parameters && fd.parameters.functionDeclarations) {
        params = fd.parameters;
      }
      out.push({
        type: 'function',
        function: {
          name: fd.name,
          description: fd.description || '',
          parameters: normalizeSchema(params || { type: 'object', properties: {} }),
        },
      });
    }
  }
  return out.length ? out : undefined;
}

function translateToOpenAI(body) {
  const messages = [];
  const sys = body.systemInstruction;
  let sysText = '';
  if (sys && Array.isArray(sys.parts)) {
    sysText = sys.parts.filter((p) => p && typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n');
  }
  if (sysText) messages.push({ role: 'system', content: sysText });

  const pendingCalls = new Map();
  let seq = 0;

  const takeId = (name) => {
    const arr = pendingCalls.get(name);
    if (arr && arr.length) return arr.shift();
    return `call_${String(name).replace(/[^a-zA-Z0-9_-]/g, '_')}_${seq++}`;
  };

  for (const c of (body.contents || [])) {
    if (!c) continue;
    const parts = Array.isArray(c.parts) ? c.parts : [];
    const role = c.role === 'model' ? 'assistant' : (c.role || 'user');

    if (role === 'assistant') {
      const hasFunctionResponse = parts.some((p) => p && p.functionResponse);
      if (hasFunctionResponse) {
        const toolMsgs = [];
        for (const p of parts) {
          if (p.functionResponse) {
            const fr = p.functionResponse;
            let payload;
            try { payload = JSON.stringify(fr.response !== undefined ? fr.response : {}); } catch (_) { payload = '{}'; }
            toolMsgs.push({ role: 'tool', tool_call_id: takeId(fr.name), content: payload });
          }
        }
        for (const tm of toolMsgs) messages.push(tm);
        continue;
      }
      const texts = [];
      const toolCalls = [];
      for (const p of parts) {
        if (p.functionCall) {
          const id = `call_${String(p.functionCall.name).replace(/[^a-zA-Z0-9_-]/g, '_')}_${seq++}`;
          (pendingCalls.get(p.functionCall.name) || pendingCalls.set(p.functionCall.name, []).get(p.functionCall.name)).push(id);
          toolCalls.push({ id, type: 'function', function: { name: p.functionCall.name, arguments: p.functionCall.args !== undefined ? JSON.stringify(p.functionCall.args) : '{}' } });
        } else if (typeof p.text === 'string' && !p.thought) {
          if (p.text) texts.push(p.text);
        }
      }
      if (!toolCalls.length && !texts.length) continue;
      const msg = { role: 'assistant', content: texts.length ? texts.join('') : null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }

    const toolMsgs = [];
    const userParts = [];
    for (const p of parts) {
      if (p.functionResponse) {
        const fr = p.functionResponse;
        let payload;
        try { payload = JSON.stringify(fr.response !== undefined ? fr.response : {}); } catch (_) { payload = '{}'; }
        toolMsgs.push({ role: 'tool', tool_call_id: takeId(fr.name), content: payload });
      } else if (p.inlineData && p.inlineData.mimeType && p.inlineData.data) {
        userParts.push({ type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` } });
      } else if (typeof p.text === 'string' && !p.thought) {
        if (p.text) userParts.push({ type: 'text', text: p.text });
      }
    }
    for (const tm of toolMsgs) messages.push(tm);
    if (userParts.length) {
      const textOnly = userParts.every((p) => p.type === 'text');
      messages.push({ role: 'user', content: textOnly ? userParts.map((p) => p.text).join('\n') : userParts });
    }
  }

  // tool messages must immediately follow an assistant tool_calls message; drop orphans
  const sanitized = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const hasPending = sanitized.some((x) => x.role === 'assistant' && Array.isArray(x.tool_calls) && x.tool_calls.some((tc) => tc.id === m.tool_call_id));
      if (!hasPending) continue;
      sanitized.push(m);
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      if (sanitized.length && sanitized[sanitized.length - 1].role === 'assistant') {
        sanitized[sanitized.length - 1].tool_calls = (sanitized[sanitized.length - 1].tool_calls || []).concat(m.tool_calls);
        if (m.content && !sanitized[sanitized.length - 1].content) sanitized[sanitized.length - 1].content = m.content;
        continue;
      }
    }
    sanitized.push(m);
  }
  const finalMsgs = sanitized;
  const lastRole = finalMsgs.length ? finalMsgs[finalMsgs.length - 1].role : null;
  if (lastRole && lastRole !== 'user') finalMsgs.push({ role: 'user', content: 'Continue.' });

  const gen = body.generationConfig || {};
  const payload = {
    model: (body.model && body.model.indexOf('/') >= 0 ? body.model : DEFAULT_MODEL),
    messages: finalMsgs,
    stream: true,
    stream_options: { include_usage: true },
  };
  payload.max_tokens = Math.min(gen.maxOutputTokens || MAX_OUT, MAX_OUT);
  if (typeof gen.temperature === 'number') payload.temperature = gen.temperature;
  if (typeof gen.topP === 'number') payload.top_p = gen.topP;
  const tools = convertTools(body.tools);
  if (tools) payload.tools = tools;
  if (body.toolConfig && body.toolConfig.functionCallingConfig && body.toolConfig.functionCallingConfig.mode) {
    const mode = body.toolConfig.functionCallingConfig.mode;
    if (mode === 'NONE') payload.tool_choice = 'none';
    else if (mode === 'ANY') payload.tool_choice = 'required';
  }
  return payload;
}

function mapFinish(reason) {
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  return 'STOP';
}

function geminiEvent(candidateObj, extra) {
  const response = { candidates: [candidateObj] };
  if (extra) Object.assign(response, extra);
  return `data: ${JSON.stringify(response)}\n\n`;
}

const server = http.createServer((req, res) => {
  const urlPath = req.url || '/';
  console.log(`[agy-nvidia] REQ ${req.method} ${urlPath}`);
  if (urlPath === '/_health') {
    const body = JSON.stringify({ ok: true, key: !!nvidiaKey() });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(body);
  }
  if (urlPath.includes(':countTokens') || urlPath.includes('models?') || urlPath.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ totalTokens: 0 }));
  }
  if (!urlPath.includes(':generateContent') && !urlPath.includes(':streamGenerateContent')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'not found: ' + urlPath } }));
  }

  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', async () => {
    const key = nvidiaKey();
    if (!key) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'missing NVIDIA_API_KEY' } }));
    }
    let body;
    try { body = JSON.parse(raw); } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `invalid json: ${e.message}` } }));
    }

    let payload;
    try { payload = translateToOpenAI(body); } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `translate: ${e.message}` } }));
    }
    if (process.env.AGY_NVIDIA_DEBUG === '1') {
      const hist = (body.contents || []).map((c) => {
        const parts = c.parts || [];
        const fc = parts.filter((p) => p && p.functionCall);
        const fr = parts.filter((p) => p && p.functionResponse);
        const txt = parts.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('').length;
        return `${c.role}:fc=${fc.map((p) => p.functionCall.name).join(',')} fr=${fr.map((p) => p.functionResponse.name + ':' + JSON.stringify(p.functionResponse.response).slice(0, 80)).join(',')} txt=${txt}`;
      });
      console.log(`[agy-nvidia] DEBUG_IN contents=[${hist.join(' | ')}]`);
      console.log(`[agy-nvidia] DEBUG_TOOLS_IN=${JSON.stringify((body.tools || []).slice(0, 2)).slice(0, 1500)}`);
      console.log(`[agy-nvidia] DEBUG_TOOLS_OUT=${JSON.stringify((payload.tools || []).slice(0, 2)).slice(0, 1500)}`);
      console.log(`[agy-nvidia] DEBUG_OUT roles=[${payload.messages.map((m) => m.role + (m.tool_calls ? '*' + m.tool_calls.length : '') + (m.tool_call_id ? '#' + m.tool_call_id + ':' + String(m.content).length : '')).join('|')}]`);
    }
    console.log(`[agy-nvidia] model=${payload.model} msgs=${payload.messages.length} tools=${payload.tools ? payload.tools.length : 0} roles=[${payload.messages.map((m) => m.role + (m.tool_calls ? '*' + m.tool_calls.length : '') + (m.tool_call_id ? '#' + m.tool_call_id : '') + (typeof m.content === 'string' ? ':' + m.content.length : '')).join('|')}]`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600000);
    let closed = false;
    res.on('close', () => { closed = true; controller.abort(); });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });

    let text = '';
    let thought = '';
    let calls = [];
    let usage = null;
    let finish = 'STOP';

    try {
      const up = await fetch(`${NVIDIA_BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream, application/json', 'Authorization': `Bearer ${key}` },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!up.ok) {
        const errText = await up.text();
        res.write(geminiEvent({ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'SAFETY' }));
        return res.end();
      }

      const ct = up.headers.get('content-type') || '';
      if (!ct.includes('text/event-stream')) {
        const json = await up.json();
        const content = json.choices && json.choices[0] ? (json.choices[0].message || {}).content || '' : '';
        res.write(geminiEvent({ content: { role: 'model', parts: [{ text: content }] }, finishReason: 'STOP' }));
        return res.end();
      }

      const reader = up.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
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
          if (!data || data === '[DONE]') continue;
          let obj;
          try { obj = JSON.parse(data); } catch (_) { continue; }
          if (obj.usage) usage = obj.usage;
          const choices = obj.choices || [];
          for (const choice of choices) {
            const delta = choice.delta || choice.message || {};
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) thought += delta.reasoning_content;
            if (typeof delta.content === 'string' && delta.content) text += delta.content;
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = typeof tc.index === 'number' ? tc.index : calls.length;
                if (!calls[idx]) calls[idx] = { id: tc.id || '', name: '', arguments: '' };
                if (tc.id) calls[idx].id = tc.id;
                if (tc.function) {
                  if (tc.function.name) calls[idx].name += tc.function.name;
                  if (typeof tc.function.arguments === 'string') calls[idx].arguments += tc.function.arguments;
                }
              }
            }
            if (choice.finish_reason) finish = mapFinish(choice.finish_reason);
          }
        }
        if (closed) break;
      }
      if (closed) { try { await reader.cancel(); } catch (_) {} return; }

      const callParts = calls.filter((c) => c && c.name).map((c) => {
        let args = {};
        try { if (c.arguments && c.arguments.trim()) args = JSON.parse(c.arguments); } catch (_) { args = { _raw: c.arguments }; }
        return { functionCall: { name: c.name, args } };
      });
      if (callParts.length) {
        for (let i = 0; i < callParts.length; i++) {
          const isLast = i === callParts.length - 1;
          const cand = { content: { role: 'model', parts: [callParts[i]] } };
          if (isLast) cand.finishReason = finish;
          res.write(geminiEvent(cand));
        }
      } else {
        if (thought) res.write(geminiEvent({ content: { role: 'model', parts: [{ thought: true, text: thought }] } }));
        if (text) res.write(geminiEvent({ content: { role: 'model', parts: [{ text }] } }));
        res.write(geminiEvent({ content: { role: 'model', parts: [{ text: '' }] }, finishReason: finish }));
      }
      console.log(`[agy-nvidia] done text=${text.length} thought=${thought.length} calls=${callParts.length} finish=${finish}`);
      res.end();
    } catch (e) {
      console.log(`[agy-nvidia] ERR ${e.message}`);
      res.write(geminiEvent({ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'SAFETY' }));
      res.end();
    } finally {
      clearTimeout(timer);
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[agy-nvidia] proxy escutando em http://127.0.0.1:${PORT}`);
  console.log(`[agy-nvidia] modelo default: ${DEFAULT_MODEL}`);
  console.log(`[agy-nvidia] chave NVIDIA: ${nvidiaKey() ? 'OK' : 'FALTANDO'}`);
});
