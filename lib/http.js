export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Download a URL into memory with a hard size cap. Reads the stream chunk by
// chunk and aborts as soon as the cap is exceeded, so oversized responses
// never fill the function's memory.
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

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw new Error(`file too big (limit ${Math.round(maxBytes / 1024 / 1024)} MB)`);
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}
