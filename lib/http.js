export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Download a URL into memory with a hard size cap. Checks Content-Length and
// Cobalt's Estimated-Content-Length upfront, then streams chunk by chunk and
// aborts immediately if the cap is exceeded.
export async function downloadBuffer(
  url,
  { maxBytes = 48 * 1024 * 1024, headers = {}, timeoutMs = 50000 } = {}
) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);

  const limitMb = Math.round(maxBytes / 1024 / 1024);
  const declared = Number(
    res.headers.get('content-length') || res.headers.get('estimated-content-length') || 0
  );
  if (declared > maxBytes) {
    res.body?.cancel().catch(() => {});
    const sizeMb = Math.round(declared / 1024 / 1024);
    throw new Error(`FILE_TOO_BIG:${sizeMb}:${limitMb}`);
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        const sizeMb = Math.round(total / 1024 / 1024);
        throw new Error(`FILE_TOO_BIG:${sizeMb}:${limitMb}`);
      }
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}
