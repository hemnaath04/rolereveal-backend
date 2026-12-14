// ---------------------------------------------------------------------------
// RoleReveal backend proxy (Vercel Node.js Function).
//
// Why this exists: a Chrome extension is public JS, so any key shipped in it is
// extractable. This proxy holds the real LLM keys SERVER-SIDE (env vars) and the
// extension calls this endpoint instead. It's OpenAI-compatible, so the
// extension's existing "custom" provider works unchanged — just point its base
// URL at `https://<this-deployment>/api`.
//
// Model routing: Claude Haiku 5.5 first, then OpenAI gpt-6-luna, then Groq,
// then OpenRouter (each leg below). Groq is a genuinely non-reasoning, fast provider (500+
// tok/s on Llama 3.1 8B, 250+ tok/s on Llama 3.3 70B; generous free tier).
// Falls back to OpenRouter's free model catalog on any Groq failure (missing
// key, error, rate limit, timeout, empty/truncated response), with reasoning
// explicitly disabled (`reasoning: { enabled: false }`) — every current
// OpenRouter free model advertises that toggle. The client's `model` field
// (the extension always sends "auto") is ignored; the model is always chosen
// server-side per leg below.
//
// Manifest is no longer in this path: it silently overrides/strips
// per-request reasoning flags (measured: reasoning stayed on even after
// sending reasoning:{enabled:false} through it) and several of its free
// fallback models are reasoning models that burn 100+ hidden tokens before
// writing the visible answer, which is what made scoring slow in the first
// place.
//
// Route: POST /api/chat/completions   (Vercel maps this file to that path)
//
// Runs on the Node.js runtime, not Edge: Edge Functions must begin sending a
// response within 25 seconds or Vercel kills the invocation, and a
// primary-then-fallback call can occasionally take longer than that. Node.js
// Functions only have the maxDuration budget below, no first-byte deadline.
import Anthropic from '@anthropic-ai/sdk';

export const config = { maxDuration: 30 };

// Vercel provides process.env at runtime; declare it so we don't need @types/node.
declare const process: { env: Record<string, string | undefined> };

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, x-app-token, x-client-id',
  'access-control-max-age': '86400',
};

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...CORS, ...extra },
  });

