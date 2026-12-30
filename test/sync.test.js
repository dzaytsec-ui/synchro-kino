'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const PORT = 4300 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'synchro-kino-uploads-'));

let serverProcess;
let vkMock;

function startVkMock() {
  return new Promise((resolve) => {
    vkMock = http.createServer((request, response) => {
      const requestUrl = new URL(request.url, 'http://127.0.0.1');
      if (requestUrl.pathname !== '/method/video.getOembed') {
        response.writeHead(404);
        response.end();
        return;
      }
      const target = requestUrl.searchParams.get('url') || '';
      const match = /video(-?\d+)_(\d+)/.exec(target);
      if (!match) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { error_code: 100, error_msg: 'Invalid url' } }));
        return;
      }
      const [, ownerId, videoId] = match;
      const title = videoId === '456241864' ? 'VK Звонки' : `Тестовое VK видео ${videoId}`;
      const html = `<iframe src="https://vk.com/video_ext.php?oid=${ownerId}&id=${videoId}&hash=mock_${videoId}&__ref=vk.web2"></iframe>`;
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ response: { html, title, author_name: 'Тест' } }));
    });
    vkMock.listen(0, '127.0.0.1', () => resolve(vkMock.address().port));
  });
}

async function waitForServer(timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${BASE}/healthz`);
      if (response.ok) return;
    } catch {
      /* сервер ещё стартует */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Тестовый сервер не запустился');
}

class Client {
  constructor() {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    this.queue = [];
    this.waiters = [];

    this.ws.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }

      const waiterIndex = this.waiters.findIndex((waiter) => waiter.test(message));
      if (waiterIndex !== -1) {
        const [waiter] = this.waiters.splice(waiterIndex, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        this.queue.push(message);
      }
    });

    this.ws.on('error', () => {
      /* ошибки проверяются через waitFor */
    });
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }

  send(payload) {
    this.ws.send(JSON.stringify(payload));
  }

  waitFor(predicate, timeoutMs = 4000) {
    const index = this.queue.findIndex(predicate);
    if (index !== -1) {
      return Promise.resolve(this.queue.splice(index, 1)[0]);
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        test: predicate,
        resolve,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const position = this.waiters.indexOf(waiter);
        if (position !== -1) this.waiters.splice(position, 1);
        reject(new Error('Не дождались сообщения от сервера'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* noop */
    }
  }
}

before(async () => {
  const vkMockPort = await startVkMock();
  serverProcess = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      UPLOAD_DIR,
      MAX_UPLOAD_MB: '10',
      VK_API_BASE: `http://127.0.0.1:${vkMockPort}`,
    },
    stdio: 'ignore',
  });
  await waitForServer();
});

after(() => {
  if (serverProcess) serverProcess.kill();
  if (vkMock) vkMock.close();
  fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
});

test('статика и healthz отвечают', async () => {
  const health = await fetch(`${BASE}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const page = await fetch(`${BASE}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Cinecove/);
});

test('статика сжимается и кешируется', async () => {
  const script = await fetch(`${BASE}/app.js`, {
    headers: { 'Accept-Encoding': 'br, gzip' },
  });
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('content-encoding'), 'br');
  assert.match(script.headers.get('cache-control'), /immutable/);
  assert.equal(script.headers.get('vary'), 'Accept-Encoding');
  assert.match(await script.text(), /finishPreloadWarmup/);

  const page = await fetch(`${BASE}/`, {
    headers: { 'Accept-Encoding': 'gzip' },
  });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-encoding'), 'gzip');
  assert.match(page.headers.get('cache-control'), /no-cache/);

  const revalidated = await fetch(`${BASE}/`, {
    headers: { 'If-None-Match': page.headers.get('etag') },
  });
  assert.equal(revalidated.status, 304);
});

test('каталоги и поиск Archive.org удалены', async () => {
  for (const pathname of [
    '/api/search?q=test',
    '/api/film?id=test',
    '/api/subtitle?item=test&file=test.srt',
    '/api/poster/test',
  ]) {
    const response = await fetch(`${BASE}${pathname}`);
    assert.equal(response.status, 404, pathname);
  }
});

