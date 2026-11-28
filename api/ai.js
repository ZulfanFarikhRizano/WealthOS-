// ============================================================
// /api/ai.js — Vercel Serverless (AI proxy multi-provider)
//
//   POST ?action=gemini      → Gemini (UTAMA) — auto-fallback antar model
//   POST ?action=groq        → Groq
//   POST ?action=cerebras    → Cerebras      (opsional)
//   POST ?action=mistral     → Mistral       (opsional)
//   POST ?action=openrouter  → OpenRouter
//   GET  ?action=status      → provider mana yang sudah punya API key
//   GET  ?action=models      → daftar model Gemini yang bisa dipakai key kamu
//
// Env Vercel:
//   GEMINI_API_KEY        (wajib, utama)
//   GROQ_API_KEY          (fallback)
//   CEREBRAS_API_KEY      (opsional, gratis di cloud.cerebras.ai)
//   MISTRAL_API_KEY       (opsional, gratis di console.mistral.ai)
//   OPENROUTER_API_KEY    (opsional)
//   ALLOWED_ORIGINS       (opsional, pisahkan koma, mis. https://z-wealth.vercel.app)
//   GEMINI_MODEL / GEMINI_FALLBACK_MODEL / GROQ_MODEL / CEREBRAS_MODEL /
//   MISTRAL_MODEL / OPENROUTER_MODEL   (opsional, override model default)
// ============================================================

export const config = { maxDuration: 30 };

const uniq = (arr) => [...new Set(arr.filter(Boolean))];

