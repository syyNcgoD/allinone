import { tg } from '../lib/telegram.js';
import { handleUpdate } from '../lib/handlers.js';

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export default async function handler(req, res) {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const origin = host ? `${proto}://${host}` : 'https://unknown-host';

  // GET = one-time webhook setup: /api/bot?secret=<WEBHOOK_SECRET>
  // (also acts as a health check without the secret)
  if (req.method === 'GET') {
    const secret = new URLSearchParams(req.url.split('?')[1] || '').get('secret');
    if (secret !== process.env.WEBHOOK_SECRET) {
      return res.status(200).json({ ok: true, bot: 'running' });
    }
    if (!process.env.BOT_TOKEN || !process.env.WEBHOOK_SECRET) {
      return res.status(500).json({ ok: false, error: 'BOT_TOKEN / WEBHOOK_SECRET تنظیم نشده‌اند' });
    }
    const me = await tg('getMe');
    if (!me.ok) {
      return res.status(500).json({ ok: false, error: 'BOT_TOKEN نامعتبر است', detail: me.description });
    }
    const hook = await tg('setWebhook', {
      url: `${origin}/api/bot`,
      secret_token: process.env.WEBHOOK_SECRET,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: true,
    });
    await tg('setMyCommands', {
      commands: [
        { command: 'start', description: '🏠 منوی اصلی' },
        { command: 'music', description: '🎵 جستجوی آهنگ رسمی' },
        { command: 'album', description: '💿 جستجوی آلبوم رسمی' },
        { command: 'new', description: '🔥 آهنگ‌های جدید و ترند' },
        { command: 'sc', description: '🟠 جستجوی جداگانه ساندکلاد' },
        { command: 'help', description: 'ℹ️ راهنما' },
      ],
    });
    return res.status(200).json({
      ok: hook.ok,
      bot: `@${me.result?.username}`,
      webhook: `${origin}/api/bot`,
      detail: hook.description || null,
    });
  }

  // POST = Telegram webhook. Reject anything that does not carry the secret
  // header Telegram adds to every delivery.
  if (req.headers['x-telegram-bot-api-secret-token'] !== process.env.WEBHOOK_SECRET) {
    return res.status(401).end();
  }

  let update;
  try {
    update = JSON.parse(await readBody(req));
  } catch {
    return res.status(400).end();
  }

  try {
    await handleUpdate(update);
  } catch (err) {
    console.error('update failed:', err);
  }

  // Always 200 so Telegram does not retry an already-handled update.
  res.status(200).end();
}

export const config = { api: { bodyParser: false } };
