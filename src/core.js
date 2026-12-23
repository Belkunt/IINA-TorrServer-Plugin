"use strict";

/**
 * Чистая логика плагина TorrServer для IINA.
 * Не зависит от API IINA — используется в тестах (Node) и в index.js (JavaScriptCore).
 */

const DEFAULT_SERVER_URL = "http://localhost:8090";

const VIDEO_EXTENSIONS = [
  "mp4", "m4v", "mkv", "webm", "mov", "ts", "m2ts", "mts", "mpg", "mpeg", "mpe",
  "mpv", "vob", "avi", "wmv", "flv", "ogv", "3gp", "3g2", "rm", "rmvb", "divx",
  "asf", "f4v", "m2v", "dat",
];

// Контейнеры, которые лучше всего подходят для потокового просмотра.
const PREFERRED_VIDEO_EXTENSIONS = [
  "mp4", "m4v", "mkv", "webm", "mov", "ts", "m2ts", "mts", "mpg", "mpeg",
];

const AUDIO_EXTENSIONS = [
  "mp3", "flac", "aac", "m4a", "m4b", "ogg", "oga", "opus", "wav", "wma",
  "ac3", "dts", "mka", "ape", "alac", "aiff", "aif",
];

// Сэмплы/трейлеры не должны выбираться основным файлом, если есть основной фильм.
const SAMPLE_RE = /(?:^|[^a-z0-9])(samples?|trailers?|preview|трейлер)(?:[^a-z0-9]|$)/i;

function basename(path) {
  const s = String(path == null ? "" : path);
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}

function extensionOf(path) {
  const name = basename(path);
  const i = name.lastIndexOf(".");
  if (i <= 0 || i === name.length - 1) return "";
  return name.slice(i + 1).toLowerCase();
}

function isVideoFile(path) {
  return VIDEO_EXTENSIONS.indexOf(extensionOf(path)) >= 0;
}

function isAudioFile(path) {
  return AUDIO_EXTENSIONS.indexOf(extensionOf(path)) >= 0;
}

function isSamplePath(path) {
  return SAMPLE_RE.test(String(path == null ? "" : path));
}

function normalizeServerUrl(url) {
  // управляющие символы (включая переводы строк) в адресе недопустимы
  let s = String(url == null ? "" : url).replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!s) return DEFAULT_SERVER_URL;
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  s = s.replace(/\/+$/, "");
  return s;
}

/**
 * Определяет, является ли источник загрузки IINA (mpv stream-open-filename)
 * локальным .torrent-файлом.
 * Возвращает { kind: "file", path } | null.
 * Magnet-ссылки не перехватываются: добавление magnet в TorrServer MatriX.141.5
 * может заблокировать обработчик /torrents до получения метаданных.
 */
function parseTorrentSource(source) {
  const raw = String(source == null ? "" : source).trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return null;
  if (/^magnet:/i.test(raw)) return null;

  let p = raw;
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\/(?:localhost)?/i, "");
    try {
      p = decodeURIComponent(p);
    } catch (_) {
      // оставляем как есть, если это не процентное кодирование
    }
  }
  if (!/\.torrent$/i.test(p)) return null;
  return { kind: "file", path: p };
}

function parseJson(text) {
  if (text && typeof text === "object") return text;
  const s = String(text == null ? "" : text).trim();
  if (!s) throw new Error("Пустой ответ TorrServer");
  try {
    return JSON.parse(s);
  } catch (_) {
    throw new Error("Некорректный JSON от TorrServer: " + s.slice(0, 200));
  }
}

function parseEcho(text) {
  const s = String(text == null ? "" : text).trim();
  if (!s) return "";
  return s.split(/\r?\n/)[0].trim();
}

function normalizeStatusObject(obj) {
  const item = Array.isArray(obj) ? obj[0] : obj;
  if (!item || typeof item !== "object") {
    throw new Error("Некорректный ответ TorrServer: нет данных о торренте");
  }
  let fileStats = Array.isArray(item.file_stats) ? item.file_stats : [];
  if (!fileStats.length && typeof item.data === "string") {
    try {
      const data = JSON.parse(item.data);
      const files = data && data.TorrServer && data.TorrServer.Files;
      if (Array.isArray(files)) fileStats = files;
    } catch (_) {
      // поле data не обязательное
    }
  }
  return {
    hash: typeof item.hash === "string" ? item.hash : "",
    name: item.name || item.title || "",
    title: item.title || item.name || "",
    stat: item.stat,
    statString: item.stat_string || "",
    fileStats: fileStats.filter(function (f) {
      return f && typeof f.path === "string" && f.id !== undefined && f.id !== null;
    }),
  };
}

function parseUploadResponse(text) {
  const status = normalizeStatusObject(parseJson(text));
  if (!status.hash) {
    throw new Error("TorrServer не вернул hash торрента: " + String(text).slice(0, 200));
  }
  return status;
}

