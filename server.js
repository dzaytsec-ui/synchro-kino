const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFileSync, spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const MAX_USERS_PER_ROOM = 20;
const MAX_CHAT_MESSAGES = 100;
const MAX_SUBTITLES_PER_FILM = 12;
const MAX_VERSIONS_PER_ROOM = 12;
const MAX_MEDIA_POSITION = 7 * 24 * 60 * 60; // 7 дней, с запасом
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без I, O, 0, 1
const PRELOAD_SECONDS = 15;
const rawUploadLimitMb = process.env.MAX_UPLOAD_MB;
const configuredUploadMb =
  rawUploadLimitMb === undefined || rawUploadLimitMb === ''
    ? null
    : Number(rawUploadLimitMb);
const MAX_UPLOAD_MB =
  configuredUploadMb === null
    ? null
    : Number.isFinite(configuredUploadMb) && configuredUploadMb >= 0
    ? configuredUploadMb
    : null;
const MAX_UPLOAD_BYTES =
  MAX_UPLOAD_MB === null ? null : Math.floor(MAX_UPLOAD_MB * 1024 * 1024);
const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, 'uploads');
const UPLOADED_FILE_NAME_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|m4v|webm|mov|mkv)$/i;
const UPLOADED_MEDIA_RE =
  /^\/api\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|m4v|webm|mov|mkv)$/i;
const UPLOAD_MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
};
const MEDIA_DERIVED_DIR = process.env.MEDIA_DERIVED_DIR
  ? path.resolve(process.env.MEDIA_DERIVED_DIR)
  : path.join(UPLOAD_DIR, '.derived');
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe';
const EMBEDDED_SUBTITLE_CODECS = new Set([
  'subrip',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text',
]);
const EMBEDDED_AUDIO_VERSION_PREFIX = 'file-audio-';
const VK_VIDEO_HOSTS = new Set([
  'vk.com',
  'www.vk.com',
  'm.vk.com',
  'vk.ru',
  'www.vk.ru',
  'm.vk.ru',
  'vkvideo.com',
  'www.vkvideo.com',
  'm.vkvideo.com',
  'vkvideo.ru',
  'www.vkvideo.ru',
  'm.vkvideo.ru',
]);
const VK_OEMBED_API_BASE = (
  process.env.VK_API_BASE || 'https://api.vk.com'
).replace(/\/+$/, '');
const VK_API_VERSION = '5.199';

try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(MEDIA_DERIVED_DIR, { recursive: true });
} catch (error) {
  console.warn('[uploads] Не удалось создать каталог загрузок или производных файлов:', error.message);
}

const USER_COLORS = [
  '#ffb454',
  '#63d2ff',
  '#ff8a9b',
  '#a6e36b',
  '#c79bf2',
  '#ffd166',
  '#5eead4',
  '#f48fb1',
];

