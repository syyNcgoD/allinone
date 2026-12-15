const apiBase = () => `https://api.telegram.org/bot${process.env.BOT_TOKEN}`;

// All calls go through here so failures are logged in one place and never
// crash the webhook handler.
export async function tg(method, params = {}) {
  const res = await fetch(`${apiBase()}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(55000),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) console.error(`telegram ${method}: ${data.description}`);
  return data;
}

export async function tgMultipart(method, fields, files) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) form.append(key, String(value));
  }
  for (const [key, blob, filename] of files) form.append(key, blob, filename);
  const res = await fetch(`${apiBase()}/${method}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(55000),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) console.error(`telegram ${method}: ${data.description}`);
  return data;
}

export const sendMessage = (chatId, text, replyMarkup) =>
  tg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });

export const editMessageText = (chatId, messageId, text, replyMarkup) =>
  tg('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });

export const deleteMessage = (chatId, messageId) =>
  tg('deleteMessage', { chat_id: chatId, message_id: messageId });

export const answerCallbackQuery = (callbackQueryId, text = '', showAlert = false) =>
  tg('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
    ...(showAlert ? { show_alert: true } : {}),
  });

export const sendChatAction = (chatId, action) => tg('sendChatAction', { chat_id: chatId, action });

const toBlob = (buffer, type) =>
  new Blob([buffer instanceof Uint8Array ? buffer : Buffer.from(buffer)], { type });

// Telegram fetches the file from `url` itself (20 MB limit for URL sends) —
// zero bandwidth used by this function.
export const sendVideoByUrl = (chatId, url, caption = '') =>
  tg('sendVideo', { chat_id: chatId, video: url, caption, supports_streaming: true });

export const sendVideoBuffer = (chatId, buffer, filename, caption = '') =>
  tgMultipart(
    'sendVideo',
    { chat_id: chatId, caption, supports_streaming: 'true' },
    [['video', toBlob(buffer, 'video/mp4'), filename]]
  );

export const sendPhotoByUrl = (chatId, url, caption = '') =>
  tg('sendPhoto', { chat_id: chatId, photo: url, caption });

export const sendPhotoBuffer = (chatId, buffer, filename = 'photo.jpg', caption = '') =>
  tgMultipart(
    'sendPhoto',
    { chat_id: chatId, caption },
    [['photo', toBlob(buffer, 'image/jpeg'), filename]]
  );

export const sendMediaGroupByUrl = (chatId, items) => {
  const media = items.slice(0, 10).map((item) =>
    item.type === 'video'
      ? { type: 'video', media: item.url, supports_streaming: true }
      : { type: 'photo', media: item.url }
  );
  return tg('sendMediaGroup', { chat_id: chatId, media });
};

export const sendAudioByUrl = (chatId, { url, title, performer, duration }) =>
  tg('sendAudio', { chat_id: chatId, audio: url, title, performer, duration });

export const sendAudioBuffer = (
  chatId,
  buffer,
  filename,
  { title, performer, duration, cover, mime = 'audio/mpeg' } = {}
) => {
  const files = [['audio', toBlob(buffer, mime), filename]];
  if (cover) files.push(['thumbnail', toBlob(cover, 'image/jpeg'), 'cover.jpg']);
  return tgMultipart('sendAudio', { chat_id: chatId, title, performer, duration }, files);
};
