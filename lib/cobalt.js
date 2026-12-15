// Minimal client for self-hosted cobalt instance(s) (https://github.com/imputnet/cobalt).
// POST / is the main processing endpoint — see cobalt docs/api.md.
// COBALT_URL may hold several instances separated by commas; they are tried
// in order until one answers.
export const cobaltConfigured = () => Boolean(process.env.COBALT_URL);

const cobaltBases = () =>
  (process.env.COBALT_URL || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

export async function cobalt(url, opts = {}, { timeoutMs = 45000 } = {}) {
  const bases = cobaltBases();
  if (!bases.length) return null;

  const headers = { accept: 'application/json', 'content-type': 'application/json' };
  if (process.env.COBALT_API_KEY) headers.authorization = `Api-Key ${process.env.COBALT_API_KEY}`;

  const body = {
    url,
    filenameStyle: 'basic',
    videoQuality: process.env.MAX_VIDEO_QUALITY || '720',
    ...opts,
  };

  let lastError = 'cobalt unreachable';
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
      console.error(`cobalt ${base} failed:`, err.message);
      lastError = err.name === 'TimeoutError' ? 'cobalt timeout (server waking up)' : err.message;
      continue; // sleeping/instance down — try the next one
    }

    const data = await res.json().catch(() => null);
    if (!data) {
      lastError = `cobalt HTTP ${res.status}`;
      continue;
    }
    // If another instance is available and this one returned a transient error,
    // keep going; otherwise return the structured response immediately.
    if (data.status === 'error' && bases.length > 1) {
      lastError = data.error?.code || 'cobalt error';
      continue;
    }
    return data;
  }

  return { status: 'error', error: { code: lastError } };
}