test('VK-ссылка загружается как официальный embed, синхронизация комнаты работает', async () => {
  const alice = new Client();
  const bob = new Client();

  try {
    await alice.open();
    await bob.open();

    alice.send({ type: 'join', name: 'Аня', room: '' });
    const welcome = await alice.waitFor((message) => message.type === 'welcome');
    const code = welcome.room.code;
    bob.send({ type: 'join', name: 'Боря', room: code });
    await bob.waitFor((message) => message.type === 'welcome');

    alice.send({
      type: 'control',
      action: 'load',
      provider: 'vk',
      url: 'https://vk.com/video-22822305_456241864?list=test',
      videoTitle: 'VK Видео',
      controlId: 'vk-load',
    });
    const loadAtBob = await bob.waitFor(
      (message) => message.type === 'state' && message.action === 'load',
    );
    assert.equal(loadAtBob.state.provider, 'vk');
    assert.equal(
      loadAtBob.state.videoUrl,
      'https://vkvideo.ru/video_ext.php?oid=-22822305&id=456241864&hash=mock_456241864&__ref=vk.web2&js_api=1',
    );
    assert.equal(loadAtBob.state.videoTitle, 'VK Звонки');
    assert.equal(loadAtBob.state.awaitingStart, false);
    assert.equal(loadAtBob.state.versions.length, 0);
    assert.equal(loadAtBob.state.subtitles.length, 0);
    await alice.waitFor((message) => message.type === 'state' && message.controlId === 'vk-load');

    bob.send({ type: 'control', action: 'play', position: 7, controlId: 'vk-play' });
    const playAtAlice = await alice.waitFor(
      (message) => message.type === 'state' && message.action === 'play',
    );
    assert.equal(playAtAlice.state.playing, true);
    assert.equal(playAtAlice.state.position, 7);
    await bob.waitFor((message) => message.type === 'state' && message.controlId === 'vk-play');

    alice.send({ type: 'control', action: 'seek', position: 42, controlId: 'vk-seek' });
    const seekAtBob = await bob.waitFor(
      (message) => message.type === 'state' && message.action === 'seek',
    );
    assert.equal(seekAtBob.state.position, 42);
    assert.equal(seekAtBob.state.provider, 'vk');
    await alice.waitFor((message) => message.type === 'state' && message.controlId === 'vk-seek');

    bob.send({ type: 'control', action: 'pause', position: 43.5, controlId: 'vk-pause' });
    const pauseAtAlice = await alice.waitFor(
      (message) => message.type === 'state' && message.action === 'pause',
    );
    assert.equal(pauseAtAlice.state.playing, false);
    assert.equal(pauseAtAlice.state.position, 43.5);
    await bob.waitFor((message) => message.type === 'state' && message.controlId === 'vk-pause');

    alice.send({
      type: 'control',
      action: 'addVersion',
      label: 'Недоступно',
      videoUrl: 'https://example.com/other.mp4',
    });
    const versionError = await alice.waitFor(
      (message) => message.type === 'error' && message.code === 'VK_VERSION_UNSUPPORTED',
    );
    assert.ok(versionError.message);

    // Варианты ссылки: короткий хвост, vkvideo.ru и z-параметр.
    for (const [index, rawUrl, expected] of [
      [
        1,
        'https://vkvideo.ru/video-22822305_456241864',
        'https://vkvideo.ru/video_ext.php?oid=-22822305&id=456241864&hash=mock_456241864&__ref=vk.web2&js_api=1',
      ],
      [
        2,
        'https://vk.com/video?z=video123_456',
        'https://vkvideo.ru/video_ext.php?oid=123&id=456&hash=mock_456&__ref=vk.web2&js_api=1',
      ],
      [
        3,
        'https://vk.com/video_ext.php?oid=777&id=888&hash=abcdEF12_-&hd=2',
        'https://vkvideo.ru/video_ext.php?oid=777&id=888&hash=mock_888&__ref=vk.web2&js_api=1',
      ],
    ]) {
      alice.send({ type: 'control', action: 'load', provider: 'vk', url: rawUrl, controlId: `vk-variant-${index}` });
      const loaded = await alice.waitFor(
        (message) => message.type === 'state' && message.controlId === `vk-variant-${index}`,
      );
      assert.equal(loaded.state.videoUrl, expected);
    }

    alice.send({
      type: 'control',
      action: 'load',
      provider: 'vk',
      url: 'https://example.com/video-1_2',
      controlId: 'vk-bad',
    });
    const badVk = await alice.waitFor(
      (message) => message.type === 'error' && message.code === 'BAD_VK_URL',
    );
    assert.match(badVk.message, /VK/);
  } finally {
    alice.close();
    bob.close();
  }
});