function parseTorrentStatus(text) {
  return normalizeStatusObject(parseJson(text));
}

/**
 * Выбирает основной медиафайл торрента.
 * Правила: видео (если есть) → без "sample"/"trailer" → предпочтительные контейнеры → самый крупный.
 * Если видео нет — аудио по тем же правилам.
 * Возвращает { file, kind, candidates, mediaFiles } | null.
 */
function pickMediaFile(fileStats) {
  const files = (Array.isArray(fileStats) ? fileStats : []).filter(function (f) {
    return f && typeof f.path === "string" && f.id !== undefined && f.id !== null;
  });
  const videos = files.filter(function (f) { return isVideoFile(f.path); });
  const audios = files.filter(function (f) { return isAudioFile(f.path); });

  let kind = null;
  let list = [];
  let preferred = null;
  if (videos.length) {
    kind = "video";
    list = videos;
    preferred = PREFERRED_VIDEO_EXTENSIONS;
  } else if (audios.length) {
    kind = "audio";
    list = audios;
  }
  if (!list.length) return null;

  const nonSample = list.filter(function (f) { return !isSamplePath(f.path); });
  let pool = nonSample.length ? nonSample : list.slice();
  if (preferred) {
    const preferredPool = pool.filter(function (f) {
      return preferred.indexOf(extensionOf(f.path)) >= 0;
    });
    if (preferredPool.length) pool = preferredPool;
  }
  pool.sort(function (a, b) {
    return (Number(b.length) || 0) - (Number(a.length) || 0);
  });
  return { file: pool[0], kind: kind, candidates: pool, mediaFiles: list };
}

function buildPlayUrl(serverUrl, hash, id) {
  const base = normalizeServerUrl(serverUrl);
  return base + "/play/" + encodeURIComponent(String(hash)) + "/" + encodeURIComponent(String(id));
}

function buildStreamTitle(name, filePath) {
  const fileName = basename(filePath);
  const baseTitle = String(name == null ? "" : name).trim();
  if (baseTitle && fileName) return baseTitle + " — " + fileName;
  return baseTitle || fileName || "TorrServer";
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = i === 0 ? 0 : 1;
  return v.toFixed(digits) + " " + units[i];
}

function formatFileChoiceLabel(file) {
  return String(file.path) + " (" + formatBytes(file.length) + ")";
}

function curlQuoteFileArg(path) {
  const escaped = String(path).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return 'file=@"' + escaped + '"';
}

function buildEchoArgs(serverUrl) {
  return ["-sS", "-m", "3", normalizeServerUrl(serverUrl) + "/echo"];
}

function buildUploadArgs(serverUrl, path, saveToDb) {
  const args = ["-sS", "-m", "60", "-F", curlQuoteFileArg(path)];
  // TorrServer сохраняет торрент в БД при наличии поля save (значение не важно),
  // поэтому при saveToDb=false поле не передаётся вовсе.
  if (saveToDb) {
    args.push("-F", "save=true");
  }
  args.push(normalizeServerUrl(serverUrl) + "/torrent/upload");
  return args;
}

function buildTorrentsArgs(serverUrl, payload) {
  return [
    "-sS", "-m", "15",
    "-X", "POST",
    "-H", "Content-Type: application/json",
    "--data-binary", JSON.stringify(payload),
    normalizeServerUrl(serverUrl) + "/torrents",
  ];
}

function buildTorrentsListArgs(serverUrl) {
  return buildTorrentsArgs(serverUrl, { action: "list" });
}

const TORRENT_STAT_LABELS = {
  0: "Добавлен",
  1: "Получение метаданных",
  2: "Предзагрузка",
  3: "Работает",
  4: "Закрыт",
  5: "В базе",
};

function torrentStatusLabel(stat, fallback) {
  const n = Number(stat);
  if (Object.prototype.hasOwnProperty.call(TORRENT_STAT_LABELS, n)) {
    return TORRENT_STAT_LABELS[n];
  }
  return fallback ? String(fallback) : "Неизвестно";
}

/**
 * Разбор ответа POST /torrents {"action":"list"}.
 * Пустой ответ (TorrServer возвращает пустое тело при пустом списке в некоторых версиях)
 * и "[]" дают пустой массив. Результат отсортирован по времени добавления (новые сверху).
 */
