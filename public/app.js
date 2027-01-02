(() => {
  'use strict';

  const peers = createFileStream(sendRaw, message => toast(message, 'error'), () => {
    if (!state.roomState?.peer) return;
    cancelPreloadWarmup();
    state.loadedUrl = null;
    applyServerState('load');
    reportViewerStatus(true);
  });
  const NAME_KEY = 'synchro-kino:name';
  const SUBTITLE_STYLE_KEY = 'synchro-kino:subtitle-style';
  const ROOM_CODE_RE = /^[A-Z0-9]{4,8}$/;
  const MAX_MESSAGES = 200;
  const PRELOAD_SECONDS = 15;
  const HOST_KEY_PREFIX = 'synchro-kino:host-key:';
  const CLIENT_ID_KEY = 'synchro-kino:client-id';

  const $ = (id) => document.getElementById(id);

  const els = {
    landing: $('landing'),
    room: $('room'),
    joinForm: $('join-form'),
    nameInput: $('name-input'),
    codeInput: $('code-input'),
    submitBtn: $('submit-btn'),
    joinError: $('join-error'),

    homeLink: $('home-link'),
    roomCode: $('room-code'),
    copyCodeBtn: $('copy-code-btn'),
    avatars: $('avatars'),
    presenceLabel: $('presence-label'),
    connectionBadge: $('connection-badge'),
    leaveBtn: $('leave-btn'),

    video: $('video'),
    videoStage: document.querySelector('.video-stage'),
    videoControls: $('video-controls'),
    vcPlay: $('vc-play'),
    vcCurrent: $('vc-current'),
    vcProgress: $('vc-progress'),
    vcDuration: $('vc-duration'),
    vcMute: $('vc-mute'),
    vcVolume: $('vc-volume'),
    vcFullscreen: $('vc-fullscreen'),
    playerPlaceholder: $('player-placeholder'),
    tapToPlay: $('tap-to-play'),
    bufferingOverlay: $('buffering-overlay'),
    bufferingText: $('buffering-text'),
    preloadOverlay: $('preload-overlay'),
    preloadStatus: $('preload-status'),
    preloadUsers: $('preload-users'),
    preloadStartBtn: $('preload-start-btn'),
    videoTitle: $('video-title'),
    syncDot: $('sync-dot'),
    playState: $('play-state'),
    speedSelect: $('speed-select'),
    cueStyle: $('cue-style'),
    tracksBtn: $('tracks-btn'),
    tracksCloseBtn: $('tracks-close-btn'),
    tracksPanel: $('tracks-panel'),
    versionOptions: $('version-options'),
    versionForm: $('version-form'),
    versionLabel: $('version-label'),
    versionUrl: $('version-url'),
    subtitleOptions: $('subtitle-options'),
    subtitleUpload: $('subtitle-upload'),
    subtitleUploadLabel: $('subtitle-upload-label'),
    subtitleSize: $('subtitle-size'),
    subtitleSizeValue: $('subtitle-size-value'),
    subtitleColor: $('subtitle-color'),
    subtitleBg: $('subtitle-bg'),
    subtitleBgValue: $('subtitle-bg-value'),
    subtitleOutline: $('subtitle-outline'),
    subtitleFont: $('subtitle-font'),

    tabButtons: Array.from(document.querySelectorAll('.tab[data-tab]')),
    tabs: document.querySelector('.tabs'),
    tabLibrary: $('tab-library'),
    tabChat: $('tab-chat'),
    chatUnread: $('chat-unread'),

    vkForm: $('vk-form'),
    vkUrl: $('vk-url'),
    urlForm: $('url-form'),
    urlInput: $('url-input'),
    uploadTitle: $('upload-title'),
    uploadFile: $('upload-file'),

    chatLog: $('chat-log'),
    chatForm: $('chat-form'),
    chatInput: $('chat-input'),

    toast: $('toast'),
    viewersCount: $('viewers-count'),
    viewersList: $('viewer-list'),
  };

  const state = {
    phase: 'landing', // landing | connecting | room | reconnecting
    ws: null,
    intentionalClose: false,
    pendingJoin: null, // { name, code }
    joined: false,
    roomCode: null,
    you: null,
    clientId: readOrCreateClientId(),
    roomState: null,
    users: [],
    viewerStates: new Map(),
    lastViewerReport: { key: '', at: 0 },
    controlsIdleTimer: null,
    scrubbing: false,
    messages: [],
    serverOffset: 0,
    clockReady: false,
    loadedUrl: null,
    activeTab: 'library',
    unread: 0,
    pendingControls: new Set(),
    awaitingGesture: false,
    reconnectAttempt: 0,
    reconnectTimer: null,
    programmaticSeekTarget: null,
    seekToken: 0,
    primaryVideoUrl: null,
    activeVersionId: 'primary',
    loadingSource: false,
    preload: {
      awaitingStart: false,
      threshold: PRELOAD_SECONDS,
      allReady: false,
      videoUrl: '',
      users: [],
    },
    preloadPending: false,
    lastBufferReportAt: 0,
    bufferWarmup: false,
    preWarmupMuted: false,
    volume: 1,
    bufferWarmupBlocked: false,
    subtitleTracks: [],
    activeSubtitleId: null,
    customSubtitles: [],
    subtitleStyle: {
      size: 24,
      color: '#ffffff',
      background: 55,
      outline: true,
      font: 'sans',
    },
    vk: {
      player: null,
      iframe: null,
      loadedUrl: '',
      loadingUrl: '',
      loadToken: 0,
      scriptPromise: null,
      ready: false,
      loadError: false,
      adPlaying: false,
      observedTime: null,
      observedAt: 0,
      applyingSeekUntil: 0,
      applyingRemoteUntil: 0,
      playGraceUntil: 0,
      initTimer: null,
    },
  };

  let toastTimer = null;
  let textTrackTimer = null;

  // -------------------------------------------------------------------------
  // Мелкие помощники
  // -------------------------------------------------------------------------

  function makeId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normalizeCode(value) {
    return String(value || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8);
  }

  function plural(count, forms) {
    const abs = Math.abs(count) % 100;
    const last = abs % 10;
    if (abs > 10 && abs < 20) return forms[2];
    if (last > 1 && last < 5) return forms[1];
    if (last === 1) return forms[0];
    return forms[2];
  }

  function formatTime(value) {
    const total = Math.max(0, Math.floor(Number(value) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function formatTimecode(value) {
    const total = Math.max(0, Math.floor(Number(value) || 0));
    const hours = String(Math.floor(total / 3600)).padStart(2, '0');
    const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
    const seconds = String(total % 60).padStart(2, '0');
    return `${hours}:${minutes}:${seconds}`;
  }

  function normalizeViewerStates(states) {
    const result = new Map();
    if (!Array.isArray(states)) return result;
    for (const item of states) {
      if (!item || typeof item.id !== 'string') continue;
      const position = Number(item.position);
      result.set(item.id, {
        id: item.id,
        diagnostics: item.diagnostics,
        updatedAt: item.updatedAt,
        active: item.active === true,
        playing: item.active === true && item.playing === true,
        position: Number.isFinite(position) ? Math.max(0, position) : 0,
      });
    }
    return result;
  }

  function formatClock(timestamp) {
    const date = new Date(Number(timestamp) || Date.now());
    try {
      return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }
  }

  function initials(name) {
    const parts = String(name || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parts.length === 0) return '?';
    return parts
      .slice(0, 2)
      .map((part) => Array.from(part)[0] || '')
      .join('')
      .toUpperCase();
  }

  function toast(message, kind = 'info') {
    els.toast.textContent = message;
    els.toast.className = kind === 'error' ? 'toast toast--error' : 'toast';
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, message.length > 90 ? 6500 : 4200);
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  // -------------------------------------------------------------------------
  // Версии озвучки, субтитры и их оформление
  // -------------------------------------------------------------------------

  const SUBTITLE_DEFAULTS = {
    size: 24,
    color: '#ffffff',
    background: 55,
    outline: true,
    font: 'sans',
  };

  function isVkRoom() {
    return Boolean(state.roomState && state.roomState.provider === 'vk');
  }

  function isLoopbackHost() {
    const host = location.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  }

  function vkLoopbackAlias() {
    return `http://lvh.me${location.port ? `:${location.port}` : ''}/`;
  }

  function effectiveVideoUrl() {
    const roomState = state.roomState;
    if (!roomState || !roomState.videoUrl) return '';
    if (state.activeVersionId !== 'primary') {
      const version = roomState.versions.find((entry) => entry.id === state.activeVersionId);
      if (version) return version.url;
    }
    return roomState.videoUrl;
  }

  function getActiveVersion() {
    const roomState = state.roomState;
    if (!roomState || state.activeVersionId === 'primary') return null;
    return roomState.versions.find((entry) => entry.id === state.activeVersionId) || null;
  }

  function isUploadedMediaUrl(value) {
    return (
      typeof value === 'string' &&
      (value.startsWith('/api/media/') || value.startsWith('/api/media-audio/'))
    );
  }

  function normalizePreload(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const users = Array.isArray(source.users)
      ? source.users
          .filter(
            (user) =>
              user &&
              typeof user.id === 'string' &&
              typeof user.name === 'string' &&
              typeof user.color === 'string',
          )
          .map((user) => ({
            id: user.id,
            name: user.name,
            color: user.color,
            ahead: Math.max(0, Number(user.ahead) || 0),
            target: Math.max(0.1, Number(user.target) || PRELOAD_SECONDS),
            ready: Boolean(user.ready),
          }))
      : [];

    return {
      awaitingStart: Boolean(source.awaitingStart),
      threshold:
        Number.isFinite(Number(source.threshold)) && Number(source.threshold) > 0
          ? Number(source.threshold)
          : PRELOAD_SECONDS,
      allReady: Boolean(source.allReady),
      videoUrl: typeof source.videoUrl === 'string' ? source.videoUrl : '',
      users,
    };
  }

  function loadSubtitleStyle() {
    try {
      const raw = JSON.parse(localStorage.getItem(SUBTITLE_STYLE_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        const size = Number(raw.size);
        const background = Number(raw.background);
        return {
          size: Number.isFinite(size) ? clamp(Math.round(size), 16, 48) : SUBTITLE_DEFAULTS.size,
          color: /^#[0-9a-f]{6}$/i.test(String(raw.color || ''))
            ? raw.color
            : SUBTITLE_DEFAULTS.color,
          background: Number.isFinite(background)
            ? clamp(Math.round(background), 0, 100)
            : SUBTITLE_DEFAULTS.background,
          outline: raw.outline !== false,
          font: ['sans', 'serif', 'mono'].includes(raw.font) ? raw.font : SUBTITLE_DEFAULTS.font,
        };
      }
    } catch {
      /* noop */
    }
    return { ...SUBTITLE_DEFAULTS };
  }

  function saveSubtitleStyle() {
    try {
      localStorage.setItem(SUBTITLE_STYLE_KEY, JSON.stringify(state.subtitleStyle));
    } catch {
      /* noop */
    }
  }

  function readOrCreateClientId() {
    try {
      const saved = sessionStorage.getItem(CLIENT_ID_KEY);
      if (saved && saved.length <= 80) return saved;
      const created =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      sessionStorage.setItem(CLIENT_ID_KEY, created);
      return created;
    } catch {
      return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
  }

  function loadHostKey(code) {
    if (!code) return '';
    try {
      return localStorage.getItem(HOST_KEY_PREFIX + code) || '';
    } catch {
      return '';
    }
  }

  function saveHostKey(code, key) {
    if (!code || typeof key !== 'string' || !key) return;
    try {
      localStorage.setItem(HOST_KEY_PREFIX + code, key);
    } catch {
      /* noop */
    }
  }

  function applySubtitleStyle() {
    const style = state.subtitleStyle;
    const fonts = {
      sans: '"Segoe UI", system-ui, Arial, sans-serif',
      serif: '"Palatino Linotype", "Book Antiqua", Georgia, serif',
      mono: '"Cascadia Mono", Consolas, "Liberation Mono", monospace',
    };
    const shadow = style.outline
      ? '0 0 2px #000, 0 0 5px #000, 0 1px 3px rgba(0, 0, 0, 0.85)'
      : 'none';
    const alpha = Math.round((style.background / 100) * 100) / 100;

    els.cueStyle.textContent = `video::cue {
      color: ${style.color};
      background-color: rgba(0, 0, 0, ${alpha});
      font-size: ${style.size}px;
      font-family: ${fonts[style.font] || fonts.sans};
      font-weight: 600;
      line-height: 1.35;
      text-shadow: ${shadow};
    }`;

    els.subtitleSize.value = String(style.size);
    els.subtitleSizeValue.textContent = `${style.size}px`;
    els.subtitleColor.value = style.color;
    els.subtitleBg.value = String(style.background);
    els.subtitleBgValue.textContent = `${style.background}%`;
    els.subtitleOutline.checked = Boolean(style.outline);
    els.subtitleFont.value = style.font;
  }

  function readSubtitleStyleControls() {
    state.subtitleStyle = {
      size: clamp(Number(els.subtitleSize.value) || SUBTITLE_DEFAULTS.size, 16, 48),
      color: /^#[0-9a-f]{6}$/i.test(els.subtitleColor.value)
        ? els.subtitleColor.value
        : SUBTITLE_DEFAULTS.color,
      background: clamp(Number(els.subtitleBg.value) || 0, 0, 100),
      outline: els.subtitleOutline.checked,
      font: ['sans', 'serif', 'mono'].includes(els.subtitleFont.value)
        ? els.subtitleFont.value
        : SUBTITLE_DEFAULTS.font,
    };
    applySubtitleStyle();
    saveSubtitleStyle();
  }

  function decodeSubtitleBytes(buffer) {
    let text = '';
    try {
      text = new TextDecoder('utf-8').decode(buffer);
    } catch {
      text = '';
    }
    if (text.includes('\uFFFD')) {
      try {
        const fallback = new TextDecoder('windows-1251').decode(buffer);
        if (fallback) text = fallback;
      } catch {
        /* noop */
      }
    }
    return text;
  }

  function toVtt(text) {
    const normalized = String(text || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n');
    if (/^WEBVTT/i.test(normalized.trimStart())) return normalized;
    const converted = normalized.replace(
      /(\d{1,3}:\d{2}:\d{2}),(\d{1,3})/g,
      (_, time, fraction) => `${time}.${fraction.padEnd(3, '0').slice(0, 3)}`,
    );
    return `WEBVTT\n\n${converted}`;
  }

  function clearCustomSubtitles() {
    for (const subtitle of state.customSubtitles) {
      if (subtitle.blobUrl) {
        try {
          URL.revokeObjectURL(subtitle.blobUrl);
        } catch {
          /* noop */
        }
      }
    }
    state.customSubtitles = [];
    if (state.activeSubtitleId && String(state.activeSubtitleId).startsWith('upload:')) {
      state.activeSubtitleId = null;
    }
  }

  // -------------------------------------------------------------------------
  // Вход в комнату
  // -------------------------------------------------------------------------

  function updateSubmitLabel() {
    if (els.submitBtn.disabled) return;
    const code = normalizeCode(els.codeInput.value);
    els.submitBtn.textContent = code ? 'Войти в комнату' : 'Создать комнату';
  }

  function setJoinBusy(busy, label) {
    els.submitBtn.disabled = busy;
    if (busy) {
      els.submitBtn.textContent = label || 'Подключаемся…';
    } else {
      updateSubmitLabel();
    }
  }

  function showJoinError(message) {
    els.joinError.textContent = message;
    els.joinError.hidden = false;
  }

  function hideJoinError() {
    els.joinError.hidden = true;
    els.joinError.textContent = '';
  }

  function onSubmitJoin(event) {
    event.preventDefault();
    if (state.phase === 'connecting' || state.joined) return;

    hideJoinError();
    const name = els.nameInput.value.trim().replace(/\s+/g, ' ').slice(0, 24);
    if (!name) {
      showJoinError('Введите имя — другу должно быть понятно, кто вы.');
      els.nameInput.focus();
      return;
    }

    const code = normalizeCode(els.codeInput.value);
    if (code && !ROOM_CODE_RE.test(code)) {
      showJoinError('Код комнаты — 4–8 латинских букв или цифр.');
      els.codeInput.focus();
      return;
    }
    els.codeInput.value = code;

    try {
      localStorage.setItem(NAME_KEY, name);
    } catch {
      /* приватный режим — не страшно */
    }

    state.pendingJoin = { name, code };
    state.reconnectAttempt = 0;
    state.phase = 'connecting';
    setJoinBusy(true, 'Подключаемся…');
    updateConnectionBadge();
    connectSocket();
  }

  // -------------------------------------------------------------------------
  // WebSocket
  // -------------------------------------------------------------------------

  function sendRaw(payload) {
    const ws = state.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function sendControl(payload) {
    const controlId = makeId();
    if (!sendRaw({ type: 'control', controlId, ...payload })) return false;
    state.pendingControls.add(controlId);
    setTimeout(() => state.pendingControls.delete(controlId), 5000);
    return true;
  }

  function connectSocket() {
    const existing = state.ws;
    if (
      existing &&
      (existing.readyState === WebSocket.CONNECTING || existing.readyState === WebSocket.OPEN)
    ) {
      return;
    }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(`${protocol}//${location.host}/ws`);
    } catch {
      handleConnectFailure();
      return;
    }

    state.ws = ws;
    state.intentionalClose = false;
    updateConnectionBadge();

    ws.addEventListener('open', () => {
      if (state.ws !== ws || !state.pendingJoin) return;
      const roomCode = state.pendingJoin.code || '';
      ws.send(
        JSON.stringify({
          type: 'join',
          name: state.pendingJoin.name,
          room: roomCode,
          clientId: state.clientId,
          hostKey: loadHostKey(roomCode),
        }),
      );
    });

    ws.addEventListener('message', (event) => {
      if (state.ws !== ws) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      handleServerMessage(message);
    });

    ws.addEventListener('close', () => {
      if (state.ws !== ws) return;
      state.ws = null;
      if (state.intentionalClose) {
        state.intentionalClose = false;
        return;
      }
      handleSocketClosed();
    });

    ws.addEventListener('error', () => {
      /* close придёт следом */
    });
  }

  function handleConnectFailure() {
    if (state.phase === 'reconnecting') {
      updateConnectionBadge();
      scheduleReconnect();
      return;
    }
    if (state.phase === 'connecting') {
      state.phase = 'landing';
      state.pendingJoin = null;
      setJoinBusy(false);
      showJoinError('Не удалось подключиться к серверу. Проверьте, что сайт запущен, и попробуйте снова.');
      updateConnectionBadge();
    }
  }

  function handleSocketClosed() {
    if (state.joined || state.phase === 'room') {
      state.joined = false;
      state.phase = 'reconnecting';
      state.awaitingGesture = false;
      cancelPreloadWarmup();
      state.trackKey=null;
    pictures.select(null);
    peers.reset();
      if (state.roomState?.peer) clearPlayer();
      hideTapOverlay();
      updateConnectionBadge();
      updateRoomDisplay();
      updatePreloadOverlay();
      scheduleReconnect();
      return;
    }
    if (state.phase === 'reconnecting') {
      updateConnectionBadge();
      scheduleReconnect();
      return;
    }
    if (state.phase === 'connecting') {
      state.phase = 'landing';
      state.pendingJoin = null;
      setJoinBusy(false);
      showJoinError('Не удалось подключиться к серверу. Проверьте, что сайт запущен, и попробуйте снова.');
      updateConnectionBadge();
    }
  }

  function scheduleReconnect() {
    if (!state.pendingJoin || state.phase !== 'reconnecting') return;
    if (state.reconnectTimer) return;

    state.reconnectAttempt += 1;
    const delay = Math.min(8000, 1000 * 2 ** Math.min(state.reconnectAttempt - 1, 3));
    updateConnectionBadge();

    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      if (state.phase !== 'reconnecting') return;
      connectSocket();
    }, delay);
  }

  function handleServerMessage(message) {
    if (!message || typeof message !== 'object') return;
    updateClock(message.serverNow);

    switch (message.type) {
      case 'welcome':
        onWelcome(message);
        break;
      case 'signal': peers.receive(message); break;
      case 'users':
        onUsers(message);
        break;
      case 'viewer-states':
        onViewerStates(message);
        break;
      case 'state':
        onState(message);
        break;
      case 'preload':
        state.preload = normalizePreload(message);
        updatePreloadOverlay();
        break;
      case 'chat':
        onChatMessage(message);
        break;
      case 'system':
        onSystemMessage(message);
        break;
      case 'error':
        onServerError(message);
        break;
      case 'kicked':
        if (state.phase === 'room' || state.phase === 'reconnecting') {
          leaveToLanding({
            errorText:
              typeof message.message === 'string' && message.message
                ? message.message
                : 'Администратор исключил вас из комнаты.',
          });
        }
        break;
      case 'pong':
      default:
        break;
    }
  }

  function onServerError(message) {
    const text =
      typeof message.message === 'string' && message.message
        ? message.message
        : 'Не удалось выполнить действие.';

    if (message.code === 'NOT_READY') {
      state.preloadPending = false;
      state.pendingControls.clear();
      try {
        els.video.pause();
      } catch {
        /* noop */
      }
      updatePreloadOverlay();
    }
    if (
      message.code === 'BAD_VK_URL' ||
      message.code === 'VK_VIDEO_UNAVAILABLE' ||
      message.code === 'VK_VERSION_UNSUPPORTED'
    ) {
      state.pendingControls.clear();
    }

    // Ошибка входа или переподключения (комната не найдена / переполнена / вход запрещён).
    if (
      message.code === 'ROOM_NOT_FOUND' ||
      message.code === 'ROOM_FULL' ||
      message.code === 'KICKED'
    ) {
      if (state.phase === 'room' || state.phase === 'reconnecting') {
        leaveToLanding({ errorText: text, keepCode: true });
        return;
      }

      if (state.phase === 'connecting') {
        const ws = state.ws;
        state.ws = null;
        if (ws) {
          try {
            ws.close(1000, 'join error');
          } catch {
            /* noop */
          }
        }
        state.phase = 'landing';
        state.pendingJoin = null;
        setJoinBusy(false);
        updateConnectionBadge();
        showJoinError(text);
        return;
      }
    }

    toast(text, 'error');
  }

  // -------------------------------------------------------------------------
  // Время и состояние комнаты
  // -------------------------------------------------------------------------

  function updateClock(serverNow, force = false) {
    const value = Number(serverNow);
    if (!Number.isFinite(value)) return;
    const measured = value - Date.now();
    if (force || !state.clockReady) {
      state.serverOffset = measured;
      state.clockReady = true;
      return;
    }
    state.serverOffset = state.serverOffset * 0.8 + measured * 0.2;
  }

  function expectedPosition(roomState) {
    if (!roomState) return 0;
    const base = Number(roomState.position) || 0;
    if (!roomState.playing) return Math.max(0, base);
    const serverNow = Date.now() + state.serverOffset;
    const elapsedSeconds = Math.max(0, (serverNow - (Number(roomState.updatedAt) || 0)) / 1000);
    return Math.max(0, base + elapsedSeconds * (Number(roomState.rate) || 1));
  }

  function clampToDuration(position, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, position);
    return clamp(position, 0, Math.max(0, duration - 0.05));
  }

  function normalizeRoomState(raw) {
    return {
      peer: raw.peer || null,
      provider: raw.provider === 'vk' ? 'vk' : 'native',
      videoUrl: typeof raw.videoUrl === 'string' ? raw.videoUrl : '',
      videoTitle: typeof raw.videoTitle === 'string' ? raw.videoTitle : '',
      playing: Boolean(raw.playing),
      position: Number.isFinite(Number(raw.position)) ? Number(raw.position) : 0,
      rate: Number.isFinite(Number(raw.rate)) ? Number(raw.rate) : 1,
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
      revision: Number.isFinite(Number(raw.revision)) ? Number(raw.revision) : 0,
      awaitingStart: Boolean(raw.awaitingStart),
      versions: Array.isArray(raw.versions)
        ? raw.versions
            .filter(
              (version) =>
                version &&
                typeof version.id === 'string' &&
                typeof version.url === 'string' &&
                typeof version.label === 'string',
            )
            .map((version) => ({
              id: version.id,
              label: version.label,
              url: version.url,
              embedded: Boolean(version.embedded),
            }))
        : [],
      subtitles: Array.isArray(raw.subtitles)
        ? raw.subtitles
            .filter(
              (subtitle) =>
                subtitle &&
                typeof subtitle.id === 'string' &&
                typeof subtitle.url === 'string' &&
                typeof subtitle.label === 'string',
            )
            .map((subtitle) => ({
              id: subtitle.id,
              label: subtitle.label,
              language: typeof subtitle.language === 'string' ? subtitle.language : '',
              hint: typeof subtitle.hint === 'string' ? subtitle.hint : '',
              url: subtitle.url,
            }))
        : [],
    };
  }

  function onWelcome(message) {
    const room = message.room || {};
    const previousPrimary = state.primaryVideoUrl;
    cancelPreloadWarmup();

    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    state.joined = true;
    state.phase = 'room';
    state.you = message.you || null;
    state.preload = normalizePreload(message.preload);
    state.preloadPending = false;
    state.lastBufferReportAt = 0;
    state.bufferWarmupBlocked = false;
    state.roomCode = String(room.code || '');
    saveHostKey(state.roomCode, message.hostKey);
    state.pendingJoin = {
      name: (message.you && message.you.name) || (state.pendingJoin && state.pendingJoin.name) || 'Гость',
      code: state.roomCode,
    };
    state.users = Array.isArray(room.users) ? room.users : [];
    state.viewerStates = normalizeViewerStates(room.viewerStates);
    state.lastViewerReport = { key: '', at: 0 };
    state.messages = (Array.isArray(room.messages) ? room.messages : []).map((entry) => ({
      ...entry,
      kind: 'chat',
    }));
    state.roomState = room.state && typeof room.state === 'object' ? normalizeRoomState(room.state) : null;
    state.reconnectAttempt = 0;
    state.pendingControls.clear();
    state.awaitingGesture = false;
    state.unread = 0;

    const nextPrimary = state.roomState && state.roomState.videoUrl ? state.roomState.videoUrl : '';
    if (previousPrimary !== nextPrimary) {
      clearCustomSubtitles();
      state.activeSubtitleId = null;
      state.activeVersionId = 'primary';
      state.primaryVideoUrl = nextPrimary || null;
    }
    if (!state.roomState || !state.roomState.videoUrl) {
      state.activeVersionId = 'primary';
    } else if (
      state.activeVersionId !== 'primary' &&
      !state.roomState.versions.some((version) => version.id === state.activeVersionId)
    ) {
      state.activeVersionId = 'primary';
    }

    updateClock(message.serverNow, true);
    setJoinBusy(false);
    hideJoinError();

    try {
      history.replaceState(null, '', `${location.pathname}?room=${encodeURIComponent(state.roomCode)}`);
    } catch {
      /* noop */
    }

    document.title = `Комната ${state.roomCode} — Cinecove`;
    els.roomCode.textContent = state.roomCode;

    showRoomView();
    renderUsers();
    renderViewers();
    renderChat();
    rebuildSubtitleTracks();
    applyServerState('load');
    updateRoomDisplay();
    renderTracksPanel();
    updatePreloadOverlay();
    updateConnectionBadge();
    reportViewerStatus(true);
  }

  function onUsers(message) {
    state.users = Array.isArray(message.users) ? message.users : [];
    peers.members(state.users);
    const ids = new Set(state.users.map((user) => user.id));
    for (const id of Array.from(state.viewerStates.keys())) {
      if (!ids.has(id)) state.viewerStates.delete(id);
    }
    renderUsers();
    renderViewers();
  }

  function onViewerStates(message) {
    state.viewerStates = normalizeViewerStates(message.states);
    if (state.roomState?.peer && state.roomState.awaitingStart) updatePreloadOverlay();
    updateAvatarBadges();
    renderViewers();
  }

  function onState(message) {
    if (!message.state || typeof message.state !== 'object') return;

    const previousPrimary = state.primaryVideoUrl;
    const previousUrl = state.roomState && state.roomState.videoUrl ? state.roomState.videoUrl : '';
    const previousVersionIds = new Set(
      (state.roomState ? state.roomState.versions : []).map((version) => version.id),
    );
    const next = normalizeRoomState(message.state);
    state.roomState = next;
    if (
      state.bufferWarmup &&
      (message.action === 'load' || !next.awaitingStart || previousUrl !== next.videoUrl)
    ) {
      cancelPreloadWarmup();
    }
    if (message.action === 'load') state.bufferWarmupBlocked = false;

    if (message.controlId && state.pendingControls.has(message.controlId)) {
      state.pendingControls.delete(message.controlId);
    }

    if (message.action === 'load') {
      const nextPrimary = next.videoUrl || '';
      if (previousPrimary !== nextPrimary) {
        clearCustomSubtitles();
        state.activeSubtitleId = null;
      }
      state.primaryVideoUrl = nextPrimary || null;
      state.activeVersionId = 'primary';
      state.lastBufferReportAt = 0;
      state.preloadPending = false;
      state.preload = normalizePreload({
        awaitingStart: next.awaitingStart,
        threshold: PRELOAD_SECONDS,
        videoUrl: next.videoUrl,
        users: [],
        allReady: false,
      });
      rebuildSubtitleTracks();
    } else if (
      state.activeVersionId !== 'primary' &&
      !next.versions.some((version) => version.id === state.activeVersionId)
    ) {
      state.activeVersionId = 'primary';
    }

    const actor = message.actor;
    const isMine = Boolean(actor && state.you && actor.id === state.you.id);

    if (message.action === 'addVersion' && isMine) {
      const added = next.versions.find((version) => !previousVersionIds.has(version.id));
      if (added) state.activeVersionId = added.id;
    }

    applyServerState(message.action);
    updateRoomDisplay();
    if (!next.awaitingStart) state.preloadPending = false;
    updatePreloadOverlay();
    reportViewerStatus(true);

    if (message.action === 'load' && !next.videoUrl) return;
    if (message.action === 'load' && actor && actor.name && !isMine) {
      toast(`${actor.name} включает: «${next.videoTitle || 'Видео'}»`);
    } else if (message.action === 'load' && isMine) {
      toast('Фильм включён у всех');
    } else if (message.action === 'addVersion' && actor && actor.name && !isMine) {
      toast(`Добавлена озвучка от ${actor.name}`);
    } else if (message.action === 'removeVersion' && !isMine) {
      toast('Одна из озвучек удалена');
    }

    if (
      message.action === 'load' ||
      message.action === 'addVersion' ||
      message.action === 'removeVersion'
    ) {
      renderTracksPanel();
    }
  }

  // -------------------------------------------------------------------------
  // Плеер и синхронизация
  // -------------------------------------------------------------------------

  function showBuffering(show, text) {
    if (show) {
      if (text) els.bufferingText.textContent = text;
      els.bufferingOverlay.hidden = false;
    } else {
      els.bufferingOverlay.hidden = true;
    }
  }

  function showTapOverlay() {
    if (state.roomState && state.roomState.playing) {
      els.tapToPlay.hidden = false;
    }
  }

  function hideTapOverlay() {
    els.tapToPlay.hidden = true;
  }

  function setVideoTime(value) {
    const target = Math.max(0, Number(value) || 0);
    state.programmaticSeekTarget = target;
    state.seekToken += 1;
    const token = state.seekToken;
    try {
      els.video.currentTime = target;
    } catch {
      state.programmaticSeekTarget = null;
    }
    setTimeout(() => {
      if (state.seekToken === token && state.programmaticSeekTarget === target) {
        state.programmaticSeekTarget = null;
      }
    }, 2500);
  }

  function attemptPlay() {
    const video = els.video;
    const roomState = state.roomState;
    if (!video.src || !roomState || !roomState.playing || roomState.awaitingStart) return;

    let promise;
    try {
      promise = video.play();
    } catch {
      return;
    }

    if (promise && typeof promise.then === 'function') {
      promise
        .then(() => {
          state.awaitingGesture = false;
          hideTapOverlay();
          showBuffering(false);
          updatePlaybackInfo();
        })
        .catch((error) => {
          if (error && error.name === 'NotAllowedError' && state.roomState && state.roomState.playing) {
            state.awaitingGesture = true;
            showTapOverlay();
          }
          // AbortError — обычное дело при быстрой смене состояния, не мешаем.
        });
    }
  }

  function applyServerState(action) {
    peers.sync(state.roomState, state.you?.id);
    if(state.trackKey!==state.roomState?.videoUrl){
      state.trackKey=state.roomState?.videoUrl;
      rebuildSubtitleTracks();
    }
    const peer = state.roomState?.peer;
    const mode = $('buffer-mode');
    mode.hidden = !peer || peer.host !== state.you?.id || !state.roomState.awaitingStart;
    mode.textContent = peer?.small ? 'Обычный буфер · 15 с' : 'Малый буфер · 5 с';
    $('buffer-help').textContent = peer?.small
      ? 'Малый буфер. Пауза ниже 2 с, продолжение при 5 с. На медленной сети паузы могут участиться.'
      : 'Пауза ниже 10 с, продолжение при 15 с. Если загрузка застыла, ведущий может выбрать малый буфер.';
    els.preloadOverlay.querySelector('.hint').textContent = peer?.small
      ? 'Малый буфер. Для старта нужно по 5 секунд у каждого зрителя.'
      : peer?.live
        ? 'Обычно ждём 15 секунд. При нехватке памяти плеер снижает запас до 5 секунд.'
        : 'Для старта нужно по 15 секунд у каждого зрителя или весь остаток видео.';
    $('peer-stop').hidden = !state.roomState?.peer || state.roomState.peer.host !== state.you?.id;
    const roomState = state.roomState;
    const video = els.video;

    if (!roomState || !roomState.videoUrl) {
      teardownVkPlayer();
      state.awaitingGesture = false;
      state.loadingSource = false;
      hideTapOverlay();
      showBuffering(false);
      if (state.loadedUrl || video.getAttribute('src')) {
        clearPlayer();
      }
      els.playerPlaceholder.hidden = false;
      video.hidden = true;
      return;
    }

    if (roomState.provider === 'vk') {
      applyVkRoomState(action);
      return;
    }

    teardownVkPlayer();
    const desiredUrl = effectiveVideoUrl();
    const isNewVideo = state.loadedUrl !== desiredUrl;

    if (isNewVideo) {
      state.loadedUrl = desiredUrl;
      state.peerSourceError = false;
      state.loadingSource = true;
      state.awaitingGesture = false;
      state.programmaticSeekTarget = null;
      hideTapOverlay();
      els.playerPlaceholder.hidden = true;
      video.hidden = false;
      showBuffering(true, 'Загружаем фильм…');
      if (roomState.peer && desiredUrl === roomState.videoUrl) {
        video.pause();
        video.removeAttribute('src');
        video.load();
        video.preload = 'auto';
        peers.source(video,()=>reportBuffer(),()=>({
          id:state.activeSubtitleId,element:state.subtitleTracks.find(t=>t.id===state.activeSubtitleId)?.element
        })).then(src => {
          if (state.loadedUrl === desiredUrl) video.src = src;
        }).catch(()=>{
          if (state.loadedUrl !== desiredUrl) return;
          state.peerSourceError = true;
          toast('Не удалось подключиться. Откройте комнату в Chrome или Edge через HTTPS.', 'error');
        });
        return;
      }
      video.preload = isUploadedMediaUrl(desiredUrl) ? 'auto' : 'metadata';
      video.src = desiredUrl;
      video.load();
      return;
    }

    if (roomState.peer && roomState.awaitingStart && !state.loadingSource) {
      cancelPreloadWarmup();
      video.pause();
      if (video.readyState >= 1 && Math.abs(video.currentTime-roomState.position)>0.05) setVideoTime(roomState.position);
      state.lastBufferReportAt = 0;
      drivePreload();
      return;
    }
    if (action === 'pause') {
      state.awaitingGesture = false;
      hideTapOverlay();
      showBuffering(false);
    } else if (action === 'play') {
      state.awaitingGesture = false;
    }

    alignPlayer({
      hardSeek: action === 'seek' || action === 'load' || action === 'rate',
    });
  }

  function clearPlayer() {
    const video = els.video;
    teardownVkPlayer();
    cancelPreloadWarmup();
    state.loadedUrl = null;
    state.awaitingGesture = false;
    state.loadingSource = false;
    state.programmaticSeekTarget = null;
    hideTapOverlay();
    showBuffering(false);
    els.preloadOverlay.hidden = true;
    try {
      video.pause();
    } catch {
      /* noop */
    }
    video.removeAttribute('src');
    video.preload = 'metadata';
    try {
      video.load();
    } catch {
      /* noop */
    }
    video.hidden = true;
    els.playerPlaceholder.hidden = false;
  }

  function alignPlayer({ hardSeek = false } = {}) {
    const roomState = state.roomState;
    const video = els.video;
    if (!roomState || !roomState.videoUrl || state.loadingSource) return;
    if (roomState.awaitingStart || state.bufferWarmup) return;
    if (state.loadedUrl !== effectiveVideoUrl()) return;
    if (video.readyState < 1) return;

    if (Math.abs(video.playbackRate - roomState.rate) > 0.005) {
      try {
        video.playbackRate = roomState.rate;
      } catch {
        /* noop */
      }
    }

    const target = clampToDuration(expectedPosition(roomState), video.duration);
    if (hardSeek || Math.abs(video.currentTime - target) > 0.3) {
      setVideoTime(target);
    }

    if (roomState.playing) {
      if (video.paused && !video.ended) {
        attemptPlay();
      }
    } else {
      if (!video.paused) video.pause();
      state.awaitingGesture = false;
      hideTapOverlay();
      showBuffering(false);
    }

    updatePlaybackInfo();
  }

  function syncTick() {
    const roomState = state.roomState;
    if (!state.joined || !roomState || !roomState.videoUrl) return;
    if (roomState.provider === 'vk') return;
    if (roomState.awaitingStart || state.bufferWarmup) return;
    if (state.pendingControls.size > 0) return;
    if (state.loadingSource || state.loadedUrl !== effectiveVideoUrl()) return;

    const video = els.video;
    if (video.readyState < 2 || video.seeking) return;

    if (Math.abs(video.playbackRate - roomState.rate) > 0.005) {
      try {
        video.playbackRate = roomState.rate;
      } catch {
        /* noop */
      }
    }

    const target = clampToDuration(expectedPosition(roomState), video.duration);
    const drift = video.currentTime - target;

    if (roomState.playing) {
      if (video.ended) return;
      if (video.paused) {
        if (!state.awaitingGesture) {
          if (Math.abs(drift) > 1) setVideoTime(target);
          attemptPlay();
        }
      } else if (Math.abs(drift) > 1.2) {
        setVideoTime(target);
      }
    } else {
      if (!video.paused) video.pause();
      if (Math.abs(drift) > 0.35) setVideoTime(target);
      if (state.awaitingGesture) {
        state.awaitingGesture = false;
        hideTapOverlay();
      }
    }

    updatePlaybackInfo();
  }

  // -------------------------------------------------------------------------
  // VK Видео: официальный iframe-плеер и синхронизация комнаты
  // -------------------------------------------------------------------------

  function vkPlayerTime() {
    if (!state.vk.player) return null;
    try {
      const value = Number(state.vk.player.getCurrentTime());
      return Number.isFinite(value) ? Math.max(0, value) : null;
    } catch {
      return null;
    }
  }

  function vkPlayerDuration() {
    try {
      const value = Number(state.vk.player && state.vk.player.getDuration());
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  function ensureVkPlayerScript() {
    if (window.VK && typeof window.VK.VideoPlayer === 'function') {
      return Promise.resolve();
    }
    if (state.vk.scriptPromise) return state.vk.scriptPromise;

    state.vk.scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://vk.ru/js/api/videoplayer.js';
      script.async = true;
      script.dataset.vkVideoPlayer = '1';
      let finished = false;

      const finish = (error) => {
        if (finished) return;
        finished = true;
        script.removeEventListener('load', onLoad);
        script.removeEventListener('error', onError);
        clearTimeout(timer);
        if (error) {
          state.vk.scriptPromise = null;
          reject(error);
        } else if (window.VK && typeof window.VK.VideoPlayer === 'function') {
          resolve();
        } else {
          state.vk.scriptPromise = null;
          reject(new Error('VK VideoPlayer не загрузился'));
        }
      };
      const onLoad = () => finish(null);
      const onError = () => finish(new Error('Не удалось загрузить скрипт VK VideoPlayer'));
      const timer = setTimeout(() => finish(new Error('VK VideoPlayer не ответил')), 15000);

      script.addEventListener('load', onLoad);
      script.addEventListener('error', onError);
      document.head.appendChild(script);
    });

    return state.vk.scriptPromise;
  }

  function teardownVkPlayer() {
    const vk = state.vk;
    vk.loadToken += 1;
    vk.loadingUrl = '';
    vk.loadedUrl = '';
    vk.ready = false;
    vk.loadError = false;
    vk.adPlaying = false;
    vk.observedTime = null;
    vk.observedAt = 0;
    vk.applyingSeekUntil = 0;
    vk.applyingRemoteUntil = 0;
    vk.playGraceUntil = 0;
    if (vk.initTimer) {
      clearTimeout(vk.initTimer);
      vk.initTimer = null;
    }
    try {
      if (vk.player && typeof vk.player.destroy === 'function') vk.player.destroy();
    } catch {
      /* noop */
    }
    vk.player = null;
    try {
      if (vk.iframe) vk.iframe.remove();
    } catch {
      /* noop */
    }
    vk.iframe = null;
  }

  function sendVkAction(action, position) {
    const roomState = state.roomState;
    if (!state.joined || !roomState || roomState.provider !== 'vk') return false;
    const raw =
      position === null || position === undefined ? vkPlayerTime() : Number(position);
    const value = raw === null || !Number.isFinite(raw) ? 0 : Math.max(0, raw);
    return sendControl({ action, position: value });
  }

  function bindVkPlayer(player, token, embedUrl) {
    const isCurrent = () =>
      token === state.vk.loadToken &&
      state.roomState &&
      state.roomState.provider === 'vk' &&
      state.roomState.videoUrl === embedUrl;

    const eventTime = (eventState) => {
      const value = Number(eventState && eventState.time);
      return Number.isFinite(value) ? Math.max(0, value) : vkPlayerTime();
    };

    player.on('inited', () => {
      if (!isCurrent()) return;
      const vk = state.vk;
      if (vk.initTimer) {
        clearTimeout(vk.initTimer);
        vk.initTimer = null;
      }
      vk.ready = true;
      vk.loadError = false;
      vk.loadingUrl = '';
      vk.loadedUrl = embedUrl;
      vk.adPlaying = false;
      vk.observedTime = null;
      showBuffering(false);
      hideTapOverlay();
      els.playerPlaceholder.hidden = true;
      els.video.hidden = true;
      applyVkRemoteState('load', { hardSeek: true });
      updateRoomDisplay();
    });

    const onPlaying = (eventState) => {
      if (!isCurrent() || state.vk.adPlaying) return;
      hideTapOverlay();
      showBuffering(false);
      const roomState = state.roomState;
      state.vk.playGraceUntil = 0;
      state.vk.observedTime = eventTime(eventState);
      state.vk.observedAt = performance.now();
      if (performance.now() < state.vk.applyingRemoteUntil) {
        updatePlaybackInfo();
        return;
      }
      if (roomState && !roomState.playing && state.joined) {
        sendVkAction('play', eventTime(eventState));
      }
      updatePlaybackInfo();
    };
    player.on('started', onPlaying);
    player.on('resumed', onPlaying);

    player.on('paused', (eventState) => {
      if (!isCurrent() || state.vk.adPlaying) return;
      const roomState = state.roomState;
      state.vk.observedTime = eventTime(eventState);
      state.vk.observedAt = performance.now();
      if (performance.now() < state.vk.applyingRemoteUntil) {
        updatePlaybackInfo();
        return;
      }
      if (roomState && roomState.playing && state.joined) {
        sendVkAction('pause', eventTime(eventState));
      }
      updatePlaybackInfo();
    });

    player.on('ended', () => {
      if (!isCurrent() || state.vk.adPlaying) return;
      if (performance.now() < state.vk.applyingRemoteUntil) return;
      const roomState = state.roomState;
      if (roomState && roomState.playing && state.joined) {
        const duration = vkPlayerDuration();
        sendVkAction('pause', duration > 0 ? duration : vkPlayerTime());
      }
      updatePlaybackInfo();
    });

    player.on('seeked', (eventState) => {
      if (!isCurrent() || state.vk.adPlaying) return;
      const vk = state.vk;
      const now = performance.now();
      vk.observedTime = eventTime(eventState);
      vk.observedAt = now;
      if (now < vk.applyingSeekUntil) return;
      const roomState = state.roomState;
      const current = eventTime(eventState);
      if (!roomState || !state.joined || current === null) return;
      // Это перемотка пользователем, а не ответ на команду комнаты.
      if (Math.abs(current - expectedPosition(roomState)) < 1) return;
      sendVkAction('seek', current);
    });

    player.on('timeupdate', () => {
      if (!isCurrent() || state.vk.adPlaying) return;
      updatePlaybackInfo();
    });

    player.on('adStarted', () => {
      if (!isCurrent()) return;
      state.vk.adPlaying = true;
      state.vk.observedTime = null;
      hideTapOverlay();
      showBuffering(false);
      updatePlaybackInfo();
    });

    player.on('adCompleted', () => {
      if (!isCurrent()) return;
      state.vk.adPlaying = false;
      state.vk.observedTime = null;
      applyVkRemoteState('seek', { hardSeek: true });
      updatePlaybackInfo();
    });

    player.on('autoplaySoundProhibited', () => {
      if (!isCurrent() || state.vk.adPlaying) return;
      showTapOverlay();
    });

    player.on('error', () => {
      if (!isCurrent()) return;
      if (state.vk.initTimer) {
        clearTimeout(state.vk.initTimer);
        state.vk.initTimer = null;
      }
      state.vk.loadError = true;
      showBuffering(false);
      toast(
        'VK не смог воспроизвести это видео. Проверьте ссылку и разрешено ли встраивание.',
        'error',
      );
      updatePlaybackInfo();
    });
  }

  async function loadVkPlayer(embedUrl) {
    const token = ++state.vk.loadToken;
    try {
      await ensureVkPlayerScript();
    } catch (error) {
      if (token !== state.vk.loadToken) return;
      state.vk.loadingUrl = '';
      state.vk.loadError = true;
      showBuffering(false);
      updateRoomDisplay();
      toast('Не удалось загрузить плеер VK. Проверьте соединение или отключите блокировщик.', 'error');
      return;
    }
    if (token !== state.vk.loadToken) return;
    const roomState = state.roomState;
    if (!roomState || roomState.provider !== 'vk' || roomState.videoUrl !== embedUrl) return;

    let iframe = null;
    try {
      iframe = document.createElement('iframe');
      iframe.className = 'vk-video';
      iframe.title = 'VK Видео';
      iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
      iframe.allowFullscreen = true;
      iframe.setAttribute('frameborder', '0');
      iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      els.video.insertAdjacentElement('afterend', iframe);
      state.vk.iframe = iframe;
      iframe.src = embedUrl;
      const player = window.VK.VideoPlayer(iframe);
      state.vk.player = player;
      bindVkPlayer(player, token, embedUrl);
      if (state.vk.initTimer) clearTimeout(state.vk.initTimer);
      state.vk.initTimer = setTimeout(() => {
        state.vk.initTimer = null;
        if (token !== state.vk.loadToken || state.vk.ready) return;
        state.vk.loadingUrl = '';
        state.vk.loadError = true;
        showBuffering(false);
        updateRoomDisplay();
        toast(
          isLoopbackHost()
            ? `VK не встраивает видео на localhost. Откройте тот же сайт по адресу ${vkLoopbackAlias()} — VK принимает этот локальный адрес.`
            : 'VK не запустил плеер. Проверьте ссылку или отключите блокировщик.',
          'error',
        );
      }, 12000);
    } catch (error) {
      if (token !== state.vk.loadToken) return;
      state.vk.loadingUrl = '';
      state.vk.loadError = true;
      try {
        iframe?.remove();
      } catch {
        /* noop */
      }
      state.vk.iframe = null;
      state.vk.player = null;
      showBuffering(false);
      updateRoomDisplay();
      toast('Не удалось создать плеер VK. Проверьте ссылку и попробуйте ещё раз.', 'error');
    }
  }

  function applyVkRoomState(action) {
    const roomState = state.roomState;
    const vk = state.vk;
    if (!roomState || roomState.provider !== 'vk') return;
    const embedUrl = roomState.videoUrl;

    if (vk.loadError && action !== 'load') {
      updatePlaybackInfo();
      return;
    }

    if (
      (vk.loadedUrl !== embedUrl && vk.loadingUrl !== embedUrl) ||
      (vk.loadError && action === 'load')
    ) {
      if (vk.player || vk.iframe || state.loadedUrl || els.video.getAttribute('src')) {
        clearPlayer();
      } else {
        teardownVkPlayer();
      }
      vk.loadingUrl = embedUrl;
      vk.loadedUrl = '';
      vk.ready = false;
      vk.loadError = false;
      vk.adPlaying = false;
      state.awaitingGesture = false;
      state.loadingSource = false;
      els.video.hidden = true;
      els.playerPlaceholder.hidden = true;
      hideTapOverlay();
      showBuffering(true, 'Загружаем VK Видео…');
      loadVkPlayer(embedUrl);
      updateRoomDisplay();
      return;
    }

    if (vk.ready) {
      applyVkRemoteState(action);
    }
    updatePlaybackInfo();
  }

  function applyVkRemoteState(action, { hardSeek = false } = {}) {
    const roomState = state.roomState;
    const vk = state.vk;
    if (!roomState || roomState.provider !== 'vk' || !vk.ready || !vk.player) return;
    if (vk.adPlaying) return;

    const now = performance.now();
    vk.applyingRemoteUntil = now + 1200;
    const forceSeek =
      hardSeek || action === 'load' || action === 'seek' || action === 'rate';
    const target = clampToDuration(expectedPosition(roomState), vkPlayerDuration());
    const current = vkPlayerTime();
    const threshold = action === 'pause' ? 0.75 : 1.2;

    if (forceSeek || current === null || Math.abs(current - target) > threshold) {
      vk.applyingSeekUntil = now + 1500;
      vk.observedTime = target;
      vk.observedAt = now;
      try {
        vk.player.seek(target);
      } catch {
        /* noop */
      }
    } else {
      vk.observedTime = current;
      vk.observedAt = now;
    }

    try {
      if (roomState.playing) {
        vk.playGraceUntil = performance.now() + 1500;
        vk.player.play();
      } else {
        vk.player.pause();
      }
    } catch {
      /* noop */
    }

    if (!roomState.playing) hideTapOverlay();
    updatePlaybackInfo();
  }

  function vkTapToPlay() {
    const vk = state.vk;
    if (!isVkRoom() || !vk.ready || !vk.player) return;
    hideTapOverlay();
    state.vk.observedTime = vkPlayerTime();
    state.vk.observedAt = performance.now();
    state.vk.playGraceUntil = performance.now() + 1500;
    try {
      vk.player.unmute();
    } catch {
      /* noop */
    }
    try {
      vk.player.play();
    } catch {
      /* noop */
    }
  }

  function vkSyncTick() {
    const roomState = state.roomState;
    const vk = state.vk;
    if (!isVkRoom() || !vk.ready || !vk.player || vk.loadError || !state.joined || state.phase !== 'room') {
      return;
    }
    if (vk.adPlaying || state.pendingControls.size > 0) return;

    let playerState = '';
    try {
      playerState = String(vk.player.getState() || '');
    } catch {
      /* noop */
    }

    if (roomState.playing && (playerState === 'paused' || playerState === 'unstarted')) {
      if (performance.now() < vk.playGraceUntil) return;
      showTapOverlay();
      return;
    }
    if (!roomState.playing) {
      hideTapOverlay();
      return;
    }
    if (playerState !== 'playing') return;

    const now = performance.now();
    if (vk.applyingSeekUntil > now) return;
    const current = vkPlayerTime();
    if (current === null) return;
    const target = clampToDuration(expectedPosition(roomState), vkPlayerDuration());
    if (Math.abs(current - target) > 2) {
      vk.applyingSeekUntil = now + 1500;
      vk.observedTime = target;
      vk.observedAt = now;
      try {
        vk.player.seek(target);
      } catch {
        /* noop */
      }
    }
  }

  function syncSpeedSelect(rate) {
    const select = els.speedSelect;
    const numericRate = Number(rate) || 1;
    const options = Array.from(select.options);
    const existing = options.find((option) => Math.abs(Number(option.value) - numericRate) < 0.001);

    if (!existing) {
      const option = document.createElement('option');
      option.value = String(numericRate);
      option.textContent = `${numericRate.toLocaleString('ru-RU')}×`;
      select.appendChild(option);
    }

    const match = Array.from(select.options).find(
      (option) => Math.abs(Number(option.value) - numericRate) < 0.001,
    );
    if (match) select.value = match.value;
  }

  function clearControlsIdleTimer() {
    if (state.controlsIdleTimer) {
      clearTimeout(state.controlsIdleTimer);
      state.controlsIdleTimer = null;
    }
  }

  function canHideVideoControls() {
    const roomState = state.roomState;
    const fullscreen = document.fullscreenElement === els.videoStage;
    return Boolean(
      state.joined &&
      roomState?.videoUrl &&
      roomState.provider !== 'vk' &&
      !els.video.hidden &&
      !els.videoControls.hidden &&
      !state.scrubbing &&
      !els.videoControls.querySelector(':focus-visible') &&
      (fullscreen || (roomState.playing && !els.video.paused))
    );
  }

  function scheduleControlsIdle() {
    clearControlsIdleTimer();
    if (!canHideVideoControls()) {
      els.videoStage.classList.remove('is-controls-idle');
      return;
    }
    state.controlsIdleTimer = setTimeout(() => {
      state.controlsIdleTimer = null;
      if (canHideVideoControls()) els.videoStage.classList.add('is-controls-idle');
    }, 2600);
  }

  function wakeVideoControls() {
    els.videoStage.classList.remove('is-controls-idle');
    scheduleControlsIdle();
  }

  function syncNativeControls() {
    const roomState = state.roomState;
    const video = els.video;
    const isNative = Boolean(
      roomState &&
        roomState.videoUrl &&
        roomState.provider !== 'vk' &&
        state.loadedUrl === effectiveVideoUrl() &&
        !video.hidden &&
        video.getAttribute('src'),
    );
    if (!isNative) {
      els.videoControls.hidden = true;
      els.videoStage.classList.remove('is-controls-idle');
      clearControlsIdleTimer();
      return;
    }

    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const awaiting = Boolean(roomState.awaitingStart || state.bufferWarmup);
    const paused = video.paused || video.ended;
    const progress = duration > 0 ? clamp((current / duration) * 100, 0, 100) : 0;

    els.videoControls.hidden = false;
    els.vcPlay.disabled = !state.joined || awaiting || video.readyState < 1;
    els.vcPlay.dataset.state = paused ? 'paused' : 'playing';
    els.vcPlay.setAttribute('aria-label', paused ? 'Воспроизвести' : 'Пауза');
    els.vcCurrent.textContent = formatTime(current);
    els.vcDuration.textContent = duration > 0 ? formatTime(duration) : '0:00';
    els.vcProgress.disabled = !(duration > 0 && video.readyState >= 1 && !awaiting);
    els.vcProgress.max = String(duration > 0 ? duration : 0);
    if (!state.scrubbing) els.vcProgress.value = String(current);
    els.vcProgress.style.setProperty('--range-progress', `${progress}%`);
    els.vcProgress.setAttribute(
      'aria-valuetext',
      `${formatTime(current)} из ${duration > 0 ? formatTime(duration) : '0:00'}`,
    );
    const volume = clamp(Number(video.volume) || 0, 0, 1);
    if (!video.muted && volume > 0) state.volume = volume;
    const volumePercent = Math.round(volume * 100);
    const soundOff = video.muted || volume <= 0;
    els.vcMute.dataset.state = soundOff ? 'muted' : 'sound';
    els.vcMute.setAttribute('aria-label', soundOff ? 'Включить звук' : 'Выключить звук');
    els.vcVolume.value = String(volume);
    els.vcVolume.style.setProperty('--range-progress', `${volumePercent}%`);
    els.vcVolume.setAttribute('aria-valuetext', `${volumePercent}%`);
    els.vcVolume.disabled = !state.joined;
    els.vcFullscreen.dataset.state = document.fullscreenElement ? 'fullscreen' : 'normal';
    els.vcFullscreen.setAttribute(
      'aria-label',
      document.fullscreenElement ? 'Выйти из полноэкранного режима' : 'Полный экран',
    );
  }

  function toggleNativePlayback() {
    const roomState = state.roomState;
    if (!roomState || !roomState.videoUrl || roomState.provider === 'vk') return;
    if (roomState.awaitingStart || state.bufferWarmup) return;
    const video = els.video;
    if (video.paused || video.ended) {
      if (video.ended) {
        try {
          video.currentTime = 0;
        } catch {
          /* noop */
        }
      }
      const promise = video.play();
      if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    } else {
      video.pause();
    }
    wakeVideoControls();
    syncNativeControls();
  }

  function toggleNativeMute() {
    if (els.video.hidden) return;
    const video = els.video;
    if (video.muted || video.volume <= 0) {
      video.muted = false;
      if (video.volume <= 0) video.volume = state.volume > 0 ? state.volume : 1;
    } else {
      state.volume = video.volume;
      video.muted = true;
    }
    syncNativeControls();
  }

  function setNativeVolume(value) {
    if (els.video.hidden) return;
    const volume = clamp(Number(value) || 0, 0, 1);
    els.video.volume = volume;
    els.video.muted = volume <= 0;
    if (volume > 0) state.volume = volume;
    syncNativeControls();
  }

  function toggleNativeFullscreen() {
    if (els.video.hidden) return;
    if (document.fullscreenElement) {
      const promise = document.exitFullscreen();
      if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    } else if (els.videoStage.requestFullscreen) {
      const promise = els.videoStage.requestFullscreen();
      if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    } else if (typeof els.video.webkitEnterFullscreen === 'function') {
      els.video.webkitEnterFullscreen();
    }
  }

  function updatePlaybackInfo() {
    syncNativeControls();
    const roomState = state.roomState;

    if (!roomState || !roomState.videoUrl) {
      els.playState.textContent = 'Вставьте ссылку на VK Видео или выберите файл';
      els.syncDot.className = 'sync-dot';
      els.speedSelect.disabled = true;
      return;
    }

    const isVk = roomState.provider === 'vk';
    els.speedSelect.disabled =
      isVk || !state.joined || state.phase !== 'room' || Boolean(roomState.awaitingStart);

    if (state.phase !== 'room') {
      els.playState.textContent = 'Нет связи — переподключаемся…';
      els.syncDot.className = 'sync-dot sync-dot--offline';
      return;
    }

    if (isVk) {
      const vk = state.vk;
      if (vk.adPlaying) {
        els.playState.textContent = 'Реклама…';
        els.syncDot.className = 'sync-dot sync-dot--paused';
        return;
      }
      if (vk.loadError && !vk.ready) {
        els.playState.textContent = 'Не удалось загрузить VK Видео';
        els.syncDot.className = 'sync-dot sync-dot--paused';
        return;
      }
      if (!vk.ready) {
        els.playState.textContent = 'Загружаем VK Видео…';
        els.syncDot.className = 'sync-dot sync-dot--paused';
        return;
      }
      if (vk.loadError) {
        els.playState.textContent = 'VK Видео недоступно';
        els.syncDot.className = 'sync-dot sync-dot--paused';
        return;
      }
      const vkTime = vkPlayerTime();
      const current = vkTime === null ? expectedPosition(roomState) : vkTime;
      const duration = vkPlayerDuration();
      const timeText = duration > 0 ? `${formatTime(current)} / ${formatTime(duration)}` : formatTime(current);
      els.playState.textContent = `${roomState.playing ? 'Играет' : 'Пауза'} · ${timeText}`;
      els.syncDot.className = `sync-dot ${roomState.playing ? 'sync-dot--playing' : 'sync-dot--paused'}`;
      return;
    }

    const video = els.video;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const hasCurrentVideo =
      state.loadedUrl === effectiveVideoUrl() && video.readyState >= 1;
    const current = roomState.awaitingStart
      ? expectedPosition(roomState)
      : hasCurrentVideo
        ? video.currentTime
        : expectedPosition(roomState);
    const timeText = duration > 0 ? `${formatTime(current)} / ${formatTime(duration)}` : formatTime(current);

    if (roomState.awaitingStart) {
      els.playState.textContent = `Подготовка к старту · ${timeText}`;
      els.syncDot.className = 'sync-dot sync-dot--paused';
      return;
    }

    els.playState.textContent = `${roomState.playing ? 'Играет' : 'Пауза'} · ${timeText}`;
    els.syncDot.className = `sync-dot ${roomState.playing ? 'sync-dot--playing' : 'sync-dot--paused'}`;
  }

  function updateRoomDisplay() {
    const roomState = state.roomState;
    const hasVideo = Boolean(roomState && roomState.videoUrl);
    const isVk = hasVideo && roomState.provider === 'vk';
    const activeVersion = getActiveVersion();

    els.videoTitle.textContent = hasVideo
      ? `${roomState.videoTitle || 'Видео'}${activeVersion ? ` · ${activeVersion.label}` : ''}`
      : 'Ничего не выбрано';
    els.speedSelect.disabled =
      isVk ||
      !hasVideo ||
      !state.joined ||
      state.phase !== 'room' ||
      Boolean(roomState.awaitingStart);
    els.tracksBtn.hidden = isVk;
    if (isVk && !els.tracksPanel.hidden) {
      setTracksPanelOpen(false);
    }

    if (hasVideo && !isVk) syncSpeedSelect(roomState.rate);
    updatePlaybackInfo();
  }

  function bufferedAhead(video, position = video.currentTime) {
    if (!video || video.readyState < 1) return 0;
    const current = position;
    const ranges = video.buffered;
    if (!ranges || ranges.length === 0) return 0;

    for (let index = 0; index < ranges.length; index += 1) {
      const start = ranges.start(index);
      const end = ranges.end(index);
      if (current >= start - 0.25 && current <= end + 0.25) {
        return Math.max(0, end - current);
      }
    }
    return 0;
  }

  function preloadStats(roomState) {
    const video = els.video;
    const hasDuration = Number.isFinite(video.duration) && video.duration > 0;
    const startPosition = clampToDuration(expectedPosition(roomState), video.duration);
    const goal = roomState.peer?.small || (roomState.peer?.live && peers.bufferLimited()) ? 5 : PRELOAD_SECONDS;
    const target = hasDuration ? Math.min(goal, Math.max(0.1,video.duration-startPosition)) : goal;
    const local = roomState.peer && roomState.peer.host === state.you?.id && state.activeVersionId === 'primary';
    const ahead = local && !roomState.peer.live && video.readyState >= 2 ? target : bufferedAhead(video, startPosition);
    return {
      startPosition,
      target,
      ahead,
      ready: hasDuration && ahead >= Math.max(0, target - 0.05),
    };
  }

  function reportBuffer(force = false) {
    const roomState = state.roomState;
    if (!state.joined || !roomState || !roomState.videoUrl || (!roomState.awaitingStart && !roomState.peer)) return;
    if (state.loadedUrl !== effectiveVideoUrl()) return;
    const video = els.video;
    if (video.readyState < 1) return;

    const now = Date.now();
    if (!force && now - state.lastBufferReportAt < 700) return;
    state.lastBufferReportAt = now;

    const { target, ahead, ready } = preloadStats(roomState);

    sendRaw({
      type: 'buffer',
      revision:roomState.revision,
      videoUrl: roomState.videoUrl,
      ahead: Math.round(ahead * 10) / 10,
      target: Math.round(target * 10) / 10,
      ready,
    });
  }

  function getLocalViewerStatus() {
    const roomState = state.roomState;
    const empty = { active: false, playing: false, position: 0 };
    if (!state.joined || state.phase !== 'room' || !roomState || !roomState.videoUrl) {
      return empty;
    }
    if (roomState.awaitingStart || roomState.provider === 'vk') {
      if (roomState.provider === 'vk') {
        const vk = state.vk;
        if (!vk.ready || !vk.player || vk.adPlaying || vk.loadError) return empty;
        const position = vkPlayerTime();
        let playerState = '';
        try {
          playerState = String(vk.player.getState() || '');
        } catch {
          /* noop */
        }
        if (position === null || playerState === 'error' || playerState === 'uninited') {
          return empty;
        }
        return { active: true, playing: playerState === 'playing', position };
      }
      return empty;
    }

    const video = els.video;
    const ready =
      !video.hidden &&
      state.loadedUrl === effectiveVideoUrl() &&
      video.readyState >= 1 &&
      Number.isFinite(video.currentTime);
    if (!ready) return empty;
    return {
      active: true,
      playing: !video.paused && !video.ended,
      position: Math.max(0, video.currentTime),
    };
  }

  function reportViewerStatus(force = false) {
    if (!state.joined || state.phase !== 'room') return;
    const local = getLocalViewerStatus();
    const room = state.roomState;
    const diagnostics = room?.peer ? peers.metrics() : null;
    if (diagnostics) {
      const video = els.video;
      const stats = preloadStats(room);
      diagnostics.ahead = video.readyState >= 1 ? Math.round(stats.ahead * 10) / 10 : null;
      diagnostics.ready = stats.ready;
      diagnostics.mediaError = Boolean(state.peerSourceError ||
        (video.error && ['connected','hosting'].includes(diagnostics.status)));
      if (diagnostics.status === 'connected' && diagnostics.idle && !stats.ready && room.awaitingStart && !video.error) {
        diagnostics.status = 'idle';
      }
      if (state.activeVersionId !== 'primary') diagnostics.status = 'alternate';
    }
    const roundedPosition = Math.round(local.position * 10) / 10;
    const key = `${local.active ? 1 : 0}|${local.playing ? 1 : 0}|${roundedPosition}`;
    const now = Date.now();
    if (!force && !diagnostics && key === state.lastViewerReport.key) return;
    if (!force && now - state.lastViewerReport.at < 500) return;
    state.lastViewerReport = { key, at: now };
    sendRaw({
      type: 'viewer-state',
      ...(diagnostics ? {diagnostics,videoUrl:room.videoUrl} : {}),
      active: local.active,
      playing: local.playing,
      position: roundedPosition,
    });
  }

  function startPreloadWarmup() {
    if (state.bufferWarmup || state.preloadPending || state.bufferWarmupBlocked) return;
    const roomState = state.roomState;
    if (!state.joined || state.phase !== 'room' || !roomState || !roomState.awaitingStart) return;
    if (state.loadedUrl !== effectiveVideoUrl()) return;

    const video = els.video;
    if (video.readyState < 1) return;

    const stats = preloadStats(roomState);
    if (Math.abs(video.currentTime - stats.startPosition) > 0.15) {
      setVideoTime(stats.startPosition);
    }

    state.bufferWarmup = true;
    state.preWarmupMuted = video.muted;

    try {
      // Браузер обычно не буферизует 15 секунд, стоя на паузе. Тихо
      // прокручиваем видео под оверлеем, чтобы он докачал нужный запас.
      video.muted = true;
      const promise = video.play();
      if (promise && typeof promise.catch === 'function') {
        promise.catch((error) => {
          if (!state.bufferWarmup) return;
          if (error && error.name === 'AbortError') return;
          state.bufferWarmup = false;
          state.bufferWarmupBlocked = true;
          try {
            video.muted = state.preWarmupMuted;
          } catch {
            /* noop */
          }
        });
      }
    } catch {
      state.bufferWarmup = false;
      state.bufferWarmupBlocked = true;
      try {
        video.muted = state.preWarmupMuted;
      } catch {
        /* noop */
      }
    }
  }

  function finishPreloadWarmup() {
    if (!state.bufferWarmup) return;
    state.bufferWarmup = false;
    const video = els.video;
    const roomState = state.roomState;

    try {
      video.pause();
    } catch {
      /* noop */
    }
    try {
      video.muted = state.preWarmupMuted;
    } catch {
      /* noop */
    }

    if (roomState && state.loadedUrl === effectiveVideoUrl()) {
      const stats = preloadStats(roomState);
      if (Math.abs(video.currentTime - stats.startPosition) > 0.05) {
        setVideoTime(stats.startPosition);
      }
    }

    state.lastBufferReportAt = 0;
    reportBuffer(true);
    updatePreloadOverlay();
  }

  function cancelPreloadWarmup() {
    if (!state.bufferWarmup) return;
    state.bufferWarmup = false;
    try {
      els.video.pause();
    } catch {
      /* noop */
    }
    try {
      els.video.muted = state.preWarmupMuted;
    } catch {
      /* noop */
    }
  }

  function drivePreload() {
    const roomState = state.roomState;
    if (!state.joined || state.phase !== 'room' || !roomState || !roomState.awaitingStart) {
      cancelPreloadWarmup();
      return;
    }
    if (state.loadedUrl !== effectiveVideoUrl()) return;
    if (els.video.readyState < 1) return;

    reportBuffer();
    const stats = preloadStats(roomState);
    if (stats.ready) {
      if (state.bufferWarmup) finishPreloadWarmup();
      return;
    }
    if (state.preloadPending || roomState.peer?.live) return;
    if (state.bufferWarmup && roomState.peer && els.video.currentTime > stats.startPosition + 2) {
      setVideoTime(stats.startPosition);
    }
    if (!state.bufferWarmup) startPreloadWarmup();
  }

  function updatePreloadOverlay() {
    const roomState = state.roomState;
    const shouldShow = Boolean(
      state.joined &&
        state.phase === 'room' &&
        roomState &&
        roomState.videoUrl &&
        roomState.awaitingStart,
    );

    if (!shouldShow) {
      els.preloadOverlay.hidden = true;
      els.preloadStartBtn.disabled = true;
      if (!roomState || !roomState.awaitingStart) {
        state.preloadPending = false;
      }
      return;
    }

    els.preloadOverlay.hidden = false;
    hideTapOverlay();
    showBuffering(false);

    const preload =
      state.preload && state.preload.videoUrl === roomState.videoUrl
        ? state.preload
        : normalizePreload(null);
    const users = preload.users;

    if (users.length === 0) {
      els.preloadStatus.textContent = 'Видео загружается. Подождите…';
    } else if (preload.allReady) {
      els.preloadStatus.textContent = 'Все готовы. Можно начинать — старт одновременно у всех.';
    } else {
      const waiting = users
        .filter((user) => !user.ready)
        .map((user) => (state.you && user.id === state.you.id ? 'вы' : user.name));
      els.preloadStatus.textContent =
        waiting.length > 0
          ? `Ещё загружается: ${waiting.join(', ')}.`
          : 'Проверяем готовность видео…';
    }

    els.preloadUsers.replaceChildren();
    for (const user of users) {
      const item = makeElement('li', `preload-user${user.ready ? ' is-ready' : ''}`);
      const dot = makeElement('span', 'preload-user__dot');
      dot.style.background = user.color;
      const name = makeElement(
        'span',
        'preload-user__name',
        user.id === (state.you && state.you.id) ? `${user.name} (вы)` : user.name,
      );
      const status = makeElement(
        'span',
        'preload-user__status',
        user.ready ? 'готово' : `${Math.min(user.ahead, user.target).toFixed(1)} / ${user.target.toFixed(1)} с`,
      );
      const progress = makeElement('span', 'preload-user__progress');
      const fill = makeElement('span', 'preload-user__fill');
      fill.style.background = user.color;
      fill.style.width = `${Math.min(100, Math.max(0, (user.ahead / user.target) * 100))}%`;
      progress.appendChild(fill);
      item.append(dot, name, status, progress);
      els.preloadUsers.appendChild(item);
    }

    const stalled = users.find(u=>!u.ready && ['stalled','idle'].includes(state.viewerStates.get(u.id)?.diagnostics?.status));
    if (roomState.peer && stalled) {
      els.preloadStatus.textContent = state.viewerStates.get(stalled.id).diagnostics.status === 'idle'
        ? stalled.name + ': браузер не запрашивает видео. ' + (roomState.peer.small ? 'Повторите подключение в разделе «Зрители».' : 'Ведущий может выбрать «Малый буфер» в разделе «Видео».')
        : stalled.name + ': ждём данные. При остановке передачи повторим подключение.';
    }
    const blocked = roomState.peer && users.filter(u=>state.viewerStates.get(u.id)?.diagnostics?.status === 'failed');
    if (blocked?.length) {
      els.preloadStatus.textContent = 'Нет связи: '+blocked.map(u=>u.name).join(', ')+'. Повторите подключение в разделе «Зрители».';
    }
    if (roomState.peer?.resume) {
      els.preloadStartBtn.disabled = true;
      els.preloadStartBtn.textContent = 'Продолжим автоматически';
      return;
    }
    els.preloadStartBtn.disabled =
      !preload.allReady || state.preloadPending || !state.joined;
    els.preloadStartBtn.textContent = state.preloadPending ? 'Запускаем…' : 'Старт для всех';
  }

  function shareLocalFile(file) {
    if (!state.joined) return toast('Войдите в комнату', 'error');
    const info = peers.prepare(file);
    if (!info) return;
    const videoTitle = els.uploadTitle.value.trim() || file.name.replace(/\.[^.]+$/, '');
    if (sendControl({action:'load',provider:'peer',videoTitle,...info})) {els.uploadTitle.value='';return true;}
    else toast('Нет связи с комнатой', 'error');
  }

  function normalizeSrclang(language) {
    const code = String(language || '')
      .toLowerCase()
      .replace(/[^a-z-]/g, '')
      .slice(0, 16);
    return code || 'und';
  }

  function getEmbeddedAudioTracks() {
    try {
      const list = els.video.audioTracks;
      if (!list || typeof list.length !== 'number' || list.length < 2) return [];
      return Array.from({ length: list.length }, (_, index) => list[index]).filter(Boolean);
    } catch {
      return [];
    }
  }

  function removeAllTrackElements() {
    for (const info of state.subtitleTracks) {
      try {
        info.element.remove();
      } catch {
        /* noop */
      }
    }
    state.subtitleTracks = [];
  }

  function createSubtitleTrackInfo(subtitle, source) {
    const element = document.createElement('track');
    element.kind = 'subtitles';
    element.label = subtitle.label || 'Субтитры';
    element.srclang = normalizeSrclang(subtitle.language);
    if(subtitle.url)element.src = subtitle.url;
    element.addEventListener('error', () => {
      if (state.activeSubtitleId === subtitle.id) {
        toast(`Не удалось загрузить субтитры «${subtitle.label || 'Субтитры'}»`, 'error');
      }
    });
    els.video.appendChild(element);
    return {
      id: subtitle.id,
      label: subtitle.label || 'Субтитры',
      language: subtitle.language || '',
      hint: subtitle.hint || '',
      url: subtitle.url,
      source,
      element,
    };
  }

  function embeddedSubtitleTracks() {
    const external = new Set(state.subtitleTracks.map(info => info.element.track));
    return Array.from(els.video.textTracks || []).filter(track =>
      ['subtitles', 'captions'].includes(track.kind) && !external.has(track));
  }

  function bitmapTrack(id){
    if(!id?.startsWith('bitmap:'))return false;
    return state.roomState?.peer?.subs?.[Number(id.slice(7))]?.bitmap;
  }
  const pictures=createBitmapOverlay(els.video,()=>toast('Не удалось загрузить графические субтитры','error'));
  function applySubtitleModes() {
    pictures.select(bitmapTrack(state.activeSubtitleId)?peers.subtitle(Number(state.activeSubtitleId.slice(7))):null);
    embeddedSubtitleTracks().forEach((track, index) => {
      const mode = state.activeSubtitleId === 'embedded:' + index ? 'showing' : 'disabled';
      if (track.mode !== mode) track.mode = mode;
    });
    for (const info of state.subtitleTracks) {
      const track = info.element.track;
      if (!track) continue;
      const mode = info.id === state.activeSubtitleId ? 'showing' : 'disabled';
      try {
        if (track.mode !== mode) track.mode = mode;
      } catch {
        /* noop */
      }
    }
  }

  function rebuildSubtitleTracks() {
    removeAllTrackElements();

    const roomSubtitles =
      state.roomState && Array.isArray(state.roomState.subtitles) ? state.roomState.subtitles : [];
    if(state.trackKey && state.trackKey===state.roomState?.videoUrl && peers.hasSource()){
      state.roomState.peer?.subs?.forEach((sub,i)=>{
        if(sub.size&&!sub.bitmap)state.subtitleTracks.push(createSubtitleTrackInfo({
          id:'local:'+i,label:(i+1)+'. '+sub.label,url:peers.subtitle(i),hint:'Из файла ведущего'
        },'archive'));
      });
    }
    for (const subtitle of roomSubtitles) {
      state.subtitleTracks.push(createSubtitleTrackInfo(subtitle, 'archive'));
    }
    for (const subtitle of state.customSubtitles) {
      state.subtitleTracks.push(
        createSubtitleTrackInfo(
          {
            id: subtitle.id,
            label: subtitle.label,
            language: subtitle.language,
            hint: subtitle.hint,
            url: subtitle.url,
          },
          'upload',
        ),
      );
    }

    if (
      state.activeSubtitleId &&
      !bitmapTrack(state.activeSubtitleId) && !state.subtitleTracks.some((info) => info.id === state.activeSubtitleId)
    ) {
      state.activeSubtitleId = null;
    }
    if (!state.roomState || !state.roomState.videoUrl) {
      state.activeSubtitleId = null;
    }

    applySubtitleModes();
    renderTracksPanel();
  }

  function scheduleTextTrackSync() {
    clearTimeout(textTrackTimer);
    textTrackTimer = setTimeout(() => {
      if(bitmapTrack(state.activeSubtitleId))return;
      const showing = Array.from(els.video.textTracks || []).filter(
        (track) => track.mode === 'showing',
      );

      // Браузер иногда сам включает несколько дорожек одновременно. В этом
      // случае наша выбранная дорожка — главная, остальные выключаем.
      if (showing.length > 1) {
        applySubtitleModes();
        return;
      }

      const showingTrack = showing[0] || null;
      const info = showingTrack
        ? state.subtitleTracks.find((entry) => entry.element.track === showingTrack)
        : null;
      const embeddedIndex = embeddedSubtitleTracks().indexOf(showingTrack);
      const id = info ? info.id : embeddedIndex >= 0 ? 'embedded:' + embeddedIndex : null;
      if (id !== state.activeSubtitleId) {
        state.activeSubtitleId = id;
        renderTracksPanel();
        applySubtitleModes();
      }
    }, 80);
  }

  function selectSubtitle(id) {
    state.activeSubtitleId =
      id && (bitmapTrack(id) || state.subtitleTracks.some(info => info.id === id) ||
        embeddedSubtitleTracks().some((track, index) => id === 'embedded:' + index)) ? id : null;
    applySubtitleModes();
    renderTracksPanel();
  }

  function removeCustomSubtitle(id) {
    const index = state.customSubtitles.findIndex((subtitle) => subtitle.id === id);
    if (index === -1) return;
    const [removed] = state.customSubtitles.splice(index, 1);
    if (removed.blobUrl) {
      try {
        URL.revokeObjectURL(removed.blobUrl);
      } catch {
        /* noop */
      }
    }
    if (state.activeSubtitleId === id) state.activeSubtitleId = null;
    rebuildSubtitleTracks();
  }

  function makeTrackOption({ name, value, label, hint, checked, disabled, onChange, remove }) {
    const row = makeElement('div', 'track-option-row');
    const labelElement = makeElement('label', 'track-option');

    const input = document.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = value;
    input.checked = Boolean(checked);
    input.disabled = Boolean(disabled);
    input.addEventListener('change', () => {
      if (input.checked) onChange(value);
    });

    const text = makeElement('span', 'track-option__text');
    text.appendChild(makeElement('span', 'track-option__label', label));
    if (hint) text.appendChild(makeElement('span', 'track-option__hint', hint));

    labelElement.append(input, text);
    row.appendChild(labelElement);

    if (remove) {
      const removeButton = makeElement('button', 'option-remove', '✕');
      removeButton.type = 'button';
      removeButton.title = remove.title;
      removeButton.setAttribute('aria-label', remove.title);
      removeButton.addEventListener('click', remove.onClick);
      row.appendChild(removeButton);
    }

    return row;
  }

  function selectVersion(id) {
    const roomState = state.roomState;
    if (!roomState || !roomState.videoUrl) return;

    const next =
      id !== 'primary' && roomState.versions.some((version) => version.id === id)
        ? id
        : 'primary';
    const selected = roomState.versions.find((version) => version.id === next);
    if (next !== state.activeVersionId) {
      if (selected && selected.embedded) {
        toast('Готовим озвучку из файла…');
      }
      cancelPreloadWarmup();
      if (roomState.awaitingStart) {
        // Смена версии до общего старта: сбрасываем готовность, чтобы
        // остальные не запустили видео раньше, чем новая дорожка загрузится.
        state.lastBufferReportAt = 0;
        sendRaw({
          type: 'buffer',
          videoUrl: roomState.videoUrl,
          ahead: 0,
          target: PRELOAD_SECONDS,
          ready: false,
        });
      }
    }
    state.activeVersionId = next;
    state.programmaticSeekTarget = null;
    applyServerState('version');
    updateRoomDisplay();
    renderTracksPanel();
  }

  function renderTracksPanel() {
    const roomState = state.roomState;
    const hasVideo = Boolean(roomState && roomState.videoUrl);

    // Озвучки / версии.
    els.versionOptions.replaceChildren();
    els.versionOptions.appendChild(
      makeTrackOption({
        name: 'version',
        value: 'primary',
        label: 'Основная версия',
        hint: hasVideo ? 'Фильм из комнаты' : 'Сначала включите фильм',
        checked: state.activeVersionId === 'primary',
        disabled: !hasVideo,
        onChange: selectVersion,
      }),
    );

    if (roomState) {
      for (const version of roomState.versions) {
        els.versionOptions.appendChild(
          makeTrackOption({
            name: 'version',
            value: version.id,
            label: version.label,
            hint: version.embedded ? 'Дорожка из файла' : 'Дополнительная озвучка',
            checked: state.activeVersionId === version.id,
            onChange: selectVersion,
            remove: version.embedded
              ? undefined
              : {
                  title: `Удалить озвучку «${version.label}»`,
                  onClick: () => {
                    const sent = sendRaw({
                      type: 'control',
                      action: 'removeVersion',
                      versionId: version.id,
                    });
                    if (!sent) toast('Нет связи — не удалось удалить озвучку', 'error');
                  },
                },
          }),
        );
      }
    }

    if (hasVideo && roomState.versions.length === 0 && !roomState.peer?.audio?.length) {
      els.versionOptions.appendChild(
        makeElement(
          'p',
          'option-empty',
          'Пока одна версия. Добавьте ссылку на видеофайл с другой озвучкой — каждый сможет выбрать её у себя.',
        ),
      );
    }

    const prepared = state.activeVersionId==='primary' && roomState?.peer?.audio;
    if(prepared?.length){
      els.versionOptions.appendChild(makeElement('p','track-subhead','Озвучки из файла'));
      prepared.forEach((label,i)=>els.versionOptions.appendChild(makeTrackOption({
        name:'local-audio',value:String(i),label:(i+1)+'. '+label,hint:'AAC · стерео',
        checked:i===peers.audioIndex(),onChange:value=>{peers.selectAudio(Number(value));renderTracksPanel();}
      })));
    }
    const embeddedAudio = prepared?.length ? [] : getEmbeddedAudioTracks();
    if (hasVideo && embeddedAudio.length > 0) {
      els.versionOptions.appendChild(
        makeElement('p', 'track-subhead', 'Аудиодорожки внутри файла'),
      );
      embeddedAudio.forEach((track, index) => {
        els.versionOptions.appendChild(
          makeTrackOption({
            name: 'embedded-audio',
            value: String(index),
            label: track.label || track.language || `Дорожка ${index + 1}`,
            hint: 'Встроенная дорожка',
            checked: Boolean(track.enabled),
            onChange: (value) => {
              const tracks = getEmbeddedAudioTracks();
              const selected = Number(value);
              tracks.forEach((entry, entryIndex) => {
                try {
                  entry.enabled = entryIndex === selected;
                } catch {
                  /* noop */
                }
              });
              renderTracksPanel();
            },
          }),
        );
      });
    }

    // Субтитры.
    els.subtitleOptions.replaceChildren();
    els.subtitleOptions.appendChild(
      makeTrackOption({
        name: 'subtitle',
        value: 'off',
        label: 'Выключить',
        checked: !state.activeSubtitleId,
        onChange: () => selectSubtitle(null),
      }),
    );

    for (const info of state.subtitleTracks) {
      els.subtitleOptions.appendChild(
        makeTrackOption({
          name: 'subtitle',
          value: info.id,
          label: info.label,
          hint: info.hint || (info.source === 'upload' ? 'Ваш файл' : ''),
          checked: state.activeSubtitleId === info.id,
          disabled: !hasVideo,
          onChange: selectSubtitle,
          remove:
            info.source === 'upload'
              ? {
                  title: 'Удалить загруженные субтитры',
                  onClick: () => removeCustomSubtitle(info.id),
                }
              : undefined,
        }),
      );
    }

    const bitmapSubs=roomState?.peer?.subs || [];
    bitmapSubs.forEach((sub,i)=>{
      if(!sub.bitmap)return;
      const id='bitmap:'+i;
      els.subtitleOptions.appendChild(makeTrackOption({
        name:'subtitle',value:id,label:(i+1)+'. '+sub.label,hint:'Графические субтитры',
        checked:state.activeSubtitleId===id,onChange:selectSubtitle
      }));
    });
    const embeddedSubtitles = embeddedSubtitleTracks();
    embeddedSubtitles.forEach((track, index) => {
      const id = 'embedded:' + index;
      els.subtitleOptions.appendChild(makeTrackOption({
        name: 'subtitle',
        value: id,
        label: track.label || track.language || 'Дорожка ' + (index + 1),
        hint: 'Встроенные субтитры',
        checked: state.activeSubtitleId === id,
        onChange: selectSubtitle,
      }));
    });

    if (state.subtitleTracks.length === 0 && embeddedSubtitles.length === 0 && !bitmapSubs.some(s=>s.bitmap)) {
      els.subtitleOptions.appendChild(
        makeElement(
          'p',
          'option-empty',
          'Субтитров пока нет. Загрузите файл .srt или .vtt — он появится в списке.',
        ),
      );
    }

    els.subtitleUpload.disabled = !hasVideo;
  }

  function setTracksPanelOpen(open) {
    els.tracksPanel.hidden = !open;
    els.tracksBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) renderTracksPanel();
  }

  async function handleSubtitleUpload(file) {
    const roomState = state.roomState;
    if (!roomState || !roomState.videoUrl) {
      toast('Сначала включите фильм', 'error');
      return;
    }
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      toast('Файл субтитров больше 2 МБ — уменьшите его.', 'error');
      return;
    }

    let text;
    try {
      const buffer = await file.arrayBuffer();
      text = decodeSubtitleBytes(buffer);
    } catch {
      toast('Не удалось прочитать файл субтитров', 'error');
      return;
    }

    const normalized = toVtt(text);
    if (!/^WEBVTT/i.test(normalized.trimStart()) || !/-->/.test(normalized)) {
      toast('Это не похоже на SRT или VTT', 'error');
      return;
    }

    const blob = new Blob([normalized], { type: 'text/vtt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const label = file.name.replace(/\.[^.]+$/, '') || 'Мои субтитры';
    const subtitle = {
      id: `upload:${makeId()}`,
      label,
      language: 'und',
      hint: file.name,
      url,
      blobUrl: url,
    };

    state.customSubtitles.push(subtitle);
    state.activeSubtitleId = subtitle.id;
    rebuildSubtitleTracks();
    toast(`Субтитры «${label}» загружены`);
  }

  function updateConnectionBadge() {
    const badge = els.connectionBadge;
    badge.classList.remove(
      'status-badge--online',
      'status-badge--connecting',
      'status-badge--offline',
    );

    if (state.phase === 'room' && state.joined) {
      badge.textContent = 'На связи';
      badge.classList.add('status-badge--online');
    } else if (state.phase === 'connecting') {
      badge.textContent = 'Соединение…';
      badge.classList.add('status-badge--connecting');
    } else if (state.phase === 'reconnecting') {
      badge.textContent = 'Переподключение…';
      badge.classList.add('status-badge--connecting');
    } else {
      badge.textContent = 'Не в сети';
      badge.classList.add('status-badge--offline');
    }
  }

  function onVideoSeeked() {
    const video = els.video;
    if (state.loadingSource || state.bufferWarmup) return;
    const flaggedTarget = state.programmaticSeekTarget;

    if (flaggedTarget !== null) {
      state.programmaticSeekTarget = null;
      if (Math.abs(video.currentTime - flaggedTarget) < 0.5) return;
    }

    const roomState = state.roomState;
    if (!state.joined || !roomState || !roomState.videoUrl) return;
    if (state.loadedUrl !== effectiveVideoUrl()) return;

    sendControl({ action: 'seek', position: video.currentTime });
  }

  // -------------------------------------------------------------------------
  // Интерфейс комнаты
  // -------------------------------------------------------------------------

  function showRoomView() {
    els.landing.hidden = true;
    els.room.hidden = false;
    window.scrollTo(0, 0);
  }

  function showLandingView() {
    els.room.hidden = true;
    els.landing.hidden = false;
    window.scrollTo(0, 0);
  }

  function resetRoomData(previousCode, keepCode) {
    state.phase = 'landing';
    state.joined = false;
    state.pendingJoin = null;
    state.reconnectAttempt = 0;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    state.you = null;
    state.roomCode = null;
    state.roomState = null;
    state.users = [];
    state.messages = [];
    state.unread = 0;
    state.awaitingGesture = false;
    state.clockReady = false;
    state.serverOffset = 0;
    state.pendingControls.clear();
    state.viewerStates.clear();
    state.lastViewerReport = { key: '', at: 0 };
    state.scrubbing = false;
    if (state.controlsIdleTimer) {
      clearTimeout(state.controlsIdleTimer);
      state.controlsIdleTimer = null;
    }
    els.videoStage.classList.remove('is-controls-idle');
    state.programmaticSeekTarget = null;
    state.primaryVideoUrl = null;
    state.activeVersionId = 'primary';
    state.loadingSource = false;
    state.activeSubtitleId = null;
    state.preload = normalizePreload(null);
    state.preloadPending = false;
    state.lastBufferReportAt = 0;
    cancelPreloadWarmup();
    state.bufferWarmup = false;
    state.bufferWarmupBlocked = false;
    state.trackKey=null;
    pictures.select(null);
    peers.reset();
    removeAllTrackElements();
    clearCustomSubtitles();

    state.activeTab = 'library';

    // Сбрасываем интерфейс.
    els.vkUrl.value = '';
    els.urlInput.value = '';
    els.chatLog.replaceChildren();
    els.chatInput.value = '';
    els.avatars.replaceChildren();
    els.presenceLabel.textContent = '';
    els.roomCode.textContent = '······';
    els.videoTitle.textContent = 'Ничего не выбрано';
    els.playState.textContent = 'Вставьте ссылку на VK Видео или выберите файл';
    els.syncDot.className = 'sync-dot';
    els.speedSelect.disabled = true;
    els.tracksPanel.hidden = true;
    els.tracksBtn.hidden = false;
    els.tracksBtn.setAttribute('aria-expanded', 'false');
    els.versionLabel.value = '';
    els.versionUrl.value = '';
    els.versionOptions.replaceChildren();
    els.subtitleOptions.replaceChildren();
    els.subtitleUpload.value = '';
    els.uploadTitle.value = '';
    els.uploadFile.value = '';
    els.preloadOverlay.hidden = true;
    els.preloadStartBtn.disabled = true;
    hideJoinError();

    if (keepCode && previousCode) {
      els.codeInput.value = previousCode;
    } else {
      els.codeInput.value = '';
    }

    try {
      if (keepCode && previousCode) {
        history.replaceState(null, '', `${location.pathname}?room=${encodeURIComponent(previousCode)}`);
      } else {
        history.replaceState(null, '', location.pathname);
      }
    } catch {
      /* noop */
    }

    document.title = 'Cinecove — смотреть кино вместе';
    switchTab('library');
    updateConnectionBadge();
    updateSubmitLabel();
  }

  function leaveToLanding({ errorText = '', keepCode = false } = {}) {
    const previousCode = state.roomCode;
    const ws = state.ws;
    state.ws = null;
    state.intentionalClose = false;

    if (ws) {
      try {
        ws.close(1000, 'leave');
      } catch {
        /* noop */
      }
    }

    state.phase = 'landing';
    state.joined = false;
    state.roomState = null;
    clearPlayer();
    resetRoomData(previousCode, keepCode);
    showLandingView();
    setJoinBusy(false);

    if (errorText) showJoinError(errorText);
  }

  const VIEWER_STATUS_ICONS = {
    playing:
      '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M8 5.6 18.4 12 8 18.4V5.6Z" fill="currentColor"></path></svg>',
    paused:
      '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M8 5.8v12.4M16 5.8v12.4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"></path></svg>',
    idle:
      '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><circle cx="12" cy="12" r="7.2" fill="none" stroke="currentColor" stroke-width="1.8"></circle><path d="M12 8.4v4.2l2.7 1.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path></svg>',
  };

  function viewerMeta(status) {
    if (!status || !status.active) {
      if (state.roomState?.peer && status?.diagnostics) {
        const d = status.diagnostics;
        const label = d.mediaError || ['failed','disconnected'].includes(d.status) ? 'нет видео'
          : d.ready ? 'готов' : 'буферизация';
        return {state:'idle',label};
      }
      const hasVideo = Boolean(state.roomState && state.roomState.videoUrl);
      return { state: 'idle', label: hasVideo ? 'подключается' : 'ожидает фильм' };
    }
    if (status.playing) {
      return { state: 'playing', label: 'смотрит' };
    }
    return { state: 'paused', label: 'на паузе' };
  }

  function paintAvatarStatus(avatar, user) {
    const meta = viewerMeta(state.viewerStates.get(user.id));
    avatar.dataset.status = meta.state;
    avatar.title = `${user.id === (state.you && state.you.id) ? `${user.name} (вы)` : user.name} — ${meta.label}`;
    const badge = avatar.querySelector('.avatar__badge');
    if (badge) badge.className = `avatar__badge avatar__badge--${meta.state}`;
  }

  function renderUsers() {
    const users = state.users;
    els.avatars.replaceChildren();

    users.slice(0, 5).forEach((user) => {
      const avatar = makeElement('span', 'avatar', initials(user.name));
      avatar.dataset.userId = user.id;
      const badge = makeElement('span', 'avatar__badge');
      badge.setAttribute('aria-hidden', 'true');
      avatar.appendChild(badge);
      paintAvatarStatus(avatar, user);
      els.avatars.appendChild(avatar);
    });

    if (users.length > 5) {
      const more = makeElement('span', 'avatar avatar--more', `+${users.length - 5}`);
      more.title = `Ещё ${users.length - 5} ${plural(users.length - 5, ['участник', 'участника', 'участников'])}`;
      els.avatars.appendChild(more);
    }

    const count = users.length;
    els.presenceLabel.textContent =
      count <= 1 ? 'только вы' : `${count} ${plural(count, ['участник', 'участника', 'участников'])}`;
  }

  function updateAvatarBadges() {
    const byId = new Map(state.users.map((user) => [user.id, user]));
    els.avatars.querySelectorAll('.avatar[data-user-id]').forEach((avatar) => {
      const user = byId.get(avatar.dataset.userId);
      if (user) paintAvatarStatus(avatar, user);
    });
  }

  function buildViewerRow(user) {
    const row = makeElement('div', 'viewer-row viewer-row--idle');
    row.dataset.userId = user.id;
    row.setAttribute('role', 'listitem');
    const avatar = makeElement('span', 'viewer-avatar', initials(user.name));
    avatar.setAttribute('aria-hidden', 'true');
    const person = makeElement('span', 'viewer-person');
    person.append(makeElement('span', 'viewer-name'), makeElement('span', 'viewer-state'));
    const time = makeElement('time', 'viewer-time', '--:--:--');
    time.setAttribute('aria-hidden', 'true');
    const kick = makeElement('button', 'viewer-kick', '✕');
    kick.type = 'button';
    kick.hidden = true;
    kick.title = 'Исключить участника';
    kick.setAttribute('aria-label', 'Исключить участника');
    const network = makeElement('span','peer-info');
    network.hidden = true;
    network.append(makeElement('span','peer-link'),makeElement('span','peer-rate'),makeElement('span','peer-buffer'));
    const retry = makeElement('button','btn btn--ghost btn--small peer-retry','Повторить подключение');
    retry.type = 'button';
    retry.hidden = true;
    retry.addEventListener('click',()=>{
      if (user.id === state.you?.id) peers.retry();
      else sendRaw({type:'signal',to:user.id,videoUrl:state.roomState.videoUrl,signal:{retry:true}});
    });
    row.append(avatar, person, time, kick, network, retry);
    return row;
  }

  // Reconcile rows in place: timecodes update without replacing nodes, so the
  // mint ↔ lavender status transition can animate and keyboard focus is kept.
  function renderConnection(row, user, status) {
    const peer = state.roomState?.peer;
    const panel = row.querySelector('.peer-info');
    const retry = row.querySelector('.peer-retry');
    retry.hidden = true;
    panel.hidden = !peer;
    row.classList.toggle('has-peer',Boolean(peer));
    if (!peer) return;
    const data = status?.diagnostics;
    const stale = data && Date.now()+state.serverOffset-status.updatedAt > 8000;
    const host = user.id === peer.host;
    let mode = stale ? 'stale' : data?.status || (host ? 'hosting' : 'connecting');
    if (!stale && data?.mediaError && !['failed','disconnected'].includes(mode)) mode = 'error';
    retry.hidden = host || !['failed','disconnected','idle','stalled'].includes(mode) ||
      ![user.id,peer.host].includes(state.you?.id);
    const labels = {
      idle:'Плеер не запрашивает данные', stalled:'Нет ответа от ведущего',
      hosting:'Ведущий', connected:'Напрямую', connecting:'Соединяемся…',
      failed:'Нет прямой связи', disconnected:'Связь прервалась',
      stale:'Данные устарели', error:'Ошибка видео', alternate:'Другой источник'
    };
    const measuring = data && ['hosting','connected','stalled','idle'].includes(mode);
    const link = panel.querySelector('.peer-link');
    const rate = panel.querySelector('.peer-rate');
    const buffer = panel.querySelector('.peer-buffer');
    link.textContent = labels[mode] || labels.connecting;
    rate.hidden = !measuring;
    rate.textContent = measuring ? (host ? '↑ ' : '↓ ') +
      data.speed.toLocaleString('ru-RU',{maximumFractionDigits:2}) + ' Мбит/с' : '';
    rate.title = host ? 'Общая отдача зрителям за последний интервал' : 'Скорость получения видео. При полном буфере может быть нулевой.';
    const ahead = measuring && !host ? data.ahead : null;
    buffer.hidden = host || !measuring;
    buffer.textContent = !buffer.hidden ? 'Буфер '+(ahead == null ? '—' : ahead.toLocaleString('ru-RU')+' с') : '';
    const low = ahead != null && ahead < (peer.small ? 2 : 10) && !data.ready;
    panel.dataset.tone = !measuring ? (mode === 'connecting' ? 'wait' : 'warn') : low || mode === 'stalled' || mode === 'idle' ? 'warn' : 'ok';
    panel.style.setProperty('--reserve',ahead == null ? '0%' : Math.min(100,ahead/(peer.small ? 5 : 15)*100)+'%');
    panel.classList.toggle('has-buffer',ahead != null);
    row.setAttribute('aria-label',row.getAttribute('aria-label')+', '+[link,rate,buffer].map(n=>n.textContent).filter(Boolean).join(', '));
  }

  function renderViewers() {
    const users = state.users;
    const count = users.length;
    els.viewersCount.textContent = `${count} ${plural(count, ['зритель', 'зрителя', 'зрителей'])}`;
    const existing = new Map(
      Array.from(els.viewersList.querySelectorAll('.viewer-row[data-user-id]')).map((row) => [
        row.dataset.userId,
        row,
      ]),
    );
    const wanted = new Set(users.map((user) => user.id));
    for (const [id, row] of existing) {
      if (!wanted.has(id)) row.remove();
    }
    els.viewersList.querySelector('.viewer-list__empty')?.remove();

    if (count === 0) {
      els.viewersList.appendChild(
        makeElement('p', 'viewer-list__empty', 'Здесь появятся участники комнаты.'),
      );
      return;
    }

    for (const user of users) {
      const status = state.viewerStates.get(user.id);
      const meta = viewerMeta(status);
      const isYou = Boolean(state.you && state.you.id === user.id);
      const timecode = status && status.active ? formatTimecode(status.position) : '--:--:--';
      const row = existing.get(user.id) || buildViewerRow(user);
      row.className = `viewer-row viewer-row--${meta.state}`;
      row.setAttribute(
        'aria-label',
        `${user.name}${isYou ? ', вы' : ''}${user.isAdmin ? ', администратор' : ''}, ${status && status.active ? timecode : 'нет данных'}, ${meta.label}`,
      );

      const nameKey = `${user.name}|${isYou ? 'you' : 'guest'}|${user.isAdmin ? 'admin' : ''}`;
      const name = row.querySelector('.viewer-name');
      if (row.dataset.nameKey !== nameKey) {
        name.textContent = user.name;
        if (isYou) {
          name.appendChild(makeElement('em', 'viewer-you', user.isAdmin ? 'вы · админ' : 'вы'));
        } else if (user.isAdmin) {
          name.appendChild(makeElement('em', 'viewer-you', 'админ'));
        }
        row.dataset.nameKey = nameKey;
      }
      const avatar = row.querySelector('.viewer-avatar');
      const initialsNow = initials(user.name);
      if (avatar.textContent !== initialsNow) avatar.textContent = initialsNow;

      const stateKey = `${meta.state}|${meta.label}`;
      const stateLine = row.querySelector('.viewer-state');
      if (row.dataset.stateKey !== stateKey) {
        const icon = makeElement('span', 'viewer-state__icon');
        icon.innerHTML = VIEWER_STATUS_ICONS[meta.state];
        icon.setAttribute('aria-hidden', 'true');
        stateLine.replaceChildren(icon, document.createTextNode(meta.label));
        row.dataset.stateKey = stateKey;
      }

      const time = row.querySelector('.viewer-time');
      if (time.textContent !== timecode) time.textContent = timecode;
      if (status && status.active) {
        time.setAttribute('datetime', `PT${Math.max(0, Math.round(status.position))}S`);
      } else {
        time.removeAttribute('datetime');
      }
      const kick = row.querySelector('.viewer-kick');
      if (kick) {
        const canKick = Boolean(state.you && state.you.isAdmin && !isYou);
        kick.hidden = !canKick;
        if (canKick) {
          kick.title = `Исключить ${user.name} из комнаты`;
          kick.setAttribute('aria-label', `Исключить ${user.name} из комнаты`);
        }
      }
      renderConnection(row,user,status);
      els.viewersList.appendChild(row);
    }
  }

  function updateUnread() {
    if (state.unread <= 0) {
      els.chatUnread.hidden = true;
      els.chatUnread.textContent = '';
      return;
    }
    els.chatUnread.hidden = false;
    els.chatUnread.textContent = state.unread > 9 ? '9+' : String(state.unread);
  }

  function switchTab(tab) {
    state.activeTab = tab === 'chat' ? 'chat' : 'library';
    if (els.tabs) els.tabs.dataset.active = state.activeTab;

    els.tabButtons.forEach((button) => {
      const active = button.dataset.tab === state.activeTab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    els.tabLibrary.hidden = state.activeTab !== 'library';
    els.tabChat.hidden = state.activeTab !== 'chat';

    if (state.activeTab === 'chat') {
      state.unread = 0;
      updateUnread();
      renderChat({ scroll: true });
    }
  }

  function chatNode(message) {
    if (message.kind === 'system') {
      return makeElement('div', 'chat-system', message.text);
    }

    const own = Boolean(state.you && message.userId === state.you.id);
    const row = makeElement('div', `chat-message-row${own ? ' chat-message-row--own' : ''}`);
    row.style.setProperty('--chat-tint', message.color || '#9bafc4');

    const avatar = makeElement('span', 'chat-avatar', initials(message.name || 'Г'));
    avatar.style.setProperty('--avatar-tint', message.color || '#9bafc4');
    avatar.setAttribute('aria-hidden', 'true');

    const wrapper = makeElement('div', `chat-message${own ? ' chat-message--own' : ''}`);

    const meta = makeElement('div', 'chat-message__meta');
    const author = makeElement('span', 'chat-message__author', own ? 'Вы' : message.name || 'Гость');

    const time = document.createElement('time');
    time.className = 'chat-message__time';
    time.dateTime = new Date(Number(message.ts) || Date.now()).toISOString();
    time.textContent = formatClock(message.ts);

    meta.append(author, time);

    const text = makeElement('p', 'chat-message__text', message.text);
    wrapper.append(meta, text);
    row.append(avatar, wrapper);
    return row;
  }

  function renderChat({ scroll = false } = {}) {
    const log = els.chatLog;
    const wasAtBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.replaceChildren();

    if (state.messages.length === 0) {
      log.appendChild(makeElement('div', 'chat-empty', 'Пока тихо. Напишите другу первое сообщение.'));
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const message of state.messages) {
      fragment.appendChild(chatNode(message));
    }
    log.appendChild(fragment);

    if (scroll || wasAtBottom) {
      log.scrollTop = log.scrollHeight;
    }
  }

  function trimMessages() {
    if (state.messages.length > MAX_MESSAGES) {
      state.messages.splice(0, state.messages.length - MAX_MESSAGES);
    }
  }

  function onChatMessage(message) {
    if (!message.message || typeof message.message.text !== 'string') return;
    state.messages.push({ ...message.message, kind: 'chat' });
    trimMessages();

    if (state.activeTab === 'chat') {
      renderChat({ scroll: true });
    } else {
      state.unread += 1;
      updateUnread();
      renderChat();
    }
  }

  function onSystemMessage(message) {
    if (typeof message.text !== 'string' || !message.text) return;
    state.messages.push({
      kind: 'system',
      text: message.text,
      ts: Number(message.ts) || Date.now(),
    });
    trimMessages();

    if (state.activeTab === 'chat') {
      renderChat({ scroll: true });
    } else {
      renderChat();
    }
  }

  // -------------------------------------------------------------------------
  // Ссылки на видео
  // -------------------------------------------------------------------------

  function titleFromUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      const lastPart = url.pathname.split('/').filter(Boolean).pop() || '';
      const decoded = decodeURIComponent(lastPart);
      const title = decoded
        .replace(/\.[a-z0-9]{2,5}$/i, '')
        .replace(/[._-]+/g, ' ')
        .trim();
      return title || url.hostname;
    } catch {
      return 'Видео';
    }
  }

  // Копирование приглашения
  // -------------------------------------------------------------------------

  async function copyInviteLink() {
    if (!state.roomCode) return;
    let inviteOrigin = location.origin;
    if (inviteOrigin === 'http://127.0.0.1:39763') {
      if (!window.cinecoveShared && !confirm('Включить временную публичную ссылку через localhost.run для друзей? Сайт будет доступен до закрытия сервера.')) return;
      try {
        const response = await fetch('/api/home-share',{method:'POST',headers:{'X-Cinecove':'1'}});
        if (!response.ok) throw Error();
        inviteOrigin = (await response.json()).origin;
        window.cinecoveShared = true;
      } catch {
        return toast('Не удалось создать внешнюю ссылку. Попробуйте ещё раз.', 'error');
      }
    }
    const inviteUrl = `${inviteOrigin}${location.pathname}?room=${encodeURIComponent(state.roomCode)}`;

    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(inviteUrl);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied) {
      const helper = document.createElement('textarea');
      helper.value = inviteUrl;
      helper.setAttribute('readonly', '');
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      document.body.appendChild(helper);
      helper.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      helper.remove();
    }

    if (!copied) {
      toast(`Не удалось скопировать ссылку. Код комнаты: ${state.roomCode}`, 'error');
      return;
    }

    const host = new URL(inviteUrl).hostname;
    const isLocal =
      host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local');
    toast(
      isLocal
        ? 'Ссылка скопирована. Но localhost доступен только вам — другу нужен публичный адрес сайта.'
        : 'Ссылка-приглашение скопирована',
    );
  }

  // -------------------------------------------------------------------------
  // Обработчики
  // -------------------------------------------------------------------------

  function bindEvents() {
    $('choose-video').addEventListener('click', () => {
      switchTab('library');
      els.vkUrl.focus();
    });
    els.joinForm.addEventListener('submit', onSubmitJoin);
    els.nameInput.addEventListener('input', hideJoinError);
    els.codeInput.addEventListener('input', () => {
      const normalized = normalizeCode(els.codeInput.value);
      if (els.codeInput.value !== normalized) els.codeInput.value = normalized;
      hideJoinError();
      updateSubmitLabel();
    });

    els.copyCodeBtn.addEventListener('click', copyInviteLink);
    els.leaveBtn.addEventListener('click', () => leaveToLanding());
    els.homeLink.addEventListener('click', () => leaveToLanding());

    els.vcPlay.addEventListener('click', toggleNativePlayback);
    els.vcMute.addEventListener('click', toggleNativeMute);
    els.vcVolume.addEventListener('input', () => {
      wakeVideoControls();
      setNativeVolume(els.vcVolume.value);
    });
    els.vcFullscreen.addEventListener('click', toggleNativeFullscreen);
    els.video.addEventListener('click', toggleNativePlayback);
    els.videoStage.addEventListener('mousemove', wakeVideoControls, { passive: true });
    els.videoStage.addEventListener('pointerdown', wakeVideoControls, { passive: true });
    els.videoStage.addEventListener('touchstart', wakeVideoControls, { passive: true });
    els.videoStage.addEventListener('focusin', wakeVideoControls);
    els.videoControls.addEventListener('focusout', () => queueMicrotask(scheduleControlsIdle));
    els.videoStage.addEventListener('mouseleave', scheduleControlsIdle);
    els.video.addEventListener('play', wakeVideoControls);
    els.video.addEventListener('playing', wakeVideoControls);
    els.video.addEventListener('pause', () => {
      syncNativeControls();
      wakeVideoControls();
    });
    ['ended', 'seeked', 'volumechange', 'durationchange', 'loadedmetadata'].forEach((eventName) => {
      els.video.addEventListener(eventName, syncNativeControls);
    });
    document.addEventListener('fullscreenchange', () => {
      syncNativeControls();
      wakeVideoControls();
    });

    els.vcProgress.addEventListener('pointerdown', () => {
      state.scrubbing = true;
      clearControlsIdleTimer();
      els.videoStage.classList.remove('is-controls-idle');
    });
    els.vcProgress.addEventListener('input', () => {
      state.scrubbing = true;
      const value = Number(els.vcProgress.value) || 0;
      const duration = Number.isFinite(els.video.duration) ? els.video.duration : 0;
      els.vcCurrent.textContent = formatTime(value);
      els.vcProgress.style.setProperty(
        '--range-progress',
        `${duration > 0 ? clamp((value / duration) * 100, 0, 100) : 0}%`,
      );
    });
    const commitScrub = () => {
      if (!state.scrubbing) return;
      state.scrubbing = false;
      const value = Number(els.vcProgress.value) || 0;
      const roomState = state.roomState;
      if (roomState && roomState.videoUrl && roomState.provider !== 'vk' && state.joined) {
        try {
          els.video.currentTime = clampToDuration(value, els.video.duration);
        } catch {
          /* noop */
        }
      }
      syncNativeControls();
      wakeVideoControls();
    };
    els.vcProgress.addEventListener('change', commitScrub);
    els.vcProgress.addEventListener('pointercancel', () => {
      state.scrubbing = false;
      syncNativeControls();
      wakeVideoControls();
    });
    els.vcProgress.addEventListener('blur', () => {
      if (state.scrubbing) {
        state.scrubbing = false;
        syncNativeControls();
      }
    });

    els.tabButtons.forEach((button) => {
      button.addEventListener('click', () => switchTab(button.dataset.tab));
    });

    els.tracksBtn.addEventListener('click', () => {
      setTracksPanelOpen(els.tracksPanel.hidden);
    });
    els.tracksCloseBtn.addEventListener('click', () => {
      setTracksPanelOpen(false);
    });

    els.versionForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!state.joined || !state.roomState || !state.roomState.videoUrl) {
        toast('Сначала включите фильм', 'error');
        return;
      }

      const raw = els.versionUrl.value.trim();
      let url;
      try {
        url = new URL(raw);
      } catch {
        toast('Это не похоже на ссылку', 'error');
        return;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        toast('Нужна ссылка http:// или https://', 'error');
        return;
      }

      const label = els.versionLabel.value.trim().slice(0, 60) || titleFromUrl(url.href);
      const sent = sendRaw({
        type: 'control',
        action: 'addVersion',
        label,
        videoUrl: url.href,
      });
      if (!sent) {
        toast('Нет связи с сервером — попробуйте после переподключения', 'error');
        return;
      }

      els.versionLabel.value = '';
      els.versionUrl.value = '';
    });

    els.subtitleUpload.addEventListener('change', () => {
      const file =
        els.subtitleUpload.files && els.subtitleUpload.files[0]
          ? els.subtitleUpload.files[0]
          : null;
      els.subtitleUpload.value = '';
      if (file) handleSubtitleUpload(file);
    });

    [
      els.subtitleSize,
      els.subtitleColor,
      els.subtitleBg,
      els.subtitleOutline,
      els.subtitleFont,
    ].forEach((input) => {
      input.addEventListener('input', readSubtitleStyleControls);
      input.addEventListener('change', readSubtitleStyleControls);
    });

    els.vkForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!state.joined || state.phase !== 'room') {
        toast('Сначала войдите в комнату', 'error');
        return;
      }
      const raw = els.vkUrl.value.trim();
      if (!raw) return;

      let url;
      try {
        url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      } catch {
        toast('Это не похоже на ссылку VK', 'error');
        return;
      }
      if (
        url.protocol !== 'http:' &&
        url.protocol !== 'https:'
      ) {
        toast('Нужна ссылка http(s) на видео VK', 'error');
        return;
      }
      if (!/(^|\.)vk(video)?\.(com|ru)$/i.test(url.hostname)) {
        toast('Нужна ссылка на видео VK: vk.com/video… или vkvideo.ru/video…', 'error');
        return;
      }
      if (isLoopbackHost()) {
        toast(
          `VK не встраивает видео на localhost. Откройте тот же сайт по адресу ${vkLoopbackAlias()} — VK принимает этот локальный адрес.`,
          'error',
        );
        return;
      }

      const sent = sendControl({
        action: 'load',
        provider: 'vk',
        url: url.href,
        videoTitle: 'VK Видео',
      });
      if (!sent) {
        toast('Нет связи с сервером — попробуйте после переподключения', 'error');
        return;
      }
      els.vkUrl.value = '';
    });

    els.urlForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const raw = els.urlInput.value.trim();
      if (!raw) return;

      let url;
      try {
        url = new URL(raw);
      } catch {
        toast('Это не похоже на ссылку', 'error');
        return;
      }

      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        toast('Нужна ссылка http:// или https://', 'error');
        return;
      }

      const sent = sendControl({
        action: 'load',
        videoUrl: url.href,
        videoTitle: titleFromUrl(url.href),
      });

      if (!sent) {
        toast('Нет связи с сервером — попробуйте после переподключения', 'error');
        return;
      }
      els.urlInput.value = '';
    });

    $('buffer-mode').addEventListener('click',()=>{
      const room = state.roomState;
      if (room?.peer?.host === state.you?.id && room.awaitingStart) {
        sendControl({action:'bufferMode',videoUrl:room.videoUrl,small:!room.peer.small});
      }
    });
    $('peer-stop').addEventListener('click', () => {
      if (state.roomState?.peer?.host === state.you?.id) {
        sendControl({action:'stopPeer',videoUrl:state.roomState.videoUrl});
      }
    });
    $('prepare-local').addEventListener('click',async()=>{
      const button=$('prepare-local'), status=$('prepare-status');
      const quality=$('stream-quality');
      const preset=quality.value;
      const title=quality.selectedOptions[0].textContent;
      quality.disabled=true;
      const base='http://127.0.0.1:39761/';
      const post={method:'POST',headers:{'X-Cinecove':'1'}};
      const room=state.roomCode;
      button.disabled=true;
      status.textContent='Выберите фильм в окне Windows…';
      const controller=new AbortController();
      const cancel=()=>controller.abort();
      window.addEventListener('pagehide',cancel,{once:true});
      try{
        const res=await fetch(base+'choose?quality='+encodeURIComponent(preset),{...post,signal:controller.signal});
        if(!res.ok)throw Error();
        const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();
        let pending='',file;
        while(true){
          const {done,value}=await reader.read();
          if(done)break;
          const lines=(pending+value).split('\n');
          pending=lines.pop();
          for(const line of lines){
            const data=JSON.parse(line);
            if(data.error && preset!=='original'){status.textContent='Не удалось запустить NVENC. Проверьте драйвер NVIDIA и место на диске или выберите «Оригинал».';return;}
            if(data.error){status.textContent='Не удалось подготовить файл. Проверьте формат и свободное место на E:.';return;}
            if(data.processing)status.textContent='Анализируем дорожки…';
            if(data.percent!=null)status.textContent='Готовим звук и субтитры на ПК · '+data.percent+'%';
            if(data.token)file=data;
          }
        }
        if(!file){status.textContent='Выбор отменён';return;}
        const suffix='?token='+file.token;
        file.release=()=>{
          window.removeEventListener('pagehide',file.release);
          fetch(base+'release'+suffix,{...post,keepalive:true}).catch(()=>{});
        };
        window.addEventListener('pagehide',file.release,{once:true});
        if(preset!=='original' && file.quality!==preset){
          file.release();
          status.textContent='Перезапустите обработчик Cinecove через ярлык для подключения NVENC.';
          return;
        }
        file.read=async(part,pos,n,a,num=0,ms=0,meta=0)=>{
          const response=await fetch(base+'block'+suffix+'&part='+part+'&pos='+pos+'&n='+n+'&a='+a+'&num='+num+'&ms='+ms+'&meta='+meta);
          if(!response.ok)throw Error();
          return response.arrayBuffer();
        };
        file.name=file.name.replace(/\.[^.]+$/,'')+'.mp4';
        if(room!==state.roomCode||!shareLocalFile(file)){file.release();status.textContent='Повторите выбор файла в комнате';return;}
        status.textContent=title+(file.transfer==='smpte2084'?' · HDR':'')+' · '+'Озвучек: '+file.audio.length+' · Субтитров: '+file.subs.length+
          (file.skipped.length?' · Не поддерживаются: '+file.skipped.join(', '):'');
      }catch{status.textContent='Запустите Cinecove с ярлыка на ПК и разрешите доступ к локальной сети.';}
      finally{quality.disabled=false;button.disabled=false;window.removeEventListener('pagehide',cancel);}
    });
    els.uploadFile.addEventListener('change', () => {
      const file =
        els.uploadFile.files && els.uploadFile.files[0] ? els.uploadFile.files[0] : null;
      els.uploadFile.value = '';
      if (file) shareLocalFile(file);
    });

    els.viewersList.addEventListener('click', (event) => {
      const button = event.target.closest('.viewer-kick');
      if (!button || !state.you || !state.you.isAdmin) return;
      const row = button.closest('.viewer-row');
      const userId = row && row.dataset.userId;
      if (!userId || (state.you && state.you.id === userId)) return;
      if (!sendRaw({ type: 'kick', userId })) {
        toast('Нет связи с сервером — попробуйте ещё раз.', 'error');
      }
    });

    els.preloadStartBtn.addEventListener('click', () => {
      const roomState = state.roomState;
      if (
        !state.joined ||
        !roomState ||
        !roomState.awaitingStart ||
        !state.preload.allReady ||
        state.preloadPending
      ) {
        return;
      }

      if (state.bufferWarmup) finishPreloadWarmup();
      state.preloadPending = true;
      updatePreloadOverlay();
      const sent = sendControl({ action: 'play', position: expectedPosition(roomState) });
      if (!sent) {
        state.preloadPending = false;
        updatePreloadOverlay();
        toast('Нет связи с сервером — попробуйте ещё раз', 'error');
        return;
      }

      // Запускаем локально прямо из клика, чтобы браузер не заблокировал
      // воспроизведение со звуком. Сервер подтвердит старт и разошлёт его всем.
      try {
        const playPromise = els.video.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => {});
        }
      } catch {
        /* noop */
      }
    });

    els.chatForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = els.chatInput.value.trim();
      if (!text) return;
      if (!sendRaw({ type: 'chat', text })) {
        toast('Нет связи — сообщение не отправлено', 'error');
        return;
      }
      els.chatInput.value = '';
    });

    els.speedSelect.addEventListener('change', () => {
      const roomState = state.roomState;
      if (!state.joined || !roomState || !roomState.videoUrl) {
        updateRoomDisplay();
        return;
      }
      if (isVkRoom()) {
        updateRoomDisplay();
        return;
      }
      const rate = Number(els.speedSelect.value);
      if (!Number.isFinite(rate) || Math.abs(rate - roomState.rate) < 0.001) return;

      const position =
        state.loadedUrl === effectiveVideoUrl()
          ? els.video.currentTime
          : expectedPosition(roomState);
      const sent = sendControl({ action: 'rate', rate, position });
      if (!sent) {
        syncSpeedSelect(roomState.rate);
        toast('Нет связи — скорость не изменилась', 'error');
      }
    });

    els.tapToPlay.addEventListener('click', () => {
      if (isVkRoom()) {
        vkTapToPlay();
        return;
      }
      state.awaitingGesture = false;
      hideTapOverlay();
      alignPlayer();
    });

    // События видеоплеера.
    els.video.addEventListener('play', () => {
      if (state.loadingSource || state.bufferWarmup) return;
      if (state.roomState && state.roomState.awaitingStart) {
        if (!state.preloadPending) {
          try {
            els.video.pause();
          } catch {
            /* noop */
          }
        }
        return;
      }
      state.awaitingGesture = false;
      hideTapOverlay();
      const roomState = state.roomState;
      if (roomState && roomState.videoUrl && state.joined && !roomState.playing) {
        sendControl({ action: 'play', position: els.video.currentTime });
      }
    });

    els.video.addEventListener('pause', () => {
      if (state.loadingSource || state.bufferWarmup) return;
      const roomState = state.roomState;
      showBuffering(false);
      if (
        roomState &&
        roomState.videoUrl &&
        state.joined &&
        roomState.playing &&
        !els.video.ended
      ) {
        sendControl({ action: 'pause', position: els.video.currentTime });
      }
    });

    els.video.addEventListener('ended', () => {
      if (state.loadingSource || state.bufferWarmup) return;
      const roomState = state.roomState;
      if (roomState && roomState.playing && state.joined) {
        const position = Number.isFinite(els.video.duration)
          ? els.video.duration
          : expectedPosition(roomState);
        sendControl({ action: 'pause', position });
      }
    });

    els.video.addEventListener('seeked', onVideoSeeked);

    els.video.addEventListener('progress', () => {
      drivePreload();
    });

    els.video.addEventListener('loadeddata', () => {
      reportBuffer(true);
      drivePreload();
    });

    try {
      els.video.textTracks.addEventListener('change', scheduleTextTrackSync);
      els.video.textTracks.addEventListener('addtrack', renderTracksPanel);
      els.video.textTracks.addEventListener('removetrack', renderTracksPanel);
    } catch {
      /* noop */
    }

    try {
      if (els.video.audioTracks && typeof els.video.audioTracks.addEventListener === 'function') {
        els.video.audioTracks.addEventListener('addtrack', renderTracksPanel);
        els.video.audioTracks.addEventListener('removetrack', renderTracksPanel);
        els.video.audioTracks.addEventListener('change', () => {
          if (!els.tracksPanel.hidden) renderTracksPanel();
        });
      }
    } catch {
      /* noop */
    }

    els.video.addEventListener('loadedmetadata', () => {
      state.loadingSource = false;
      if (state.roomState && state.loadedUrl === effectiveVideoUrl()) {
        alignPlayer({ hardSeek: true });
      }
      updatePlaybackInfo();
      renderTracksPanel();
      reportBuffer(true);
      drivePreload();
      updatePreloadOverlay();
    });

    els.video.addEventListener('canplay', () => {
      showBuffering(false);
      reportBuffer(true);
      drivePreload();
    });

    els.video.addEventListener('waiting', () => {
      if (state.roomState && state.roomState.playing) {
        showBuffering(true, 'Буферизация…');
      }
    });

    els.video.addEventListener('stalled', () => {
      if (state.roomState && state.roomState.playing) {
        showBuffering(true, 'Буферизация…');
      }
    });

    els.video.addEventListener('playing', () => {
      showBuffering(false);
      hideTapOverlay();
      updatePlaybackInfo();
    });

    els.video.addEventListener('timeupdate', () => {
      updatePlaybackInfo();
      if (state.bufferWarmup || (state.roomState && state.roomState.awaitingStart)) {
        drivePreload();
      }
    });

    els.video.addEventListener('error', () => {
      state.loadingSource = false;
      if (!state.loadedUrl) return;
      showBuffering(false);
      if (state.roomState?.peer && state.loadedUrl === state.roomState.videoUrl) {
        const mode = peers.metrics()?.status;
        if (mode === 'connected' || mode === 'hosting') toast('Плеер не открыл видео. Проверьте кодек и контейнер, попробуйте MP4 с H.264.', 'error');
        return;
      }
      const isDerivedAudio = /\/api\/media-audio\//.test(state.loadedUrl);
      const isMkv = /\.mkv(?:\?|$)/i.test(state.loadedUrl);
      toast(
        isDerivedAudio
          ? 'Не удалось подготовить озвучку из файла. Проверьте, что на сервере установлен ffmpeg.'
          : isMkv
            ? 'Браузер не смог открыть MKV. Если внутри H.265/HEVC, сконвертируйте видео в MP4 (H.264/AAC) или WebM.'
            : 'Не удалось воспроизвести видео. Нужен прямой MP4, WebM или MKV (H.264/AAC).',
        'error',
      );
    });
  }

  function initGlassSheen() {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const surfaces = '.join-card, .topbar, .now-playing, .viewers-panel, .side-pane, .player-placeholder, .viewer-row, .tracks-panel, .upload-box';
    const controls = 'button, .upload-file-btn, summary';
    let surface = null;
    let control = null;
    let point = null;
    let frame = 0;

    document.addEventListener('click', event => {
      if (reducedMotion.matches || !(event.target instanceof Element)) return;
      const button = event.target.closest(controls);
      if (!button || button.disabled || event.target.matches('input') || button.matches('.tap-to-play, summary')) return;
      const rect = button.getBoundingClientRect();
      const x = event.detail ? event.clientX - rect.left : rect.width / 2;
      const y = event.detail ? event.clientY - rect.top : rect.height / 2;
      const origin = x + 'px ' + y + 'px';
      button.animate([
        { clipPath: 'circle(0 at ' + origin + ')', opacity: 1 },
        { clipPath: 'circle(145% at ' + origin + ')', opacity: 0 }
      ], { pseudoElement: '::before', duration: 540, easing: 'ease-out' });
      button.animate([
        { scale: '0.96' }, { scale: '1.035', offset: 0.45 }, { scale: '1' }
      ], { duration: 320, easing: 'ease-out' });
    });

    function hoverPosition(element) {
      if (!element || !element.isConnected || !point) return null;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      return {
        x: clamp((point.x - rect.left) / rect.width, 0, 1),
        y: clamp((point.y - rect.top) / rect.height, 0, 1),
      };
    }

    function paint() {
      frame = 0;
      const sheen = control?.matches('.btn--primary, #choose-video') ? null : hoverPosition(surface);
      const tilt = hoverPosition(control);
      if (sheen) {
        surface.style.setProperty('--sheen-x', `${(sheen.x * 100).toFixed(1)}%`);
        surface.style.setProperty('--sheen-y', `${(sheen.y * 100).toFixed(1)}%`);
        surface.classList.add('is-sheen');
      }
      if (tilt) {
        control.style.setProperty('--control-x', `${(tilt.x * 100).toFixed(1)}%`);
        control.style.setProperty('--control-y', `${(tilt.y * 100).toFixed(1)}%`);
        control.style.setProperty('--control-tilt-x', `${((0.5 - tilt.y) * 21).toFixed(1)}deg`);
        control.style.setProperty('--control-tilt-y', `${((tilt.x - 0.5) * 21).toFixed(1)}deg`);
      }
    }

    function resetControl() {
      if (!control) return;
      for (const property of ['--control-x', '--control-y', '--control-tilt-x', '--control-tilt-y']) {
        control.style.removeProperty(property);
      }
    }

    function resetSurface() {
      if (!surface) return;
      surface.classList.remove('is-sheen');
      surface.style.removeProperty('--sheen-x');
      surface.style.removeProperty('--sheen-y');
    }

    function clearSheen() {
      resetSurface();
      resetControl();
      surface = null;
      control = null;
    }

    document.addEventListener('pointermove', (event) => {
      if (reducedMotion.matches || event.pointerType === 'touch' || !(event.target instanceof Element)) return;
      const nextSurface = event.target.closest(surfaces);
      const nextControl = event.target.closest(controls);
      if (nextSurface !== surface) resetSurface();
      if (nextControl !== control) resetControl();
      surface = nextSurface;
      control = nextControl;
      point = { x: event.clientX, y: event.clientY };
      if (!frame && (surface || control)) frame = requestAnimationFrame(paint);
    }, { passive: true });

    document.addEventListener('pointerleave', clearSheen);
    reducedMotion.addEventListener('change', clearSheen);
  }

  function init() {
    try {
      const savedName = localStorage.getItem(NAME_KEY);
      if (savedName) els.nameInput.value = savedName;
    } catch {
      /* noop */
    }

    const params = new URLSearchParams(location.search);
    const inviteCode = normalizeCode(params.get('room'));
    if (inviteCode) els.codeInput.value = inviteCode;

    bindEvents();
    initGlassSheen();

    try {
      state.subtitleStyle = loadSubtitleStyle();
      applySubtitleStyle();
    } catch (error) {
      console.warn('Не удалось применить настройки субтитров:', error);
    }

    // Кнопка входа включается только после того, как обработчики уже
    // повешены: это защищает от отправки формы до загрузки app.js.
    setJoinBusy(false);
    updateConnectionBadge();
    updatePlaybackInfo();

    setInterval(syncTick, 2000);
    setInterval(vkSyncTick, 500);
    setInterval(updatePlaybackInfo, 1000);
    setInterval(reportViewerStatus, 1000);
    setInterval(() => {
      drivePreload();
      if (state.roomState?.peer && state.roomState.playing) reportBuffer();
    }, 750);
    setInterval(() => {
      if (state.joined) sendRaw({ type: 'ping' });
    }, 15000);
  }

  init();
})();
