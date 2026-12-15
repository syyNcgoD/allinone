// Node port of ig-reel-down.php (snapsave.app upstream). Lets the bot resolve
// Instagram reels entirely inside the Vercel function — no PHP host needed.

const SNAPSAVE_ACTION = 'https://snapsave.app/action.php?lang=en';
const SNAPSAVE_PAGE = 'https://snapsave.app/instagram-reels-download';
const SNAPSAVE_TASK = 'https://snapsave.app/task.php?token=';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/';

const SNAPSAVE_ERRORS = [
  'error_api_get_instagram',
  'error_invalid_url',
  'error_api',
  'max_size',
  'error_stop',
];

const IG_HOSTS = new Set([
  'instagram.com', 'www.instagram.com', 'm.instagram.com', 'web.instagram.com',
  'ddinstagram.com', 'www.ddinstagram.com', 'dd.ddinstagram.com',
  'kkinstagram.com', 'www.kkinstagram.com',
]);
const IG_KINDS = ['reels', 'reel', 'p', 'tv', 'share'];

const safeDecode = (segment) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

const igBuild = (kind, code) => {
  if (kind === 'tv') return `https://www.instagram.com/tv/${code}/`;
  if (kind === 'p') return `https://www.instagram.com/p/${code}/`;
  return `https://www.instagram.com/reel/${code}/`;
};

// Port of ig_canonical(): accept full links, share links, or a bare shortcode.
export function igCanonical(raw) {
  let text = String(raw || '').trim();
  if (!text) throw new Error('empty url');
  if (/^[A-Za-z0-9_-]{6,}$/.test(text)) return `https://www.instagram.com/reel/${text}/`;
  if (!text.includes('://')) text = `https://${text}`;

  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('invalid url');
  }
  const host = url.hostname.toLowerCase();
  if (!IG_HOSTS.has(host)) throw new Error('not an instagram host');

  const seg = url.pathname.split('/').filter(Boolean).map(safeDecode);
  if (seg.length >= 3 && seg[0] === 'share' && IG_KINDS.includes(seg[1])) {
    return `https://www.instagram.com/reel/${seg[2]}/`;
  }
  if (seg.length >= 3 && IG_KINDS.includes(seg[1])) {
    const kind = ['reel', 'reels', 'share'].includes(seg[1]) ? 'reel' : seg[1];
    return igBuild(kind, seg[2]);
  }
  if (seg.length >= 2 && IG_KINDS.includes(seg[0])) {
    const kind = ['reel', 'reels', 'share'].includes(seg[0]) ? 'reel' : seg[0];
    return igBuild(kind, seg[1]);
  }
  throw new Error('not an instagram media link');
}

const igCode = (canonical) => {
  const seg = new URL(canonical).pathname.split('/').filter(Boolean);
  return seg[seg.length - 1] || 'reel';
};

// Port of base_token(): convert between bases over the shared alphabet.
function baseToken(token, from, to) {
  const source = ALPHABET.slice(0, from);
  const target = ALPHABET.slice(0, to);
  let value = 0;
  const length = token.length;
  for (let i = length - 1; i >= 0; i--) {
    const pos = source.indexOf(token[i]);
    if (pos !== -1) value += pos * Math.pow(from, length - 1 - i);
  }
  if (value === 0) return '0';
  let out = '';
  while (value > 0) {
    out = target[value % to] + out;
    value = Math.floor(value / to);
  }
  return out;
}

// Port of unpack_payload(): decode the JS-packed response body.
function unpackPayload(raw) {
  const marker = '}("';
  const start = raw.lastIndexOf(marker);
  if (start === -1) return raw;

  const payloadStart = start + 3;
  const end = raw.indexOf('",', payloadStart);
  if (end === -1) throw new Error('malformed upstream response');

  const payload = raw.slice(payloadStart, end);
  const args = raw
    .slice(end + 2)
    .replace(/;+$/, '')
    .replace(/\)+$/, '')
    .split(',')
    .map((arg) => arg.trim().replace(/^"+/, '').replace(/"+$/, ''));

  if (args.length < 4) throw new Error('unreadable decoder arguments');

  const key = args[1];
  const offset = parseInt(args[2], 10);
  const radix = parseInt(args[3], 10);
  if (!(radix > 0 && radix < key.length)) throw new Error('decoder key mismatch');

  const delimiter = key[radix];
  const codes = [];
  let i = 0;
  while (i < payload.length) {
    let token = '';
    while (i < payload.length && payload[i] !== delimiter) {
      token += payload[i];
      i++;
    }
    i++;
    if (!token) continue;

    for (let position = 0; position < key.length; position++) {
      token = token.split(key[position]).join(String(position));
    }
    const code = parseInt(baseToken(token, radix, 10), 10) - offset;
    if (code >= 0 && code <= 255) codes.push(code);
  }

  const bytes = Buffer.from(codes);
  let decoded = bytes.toString('utf8');
  // Mirror the PHP fallback: invalid UTF-8 → treat bytes as ISO-8859-1.
  if (Buffer.from(decoded, 'utf8').equals(bytes)) return decoded;
  return bytes.toString('latin1');
}