function parseTorrentsListResponse(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return [];
  const data = parseJson(raw);
  let arr = [];
  if (Array.isArray(data)) {
    arr = data;
  } else if (data && typeof data === "object") {
    if (Array.isArray(data.torrents)) arr = data.torrents;
    else if (data.hash) arr = [data];
  }
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!item || typeof item !== "object") continue;
    const hash = typeof item.hash === "string" ? item.hash : "";
    if (!hash) continue;
    const size = Number(item.torrent_size || item.size) || 0;
    out.push({
      hash: hash,
      name: item.name || item.title || hash,
      title: item.title || item.name || hash,
      stat: Number(item.stat) || 0,
      statString: item.stat_string || "",
      statusLabel: torrentStatusLabel(item.stat, item.stat_string),
      size: size,
      sizeLabel: formatBytes(size),
      totalPeers: Number(item.total_peers) || 0,
      pendingPeers: Number(item.pending_peers) || 0,
      category: item.category || "",
      timestamp: Number(item.timestamp) || 0,
    });
  }
  out.sort(function (a, b) {
    if ((b.timestamp || 0) !== (a.timestamp || 0)) return (b.timestamp || 0) - (a.timestamp || 0);
    return String(a.name).localeCompare(String(b.name));
  });
  return out;
}

function parseServersList(value) {
  let raw;
  if (Array.isArray(value)) raw = value.join("\n");
  else raw = String(value == null ? "" : value);
  const parts = raw.split(/[\n,;]+/);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i].trim();
    if (!item) continue;
    const normalized = normalizeServerUrl(item);
    if (out.indexOf(normalized) < 0) out.push(normalized);
  }
  if (!out.length) out.push(DEFAULT_SERVER_URL);
  return out;
}

/** Маскирует логин/пароль в URL для логов и сообщений: http://user:pass@host → http://***@host */
function redactUrl(value) {
  const s = String(value == null ? "" : value);
  return s.replace(/^(https?:\/\/)[^\/@\s]+@/i, "$1***@");
}

function serverLabel(url) {
  return normalizeServerUrl(url).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

/**
 * Объединяет результаты опроса нескольких серверов:
 * results: [{ server, ok, version, error, torrents }].
 * Возвращает { servers: [{url,label,version,ok,error}], torrents (микс с полями server/serverLabel/key), error }.
 * error непустой только если ни один сервер не ответил.
 */
function combineServerResults(results) {
  const servers = [];
  const torrents = [];
  let okCount = 0;
  let pendingCount = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i] || {};
    const url = normalizeServerUrl(r.server);
    const label = serverLabel(url);
    if (r.pending) {
      pendingCount++;
      servers.push({ url: url, label: label, version: r.version || "", ok: false, pending: true, error: "" });
      continue;
    }
    const ok = !!r.ok;
    servers.push({
      url: url,
      label: label,
      version: r.version || "",
      ok: ok,
      pending: false,
      error: ok ? "" : String(r.error || "TorrServer недоступен по адресу " + url),
    });
    if (!ok) continue;
    okCount++;
    const list = Array.isArray(r.torrents) ? r.torrents : [];
    for (let j = 0; j < list.length; j++) {
      const t = list[j];
      if (!t || !t.hash) continue;
      torrents.push({
        hash: t.hash,
        name: t.name,
        title: t.title,
        stat: t.stat,
        statString: t.statString,
        statusLabel: t.statusLabel,
        size: t.size,
        sizeLabel: t.sizeLabel,
        totalPeers: t.totalPeers,
        pendingPeers: t.pendingPeers,
        category: t.category,
        timestamp: t.timestamp,
        server: url,
        serverLabel: label,
        key: url + "|" + t.hash,
      });
    }
  }
  torrents.sort(function (a, b) {
    if ((b.timestamp || 0) !== (a.timestamp || 0)) return (b.timestamp || 0) - (a.timestamp || 0);
    if (a.name !== b.name) return String(a.name).localeCompare(String(b.name));
    return String(a.server).localeCompare(String(b.server));
  });
  let error = "";
  if (!servers.length) {
    error = "Не задано ни одного адреса TorrServer.";
  } else if (pendingCount === 0 && okCount === 0) {
    error = servers.map(function (srv) { return srv.error; }).join("\n");
  }
  return { servers: servers, torrents: torrents, error: error, pending: pendingCount > 0 };
}

/** Ищет в Swagger-документе TorrServer endpoint подписки на события (SSE). */
function findEventEndpoint(doc) {
  if (!doc || typeof doc !== "object") return null;
  const paths = doc.paths && typeof doc.paths === "object" ? doc.paths : {};
  const keys = Object.keys(paths);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!/^\/[^\s\u0000-\u001F\u007F]+$/.test(key)) continue; // только безопасный путь
    if (!/\/(events?|sse|subscribe|notifications?|updates?)(\/|$)/i.test(key)) continue;
    const item = paths[key];
    if (item && typeof item === "object" && item.get) return key;
  }
  return null;
}

function buildSwaggerArgs(serverUrl) {
  return ["-sS", "-m", "4", normalizeServerUrl(serverUrl) + "/swagger/doc.json"];
}