const MIME_TYPES = {
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.mkv': 'video/x-matroska',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** @type {Map<string, Room>} */
const rooms = new Map();
const uploadTokens = new Map();
const mediaProbeCache = new Map();
const derivedJobs = new Map();
const vkOembedCache = new Map();

// ---------------------------------------------------------------------------
// Общие утилиты
// ---------------------------------------------------------------------------

function normalizeSpace(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Безопасный текст для имён и сообщений (HTML не вырезаем — клиент использует textContent). */
function sanitizePlain(value, maxLength) {
  if (Array.isArray(value)) value = value.join(' ');
  return normalizeSpace(value).slice(0, maxLength);
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function normalizeRoomCode(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

function makeRoomCode() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('Не удалось сгенерировать код комнаты');
}

function validateMediaUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Разбирает обычную ссылку на ролик VK. Авторизация не нужна: owner_id и
 * video_id используются для публичного метода video.getOembed и официального
 * iframe-плеера VK.
 */
function parseVkVideoUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 2048) return null;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!VK_VIDEO_HOSTS.has(url.hostname.toLowerCase())) return null;

  let ownerId = '';
  let videoId = '';
  const pathname = url.pathname.replace(/\/+$/, '');

  if (/^\/(video_ext|video_embed)\.php$/i.test(pathname)) {
    ownerId = url.searchParams.get('oid') || '';
    videoId = url.searchParams.get('id') || '';
  } else {
    const direct = /^\/video(-?\d+)_(\d+)$/i.exec(pathname);
    if (direct) {
      [, ownerId, videoId] = direct;
    } else {
      const z = url.searchParams.get('z') || '';
      const shared = /(?:^|[\/?=])video(-?\d+)_(\d+)(?:$|[\/?&#])/i.exec(z);
      if (shared) {
        [, ownerId, videoId] = shared;
      }
    }
  }

  if (!/^-?[1-9]\d{0,14}$/.test(ownerId) || !/^[1-9]\d{0,14}$/.test(videoId)) {
    return null;
  }

  const rawHash = url.searchParams.get('hash') || '';
  const hash = /^[A-Za-z0-9_-]{1,200}$/.test(rawHash) ? rawHash : '';
  const embed = new URL('https://vkvideo.ru/video_ext.php');
  embed.searchParams.set('oid', ownerId);
  embed.searchParams.set('id', videoId);
  if (hash) embed.searchParams.set('hash', hash);
  embed.searchParams.set('js_api', '1');

  return {
    ownerId,
    videoId,
    hash,
    pageUrl: `https://vk.com/video${ownerId}_${videoId}`,
    embedUrl: embed.href,
  };
}

function normalizeVkEmbedUrl(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue) return null;
  let url;
  try {
    url = new URL(rawValue.replace(/&amp;/g, '&'), 'https://vk.com');
  } catch {
    return null;
  }
  if (!VK_VIDEO_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (!/^\/(video_ext|video_embed)\.php$/i.test(url.pathname)) return null;
  url.protocol = 'https:';
  // Видео-виджет VK сейчас работает на домене vkvideo.ru.
  url.hostname = 'vkvideo.ru';
  url.searchParams.set('js_api', '1');
  return url.href;
}

async function resolveVkEmbed(parsed) {
  const cacheKey = `${parsed.ownerId}_${parsed.videoId}`;
  const cached = vkOembedCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const apiUrl = new URL(`${VK_OEMBED_API_BASE}/method/video.getOembed`);
  apiUrl.searchParams.set('url', parsed.pageUrl);
  apiUrl.searchParams.set('maxwidth', '1280');
  apiUrl.searchParams.set('maxheight', '720');
  apiUrl.searchParams.set('v', VK_API_VERSION);

  let data;
  try {
    const response = await fetch(apiUrl, {
      headers: {
        'User-Agent': 'SynchroKino/1.0 (VK Video embed)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`VK API ответил со статусом ${response.status}`);
    data = await response.json();
  } catch (error) {
    console.warn('[vk] getOembed failed:', error.message);
    if (parsed.hash) return { embedUrl: parsed.embedUrl, title: 'VK Видео' };
    const wrapped = new Error('VK Видео не ответило. Попробуйте ещё раз чуть позже.');
    wrapped.status = 502;
    throw wrapped;
  }

  if (data?.error) {
    console.warn('[vk] getOembed error:', data.error.error_code, data.error.error_msg);
    if (parsed.hash) return { embedUrl: parsed.embedUrl, title: 'VK Видео' };
    const wrapped = new Error('VK не разрешает встроить это видео или оно недоступно.');
    wrapped.status = 422;
    throw wrapped;
  }

  const html = String(data?.response?.html || '');
  const sourceMatch = /<iframe\b[^>]*\bsrc=["']([^"']+)["']/i.exec(html);
  const embedUrl = sourceMatch ? normalizeVkEmbedUrl(sourceMatch[1]) : null;
  if (!embedUrl) {
    console.warn('[vk] getOembed returned no usable iframe');
    if (parsed.hash) return { embedUrl: parsed.embedUrl, title: 'VK Видео' };
    const wrapped = new Error('VK не вернул код встраивания для этого видео.');
    wrapped.status = 422;
    throw wrapped;
  }

  const value = {
    embedUrl,
    title: sanitizePlain(data?.response?.title, 200) || 'VK Видео',
  };
  if (vkOembedCache.size >= 100) {
    const oldestKey = vkOembedCache.keys().next().value;
    vkOembedCache.delete(oldestKey);
  }
  vkOembedCache.set(cacheKey, { expiresAt: Date.now() + 10 * 60 * 1000, value });
  return value;
}

function isUploadedMediaUrl(value) {
  return typeof value === 'string' && UPLOADED_MEDIA_RE.test(value);
}

function validateLoadUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (isUploadedMediaUrl(raw)) {
    const filePath = path.join(UPLOAD_DIR, raw.slice('/api/media/'.length));
    return fs.existsSync(filePath) ? raw : null;
  }
  return validateMediaUrl(raw);
}

function validateSubtitleUrl(value) {
  return validateMediaUrl(value);
}

function chooseEncoding(req) {
  const acceptEncoding = String(req?.headers['accept-encoding'] || '');
  if (!acceptEncoding) return null;
  if (/\bbr\b/i.test(acceptEncoding)) return 'br';
  if (/\bgzip\b/i.test(acceptEncoding)) return 'gzip';
  return null;
}

function compressBuffer(buffer, encoding) {
  if (encoding === 'br') {
    return zlib.brotliCompressSync(buffer, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
    });
  }
  return zlib.gzipSync(buffer, { level: 6 });
}

function sendJson(res, status, payload, extraHeaders = {}, req = null) {
  const body = Buffer.from(JSON.stringify(payload));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  let responseBody = body;

  if (req) {
    headers.Vary = 'Accept-Encoding';
    const encoding = body.length >= 512 ? chooseEncoding(req) : null;
    if (encoding) {
      responseBody = compressBuffer(body, encoding);
      headers['Content-Encoding'] = encoding;
    }
  }

  headers['Content-Length'] = responseBody.length;
  res.writeHead(status, headers);
  res.end(responseBody);
}

async function serveStatic(req, res, rawPathname) {
  let pathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Некорректный путь');
    return;
  }

  if (pathname === '/') pathname = '/index.html';
  if (pathname.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Некорректный путь');
    return;
  }

  const filePath = path.resolve(PUBLIC_DIR, `.${pathname}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Доступ запрещён');
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Не найдено');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Не найдено');
    return;
  }

  const extension = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[extension] || 'application/octet-stream';
  const cacheControl =
    pathname === '/peer-worker.js' ? 'no-cache' :
    pathname === '/assets/tide-lite-v1.mp4' || pathname === '/assets/tide-start.webp'
      ? 'public, max-age=31536000, immutable' :
    extension === '.css' || extension === '.js'
      ? 'public, max-age=31536000, immutable'
      : extension === '.svg'
        ? 'public, max-age=86400'
        : 'no-cache';
  const etag = `W/"${stat.size}-${Math.round(stat.mtimeMs)}"`;
  const requestEtags = String(req.headers['if-none-match'] || '')
    .split(',')
    .map((value) => value.trim());

  if (requestEtags.includes(etag)) {
    res.writeHead(304, {
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Accept-Encoding',
      ETag: etag,
    });
    res.end();
    return;
  }

  let body;
  try {
    body = await fsp.readFile(filePath);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Не удалось прочитать файл');
    return;
  }

  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Accept-Encoding',
    ETag: etag,
  };
  const encoding = ['.mp4','.webm','.webp','.png'].includes(extension) ? null : chooseEncoding(req);
  if (encoding) {
    body = compressBuffer(body, encoding);
    headers['Content-Encoding'] = encoding;
  }

  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function uploadTooLargeMessage() {
  return `Файл больше ${MAX_UPLOAD_MB} МБ.`;
}

async function handleUpload(req, res, url) {
  const token = String(url.searchParams.get('token') || '');
  const uploader = uploadTokens.get(token);
  if (!uploader || uploader.readyState !== 1 || !uploader.ctx) {
    sendJson(res, 401, { error: 'Сессия загрузки недействительна. Обновите страницу.' });
    return;
  }

  if (MAX_UPLOAD_BYTES !== null && MAX_UPLOAD_BYTES <= 0) {
    sendJson(res, 413, { error: 'Загрузка файлов отключена.' });
    return;
  }

  const originalName = sanitizePlain(url.searchParams.get('name'), 200) || 'video.mp4';
  const extension = path.extname(originalName).toLowerCase();
  if (!UPLOAD_MIME_TYPES[extension]) {
    sendJson(res, 400, { error: 'Поддерживаются только MP4, M4V, WebM, MOV и MKV.' });
    return;
  }

  const declaredLength = Number(req.headers['content-length']);
  if (
    MAX_UPLOAD_BYTES !== null &&
    Number.isFinite(declaredLength) &&
    declaredLength > MAX_UPLOAD_BYTES
  ) {
    sendJson(res, 413, { error: uploadTooLargeMessage() });
    req.resume();
    return;
  }

  const id = crypto.randomUUID();
  const finalName = `${id}${extension}`;
  const finalPath = path.join(UPLOAD_DIR, finalName);
  const tempPath = `${finalPath}.part`;
  let size = 0;
  let tooLarge = false;

  try {
    await fsp.mkdir(UPLOAD_DIR, { recursive: true });
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        size += chunk.length;
        if (MAX_UPLOAD_BYTES !== null && size > MAX_UPLOAD_BYTES) {
          tooLarge = true;
          callback(new Error('UPLOAD_TOO_LARGE'));
          return;
        }
        callback(null, chunk);
      },
    });

    await pipeline(req, limiter, fs.createWriteStream(tempPath));

    if (size === 0) {
      await fsp.rm(tempPath, { force: true });
      sendJson(res, 400, { error: 'Файл пустой.' });
      return;
    }

    await fsp.rename(tempPath, finalPath);
    sendJson(res, 200, {
      url: `/api/media/${finalName}`,
      name: originalName,
      size,
    });
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    if (res.writableEnded) return;
    if (tooLarge) {
      sendJson(res, 413, { error: uploadTooLargeMessage() });
      return;
    }
    if (req.destroyed || error.code === 'ECONNRESET') return;
    console.warn('[upload] failed:', error.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'Не удалось загрузить файл.' });
  }
}

async function serveFileWithRanges(req, res, filePath, contentType) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Не найдено');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Не найдено');
    return;
  }

  const total = stat.size;
  const rangeHeader = req.headers.range;
  let start = 0;
  let end = total - 1;
  let status = 200;
  let contentRange = null;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    let invalid = !match || (!match[1] && !match[2]) || total === 0;

    if (!invalid) {
      if (match[1] === '') {
        const suffixLength = Number(match[2]);
        if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
          invalid = true;
        } else {
          start = Math.max(0, total - suffixLength);
          end = total - 1;
        }
      } else {
        start = Number(match[1]);
        end = match[2] === '' ? total - 1 : Math.min(total - 1, Number(match[2]));
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start > end ||
          start >= total
        ) {
          invalid = true;
        }
      }
    }

    if (invalid) {
      res.writeHead(416, {
        'Content-Range': `bytes */${total}`,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }

    status = 206;
    contentRange = `bytes ${start}-${end}/${total}`;
  }

  const headers = {
    'Content-Type': contentType,
    'Content-Length': Math.max(0, end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  };
  if (contentRange) headers['Content-Range'] = contentRange;
  res.writeHead(status, headers);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function serveUploadedMedia(req, res, rawName) {
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    sendJson(res, 400, { error: 'Некорректное имя файла' });
    return;
  }

  if (!UPLOADED_FILE_NAME_RE.test(name)) {
    sendJson(res, 400, { error: 'Некорректное имя файла' });
    return;
  }

  const filePath = path.join(UPLOAD_DIR, name);
  const extension = path.extname(name).toLowerCase();
  const contentType = UPLOAD_MIME_TYPES[extension] || 'application/octet-stream';
  await serveFileWithRanges(req, res, filePath, contentType);
}

function mediaLanguageLabel(code, plural = false) {
  const labels = {
    rus: ['Русская', 'Русские'],
    ukr: ['Украинская', 'Украинские'],
    eng: ['Английская', 'Английские'],
    deu: ['Немецкая', 'Немецкие'],
    ger: ['Немецкая', 'Немецкие'],
    fra: ['Французская', 'Французские'],
    fre: ['Французская', 'Французские'],
    spa: ['Испанская', 'Испанские'],
    ita: ['Итальянская', 'Итальянские'],
    jpn: ['Японская', 'Японские'],
    kor: ['Корейская', 'Корейские'],
    pol: ['Польская', 'Польские'],
  };
  const pair = labels[String(code || '').toLowerCase()];
  if (pair) return pair[plural ? 1 : 0];
  return String(code || '').trim().toUpperCase();
}

function embeddedAudioLabel(track) {
  const language = mediaLanguageLabel(track.language);
  const title = sanitizePlain(track.title, 80);
  if (title && language) return `${title} (${language})`;
  if (title) return title;
  if (language) return `${language} дорожка`;
  return `Аудиодорожка ${track.relIndex + 1}`;
}

function embeddedSubtitleLabel(track) {
  const language = mediaLanguageLabel(track.language, true);
  const title = sanitizePlain(track.title, 80);
  if (language && title) return `${language} — ${title}`;
  if (title) return title;
  if (language) return language;
  return `Субтитры ${track.relIndex + 1}`;
}

function probeMediaTracks(filename) {
  if (!UPLOADED_FILE_NAME_RE.test(filename)) return null;
  const filePath = path.join(UPLOAD_DIR, filename);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const cacheKey = `${filePath}:${stat.size}:${Math.round(stat.mtimeMs)}`;
  if (mediaProbeCache.has(cacheKey)) return mediaProbeCache.get(cacheKey);

  let parsed;
  try {
    const output = execFileSync(
      FFPROBE_BIN,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=index,codec_type,codec_name,channels:stream_tags=language,title:stream_disposition=default,forced',
        '-of',
        'json',
        filePath,
      ],
      {
        encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    parsed = JSON.parse(output);
  } catch (error) {
    console.warn('[tracks] Не удалось прочитать дорожки файла:', error.message);
    mediaProbeCache.set(cacheKey, null);
    return null;
  }

  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const audioTracks = [];
  const subtitleTracks = [];
  let audioRel = 0;
  let subtitleRel = 0;
  let videoCodec = '';

  for (const stream of streams) {
    if (!stream || typeof stream !== 'object') continue;
    const tags = stream.tags && typeof stream.tags === 'object' ? stream.tags : {};
    const defaultStream = Number(stream.disposition?.default) === 1;
    if (stream.codec_type === 'audio') {
      audioTracks.push({
        relIndex: audioRel,
        language: sanitizePlain(tags.language, 16),
        title: sanitizePlain(tags.title, 80),
        codec: String(stream.codec_name || ''),
        channels: Number(stream.channels) || 0,
        default: defaultStream,
      });
      audioRel += 1;
    } else if (stream.codec_type === 'subtitle') {
      const relIndex = subtitleRel;
      subtitleRel += 1;
      const codec = String(stream.codec_name || '').toLowerCase();
      if (EMBEDDED_SUBTITLE_CODECS.has(codec)) {
        subtitleTracks.push({
          relIndex,
          language: sanitizePlain(tags.language, 16),
          title: sanitizePlain(tags.title, 80),
          codec,
          default: defaultStream,
          forced: Number(stream.disposition?.forced) === 1,
        });
      }
    } else if (stream.codec_type === 'video' && !videoCodec) {
      videoCodec = String(stream.codec_name || '').toLowerCase();
    }
  }

  const info = { audioTracks, subtitleTracks, videoCodec };
  if (mediaProbeCache.size >= 200) {
    const firstKey = mediaProbeCache.keys().next().value;
    mediaProbeCache.delete(firstKey);
  }
  mediaProbeCache.set(cacheKey, info);
  return info;
}

function embeddedTracksForVideo(videoUrl) {
  if (!isUploadedMediaUrl(videoUrl)) return { versions: [], subtitles: [] };
  const filename = videoUrl.slice('/api/media/'.length);
  const info = probeMediaTracks(filename);
  if (!info) return { versions: [], subtitles: [] };

  const versions = [];
  if (info.videoCodec === 'h264' && info.audioTracks.length > 1) {
    const defaultTrack = info.audioTracks.find((track) => track.default) || info.audioTracks[0];
    for (const track of info.audioTracks) {
      if (track.relIndex === defaultTrack.relIndex) continue;
      if (versions.length >= MAX_VERSIONS_PER_ROOM) break;
      versions.push({
        id: `${EMBEDDED_AUDIO_VERSION_PREFIX}${track.relIndex}`,
        label: sanitizePlain(embeddedAudioLabel(track), 80) || 'Озвучка из файла',
        url: `/api/media-audio/${encodeURIComponent(filename)}/${track.relIndex}.mp4`,
        embedded: true,
      });
    }
  }

  const subtitles = info.subtitleTracks.slice(0, MAX_SUBTITLES_PER_FILM).map((track) => ({
    id: `file-sub-${track.relIndex}`,
    label: sanitizePlain(embeddedSubtitleLabel(track), 80) || 'Субтитры',
    language: track.language,
    hint: 'Из файла',
    url: `/api/media-subtitles/${encodeURIComponent(filename)}/${track.relIndex}.vtt`,
  }));

  return { versions, subtitles };
}

function storedUploadPath(filename) {
  if (!UPLOADED_FILE_NAME_RE.test(filename)) return null;
  const filePath = path.join(UPLOAD_DIR, filename);
  try {
    if (!fs.statSync(filePath).isFile()) return null;
  } catch {
    return null;
  }
  return filePath;
}

function derivedMediaPath(filename, suffix) {
  const extension = path.extname(filename);
  const base = filename.slice(0, filename.length - extension.length);
  return path.join(MEDIA_DERIVED_DIR, `${base}${suffix}`);
}

function parseDerivedSuffix(rawSuffix, extension) {
  let suffix;
  try {
    suffix = decodeURIComponent(rawSuffix);
  } catch {
    return null;
  }
  const escaped = extension === 'mp4' ? 'mp4' : 'vtt';
  const match = new RegExp(`^([^/]+)/(\\d+)\\.${escaped}$`).exec(suffix);
  if (!match || !UPLOADED_FILE_NAME_RE.test(match[1])) return null;
  const index = Number(match[2]);
  if (!Number.isInteger(index) || index < 0 || index > 999) return null;
  return { filename: match[1], index };
}

function runFfmpeg(args, timeoutMs = 30 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    const child = spawn(FFMPEG_BIN, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* noop */
      }
      finish(new Error('ffmpeg не уложился во время'));
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish(null);
      } else {
        finish(
          new Error(
            `ffmpeg завершился с кодом ${code ?? signal}: ${stderr.trim().slice(0, 500)}`,
          ),
        );
      }
    });
  });
}

function startDerivedJob(targetPath, tempSeed, buildArgs) {
  const existing = derivedJobs.get(targetPath);
  if (existing) return existing;

  const job = (async () => {
    await fsp.mkdir(MEDIA_DERIVED_DIR, { recursive: true });
    const tempPath = path.join(
      MEDIA_DERIVED_DIR,
      `.${tempSeed}-${process.pid}-${Date.now()}.tmp.${path.extname(targetPath).slice(1)}`,
    );
    try {
      await runFfmpeg(buildArgs(tempPath));
      try {
        await fsp.rename(tempPath, targetPath);
      } catch (error) {
        if (fs.existsSync(targetPath)) {
          await fsp.rm(tempPath, { force: true }).catch(() => {});
        } else {
          throw error;
        }
      }
      return targetPath;
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      const wrapped = new Error('Не удалось подготовить файл из видео');
      wrapped.status = 503;
      wrapped.cause = error;
      throw wrapped;
    }
  })();

  derivedJobs.set(targetPath, job);
  job.finally(() => derivedJobs.delete(targetPath)).catch(() => {});
  return job;
}

async function ensureEmbeddedAudio(filename, audioIndex) {
  const sourcePath = storedUploadPath(filename);
  if (!sourcePath) {
    const error = new Error('Исходный файл не найден');
    error.status = 404;
    throw error;
  }
  const info = probeMediaTracks(filename);
  if (!info) {
    const error = new Error('Сервер не смог прочитать дорожки файла');
    error.status = 503;
    throw error;
  }
  if (info.videoCodec !== 'h264') {
    const error = new Error('Видеодорожка файла не H.264');
    error.status = 415;
    throw error;
  }
  const audioTrack = info.audioTracks.find((track) => track.relIndex === audioIndex);
  if (!audioTrack) {
    const error = new Error('Аудиодорожка не найдена');
    error.status = 404;
    throw error;
  }

  const targetPath = derivedMediaPath(filename, `-audio-${audioIndex}.mp4`);
  if (fs.existsSync(targetPath)) return targetPath;
  return startDerivedJob(targetPath, `${path.basename(filename, path.extname(filename))}-a${audioIndex}`, (tempPath) => [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-i',
    sourcePath,
    '-map',
    '0:v:0',
    '-map',
    `0:a:${audioIndex}`,
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ac',
    '2',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    tempPath,
  ]);
}

async function ensureEmbeddedSubtitle(filename, subtitleIndex) {
  const sourcePath = storedUploadPath(filename);
  if (!sourcePath) {
    const error = new Error('Исходный файл не найден');
    error.status = 404;
    throw error;
  }
  const info = probeMediaTracks(filename);
  if (!info) {
    const error = new Error('Сервер не смог прочитать дорожки файла');
    error.status = 503;
    throw error;
  }
  if (!info.subtitleTracks.some((track) => track.relIndex === subtitleIndex)) {
    const error = new Error('Субтитры не найдены');
    error.status = 404;
    throw error;
  }

  const targetPath = derivedMediaPath(filename, `-sub-${subtitleIndex}.vtt`);
  if (fs.existsSync(targetPath)) return targetPath;
  return startDerivedJob(
    targetPath,
    `${path.basename(filename, path.extname(filename))}-s${subtitleIndex}`,
    (tempPath) => [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-i',
      sourcePath,
      '-map',
      `0:s:${subtitleIndex}`,
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      tempPath,
    ],
  );
}

async function serveRelatedMedia(req, res, rawSuffix, extension) {
  const parsed = parseDerivedSuffix(rawSuffix, extension);
  if (!parsed) {
    sendJson(res, 400, { error: 'Некорректный путь к дорожке' });
    return;
  }

  try {
    if (extension === 'mp4') {
      const filePath = await ensureEmbeddedAudio(parsed.filename, parsed.index);
      if (res.destroyed) return;
      await serveFileWithRanges(req, res, filePath, 'video/mp4');
      return;
    }

    const filePath = await ensureEmbeddedSubtitle(parsed.filename, parsed.index);
    if (res.destroyed) return;
    let body;
    try {
      body = await fsp.readFile(filePath);
    } catch (error) {
      sendJson(res, 500, { error: 'Не удалось прочитать субтитры' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (error) {
    const status = Number(error.status) || 500;
    console.warn(
      `[media-${extension}]`,
      error.cause?.message || error.message,
    );
    sendJson(res, status, {
      error:
        status === 404
          ? 'Дорожка не найдена'
          : status === 415
            ? 'Эта видеодорожка не поддерживается'
            : 'Не удалось подготовить дорожку из файла',
    });
  }
}

async function handleHttp(req, res) {
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Некорректный запрос');
    return;
  }

  const rawPathname = url.pathname;

  if (rawPathname === '/api/home-share' && server.homeShare) {
    if (req.headers.host !== '127.0.0.1:39763' || req.headers.origin !== 'http://127.0.0.1:39763' ||
        req.method !== 'POST' || req.headers['x-cinecove'] !== '1') return sendJson(res,403,{});
    try { return sendJson(res,200,{origin:await server.homeShare()}); }
    catch { return sendJson(res,503,{}); }
  }

  if (rawPathname === '/api/upload') {
    if (process.env.CINECOVE_HOME === '1' || process.env.RENDER === 'true') {
      res.writeHead(403);
      return res.end();
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Метод не поддерживается');
      return;
    }
    await handleUpload(req, res, url);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Метод не поддерживается');
    return;
  }

  if (rawPathname === '/healthz') {
    sendJson(res, 200, { ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) });
    return;
  }

  if (rawPathname.startsWith('/api/media/')) {
    await serveUploadedMedia(req, res, rawPathname.slice('/api/media/'.length));
    return;
  }

  if (rawPathname.startsWith('/api/media-audio/')) {
    await serveRelatedMedia(req, res, rawPathname.slice('/api/media-audio/'.length), 'mp4');
    return;
  }

  if (rawPathname.startsWith('/api/media-subtitles/')) {
    await serveRelatedMedia(
      req,
      res,
      rawPathname.slice('/api/media-subtitles/'.length),
      'vtt',
    );
    return;
  }

  if (rawPathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'Не найдено' });
    return;
  }

  await serveStatic(req, res, rawPathname);
}

// ---------------------------------------------------------------------------
// Комнаты и WebSocket
// ---------------------------------------------------------------------------

function freshState() {
  return {
    provider: 'native',
    videoUrl: '',
    videoTitle: '',
    playing: false,
    position: 0,
    rate: 1,
    updatedAt: Date.now(),
    revision: 0,
    awaitingStart: false,
    versions: [],
    subtitles: [],
  };
}

function peerUpdate(room, action) {
  const state = room.state;
  state.updatedAt = Date.now();
  state.revision++;
  broadcast(room, { type:'state', state:cloneState(state), action, serverNow:state.updatedAt });
  broadcastPreload(room);
}

function holdPeers(room) {
  const s = room.state;
  if (!s.peer || !s.playing) return;
  s.position += (Date.now() - s.updatedAt) * s.rate / 1000;
  s.playing = false;
  s.awaitingStart = s.peer.resume = true;
  room.buffers.clear();
  peerUpdate(room, 'pause');
}

function peerLeft(room, id, stopped = false) {
  const s = room.state;
  if (!s.peer) return;
  if (s.peer.host === id) {
    Object.assign(s, { peer:null, videoUrl:'', videoTitle:'', playing:false, awaitingStart:false, position:0, versions:[], subtitles:[] });
    room.buffers.clear();
    peerUpdate(room, 'load');
    broadcast(room, {type:'system', text:stopped ? 'Трансляция завершена.' : 'Ведущий вышел. Трансляция завершена.', ts:Date.now()});
  } else if (s.peer.resume && isPreloadReady(room)) resumePeers(room);
}

function resumePeers(room) {
  const s = room.state;
  s.awaitingStart = s.peer.resume = false;
  s.playing = true;
  peerUpdate(room, 'play');
}

function signalPeer(ws, msg) {
  if (!ws.ctx) return;
  const {room,user} = ws.ctx;
  const {peer,videoUrl} = room.state;
  if (!peer || msg.videoUrl !== videoUrl || msg.to === user.id) return;
  if (peer.host !== user.id && msg.to !== peer.host) return;
  for (const [target, member] of room.users) {
    if (member.id === msg.to) send(target,{type:'signal',from:user.id,videoUrl,signal:msg.signal});
  }
}

function cloneState(state) {
  return {
    peer: state.peer || null,
    provider: state.provider === 'vk' ? 'vk' : 'native',
    videoUrl: state.videoUrl,
    videoTitle: state.videoTitle,
    playing: state.playing,
    position: state.position,
    rate: state.rate,
    updatedAt: state.updatedAt,
    revision: state.revision,
    awaitingStart: Boolean(state.awaitingStart),
    versions: state.versions.map((version) => ({
      id: version.id,
      label: version.label,
      url: version.url,
      ...(version.embedded ? { embedded: true } : {}),
    })),
    subtitles: state.subtitles.map((subtitle) => ({
      id: subtitle.id,
      label: subtitle.label,
      language: subtitle.language,
      hint: subtitle.hint,
      url: subtitle.url,
    })),
  };
}

function createRoom(code) {
  const room = {
    code,
    state: freshState(),
    users: new Map(),
    messages: [],
    joinCounter: 0,
    emptyTimer: null,
    buffers: new Map(),
    viewerStates: new Map(),
    hostKey: crypto.randomBytes(24).toString('base64url'),
    kickedClients: new Set(),
  };
  rooms.set(code, room);
  return room;
}

function roomUsers(room) {
  return Array.from(room.users.values(), (user) => ({
    id: user.id,
    name: user.name,
    color: user.color,
    isAdmin: Boolean(user.isAdmin),
  }));
}

function viewerStates(room) {
  return Array.from(room.users.entries(), ([ws, user]) => {
    const status = room.viewerStates.get(ws);
    return {
      id: user.id,
      ...(room.state.peer && status?.diagnostics ? {diagnostics:status.diagnostics} : {}),
      active: Boolean(status && status.active),
      playing: Boolean(status && status.active && status.playing),
      position: status ? Number(status.position) || 0 : 0,
      updatedAt: status ? Number(status.updatedAt) || 0 : 0,
    };
  });
}

function broadcastViewerStates(room) {
  if (room.users.size > 0) {
    broadcast(room, {
      type: 'viewer-states',
      states: viewerStates(room),
      serverNow: Date.now(),
    });
  }
}

function pickColor(room) {
  const used = new Set(Array.from(room.users.values(), (user) => user.color));
  const free = USER_COLORS.find((color) => !used.has(color));
  if (free) return free;
  const color = USER_COLORS[room.joinCounter % USER_COLORS.length];
  room.joinCounter += 1;
  return color;
}

function send(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function sendError(ws, code, message) {
  send(ws, { type: 'error', code, message });
}

function broadcast(room, payload, exceptWs = null) {
  const data = JSON.stringify(payload);
  for (const client of room.users.keys()) {
    if (client === exceptWs) continue;
    if (client.readyState === 1) {
      client.send(data);
    }
  }
}

function preloadSnapshot(room) {
  const awaitingStart = Boolean(room.state.awaitingStart);
  const goal = room.state.peer?.small ? 5 : PRELOAD_SECONDS;
  const users = Array.from(room.users.entries(), ([ws, user]) => {
    const buffer = room.buffers.get(ws);
    const target =
      buffer && Number.isFinite(buffer.target) && buffer.target > 0
        ? Math.min(goal, buffer.target)
        : goal;
    return {
      id: user.id,
      name: user.name,
      color: user.color,
      ahead: buffer ? Math.max(0, Number(buffer.ahead) || 0) : 0,
      target,
      ready: Boolean(buffer && buffer.ready),
    };
  });

  return {
    type: 'preload',
    awaitingStart,
    threshold: goal,
    allReady: awaitingStart && users.length > 0 && users.every((user) => user.ready),
    users,
    videoUrl: room.state.videoUrl,
  };
}

function broadcastPreload(room) {
  if (room.users.size > 0) {
    broadcast(room, preloadSnapshot(room));
  }
}

function isPreloadReady(room) {
  return preloadSnapshot(room).allReady;
}

function handleBuffer(ws, msg) {
  if (!ws.ctx) return;
  const { room } = ws.ctx;
  const s = room.state;
  if (!s.awaitingStart && !s.peer) return;
  if (s.peer && msg.revision !== s.revision) return;
  if (typeof msg.videoUrl !== 'string' || msg.videoUrl !== room.state.videoUrl) return;

  const now = Date.now();
  if (ws.lastBufferAt && ws.lastBufferRevision === s.revision && now - ws.lastBufferAt < 150) return;
  ws.lastBufferRevision = s.revision;
  ws.lastBufferAt = now;

  room.buffers.set(ws, {
    ahead: clampNumber(msg.ahead, 0, MAX_MEDIA_POSITION, 0),
    target: clampNumber(msg.target, 0.1, PRELOAD_SECONDS, PRELOAD_SECONDS),
    ready: msg.ready === true,
    updatedAt: now,
  });

  if (s.peer) {
    const b = room.buffers.get(ws);
    b.ready = b.ready && b.ahead >= b.target - 0.1;
    if (s.playing && !b.ready && b.ahead < Math.min(s.peer.small ? 2 : 10,b.target)) return holdPeers(room);
    if (!s.awaitingStart) return;
    if (s.peer.resume && isPreloadReady(room)) return resumePeers(room);
  }
  broadcastPreload(room);
}

function handleViewerState(ws, msg) {
  if (!ws.ctx) return;
  const { room } = ws.ctx;
  const now = Date.now();
  if (ws.lastViewerAt && now - ws.lastViewerAt < 150) return;
  ws.lastViewerAt = now;

  const active = msg.active === true;
  const playing = active && msg.playing === true;
  const position = active ? clampNumber(msg.position, 0, MAX_MEDIA_POSITION, 0) : 0;
  let diagnostics = null;
  if (room.state.peer && msg.videoUrl === room.state.videoUrl && msg.diagnostics) {
    const data = msg.diagnostics;
    const hosting = room.state.peer.host === ws.ctx.user.id;
    const valid = ['connected','idle','stalled','connecting','failed','disconnected','unsupported','error','alternate'];
    diagnostics = {
      status: hosting ? 'hosting' : valid.includes(data.status) ? data.status : 'connecting',
      speed: clampNumber(data.speed,0,100000,0),
      ahead: !hosting && Number.isFinite(data.ahead) ? clampNumber(data.ahead,0,MAX_MEDIA_POSITION,0) : null,
      ready: data.ready === true,
      mediaError: data.mediaError === true
    };
  }
  const previous = room.viewerStates.get(ws);
  if (
    previous &&
    !diagnostics && !previous.diagnostics &&
    previous.active === active &&
    previous.playing === playing &&
    Math.abs(previous.position - position) < 0.15
  ) {
    return;
  }

  room.viewerStates.set(ws, {
    diagnostics,
    active,
    playing,
    position: Math.round(position * 10) / 10,
    updatedAt: now,
  });
  if (!room.viewerTimer) {
    room.viewerTimer = setTimeout(() => {
      room.viewerTimer = null;
      broadcastViewerStates(room);
    }, 500);
  }
}

function handleJoin(ws, msg) {
  if (ws.ctx) return;

  const name = sanitizePlain(msg.name, 24) || 'Гость';
  const requestedCode = normalizeRoomCode(msg.room);
  const clientId = sanitizePlain(msg.clientId, 80) || '';

  let room;
  let createdRoom = false;
  if (requestedCode) {
    if (!/^[A-Z0-9]{4,8}$/.test(requestedCode)) {
      sendError(ws, 'ROOM_NOT_FOUND', 'Такой комнаты нет. Проверьте код приглашения.');
      return;
    }
    room = rooms.get(requestedCode);
    if (!room) {
      sendError(ws, 'ROOM_NOT_FOUND', 'Такой комнаты нет. Возможно, она уже закрылась. Создайте новую.');
      return;
    }
  } else {
    room = createRoom(makeRoomCode());
    createdRoom = true;
  }

  if (requestedCode && clientId && room.kickedClients.has(clientId)) {
    sendError(ws, 'KICKED', 'Вас исключили из этой комнаты.');
    return;
  }

  if (room.users.size >= MAX_USERS_PER_ROOM) {
    sendError(ws, 'ROOM_FULL', 'В комнате уже слишком много участников.');
    return;
  }

  const suppliedHostKey = typeof msg.hostKey === 'string' ? msg.hostKey : '';
  const validHostKey = Boolean(
    !createdRoom && suppliedHostKey && room.hostKey && suppliedHostKey === room.hostKey,
  );
  const user = {
    id: crypto.randomUUID(),
    name,
    color: pickColor(room),
    isAdmin: createdRoom || validHostKey,
  };
  ws.ctx = { room, user };
  ws.clientId = clientId;
  ws.uploadToken = crypto.randomBytes(24).toString('base64url');
  uploadTokens.set(ws.uploadToken, ws);
  holdPeers(room);
  room.users.set(ws, user);
  if (room.emptyTimer) {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = null;
  }

  const users = roomUsers(room);
  const now = Date.now();

  send(ws, {
    type: 'welcome',
    you: user,
    room: {
      code: room.code,
      state: cloneState(room.state),
      users,
      messages: room.messages.slice(-MAX_CHAT_MESSAGES),
      viewerStates: viewerStates(room),
    },
    uploadToken: ws.uploadToken,
    hostKey: user.isAdmin ? room.hostKey : null,
    uploadLimitMb: MAX_UPLOAD_MB,
    preload: preloadSnapshot(room),
    serverNow: now,
  });

  broadcast(room, { type: 'users', users, serverNow: now }, ws);
  broadcastViewerStates(room);
  broadcast(room, { type: 'system', text: `Новый участник: ${name}`, ts: now }, ws);
  if (room.state.awaitingStart) {
    broadcastPreload(room);
  }
}

function sanitizeSubtitleInput(list) {
  if (!Array.isArray(list)) return [];
  const result = [];
  const seen = new Set();

  for (const item of list) {
    if (result.length >= MAX_SUBTITLES_PER_FILM) break;
    if (!item || typeof item !== 'object') continue;
    const url = validateSubtitleUrl(item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    result.push({
      id: crypto.randomUUID(),
      label: sanitizePlain(item.label, 80) || 'Субтитры',
      language: sanitizePlain(item.language, 16),
      hint: sanitizePlain(item.hint, 120),
      url,
    });
  }

  return result;
}

async function handleControl(ws, msg) {
  if (!ws.ctx) {
    sendError(ws, 'NOT_JOINED', 'Сначала войдите в комнату.');
    return;
  }

  const { room, user } = ws.ctx;
  const state = room.state;
  let now = Date.now();
  const action = msg.action;
  const controlId =
    typeof msg.controlId === 'string' && msg.controlId.length > 0
      ? msg.controlId.slice(0, 64)
      : undefined;

  if (action === 'bufferMode') {
    if (state.peer?.host !== user.id || state.videoUrl !== msg.videoUrl || !state.awaitingStart) return;
    state.peer.small = msg.small === true;
    room.buffers.clear();
    peerUpdate(room,'bufferMode');
    return;
  }
  if (action === 'stopPeer') {
    if (state.peer?.host === user.id && state.videoUrl === msg.videoUrl) peerLeft(room,user.id,true);
    return;
  }
  if (action === 'load') {
    room.loadGeneration = (room.loadGeneration || 0) + 1;
    const loadGeneration = room.loadGeneration;
    if (msg.provider === 'peer') {
      if (!Number.isSafeInteger(msg.size) || msg.size <= 0 ||
          !['video/mp4','video/webm','video/quicktime','video/x-matroska'].includes(msg.mime)) {
        return sendError(ws,'BAD_FILE','Неподдерживаемый файл.');
      }
      Object.assign(state, {
        provider:'native', videoUrl:'peer:' + crypto.randomUUID(),
        videoTitle:sanitizePlain(msg.videoTitle,200) || 'Трансляция',
        peer:{host:user.id,size:msg.size,mime:msg.mime,resume:false,
          live:msg.live && Number.isFinite(msg.live.duration) && msg.live.duration>0 &&
            ['hvc1.2.4.L153.B0','hvc1.1.6.L153.B0','avc1.640028'].includes(msg.live.codec)
            ? {duration:msg.live.duration,codec:msg.live.codec}:null,
          audio:Array.isArray(msg.audio)?msg.audio.slice(0,128).map(x=>sanitizePlain(String(x),80)):[],
          subs:Array.isArray(msg.subs)?msg.subs.slice(0,128).map(x=>({
            bitmap:x?.bitmap===true,label:sanitizePlain(String(x?.label),80),size:Number.isSafeInteger(x?.size)&&x.size>0?x.size:0
          })):[]},
        playing:false, position:0, rate:1, awaitingStart:true, versions:[], subtitles:[]
      });
      room.buffers.clear();
    } else if (msg.provider === 'vk') {
      const parsed = parseVkVideoUrl(msg.url ?? msg.videoUrl);
      if (!parsed) {
        sendError(
          ws,
          'BAD_VK_URL',
          'Нужна ссылка на видео VK, например https://vk.com/video-123_456.',
        );
        return;
      }
      let resolved;
      try {
        resolved = await resolveVkEmbed(parsed);
      } catch (error) {
        console.warn('[vk] resolve failed:', error.message);
        if (ws.readyState === 1 && ws.ctx && ws.ctx.room === room) {
          sendError(
            ws,
            'VK_VIDEO_UNAVAILABLE',
            error.message || 'Не удалось получить видео VK. Попробуйте ещё раз.',
          );
        }
        return;
      }
      if (!ws.ctx || ws.ctx.room !== room) return;
      if (rooms.get(room.code) !== room) return;
      if (room.loadGeneration !== loadGeneration) return;
      now = Date.now();
      state.peer = null;
      state.provider = 'vk';
      state.videoUrl = resolved.embedUrl;
      state.videoTitle = resolved.title || 'VK Видео';
      state.playing = false;
      state.position = 0;
      state.rate = 1;
      state.awaitingStart = false;
      state.versions = [];
      state.subtitles = [];
      room.buffers.clear();
    } else {
      const rawUrl = typeof msg.videoUrl === 'string' ? msg.videoUrl.trim() : '';
      const videoUrl = validateLoadUrl(rawUrl);
      if (!videoUrl) {
        if (isUploadedMediaUrl(rawUrl)) {
          sendError(ws, 'UPLOAD_NOT_FOUND', 'Загруженный файл не найден. Загрузите его ещё раз.');
        } else {
          sendError(ws, 'BAD_URL', 'Нужна прямая ссылка http(s) на видеофайл.');
        }
        return;
      }
      const videoTitle = sanitizePlain(msg.videoTitle, 200) || 'Видео';
      state.peer = null;
      state.provider = 'native';
      state.videoUrl = videoUrl;
      state.videoTitle = videoTitle;
      state.playing = false;
      state.position = 0;
      state.rate = 1;
      state.awaitingStart = isUploadedMediaUrl(videoUrl);
      const embeddedTracks = embeddedTracksForVideo(videoUrl);
      state.versions = embeddedTracks.versions.slice(0, MAX_VERSIONS_PER_ROOM);
      state.subtitles = sanitizeSubtitleInput(msg.subtitles);
      for (const subtitle of embeddedTracks.subtitles) {
        if (state.subtitles.length >= MAX_SUBTITLES_PER_FILM) break;
        state.subtitles.push(subtitle);
      }
      room.buffers.clear();
    }
  } else if (action === 'play' || action === 'pause') {
    if (!state.videoUrl) return;
    if (action === 'play' && state.awaitingStart && !isPreloadReady(room)) {
      sendError(ws, 'NOT_READY', 'Видео ещё загружалось у участников. Подождите, пока буфер будет готов.');
      return;
    }
    state.position = clampNumber(msg.position, 0, MAX_MEDIA_POSITION, state.position);
    if (state.peer) state.peer.resume = false;
    state.playing = action === 'play';
    if (action === 'play') state.awaitingStart = false;
  } else if (action === 'seek') {
    if (!state.videoUrl) return;
    state.position = clampNumber(msg.position, 0, MAX_MEDIA_POSITION, state.position);
    if (state.peer) {
      room.buffers.clear();
      state.peer.resume = state.playing || state.peer.resume;
      state.playing = false;
      state.awaitingStart = true;
    }
  } else if (action === 'rate') {
    if (!state.videoUrl) return;
    if (state.provider === 'vk') return;
    const rate = clampNumber(msg.rate, 0.25, 3, 1);
    state.rate = Math.round(rate * 100) / 100;
    state.position = clampNumber(msg.position, 0, MAX_MEDIA_POSITION, state.position);
  } else if (action === 'addVersion') {
    if (!state.videoUrl) return;
    if (state.provider === 'vk') {
      sendError(ws, 'VK_VERSION_UNSUPPORTED', 'Для VK Видео дополнительные озвучки недоступны.');
      return;
    }
    const videoUrl = validateMediaUrl(msg.videoUrl);
    if (!videoUrl) {
      sendError(ws, 'BAD_URL', 'Нужна прямая ссылка http(s) на видеофайл.');
      return;
    }
    if (state.versions.length >= MAX_VERSIONS_PER_ROOM) {
      sendError(ws, 'TOO_MANY_VERSIONS', 'В комнате уже слишком много версий озвучки.');
      return;
    }
    state.versions.push({
      id: crypto.randomUUID(),
      label: sanitizePlain(msg.label, 60) || 'Другая озвучка',
      url: videoUrl,
    });
  } else if (action === 'removeVersion') {
    if (!state.videoUrl) return;
    if (state.provider === 'vk') return;
    const versionId = typeof msg.versionId === 'string' ? msg.versionId.slice(0, 64) : '';
    if (!versionId) return;
    const embeddedVersion = state.versions.find((version) => version.id === versionId);
    if (!embeddedVersion || embeddedVersion.embedded) return;
    state.versions = state.versions.filter((version) => version.id !== versionId);
  } else {
    return;
  }

  // Добавление/удаление версии не меняет позицию воспроизведения — нельзя
  // сдвигать якорь updatedAt, иначе у всех «прыгнет» время.
  if (action !== 'addVersion' && action !== 'removeVersion') {
    state.updatedAt = now;
  }
  state.revision += 1;

  broadcast(room, {
    type: 'state',
    state: cloneState(state),
    actor: { id: user.id, name: user.name, color: user.color },
    action,
    ...(controlId ? { controlId } : {}),
    serverNow: now,
  });

  if (action === 'load') {
    room.viewerStates.clear();
    broadcastViewerStates(room);
    if (state.provider !== 'vk') {
      broadcastPreload(room);
    }
  }
}

function handleChat(ws, msg) {
  if (!ws.ctx) return;
  const text = sanitizePlain(msg.text, 500);
  if (!text) return;

  const now = Date.now();
  if (ws.lastChatAt && now - ws.lastChatAt < 250) return;
  ws.lastChatAt = now;

  const { room, user } = ws.ctx;
  const message = {
    id: crypto.randomUUID(),
    userId: user.id,
    name: user.name,
    color: user.color,
    text,
    ts: now,
  };

  room.messages.push(message);
  if (room.messages.length > MAX_CHAT_MESSAGES) {
    room.messages.splice(0, room.messages.length - MAX_CHAT_MESSAGES);
  }

  broadcast(room, { type: 'chat', message, serverNow: now });
}

function handleKick(ws, msg) {
  if (!ws.ctx) return;
  const { room, user } = ws.ctx;
  if (!user.isAdmin) {
    sendError(ws, 'NOT_ADMIN', 'Исключать участников может только администратор комнаты.');
    return;
  }

  const targetId = sanitizePlain(msg.userId, 80);
  const target = targetId
    ? Array.from(room.users.entries()).find(([, candidate]) => candidate.id === targetId)
    : null;
  if (!target) {
    sendError(ws, 'USER_NOT_FOUND', 'Участник уже вышел из комнаты.');
    return;
  }

  const [targetWs, targetUser] = target;
  if (targetWs === ws) {
    sendError(ws, 'CANNOT_KICK_SELF', 'Себя исключить нельзя.');
    return;
  }

  if (targetWs.clientId) room.kickedClients.add(targetWs.clientId);
  if (targetWs.uploadToken) {
    uploadTokens.delete(targetWs.uploadToken);
    targetWs.uploadToken = null;
  }
  room.users.delete(targetWs);
  room.buffers.delete(targetWs);
  room.viewerStates.delete(targetWs);
  peerLeft(room,targetWs.ctx.user.id);
  targetWs.ctx = null;

  send(targetWs, {
    type: 'kicked',
    message: 'Администратор исключил вас из комнаты.',
  });
  try {
    targetWs.close(4001, 'kicked');
  } catch {
    /* noop */
  }

  const now = Date.now();
  broadcast(room, { type: 'users', users: roomUsers(room), serverNow: now });
  broadcastViewerStates(room);
  broadcast(room, {
    type: 'system',
    text: `Администратор исключил участника: ${targetUser.name}`,
    ts: now,
  });
  if (room.state.awaitingStart) broadcastPreload(room);
}

function leaveRoom(ws) {
  if (!ws.ctx) return;
  const { room, user } = ws.ctx;
  ws.ctx = null;
  room.buffers.delete(ws);
  room.viewerStates.delete(ws);
  if (ws.uploadToken) {
    uploadTokens.delete(ws.uploadToken);
    ws.uploadToken = null;
  }
  room.users.delete(ws);
  peerLeft(room,user.id);

  if (room.users.size === 0) {
    room.emptyTimer = setTimeout(() => {
      if (room.users.size === 0) {
        rooms.delete(room.code);
        room.messages.length = 0;
        room.buffers.clear();
        room.viewerStates.clear();
      }
    }, EMPTY_ROOM_TTL_MS);
    if (typeof room.emptyTimer.unref === 'function') room.emptyTimer.unref();
    return;
  }

  const now = Date.now();
  broadcast(room, { type: 'users', users: roomUsers(room), serverNow: now });
  broadcastViewerStates(room);
  broadcast(room, { type: 'system', text: `Участник вышел: ${user.name}`, ts: now });
  if (room.state.awaitingStart) {
    broadcastPreload(room);
  }
}

// ---------------------------------------------------------------------------
// Сборка сервера
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((error) => {
    console.error('[http]', error);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Внутренняя ошибка сервера');
    } else {
      res.destroy();
    }
  });
});
// Загрузка больших видео с медленного канала не должна обрываться
// стандартным пятиминутным таймаутом Node.js.
  server.requestTimeout = 0;

const wss = new WebSocketServer({
  server,
  path: '/ws',
  perMessageDeflate: { zlibDeflateOptions: { level: 3 }, serverMaxWindowBits: 12 },
  maxPayload: 24 * 1024,
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.ctx = null;
  ws.lastChatAt = 0;
  ws.lastBufferAt = 0;
  ws.lastViewerAt = 0;
  ws.uploadToken = null;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    try {
      switch (msg.type) {
        case 'join':
          handleJoin(ws, msg);
          break;
        case 'control':
          handleControl(ws, msg).catch((error) => {
            console.error('[ws]', error);
            sendError(ws, 'SERVER_ERROR', 'Что-то пошло не так. Попробуйте ещё раз.');
          });
          break;
        case 'chat':
          handleChat(ws, msg);
          break;
        case 'kick':
          handleKick(ws, msg);
          break;
        case 'signal': signalPeer(ws,msg); break;
        case 'buffer':
          handleBuffer(ws, msg);
          break;
        case 'viewer-state':
          handleViewerState(ws, msg);
          break;
        case 'ping':
          send(ws, { type: 'pong', serverNow: Date.now() });
          break;
        default:
          break;
      }
    } catch (error) {
      console.error('[ws]', error);
      sendError(ws, 'SERVER_ERROR', 'Что-то пошло не так. Попробуйте ещё раз.');
    }
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => {
    /* ошибка соединения приведёт к close */
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* noop */
    }
  }
}, 30000);
heartbeat.unref();
wss.on('close', () => clearInterval(heartbeat));

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Cinecove запущен: http://localhost:${PORT}`);
    if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
      console.log(`Слушает на ${HOST}:${PORT}`);
    }
  });
}

module.exports = { server, wss, rooms };
