#!/usr/bin/env node
// OpenAI-compatible reverse proxy for the free models exposed by `opencode serve` (v2 API).
// No client API key. Loopback only — the proxy never listens beyond 127.0.0.1.
// Upstream (`opencode serve` v2) requires HTTP Basic auth: username `opencode`,
// password from the OPENCODE_SERVER_PASSWORD env var (the launcher loads it from .env).

import http from 'node:http';

const UPSTREAM = process.env.OPENCODE_UPSTREAM || 'http://127.0.0.1:4577';
const PORT = parseInt(process.env.PORT || '5577', 10);
const HOST = '127.0.0.1';
const PROVIDER_ID = 'opencode';
const SYSTEM_DEFAULT = 'You are a helpful assistant.';
const POLL_INTERVAL_MS = 1500;
const REPLY_TIMEOUT_MS = 180000;

// Free models served by opencode serve v2 (verified live 2026-12-14 via `opencode run`;
// re-verified through this bridge after the v2 migration).
// NOTE: nemotron-3.5-lightning-free crashed sessions on the old v1 upstream
// (connection drop / HTTP 000) but is verified working on v2 (2026-12-14).
const FREE_MODELS = [
  { id: 'big-pickle',               context: 200000,  output: 32000 },
  { id: 'deepseek-v4.1-flash-free', context: 200000,  output: 32000 },
  { id: 'flint-v1.1-free',          context: 200000,  output: 32000 },
  { id: 'hy4-flash-free',           context: 190000,  output: 64000 },
  { id: 'mimo-v2.6-flash-free',     context: 200000,  output: 32000 },
  { id: 'muse-ember-1.1-free',      context: 1048576, output: 131072 },
  { id: 'subq-savant-1.4-free',     context: 200000,  output: 32000 },
  { id: 'iceman-free',              context: 200000,  output: 32000 },
  { id: 'nemotron-3.5-lightning-free', context: 200000, output: 32000 },
];
const FREE_MODEL_IDS = new Set(FREE_MODELS.map(m => m.id));

// ---- opencode serve v2 upstream helpers ----
// Verified v2 contract (opencode 2.4.3 `serve`, probed 2026-12-14):
//   POST /api/session {model:{id,providerID}} -> {data:{id,...}}
//     The model is pinned at session level; prompt-body model/agent keys are ignored.
//   POST /api/session/:id/prompt {text}       -> {data:{type:"user",...}} (async enqueue)
//   GET  /api/session/:id/message             -> {data:[...]} newest first.
//     An assistant reply is complete when it carries time.completed; its text is in
//     content[] entries with type "text"; tokens: {input,output,reasoning,cache:{read,write}}.
// All /api/* routes require Basic auth (user `opencode`, OPENCODE_SERVER_PASSWORD).
function upstreamHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  const password = process.env.OPENCODE_SERVER_PASSWORD || '';
  if (password) {
    headers.Authorization = 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
  }
  return headers;
}

async function createSession(modelId) {
  const res = await fetch(`${UPSTREAM}/api/session`, {
    method: 'POST',
    headers: upstreamHeaders(),
    body: JSON.stringify({ model: { id: modelId, providerID: PROVIDER_ID } }),
  });
  if (!res.ok) {
    throw new Error(`session create failed: ${res.status} ${await res.text()}`);
  }
  const body = await res.json();
  const id = body.data?.id || body.id;
  if (!id) {
    throw new Error(`session create: no id in response ${JSON.stringify(body).slice(0, 200)}`);
  }
  return id;
}

async function postPrompt(sessionId, text) {
  const res = await fetch(`${UPSTREAM}/api/session/${sessionId}/prompt`, {
    method: 'POST',
    headers: upstreamHeaders(),
    body: JSON.stringify({ text }),
  });
  if (!res.ok) {
    throw new Error(`prompt failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function pollReply(sessionId) {
  const deadline = Date.now() + REPLY_TIMEOUT_MS;
  for (;;) {
    const res = await fetch(`${UPSTREAM}/api/session/${sessionId}/message`, {
      headers: upstreamHeaders(),
    });
    if (!res.ok) {
      throw new Error(`list messages failed: ${res.status} ${await res.text()}`);
    }
    const body = await res.json();
    const messages = Array.isArray(body.data) ? body.data : (body.data?.items || []);
    const done = messages.find(m => m.type === 'assistant' && m.time?.completed);
    if (done) {
      const text = (done.content || [])
        .filter(p => p.type === 'text')
        .map(p => p.text || '')
        .join('');
      return { text, finish: done.finish || 'stop', tokens: done.tokens || {} };
    }
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for assistant reply after ${REPLY_TIMEOUT_MS}ms`);
    }
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

// Run one full completion against the upstream: fresh session pinned to the
// requested model, prompt enqueue, then poll until the assistant reply lands.
async function runCompletion(modelId, text) {
  const sessionId = await createSession(modelId);
  await postPrompt(sessionId, text);
  return pollReply(sessionId);
}

function usageFromTokens(tokens) {
  const promptTokens = (tokens.input || 0) + (tokens.cache?.read || 0) + (tokens.cache?.write || 0);
  const completionTokens = (tokens.output || 0) + (tokens.reasoning || 0);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

// ---- OpenAI request shaping ----
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(p => p.type === 'text').map(p => p.text || '').join('\n');
  }
  return '';
}