function jwtPayload(token) {
  const parts = token.split('.');
  if (parts.length < 2) return {};
  let segment = parts[1].replaceAll('-', '+').replaceAll('_', '/');
  segment += '='.repeat((4 - (segment.length % 4)) % 4);
  try {
    return JSON.parse(Buffer.from(segment, 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

function detectMediaType(url = '', filename = '') {
  const probe = `${filename} ${url}`.toLowerCase();
  if (/\.(jpe?g|png|webp)(\?|$|\b)/i.test(filename) || (/\/t51\./i.test(probe) && !/\.mp4/i.test(probe))) {
    return 'photo';
  }
  return 'video';
}

// Extract all real (non-thumb) downloadable media items (single video/photo or carousel).
function extractMediaLinks(html) {
  const text = html.replaceAll('\\/', '/').replaceAll('&amp;', '&').replaceAll('\\"', '"');
  const candidates = [...new Set(text.match(/https:\/\/d\.rapidcdn\.app\/[^"'\\ <>)\]]+/g) || [])];
  const seenUrls = new Set();
  const items = [];
  for (const url of candidates) {
    if (url.includes('/thumb?')) continue;
    const found = url.match(/[?&]token=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/);
    if (!found) continue;
    const payload = jwtPayload(found[1]);
    if (typeof payload.url !== 'string' || payload.url === '' || seenUrls.has(payload.url)) continue;
    seenUrls.add(payload.url);
    const filename = typeof payload.filename === 'string' ? payload.filename : '';
    items.push({ url: payload.url, filename, type: detectMediaType(payload.url, filename) });
  }
  return items;
}

function taskToken(html) {
  const found = html.match(/(?:get_progressApi|getTaskId)\s*\(\s*["']([^"']+)["']/);
  return found ? found[1] : '';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Port of poll_task(), shortened to fit inside the 60s function limit.
async function pollTask(token, cookie) {
  const deadline = Date.now() + 35000;
  while (Date.now() < deadline) {
    const res = await fetch(SNAPSAVE_TASK + encodeURIComponent(token), {
      headers: { 'user-agent': UA, accept: '*/*', ...(cookie ? { cookie } : {}) },
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data) {
        if (data.status === -1) throw new Error('upstream task failed');
        if (data.progress === 100 && data.download_url) {
          const url = String(data.download_url);
          const found = url.match(/[?&]token=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/);
          if (found) {
            const payload = jwtPayload(found[1]);
            if (payload.url) {
              return { url: payload.url, filename: payload.filename || '' };
            }
          }
          return { url, filename: '' };
        }
      }
    }
    await sleep(3000);
  }
  throw new Error('upstream rendering timed out');
}

function collectCookies(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const jar = new Map(); // later Set-Cookie wins, like the PHP jar
  for (const line of raw) {
    const pair = line.split(';')[0];
    const cut = pair.indexOf('=');
    if (cut !== -1) jar.set(pair.slice(0, cut).trim(), pair.slice(cut + 1).trim());
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function expandShareLink(raw) {
  if (!/\/share\//i.test(raw)) return raw;
  try {
    const res = await fetch(raw, {
      redirect: 'follow',
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(10000),
    });
    return res.url || raw;
  } catch {
    return raw;
  }
}

// Resolve an Instagram link via snapsave. Returns { kind: 'video'|'photo', url, filename } or { kind: 'carousel', items }.
export async function snapsaveResolve(link) {
  const expanded = await expandShareLink(link);
  const canonical = igCanonical(expanded);

  const pageRes = await fetch(SNAPSAVE_PAGE, {
    headers: { 'user-agent': UA, accept: '*/*', 'accept-language': 'en-US,en;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  let cookie = collectCookies(pageRes);

  const res = await fetch(SNAPSAVE_ACTION, {
    method: 'POST',
    headers: {
      'user-agent': UA,
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      origin: 'https://snapsave.app',
      referer: SNAPSAVE_PAGE,
      'x-requested-with': 'XMLHttpRequest',
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams({ url: canonical }),
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });

  if (res.status === 403 || (res.url || '').includes('/blocked')) {
    throw new Error('upstream blocked the request');
  }
  if (!res.ok) throw new Error(`upstream returned ${res.status}`);

  cookie = collectCookies(res);
  const html = unpackPayload(await res.text());

  for (const needle of SNAPSAVE_ERRORS) {
    if (html.includes(needle)) throw new Error(needle);
  }

  let items = extractMediaLinks(html);
  if (!items.length) {
    const token = taskToken(html);
    if (token) {
      const polled = await pollTask(token, cookie);
      if (polled?.url) {
        items = [{ ...polled, type: detectMediaType(polled.url, polled.filename) }];
      }
    }
  }

  if (!items.length) throw new Error('no downloadable media found');
  if (items.length > 1) {
    return { kind: 'carousel', items: items.slice(0, 10) };
  }
  const first = items[0];
  const ext = first.type === 'photo' ? 'jpg' : 'mp4';
  return {
    kind: first.type,
    url: first.url,
    filename: first.filename || `instagram_${igCode(canonical)}.${ext}`,
  };
}