test('комната создаётся, к ней можно присоединиться, события синхронизируются', async () => {
  const alice = new Client();
  const bob = new Client();

  try {
    await alice.open();
    await bob.open();

    alice.send({ type: 'join', name: 'Аня', room: '' });
    const aliceWelcome = await alice.waitFor((message) => message.type === 'welcome');
    const code = aliceWelcome.room.code;

    assert.match(code, /^[A-Z0-9]{6}$/);
    assert.equal(aliceWelcome.you.name, 'Аня');
    assert.equal(aliceWelcome.room.state.videoUrl, '');
    assert.equal(aliceWelcome.room.users.length, 1);

    bob.send({ type: 'join', name: 'Боря', room: code });
    const bobWelcome = await bob.waitFor((message) => message.type === 'welcome');
    assert.equal(bobWelcome.room.code, code);
    assert.equal(bobWelcome.room.users.length, 2);

    await alice.waitFor((message) => message.type === 'users' && message.users.length === 2);
    const joinNotice = await alice.waitFor((message) => message.type === 'system');
    assert.match(joinNotice.text, /Боря/);

    // Загрузка видео.
    alice.send({
      type: 'control',
      action: 'load',
      videoUrl: 'https://example.com/movie.mp4',
      videoTitle: 'Тестовый фильм',
      controlId: 'load-1',
      subtitles: [
        {
          label: 'Автосубтитры (ASR)',
          language: 'eng',
          hint: 'movie.asr.srt',
          url: 'https://example.com/movie.asr.vtt',
        },
        {
          label: 'Опасные субтитры',
          language: 'rus',
          hint: 'bad.srt',
          url: 'javascript:alert(1)',
        },
      ],
    });

    const loadAtBob = await bob.waitFor((message) => message.type === 'state' && message.action === 'load');
    assert.equal(loadAtBob.state.videoUrl, 'https://example.com/movie.mp4');
    assert.equal(loadAtBob.state.videoTitle, 'Тестовый фильм');
    assert.equal(loadAtBob.state.playing, false);
    assert.equal(loadAtBob.state.position, 0);
    assert.equal(loadAtBob.state.versions.length, 0);
    assert.equal(loadAtBob.state.subtitles.length, 1);
    assert.equal(loadAtBob.state.subtitles[0].label, 'Автосубтитры (ASR)');
    assert.equal(loadAtBob.state.subtitles[0].language, 'eng');

    const loadAtAlice = await alice.waitFor(
      (message) => message.type === 'state' && message.controlId === 'load-1',
    );
    assert.equal(loadAtAlice.action, 'load');

    // Аня запускает воспроизведение.
    alice.send({ type: 'control', action: 'play', position: 12.5, controlId: 'play-1' });
    const playAtBob = await bob.waitFor(
      (message) =>
        message.type === 'state' && message.action === 'play' && message.state.playing === true,
    );
    assert.equal(playAtBob.state.position, 12.5);
    assert.equal(playAtBob.actor.name, 'Аня');
    await alice.waitFor((message) => message.type === 'state' && message.controlId === 'play-1');

    // Боря ставит паузу.
    bob.send({ type: 'control', action: 'pause', position: 14.25, controlId: 'pause-1' });
    const pauseAtAlice = await alice.waitFor(
      (message) =>
        message.type === 'state' && message.action === 'pause' && message.state.playing === false,
    );
    assert.equal(pauseAtAlice.state.position, 14.25);
    assert.equal(pauseAtAlice.actor.name, 'Боря');
    await bob.waitFor((message) => message.type === 'state' && message.controlId === 'pause-1');

    // Боря перематывает.
    bob.send({ type: 'control', action: 'seek', position: 33, controlId: 'seek-1' });
    const seekAtAlice = await alice.waitFor(
      (message) => message.type === 'state' && message.action === 'seek',
    );
    assert.equal(seekAtAlice.state.position, 33);
    await bob.waitFor((message) => message.type === 'state' && message.controlId === 'seek-1');

    // Аня меняет скорость.
    alice.send({ type: 'control', action: 'rate', rate: 1.5, position: 33, controlId: 'rate-1' });
    const rateAtBob = await bob.waitFor(
      (message) => message.type === 'state' && message.action === 'rate',
    );
    assert.equal(rateAtBob.state.rate, 1.5);
    assert.equal(rateAtBob.state.position, 33);
    await alice.waitFor((message) => message.type === 'state' && message.controlId === 'rate-1');

    // Дополнительная озвучка (версия видео). Она не должна сдвигать тайм-код.
    alice.send({
      type: 'control',
      action: 'addVersion',
      label: 'Русский дубляж',
      videoUrl: 'https://example.com/movie-ru.mp4',
    });
    const versionAtBob = await bob.waitFor(
      (message) => message.type === 'state' && message.action === 'addVersion',
    );
    assert.equal(versionAtBob.state.versions.length, 1);
    assert.equal(versionAtBob.state.versions[0].label, 'Русский дубляж');
    assert.equal(versionAtBob.state.versions[0].url, 'https://example.com/movie-ru.mp4');
    assert.equal(versionAtBob.state.updatedAt, rateAtBob.state.updatedAt);

    const versionId = versionAtBob.state.versions[0].id;
    bob.send({ type: 'control', action: 'removeVersion', versionId });
    const removedAtAlice = await alice.waitFor(
      (message) => message.type === 'state' && message.action === 'removeVersion',
    );
    assert.equal(removedAtAlice.state.versions.length, 0);
    assert.equal(removedAtAlice.state.updatedAt, rateAtBob.state.updatedAt);
    await bob.waitFor(
      (message) => message.type === 'state' && message.action === 'removeVersion',
    );

    // Чат.
    alice.send({ type: 'chat', text: 'Привет, Боря!' });
    const chatAtBob = await bob.waitFor(
      (message) => message.type === 'chat' && message.message.text === 'Привет, Боря!',
    );
    assert.equal(chatAtBob.message.name, 'Аня');

    // Опасные ссылки не принимаются.
    alice.send({ type: 'control', action: 'load', videoUrl: 'javascript:alert(1)' });
    const badUrl = await alice.waitFor(
      (message) => message.type === 'error' && message.code === 'BAD_URL',
    );
    assert.match(badUrl.message, /http/);

    alice.send({
      type: 'control',
      action: 'load',
      videoUrl: '/api/media/../server.js',
    });
    const badMediaPath = await alice.waitFor(
      (message) => message.type === 'error' && message.code === 'BAD_URL',
    );
    assert.match(badMediaPath.message, /http/);

    // Несуществующая комната.
    const charlie = new Client();
    await charlie.open();
    charlie.send({ type: 'join', name: 'Чарли', room: 'ZZZZZZ' });
    const missingRoom = await charlie.waitFor(
      (message) => message.type === 'error' && message.code === 'ROOM_NOT_FOUND',
    );
    assert.match(missingRoom.message, /комнат/i);
    charlie.close();
  } finally {
    alice.close();
    bob.close();
  }
});

