// Zero-dependency ID3v2.3 tag writer for MP3 buffers.
// Embeds Title (TIT2), Artist (TPE1), Album (TALB), Year (TYER), and Cover Art (APIC)
// just like spotDL, using UTF-16LE with BOM so Persian/Unicode tags work everywhere.

function encodeSyncsafe(n) {
  return Buffer.from([(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f]);
}

function makeFrame(id, payload) {
  const header = Buffer.alloc(10);
  header.write(id, 0, 4, 'ascii');
  header.writeUInt32BE(payload.length, 4);
  // flags = 0x0000
  return Buffer.concat([header, payload]);
}

function textFrame(id, value) {
  if (!value) return null;
  // 0x01 = UTF-16 with BOM; 0xFF 0xFE = little-endian BOM
  const bom = Buffer.from([0x01, 0xff, 0xfe]);
  const text = Buffer.from(String(value), 'utf16le');
  return makeFrame(id, Buffer.concat([bom, text]));
}

function detectImageMime(buf) {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  return 'image/jpeg';
}

function apicFrame(imageBuf) {
  if (!imageBuf || !imageBuf.length) return null;
  const mime = Buffer.from(detectImageMime(imageBuf), 'ascii');
  const payload = Buffer.concat([
    Buffer.from([0x00]), // ISO-8859-1 encoding for mime/description
    mime,
    Buffer.from([0x00, 0x03, 0x00]), // null-term mime, picture type 3 (Front Cover), empty desc + null
    imageBuf,
  ]);
  return makeFrame('APIC', payload);
}

function stripExistingId3v2(buf) {
  if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const size =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    const hasFooter = (buf[5] & 0x10) !== 0;
    const offset = 10 + size + (hasFooter ? 10 : 0);
    if (offset > 10 && offset < buf.length) return buf.subarray(offset);
  }
  return buf;
}

function looksLikeMp3(buf) {
  if (buf.length < 4) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true; // ID3
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true; // MPEG frame sync
  return false;
}

export function tagMp3(mp3Buffer, { title, artist, album, year, cover } = {}) {
  const buf = Buffer.isBuffer(mp3Buffer) ? mp3Buffer : Buffer.from(mp3Buffer);
  if (!looksLikeMp3(buf)) return buf;

  const frames = [
    textFrame('TIT2', title),
    textFrame('TPE1', artist),
    textFrame('TALB', album),
    textFrame('TYER', year),
    apicFrame(cover),
  ].filter(Boolean);

  if (!frames.length) return buf;

  const body = Buffer.concat(frames);
  const tagHeader = Buffer.concat([
    Buffer.from('ID3', 'ascii'),
    Buffer.from([0x03, 0x00, 0x00]), // ID3v2.3.0, flags = 0
    encodeSyncsafe(body.length),
  ]);

  const audio = stripExistingId3v2(buf);
  return Buffer.concat([tagHeader, body, audio]);
}
