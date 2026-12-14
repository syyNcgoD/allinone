// Minimal client for a self-hosted cobalt instance (https://github.com/imputnet/cobalt).
// POST / is the main processing endpoint — see cobalt docs/api.md.
export const cobaltConfigured = () => Boolean(process.env.COBALT_URL);

export async function cobalt(url, opts = {}) {
  if (!cobaltConfigured()) return null;
  const base = process.env.COBALT_URL.replace(/\/+$/, '');

  const headers = { accept: 'application/json', 'content-type': 'application/json' };
  if (process.env.COBALT_API_KEY) headers.authorization = `Api-Key ${process.env.COBALT_API_KEY}`;

  const body = {
    url,
    filenameStyle: 'basic',
    videoQuality: process.env.MAX_VIDEO_QUALITY || '720',
    ...opts,
  };

  let res;
  try {
    res = await fetch(`${base}/`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    console.error('cobalt request failed:', err.message);
    return { status: 'error', error: { code: 'cobalt unreachable' } };
  }

  const data = await res.json().catch(() => null);
  if (!data) return { status: 'error', error: { code: `cobalt HTTP ${res.status}` } };
  return data;
}