test('загрузка файла ждёт буфер у всех участников перед стартом', async () => {
  const alice = new Client();
  const bob = new Client();

  try {
    await alice.open();
    await bob.open();

    alice.send({ type: 'join', name: 'Аня', room: '' });
    const welcome = await alice.waitFor((message) => message.type === 'welcome');
    const code = welcome.room.code;
    assert.ok(welcome.uploadToken);

    bob.send({ type: 'join', name: 'Боря', room: code });
    await bob.waitFor((message) => message.type === 'welcome');

    const unauthorized = await fetch(
      `${BASE}/api/upload?token=wrong&name=clip.mp4`,
      { method: 'POST', body: Buffer.from('x') },
    );
    assert.equal(unauthorized.status, 401);

    const uploadResponse = await fetch(
      `${BASE}/api/upload?token=${encodeURIComponent(welcome.uploadToken)}&name=clip.mp4`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'video/mp4' },
        body: Buffer.from('0123456789abcdef'),
      },
    );
    assert.equal(uploadResponse.status, 200);
    const uploaded = await uploadResponse.json();
    assert.match(uploaded.url, /^\/api\/media\/[0-9a-f-]{36}\.mp4$/);

    const rangeResponse = await fetch(`${BASE}${uploaded.url}`, {
      headers: { Range: 'bytes=0-3' },
    });
    assert.equal(rangeResponse.status, 206);
    assert.equal(rangeResponse.headers.get('accept-ranges'), 'bytes');
    assert.equal(await rangeResponse.text(), '0123');

    const mkvResponse = await fetch(
      `${BASE}/api/upload?token=${encodeURIComponent(welcome.uploadToken)}&name=clip.mkv`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'video/x-matroska' },
        body: Buffer.from('mkv-data'),
      },
    );
    assert.equal(mkvResponse.status, 200);
    const mkvUploaded = await mkvResponse.json();
    assert.match(mkvUploaded.url, /\.mkv$/);
    const mkvRange = await fetch(`${BASE}${mkvUploaded.url}`, {
      headers: { Range: 'bytes=0-2' },
    });
    assert.equal(mkvRange.status, 206);
    assert.match(mkvRange.headers.get('content-type'), /video\/x-matroska/);
    assert.equal(await mkvRange.text(), 'mkv');

    alice.send({
      type: 'control',
      action: 'load',
      videoUrl: uploaded.url,
      videoTitle: 'Моё видео',
    });
    const loadAtBob = await bob.waitFor(
      (message) => message.type === 'state' && message.action === 'load',
    );
    assert.equal(loadAtBob.state.awaitingStart, true);
    assert.equal(loadAtBob.state.videoUrl, uploaded.url);

    alice.send({ type: 'control', action: 'play', position: 0, controlId: 'early-play' });
    const notReady = await alice.waitFor(
      (message) => message.type === 'error' && message.code === 'NOT_READY',
    );
    assert.match(notReady.message, /загруж/i);

    bob.send({
      type: 'buffer',
      videoUrl: uploaded.url,
      ahead: 16,
      target: 15,
      ready: true,
    });
    const bobReady = await bob.waitFor(
      (message) =>
        message.type === 'preload' &&
        message.users.some((user) => user.name === 'Боря' && user.ready),
    );
    assert.equal(bobReady.allReady, false);

    alice.send({
      type: 'buffer',
      videoUrl: uploaded.url,
      ahead: 15,
      target: 15,
      ready: true,
    });
    const allReady = await alice.waitFor(
      (message) => message.type === 'preload' && message.allReady === true,
    );
    assert.equal(allReady.videoUrl, uploaded.url);

    alice.send({ type: 'control', action: 'play', position: 0, controlId: 'start' });
    const startedAtBob = await bob.waitFor(
      (message) =>
        message.type === 'state' &&
        message.action === 'play' &&
        message.state.playing === true,
    );
    assert.equal(startedAtBob.state.awaitingStart, false);

    alice.send({
      type: 'control',
      action: 'load',
      videoUrl: mkvUploaded.url,
      videoTitle: 'MKV',
    });
    const mkvLoadAtBob = await bob.waitFor(
      (message) =>
        message.type === 'state' &&
        message.action === 'load' &&
        message.state.videoUrl === mkvUploaded.url,
    );
    assert.equal(mkvLoadAtBob.state.awaitingStart, true);
  } finally {
    alice.close();
    bob.close();
  }
});