function clampNum(v: unknown, min: number, max: number, dflt: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

// ── Strict, persistent rate limiting via Upstash Redis ──────────────────────
// Counters survive across invocations. Enforced ONLY when Upstash env vars
// are set — set them before going public, or there is no shared counter to
// enforce against (serverless has no shared memory).
function redisConfigured(): boolean {
  return !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

async function incrWithTtl(key: string, ttlSeconds: number): Promise<number | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL!;
  const tok = process.env.UPSTASH_REDIS_REST_TOKEN!;
  try {
    const r = await fetch(`${url}/incr/${encodeURIComponent(key)}`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    const count = Number((await r.json()).result);
    if (count === 1) {
      await fetch(`${url}/expire/${encodeURIComponent(key)}/${ttlSeconds}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
    }
    return count;
  } catch {
    return null; // never hard-fail a request because the limiter glitched
  }
}

const dayStamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
const secsToUtcMidnight = () => {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return Math.max(1, Math.floor((next.getTime() - now.getTime()) / 1000));
};

interface LimitVerdict {
  ok: boolean;
  error?: string;
  message?: string;
  retryAfter?: number;
}

async function checkLimits(clientId: string, ip: string): Promise<LimitVerdict> {
  if (!redisConfigured()) return { ok: true }; // can't enforce without a store
  const day = dayStamp();
  const perUser = Number(process.env.DAILY_LIMIT_PER_USER || '100');
  const perIpDay = Number(process.env.DAILY_LIMIT_PER_IP || '300');
  const perMin = Number(process.env.RATE_LIMIT_PER_MIN || '20');
  const globalDay = Number(process.env.GLOBAL_DAILY_CAP || '0'); // 0 = disabled

  // 1) Burst per IP (per minute).
  const burst = await incrWithTtl(`aj:min:${ip}:${Math.floor(Date.now() / 60000)}`, 120);
  if (burst !== null && burst > perMin)
    return { ok: false, error: 'rate_limited', message: 'Too many requests, slow down.', retryAfter: 60 };

  // 2) Daily per IP (defeats client-id rotation).
  const ipDay = await incrWithTtl(`aj:ipday:${ip}:${day}`, 90000);
  if (ipDay !== null && ipDay > perIpDay)
    return { ok: false, error: 'daily_ip_limit', message: 'Daily limit reached for this network.', retryAfter: secsToUtcMidnight() };

  // 3) Daily per user (the 100/day cap).
  const userDay = await incrWithTtl(`aj:uday:${clientId || ip}:${day}`, 90000);
  if (userDay !== null && userDay > perUser)
    return {
      ok: false,
      error: 'daily_limit_reached',
      message: `Daily limit of ${perUser} scored jobs reached. Try again tomorrow, or add your own API key in RoleReveal → Options.`,
      retryAfter: secsToUtcMidnight(),
    };

  // 4) Optional global backstop across all users.
  if (globalDay > 0) {
    const all = await incrWithTtl(`aj:gday:${day}`, 90000);
    if (all !== null && all > globalDay)
      return { ok: false, error: 'service_busy', message: 'Daily capacity reached. Please try again tomorrow.', retryAfter: secsToUtcMidnight() };
  }

  return { ok: true };
}

interface LegResult {
  status: number;
  text: string;
}

async function callLeg(
  url: string,
  key: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  extraHeaders: Record<string, string> = {},
): Promise<LegResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...extraHeaders },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, text };
  } catch (e: any) {
    console.error(`[leg unreachable/timeout] ${String(e?.message || e)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// A leg is only "usable" if it succeeded AND actually finished writing an
// answer. A 200 with empty content, or one cut off by finish_reason "length"
// (a reasoning model spending its whole budget on hidden thinking), isn't
// something worth returning to the extension — fall through to the next leg
// instead of surfacing "empty response" / "No JSON object found" errors.
function isUsable(leg: LegResult | null): boolean {
  if (!leg || leg.status < 200 || leg.status >= 300) return false;
  try {
    const choice = JSON.parse(leg.text)?.choices?.[0];
    const content = choice?.message?.content;
    const truncated = choice?.finish_reason === 'length' || choice?.native_finish_reason === 'length';
    const hasContent = typeof content === 'string' ? content.trim() !== '' : !!content;
    return hasContent && !truncated;
  } catch {
    return false;
  }
}

// Claude leg. The extension speaks the OpenAI chat format, so this turns its
// messages into a Claude request and the reply back into an OpenAI-shaped
// completion. System messages go to the top-level system prompt. Haiku 5.5
// rejects a non-default temperature, so none is sent; thinking is off and
// effort low so a score comes back quickly.
function toClaudeMessages(messages: any[]): { system: string; turns: Anthropic.MessageParam[] } {
  const text = (c: unknown): string =>
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c.map((p: any) => (typeof p === 'string' ? p : p?.type === 'text' ? String(p.text ?? '') : '')).join('')
        : '';
  const system: string[] = [];
  const turns: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    const content = text(m?.content);
    if (m?.role === 'system' || m?.role === 'developer') system.push(content);
    else if (m?.role === 'user' || m?.role === 'assistant') turns.push({ role: m.role, content });
  }
  return { system: system.join('\n\n'), turns };
}

async function callClaude(
  key: string,
  messages: any[],
  maxTokens: number,
  wantJson: boolean,
  timeoutMs: number,
): Promise<LegResult | null> {
  const { system, turns } = toClaudeMessages(messages);
  if (turns.length === 0 || turns[0].role !== 'user') return null;
  const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
  const client = new Anthropic({ apiKey: key, timeout: timeoutMs, maxRetries: 0 });
  try {
    const msg = await client.messages.create({
      model,
      max_tokens: maxTokens,
      ...(system || wantJson
        ? { system: [system, wantJson ? 'Reply with a single JSON object and nothing else.' : ''].filter(Boolean).join('\n\n') }
        : {}),
      messages: turns,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
    });
    if (msg.stop_reason === 'refusal') {
      console.error(`[anthropic] refusal category=${msg.stop_details?.category ?? 'none'}`);
      return { status: 502, text: JSON.stringify({ error: 'refusal' }) };
    }
    const content = msg.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const completion = {
      id: msg.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: msg.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: msg.stop_reason === 'max_tokens' ? 'length' : 'stop',
        },
      ],
      usage: {
        prompt_tokens: msg.usage.input_tokens,
        completion_tokens: msg.usage.output_tokens,
        total_tokens: msg.usage.input_tokens + msg.usage.output_tokens,
      },
    };
    return { status: 200, text: JSON.stringify(completion) };
  } catch (e) {
    if (e instanceof Anthropic.APIError) {
      console.error(`[anthropic] status=${e.status ?? 'none'} ${String(e.message).slice(0, 300)}`);
      return { status: e.status ?? 502, text: JSON.stringify({ error: 'anthropic_error' }) };
    }
    console.error(`[anthropic unreachable] ${String((e as any)?.message || e)}`);
    return null;
  }
}

async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
  const OPENAI_KEY = process.env.OPENAI_API_KEY;
  const GROQ_KEY = process.env.GROQ_API_KEY;
  const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;
  if (!ANTHROPIC_KEY && !OPENAI_KEY && !GROQ_KEY && !OPENROUTER_KEY) return json({ error: 'server_not_configured' }, 500);

  // Optional revocable app token. If APP_TOKEN is set, the extension must send a
  // matching Authorization: Bearer <token> (or x-app-token). It's still public
  // (it's in the extension), but you can rotate it to cut off abuse.
  const appToken = process.env.APP_TOKEN;
  if (appToken) {
    const sent =
      req.headers.get('x-app-token') ||
      (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (sent !== appToken) return json({ error: 'unauthorized' }, 401);
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'bad_json' }, 400);
  }

  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return json({ error: 'messages_required' }, 400);
  }
  // Bound prompt size so nobody runs huge jobs on your key.
  if (JSON.stringify(messages).length > 140_000) {
    return json({ error: 'request_too_large' }, 413);
  }

  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'anon';
  const clientId = (req.headers.get('x-client-id') || '').slice(0, 64);
  const verdict = await checkLimits(clientId, ip);
  if (!verdict.ok) {
    return json(
      { error: verdict.error, message: verdict.message },
      429,
      { 'retry-after': String(verdict.retryAfter ?? 60) },
    );
  }

  // Shared fields; model, and any provider-specific extras, are added per leg.
  const sharedBody: Record<string, unknown> = {
    messages,
    temperature: clampNum(body.temperature, 0, 2, 0.2),
    max_tokens: clampNum(body.max_tokens, 1, 4096, 900),
    ...(body.response_format ? { response_format: body.response_format } : {}),
  };

  let leg: LegResult | null = null;
  let usedProvider = 'none';

  // 0) Claude Haiku 5.5 ($0.10 in / $0.50 out per 1M tokens for prompts up
  // to 100k, checked 2026-12-14 on platform.claude.com/docs/en/about-claude/pricing).
  if (ANTHROPIC_KEY) {
    leg = await callClaude(
      ANTHROPIC_KEY,
      messages,
      sharedBody.max_tokens as number,
      (body.response_format?.type ?? '') !== '' && body.response_format?.type !== 'text',
      Number(process.env.ANTHROPIC_TIMEOUT_MS || '20000'),
    );
    if (leg) console.error(`[anthropic] status=${leg.status} usable=${isUsable(leg)}`);
    if (isUsable(leg)) usedProvider = 'anthropic';
  }

  // 1) OpenAI, cheapest model (gpt-6-luna: $0.10 in / $0.50 out per 1M tokens,
  // checked 2026-11-15). GPT-6 models are reasoning models on Chat Completions:
  // they take max_completion_tokens instead of max_tokens, and accept
  // temperature only with reasoning_effort "none", which also keeps them fast.
  if (usedProvider === 'none' && OPENAI_KEY) {
    const { max_tokens, ...rest } = sharedBody;
    leg = await callLeg(
      'https://api.openai.com/v1/chat/completions',
      OPENAI_KEY,
      {
        ...rest,
        model: process.env.OPENAI_MODEL || 'gpt-6-luna',
        reasoning_effort: 'none',
        max_completion_tokens: max_tokens,
      },
      Number(process.env.OPENAI_TIMEOUT_MS || '20000'),
    );
    if (leg) console.error(`[openai] status=${leg.status} usable=${isUsable(leg)} body=${leg.text.slice(0, 300)}`);
    if (isUsable(leg)) usedProvider = 'openai';
  }

  // 2) Groq: fast, non-reasoning models. Short timeout — at 250-500+ tok/s a
  // real answer lands in low single-digit seconds, so anything slower than
  // this is worth failing over rather than waiting on.
  if (usedProvider === 'none' && GROQ_KEY) {
    // Groq's classic Llama chat models (llama-3.1-8b-instant,
    // llama-3.3-70b-versatile) were retired from this account's catalog —
    // verified live against GET /openai/v1/models on 2026-08-22. Of what's
    // left, qwen/qwen3.6-27b is the only model whose reasoning_effort accepts
    // "none" (true reasoning off); GPT-OSS only goes as low as "low" and
    // burned its whole max_tokens budget on hidden reasoning in testing
    // (json_validate_failed: "max completion tokens reached before
    // generating a valid document").
    const groqModel = process.env.GROQ_MODEL || 'qwen/qwen3.6-27b';
    const groqReasoningEffort = process.env.GROQ_REASONING_EFFORT || 'none';
    leg = await callLeg(
      'https://api.groq.com/openai/v1/chat/completions',
      GROQ_KEY,
      { ...sharedBody, model: groqModel, reasoning_effort: groqReasoningEffort },
      Number(process.env.GROQ_TIMEOUT_MS || '10000'),
    );
    if (leg) console.error(`[groq] status=${leg.status} usable=${isUsable(leg)} body=${leg.text.slice(0, 300)}`);
    if (isUsable(leg)) usedProvider = 'groq';
  }

  // 3) OpenRouter free catalog, reasoning explicitly disabled, as fallback.
  if (usedProvider === 'none' && OPENROUTER_KEY) {
    const orModel = process.env.OPENROUTER_MODEL || 'nvidia/nemotron-3.5-lightning:free';
    leg = await callLeg(
      'https://openrouter.ai/api/v1/chat/completions',
      OPENROUTER_KEY,
      { ...sharedBody, model: orModel, reasoning: { enabled: false } },
      Number(process.env.OPENROUTER_TIMEOUT_MS || '15000'),
      { 'http-referer': 'https://rolereveal.app', 'x-title': 'RoleReveal' },
    );
    if (leg) console.error(`[openrouter] status=${leg.status} usable=${isUsable(leg)} body=${leg.text.slice(0, 300)}`);
    if (isUsable(leg)) usedProvider = 'openrouter';
  }

  if (!leg) return json({ error: 'upstream_unreachable' }, 502);

  // Pass the OpenAI-shaped response straight through (extension reads
  // choices[0]) — including a final unusable result, so the extension's own
  // error messages (empty response / bad JSON) still surface if both legs
  // failed, rather than masking it with a generic 502.
  return new Response(leg.text, {
    status: leg.status,
    headers: { 'content-type': 'application/json', ...CORS, 'x-rr-provider': usedProvider },
  });
}

// Node.js Vercel Function using the documented `fetch` Web Standard export so
// this one handler covers every HTTP method (OPTIONS/POST/etc — see the
// method check at the top of handler()) without a classic (req, res) signature.
export default { fetch: handler };