const PROVIDERS = {
  gemini: {
    label: 'Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    keyEnv: 'GEMINI_API_KEY',
    timeout: 8000,
    // Google menghentikan model lama untuk akun baru → coba model terbaru dulu.
    // Tiap model punya kuota sendiri, jadi 429/404 → lanjut ke model berikutnya.
    // Lihat model yang tersedia untuk key kamu: GET /api/ai?action=models
    models: (b) => uniq([
      b.model,
      process.env.GEMINI_MODEL,
      'gemini-3.5-flash',
      process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite',
      'gemini-2.5-flash',
    ]).slice(0, 4),
    // Batasi "thinking" supaya max_tokens tidak habis untuk berpikir
    prepare: (p) => {
      if (p.reasoning_effort !== undefined) return p;
      if (/2\.5-flash$/.test(p.model)) return { ...p, reasoning_effort: 'none' };
      if (/^gemini-3/.test(p.model)) return { ...p, reasoning_effort: 'low' };
      return p;
    },
  },
  groq: {
    label: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    keyEnv: 'GROQ_API_KEY',
    timeout: 15000,
    models: (b) => uniq([b.model, process.env.GROQ_MODEL, 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant']).slice(0, 3),
  },
  cerebras: {
    label: 'Cerebras',
    url: 'https://api.cerebras.ai/v1/chat/completions',
    keyEnv: 'CEREBRAS_API_KEY',
    timeout: 15000,
    models: (b) => uniq([b.model, process.env.CEREBRAS_MODEL, 'llama-3.3-70b']).slice(0, 2),
  },
  mistral: {
    label: 'Mistral',
    url: 'https://api.mistral.ai/v1/chat/completions',
    keyEnv: 'MISTRAL_API_KEY',
    timeout: 15000,
    models: (b) => uniq([b.model, process.env.MISTRAL_MODEL, 'mistral-small-latest']).slice(0, 2),
  },
  openrouter: {
    label: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    keyEnv: 'OPENROUTER_API_KEY',
    timeout: 12000,
    headers: {
      'HTTP-Referer': 'https://z-wealth.vercel.app',
      'X-Title': 'z-wealth',
    },
    // ID model gratis OpenRouter sering berubah → override lewat OPENROUTER_MODEL bila perlu
    models: (b) => uniq([
      b.model,
      process.env.OPENROUTER_MODEL,
      'meta-llama/llama-3.3-70b-instruct:free',
      'openai/gpt-oss-20b:free',
    ]).slice(0, 2),
  },
};

// Seragamkan format error dari berbagai provider → { error: { message } }
function normalizeError(data, status, label) {
  let d = Array.isArray(data) ? data[0] : data;
  let msg = d?.error?.message || (typeof d?.error === 'string' ? d.error : '') || d?.message || '';
  if (!msg) msg = `HTTP ${status}`;
  return { error: { message: `${label}: ${msg}`, status } };
}

async function callProvider(cfg, apiKey, body) {
  let last = { status: 502, data: { error: { message: `${cfg.label}: tidak ada respons` } } };

  for (const model of cfg.models(body)) {
    let payload = { ...body, model };
    delete payload.stream; // proxy ini non-streaming
    delete payload._retried;
    if (payload.reasoning_effort === undefined) delete payload.reasoning_effort;
    if (typeof payload.max_tokens === 'number') payload.max_tokens = Math.min(payload.max_tokens, 4000);
    if (cfg.prepare) payload = cfg.prepare(payload);

    let r, data;
    try {
      r = await fetch(cfg.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          ...(cfg.headers || {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(cfg.timeout || 15000),
      });
      data = await r.json().catch(() => ({}));
    } catch (e) {
      last = { status: 504, data: { error: { message: `${cfg.label} (${model}): ${e.message}`, status: 504 } } };
      continue; // timeout/jaringan → coba model berikutnya
    }

    if (r.ok) {
      const content = data?.choices?.[0]?.message?.content;
      if (content && String(content).trim()) {
        return { status: 200, data: { ...data, provider_model: model } };
      }
      last = { status: 502, data: { error: { message: `${cfg.label} (${model}): respons kosong`, status: 502 } } };
      continue;
    }

    last = { status: r.status, data: normalizeError(data, r.status, `${cfg.label} (${model})`) };
    // 400 karena reasoning_effort tidak didukung model → ulangi sekali tanpa itu
    if (r.status === 400 && payload.reasoning_effort !== undefined && !body._retried) {
      const retry = await callProvider({ ...cfg, models: () => [model], prepare: null }, apiKey, { ...body, model, _retried: true, reasoning_effort: undefined });
      if (retry.status === 200) return retry;
    }
    // 401/403 = masalah API key → model lain pun pasti gagal
    if (r.status === 401 || r.status === 403) break;
  }
  return last;
}

function setCors(req, res) {
  const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = req.headers.origin;
  if (allowed.length === 0) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

export default async function handler(req, res) {
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action } = req.query;

  // ── status: provider mana yang sudah dikonfigurasi (tanpa membocorkan key) ──
  if (req.method === 'GET' && action === 'status') {
    const configured = {};
    for (const [name, cfg] of Object.entries(PROVIDERS)) configured[name] = !!process.env[cfg.keyEnv];
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ configured });
  }

  // ── models: daftar model Gemini yang tersedia untuk key ini (untuk debugging) ──
  if (req.method === 'GET' && action === 'models') {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return res.status(500).json({ error: { message: 'GEMINI_API_KEY tidak dikonfigurasi di server' } });
    try {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
        headers: { 'x-goog-api-key': key },
        signal: AbortSignal.timeout(8000),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json(d);
      const names = (d.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''));
      return res.status(200).json({ gemini_models: names });
    } catch (e) {
      return res.status(500).json({ error: { message: e.message } });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'Method not allowed' } });

  const cfg = PROVIDERS[action];
  if (!cfg) {
    return res.status(400).json({
      error: { message: 'Unknown action' },
      available: Object.keys(PROVIDERS),
    });
  }

  const apiKey = process.env[cfg.keyEnv];
  if (!apiKey) {
    return res.status(500).json({ error: { message: `${cfg.keyEnv} tidak dikonfigurasi di server` } });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : { ...(req.body || {}) };
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return res.status(400).json({ error: { message: 'messages wajib diisi' } });
    }
    const out = await callProvider(cfg, apiKey, body);
    return res.status(out.status).json(out.data);
  } catch (e) {
    return res.status(500).json({ error: { message: `Gagal menghubungi ${cfg.label} API: ${e.message}` } });
  }
}