test('статусы зрителей приходят отдельно от глобального состояния и сбрасываются при новом фильме', async () => {
  const alice = new Client();
  const bob = new Client();

  try {
    await alice.open();
    await bob.open();

    alice.send({ type: 'join', name: 'Аня', room: '' });
    const aliceWelcome = await alice.waitFor((message) => message.type === 'welcome');
    const code = aliceWelcome.room.code;
    assert.ok(Array.isArray(aliceWelcome.room.viewerStates));

    bob.send({ type: 'join', name: 'Боря', room: code });
    const bobWelcome = await bob.waitFor((message) => message.type === 'welcome');

    alice.send({ type: 'viewer-state', active: true, playing: true, position: 5053.4 });
    const playingAtBob = await bob.waitFor(
      (message) =>
        message.type === 'viewer-states' &&
        message.states.some((state) => state.id === aliceWelcome.you.id && state.active),
    );
    const aliceState = playingAtBob.states.find((state) => state.id === aliceWelcome.you.id);
    assert.equal(aliceState.playing, true);
    assert.equal(aliceState.position, 5053.4);
    const bobState = playingAtBob.states.find((state) => state.id === bobWelcome.you.id);
    assert.equal(bobState.active, false);

    bob.send({ type: 'viewer-state', active: true, playing: false, position: 5038 });
    const pausedAtAlice = await alice.waitFor(
      (message) =>
        message.type === 'viewer-states' &&
        message.states.some((state) => state.id === bobWelcome.you.id && state.active),
    );
    assert.equal(
      pausedAtAlice.states.find((state) => state.id === bobWelcome.you.id).playing,
      false,
    );

    alice.send({
      type: 'control',
      action: 'load',
      videoUrl: 'https://example.com/another-film.mp4',
      videoTitle: 'Другой фильм',
      controlId: 'viewer-reset-load',
    });
    await alice.waitFor((message) => message.type === 'state' && message.controlId === 'viewer-reset-load');
    const cleared = await bob.waitFor(
      (message) =>
        message.type === 'viewer-states' &&
        message.states.length === 2 &&
        message.states.every((state) => state.active === false),
    );
    assert.equal(cleared.states.length, 2);
  } finally {
    alice.close();
    bob.close();
  }
});

