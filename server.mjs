// ClipCut server: serves the static app and proxies AI requests to the Claude API,
// so the API key stays on this machine and never reaches the browser.
// Binds to 127.0.0.1 (Spotify requires loopback-IP redirect URIs, and the AI endpoint must stay local).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { TOOLS, SYSTEM_PROMPT } from './ai/tools.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 5173;
const HOST = '127.0.0.1';
const ORIGIN = `http://${HOST}:${PORT}`;
const MODEL = process.env.CLIPCUT_MODEL || 'claude-opus-5-5';
const MAX_BODY = 40 * 1024 * 1024; // frames are sent as base64 images

// ---------- credentials ----------
// Optional .env file in the project folder: ANTHROPIC_API_KEY=sk-ant-...
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env */ }

let runtimeKey = null; // set from the UI; kept in memory only
let client = null;
function getClient() {
  if (!client) client = runtimeKey ? new Anthropic({ apiKey: runtimeKey }) : new Anthropic();
  return client;
}
const hasEnvCredentials = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE);

// ---------- static files ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
const PUBLIC = ['/index.html', '/css/', '/js/'];

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (!PUBLIC.some((p) => pathname === p || pathname.startsWith(p))) return send(res, 404, 'Not found');
  const file = path.normalize(path.join(ROOT, pathname));
  if (!file.startsWith(ROOT)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function send(res, status, body) {
  const json = typeof body !== 'string';
  res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain' });
  res.end(json ? JSON.stringify(body) : body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// Only this page may call the API endpoints: blocks cross-site requests and DNS rebinding.
function isTrusted(req) {
  const host = req.headers.host;
  const origin = req.headers.origin;
  return (host === `${HOST}:${PORT}` || host === `localhost:${PORT}`) &&
    (!origin || origin === ORIGIN || origin === `http://localhost:${PORT}`) &&
    (req.headers['content-type'] || '').startsWith('application/json');
}

// ---------- AI ----------
async function handleChat(req, res) {
  const { messages } = await readJson(req);
  if (!Array.isArray(messages) || !messages.length) return send(res, 400, { error: 'messages required' });
  try {
    const response = await getClient().beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default', // if a request is declined by a safety classifier, retry on a fallback model
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' }, // system prompt + tools + earlier turns are reused across the loop
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    });
    send(res, 200, {
      content: response.content,
      stop_reason: response.stop_reason,
      stop_details: response.stop_details ?? null,
      model: response.model,
      usage: response.usage,
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return send(res, 401, { error: 'The Anthropic API key is missing or invalid.', needsKey: true });
    }
    if (e instanceof Anthropic.RateLimitError) return send(res, 429, { error: 'Rate limited by the Claude API — wait a moment and try again.' });
    if (e instanceof Anthropic.BadRequestError) return send(res, 400, { error: e.message });
    if (e instanceof Anthropic.APIError && e.status) return send(res, 502, { error: `Claude API error ${e.status}: ${e.message}` });
    if (/authentication method|api ?key|credential/i.test(e?.message || '')) {
      return send(res, 401, { error: 'No Anthropic API key configured.', needsKey: true });
    }
    console.error(e);
    send(res, 502, { error: `Could not reach the Claude API: ${e.message}` });
  }
}

async function handleKey(req, res) {
  const { key } = await readJson(req);
  if (typeof key !== 'string' || !key.trim().startsWith('sk-ant-')) return send(res, 400, { error: 'That does not look like an Anthropic API key (sk-ant-…).' });
  runtimeKey = key.trim();
  client = null;
  send(res, 200, { ok: true });
}

http.createServer(async (req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(res, 400, 'Bad request'); }
  try {
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/ai/status' && req.method === 'GET') {
        return send(res, 200, { configured: !!runtimeKey || hasEnvCredentials(), model: MODEL });
      }
      if (req.method !== 'POST' || !isTrusted(req)) return send(res, 403, { error: 'Forbidden' });
      if (pathname === '/api/ai/chat') return await handleChat(req, res);
      if (pathname === '/api/ai/key') return await handleKey(req, res);
      return send(res, 404, { error: 'Unknown endpoint' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    serveStatic(req, res, pathname);
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: e.message });
  }
}).listen(PORT, HOST, () => {
  console.log(`\n  ClipCut is running at  ${ORIGIN}`);
  console.log(`  AI Director: model ${MODEL}, credentials ${hasEnvCredentials() ? 'found in environment' : 'not set (add ANTHROPIC_API_KEY to .env or paste a key in the AI tab)'}\n`);
});
