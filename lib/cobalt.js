// Client for self-hosted audio/media backend(s) (render-backend yt-dlp or cobalt).
// Supports AUDIO_BACKEND_URL (preferred for studio music) and COBALT_URL (comma-separated).

const parseBases = (raw = '') =>
  String(raw)
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

export const cobaltConfigured = () => Boolean(process.env.COBALT_URL);
export const audioBackendConfigured = () =>
  Boolean(process.env.AUDIO_BACKEND_URL || process.env.COBALT_URL);

async function postBackend(bases, url, opts = {}, { timeoutMs = 48000 } = {}) {
  if (!bases.length) return null;

  const headers = { accept: 'application/json', 'content-type': 'application/json' };
  if (process.env.COBALT_API_KEY) headers.authorization = `Api-Key ${process.env.COBALT_API_KEY}`;

  const body = {
    url,
    filenameStyle: 'basic',
    videoQuality: process.env.MAX_VIDEO_QUALITY || '720',
    ...opts,
  };

  let lastError = 'backend unreachable';
  for (const base of bases) {
    let res;
    try {
      res = await fetch(`${base}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      console.error(`backend ${base} failed:`, err.message);
      lastError = err.name === 'TimeoutError' ? 'timeout (server waking up)' : err.message;
      continue;
    }

    const data = await res.json().catch(() => null);
    if (!data) {
      lastError = `backend HTTP ${res.status}`;
      continue;
    }
    if (data.status === 'error' && bases.length > 1) {
      lastError = data.error?.code || 'backend error';
      continue;
    }
    return data;
  }

  return { status: 'error', error: { code: lastError } };
}

export function cobalt(url, opts = {}, cfg = {}) {
  return postBackend(parseBases(process.env.COBALT_URL), url, opts, cfg);
}

export async function enqueueStudioDelivery(payload, { timeoutMs = 50000 } = {}) {
  const audioBases = parseBases(process.env.AUDIO_BACKEND_URL);
  const bases = audioBases.length ? audioBases : parseBases(process.env.COBALT_URL);
  if (!bases.length) return { ok: false, error: 'AUDIO_BACKEND_URL not configured' };

  const headers = { accept: 'application/json', 'content-type': 'application/json' };
  if (process.env.COBALT_API_KEY) headers.authorization = `Api-Key ${process.env.COBALT_API_KEY}`;

  let lastError = 'backend unreachable';
  for (const base of bases) {
    try {
      const res = await fetch(`${base}/deliver`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) return data;
      lastError = data?.error || `HTTP ${res.status}`;
    } catch (err) {
      lastError = err.name === 'TimeoutError' ? 'timeout (server waking up)' : err.message;
    }
  }
  return { ok: false, error: lastError };
}