test('создатель комнаты становится админом и может исключать участников', async () => {
  const alice = new Client();
  const bob = new Client();
  let bobRejoin;
  let aliceAgain;

  try {
    await alice.open();
    await bob.open();

    alice.send({ type: 'join', name: 'Аня', room: '', clientId: 'admin-client-test' });
    const aliceWelcome = await alice.waitFor((message) => message.type === 'welcome');
    assert.equal(aliceWelcome.you.isAdmin, true);
    assert.equal(typeof aliceWelcome.hostKey, 'string');
    assert.ok(aliceWelcome.hostKey.length > 20);
    const code = aliceWelcome.room.code;
    assert.equal(
      aliceWelcome.room.users.find((user) => user.id === aliceWelcome.you.id).isAdmin,
      true,
    );

    bob.send({ type: 'join', name: 'Боря', room: code, clientId: 'guest-client-test' });
    const bobWelcome = await bob.waitFor((message) => message.type === 'welcome');
    assert.equal(bobWelcome.you.isAdmin, false);
    assert.equal(bobWelcome.hostKey, null);

    bob.send({ type: 'kick', userId: aliceWelcome.you.id });
    const forbidden = await bob.waitFor(
      (message) => message.type === 'error' && message.code === 'NOT_ADMIN',
    );
    assert.match(forbidden.message, /администратор/i);

    alice.send({ type: 'kick', userId: bobWelcome.you.id });
    const kicked = await bob.waitFor((message) => message.type === 'kicked');
    assert.match(kicked.message, /исключил/i);
    const afterKick = await alice.waitFor(
      (message) => message.type === 'users' && message.users.length === 1,
    );
    assert.equal(afterKick.users[0].id, aliceWelcome.you.id);

    bobRejoin = new Client();
    await bobRejoin.open();
    bobRejoin.send({
      type: 'join',
      name: 'Боря',
      room: code,
      clientId: 'guest-client-test',
    });
    const denied = await bobRejoin.waitFor(
      (message) => message.type === 'error' && message.code === 'KICKED',
    );
    assert.match(denied.message, /исключил/i);

    aliceAgain = new Client();
    await aliceAgain.open();
    aliceAgain.send({
      type: 'join',
      name: 'Аня',
      room: code,
      clientId: 'admin-client-test',
      hostKey: aliceWelcome.hostKey,
    });
    const aliceAgainWelcome = await aliceAgain.waitFor((message) => message.type === 'welcome');
    assert.equal(aliceAgainWelcome.you.isAdmin, true);
    assert.equal(aliceAgainWelcome.hostKey, aliceWelcome.hostKey);
  } finally {
    alice.close();
    bob.close();
    if (bobRejoin) bobRejoin.close();
    if (aliceAgain) aliceAgain.close();
  }
});