function buildSseArgs(url) {
  return ["-sS", "-N", "--max-time", "3600", "-H", "Accept: text/event-stream", String(url)];
}

/**
 * Разбор сохранённого размера окна "ширинаxвысота" с ограничениями.
 * Возвращает { width, height }.
 */
function parseWindowSize(value, fallback) {
  const def = fallback || { width: 820, height: 580 };
  const m = String(value == null ? "" : value).trim().match(/^(\d{2,5})\s*[xх×]\s*(\d{2,5})$/i);
  if (!m) return { width: def.width, height: def.height };
  let w = parseInt(m[1], 10);
  let h = parseInt(m[2], 10);
  if (!isFinite(w) || !isFinite(h)) return { width: def.width, height: def.height };
  w = Math.min(2400, Math.max(640, w));
  h = Math.min(1600, Math.max(420, h));
  return { width: w, height: h };
}

/**
 * Позиция окна по центру области экрана screen = { x, y, width, height } (координаты Cocoa).
 * Если окно больше экрана — прижимается к левому/нижнему краю области.
 */
function centerWindowPosition(width, height, screen) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const sx = Number(screen && screen.x) || 0;
  const sy = Number(screen && screen.y) || 0;
  const sw = Number(screen && screen.width) || 0;
  const sh = Number(screen && screen.height) || 0;
  if (!sw || !sh) return { x: null, y: null };
  let x = Math.round(sx + (sw - w) / 2);
  let y = Math.round(sy + (sh - h) / 2);
  if (w >= sw) x = Math.round(sx);
  else x = Math.max(Math.round(sx), x);
  if (h >= sh) y = Math.round(sy);
  else y = Math.max(Math.round(sy), y);
  return { x: x, y: y };
}

function formatWindowSize(width, height) {
  return Math.round(Number(width) || 0) + "x" + Math.round(Number(height) || 0);
}

function escapeAppleScriptString(s) {
  // Управляющие символы (в т.ч. переводы строк) заменяем пробелами: строка остаётся
  // однострочной литеральной строкой AppleScript; кавычки и слеши экранируем.
  return String(s == null ? "" : s)
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

function buildChooseScript(promptText, items) {
  const list = "{" + items.map(function (item) {
    return '"' + escapeAppleScriptString(item) + '"';
  }).join(", ") + "}";
  return [
    "set theItems to " + list,
    'set theChoice to choose from list theItems with title "TorrServer" with prompt "' +
      escapeAppleScriptString(promptText) + '" default items {item 1 of theItems}',
    'if theChoice is false then return "__TORRSERVER_CANCEL__"',
    "return item 1 of theChoice",
  ].join("\n");
}

module.exports = {
  DEFAULT_SERVER_URL: DEFAULT_SERVER_URL,
  VIDEO_EXTENSIONS: VIDEO_EXTENSIONS,
  PREFERRED_VIDEO_EXTENSIONS: PREFERRED_VIDEO_EXTENSIONS,
  AUDIO_EXTENSIONS: AUDIO_EXTENSIONS,
  basename: basename,
  extensionOf: extensionOf,
  isVideoFile: isVideoFile,
  isAudioFile: isAudioFile,
  isSamplePath: isSamplePath,
  normalizeServerUrl: normalizeServerUrl,
  parseTorrentSource: parseTorrentSource,
  parseJson: parseJson,
  parseEcho: parseEcho,
  normalizeStatusObject: normalizeStatusObject,
  parseUploadResponse: parseUploadResponse,
  parseTorrentStatus: parseTorrentStatus,
  pickMediaFile: pickMediaFile,
  buildPlayUrl: buildPlayUrl,
  buildStreamTitle: buildStreamTitle,
  formatBytes: formatBytes,
  formatFileChoiceLabel: formatFileChoiceLabel,
  curlQuoteFileArg: curlQuoteFileArg,
  buildEchoArgs: buildEchoArgs,
  buildUploadArgs: buildUploadArgs,
  buildTorrentsArgs: buildTorrentsArgs,
  buildTorrentsListArgs: buildTorrentsListArgs,
  TORRENT_STAT_LABELS: TORRENT_STAT_LABELS,
  torrentStatusLabel: torrentStatusLabel,
  parseTorrentsListResponse: parseTorrentsListResponse,
  parseServersList: parseServersList,
  serverLabel: serverLabel,
  redactUrl: redactUrl,
  combineServerResults: combineServerResults,
  findEventEndpoint: findEventEndpoint,
  buildSwaggerArgs: buildSwaggerArgs,
  buildSseArgs: buildSseArgs,
  parseWindowSize: parseWindowSize,
  formatWindowSize: formatWindowSize,
  centerWindowPosition: centerWindowPosition,
  escapeAppleScriptString: escapeAppleScriptString,
  buildChooseScript: buildChooseScript,
};