// v2 has no separate system field on the prompt API, so the system prompt is
// merged into the text as a prefix (same pattern the v1 bridge used).
function buildPromptText(messages) {
  const system = messages.find(m => m.role === 'system');
  const userTurns = messages.filter(m => m.role === 'user');
  const lastUser = userTurns.at(-1);
  if (!lastUser) throw new Error('no user message');
  const userText = contentToText(lastUser.content);
  const systemText = system ? contentToText(system.content) : SYSTEM_DEFAULT;
  return `[system]\n${systemText}\n\n[user]\n${userText}`;
}

function jsonResponse(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
  res.end(buf);
}

function sseWrite(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function notFoundOpenAIError(res, msg) {
  jsonResponse(res, 404, { error: { message: msg, type: 'invalid_request_error', code: 'model_not_found' } });
}

function pickModel(reqModel) {
  if (!reqModel) return FREE_MODELS[0];
  if (FREE_MODEL_IDS.has(reqModel)) return { id: reqModel, free: true };
  return null;
}

function handleListModels(req, res) {
  const data = FREE_MODELS.map(m => ({
    id: m.id, object: 'model', created: 1700000000, owned_by: 'opencode-free',
    context_window: m.context, max_output_tokens: m.output, free: true,
  }));
  jsonResponse(res, 200, { object: 'list', data });
}

async function handleChatCompletions(req, res) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = JSON.parse(raw); } catch { return jsonResponse(res, 400, { error: { message: 'invalid json' } }); }
  const model = pickModel(body.model);
  if (!model) return notFoundOpenAIError(res, `unknown model '${body.model}'. available: ${[...FREE_MODEL_IDS].join(', ')}`);
  return handleFreeCompletion(req, res, body);
}

// OpenAI-shaped chat completions handler. Talks to the local `opencode serve`
// v2 upstream exclusively (create session -> prompt -> poll), then either
// collapses or re-chunks the reply as SSE.
async function handleFreeCompletion(req, res, body) {
  let promptText;
  try {
    promptText = buildPromptText(body.messages || []);
  } catch (e) {
    return jsonResponse(res, 400, { error: { message: String(e.message || e) } });
  }

  const stream = !!body.stream;
  if (!stream) {
    try {
      const reply = await runCompletion(body.model, promptText);
      jsonResponse(res, 200, {
        id: `chatcmpl-${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: reply.text }, finish_reason: reply.finish || 'stop' }],
        usage: usageFromTokens(reply.tokens),
      });
    } catch (e) { jsonResponse(res, 502, { error: { message: String(e.message || e) } }); }
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  const completionId = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  sseWrite(res, { id: completionId, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
  try {
    const reply = await runCompletion(body.model, promptText);
    const tokens = reply.text.match(/.{1,30}/gs) || [reply.text];
    for (const t of tokens) sseWrite(res, { id: completionId, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta: { content: t }, finish_reason: null }] });
    sseWrite(res, { id: completionId, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: reply.finish || 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (e) {
    sseWrite(res, { error: { message: String(e.message || e) } });
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  const remote = req.socket.remoteAddress;
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
    return jsonResponse(res, 403, { error: { message: 'loopback only' } });
  }
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': 'http://127.0.0.1',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  if (url.pathname === '/v1/models' && req.method === 'GET') return handleListModels(req, res);
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') return handleChatCompletions(req, res);
  if (url.pathname === '/healthz' && req.method === 'GET') return jsonResponse(res, 200, { ok: true, upstream: UPSTREAM, free: FREE_MODELS.length, upstreamAuth: !!process.env.OPENCODE_SERVER_PASSWORD });

  return jsonResponse(res, 404, { error: { message: 'not found' } });
});

server.listen(PORT, HOST, () => {
  console.log(`[opencode-free-bridge] listening on http://${HOST}:${PORT}  (v2 upstream ${UPSTREAM})`);
  console.log(`[opencode-free-bridge] free models: ${FREE_MODELS.map(m => m.id).join(', ')}`);
});