test('peer: доступ внутри комнаты, пауза ниже 10 с, продолжение при 15 с и выход ведущего', async () => {
  const host = new Client(), guest = new Client(), outsider = new Client();
  const join = async (client,room='') => {
    if (client.ws.readyState !== WebSocket.OPEN) await client.open();
    client.send({type:'join', name:'Зритель',room});
    return client.waitFor(m=>m.type==='welcome');
  };
  try {
    const h = await join(host);
    const g = await join(guest,h.room.code);
    await join(outsider);
    host.send({type:'control',action:'load',provider:'peer',size:80*1024**3,mime:'video/mp4',videoTitle:'Тест'});
    const next = async action => (await guest.waitFor(m=>m.type==='state' && m.action===action)).state;
    const load = await next('load');
    assert.equal(load.peer.host,h.you.id);
    assert.equal(load.peer.size,80*1024**3);
    const videoUrl = load.videoUrl;
    const signal = {type:'signal',videoUrl,to:h.you.id,signal:{candidate:'test'}};
    outsider.send(signal);
    guest.send(signal);
    assert.equal((await host.waitFor(m=>m.type==='signal')).from,g.you.id);
    const report = (client,state,ahead) => client.send({type:'buffer',videoUrl,revision:state.revision,ahead,target:15,ready:ahead>=15});
    report(host,load,15);
    report(guest,load,15);
    await guest.waitFor(m=>m.type==='preload' && m.allReady);
    host.send({type:'control',action:'play',position:0});
    const play = await next('play');
    report(guest,play,10);
    await new Promise(resolve=>setTimeout(resolve,200));
    report(guest,play,9.9);
    const held = await next('pause');
    assert.ok(held.awaitingStart && held.peer.resume && !held.playing);
    report(host,held,15);
    report(guest,held,14);
    await guest.waitFor(m=>m.type==='preload' && m.users.some(u=>u.ahead===14));
    await new Promise(resolve=>setTimeout(resolve,200));
    report(guest,held,15);
    const resumed = await next('play');
    assert.ok(resumed.playing && !resumed.awaitingStart);
    assert.equal(resumed.position,held.position);
    host.send({type:'control',action:'pause',position:5});
    const manual = await next('pause');
    assert.equal(manual.peer.resume,false);
    report(host,manual,15);
    report(guest,manual,15);
    host.close();
    assert.equal((await next('load')).videoUrl,'');
    assert.ok(!guest.queue.some(m=>m.type==='state' && m.action==='play'));
  } finally { host.close(); guest.close(); outsider.close(); }
});

test('диагностика трансляции обновляется на паузе и сбрасывается при смене фильма', async () => {
  const host = new Client(), guest = new Client();
  try {
    await Promise.all([host.open(),guest.open()]);
    host.send({type:'join',name:'Ведущий',room:''});
    const {room} = await host.waitFor(m=>m.type==='welcome');
    guest.send({type:'join',name:'Зритель',room:room.code});
    const {you} = await guest.waitFor(m=>m.type==='welcome');
    host.send({type:'control',action:'load',provider:'peer',size:1024,mime:'video/mp4'});
    const {state} = await guest.waitFor(m=>m.type==='state');
    const report = diagnostics => guest.send({type:'viewer-state',videoUrl:state.videoUrl,diagnostics});
    const read = async status => {
      const row = m=>m.states.find(v=>v.id===you.id);
      const event = await host.waitFor(m=>m.type==='viewer-states' && row(m)?.diagnostics?.status===status);
      return row(event).diagnostics;
    };
    report({status:'connected',speed:22.3,ahead:12.5});
    const sample = await read('connected');
    assert.equal(sample.speed,22.3);
    assert.equal(sample.ahead,12.5);
    await new Promise(resolve=>setTimeout(resolve,200));
    report({status:'failed',speed:-3,ahead:null});
    assert.equal((await read('failed')).speed,0);
    host.send({type:'control',action:'load',videoUrl:'https://example.com/movie.mp4'});
    await host.waitFor(m=>m.type==='state' && m.state.videoUrl==='https://example.com/movie.mp4');
    const latest = await guest.waitFor(m=>m.type==='state' && !m.state.peer);
    assert.equal(latest.state.provider,'native');
    assert.equal((await host.waitFor(m=>m.type==='viewer-states' && m.serverNow>=latest.serverNow)).states.some(v=>v.diagnostics),false);
  } finally {host.close();guest.close();}
});
