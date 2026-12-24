"use strict";

/**
 * Чистая логика плагина TorrServer для IINA.
 * Не зависит от API IINA — используется в тестах (Node) и в index.js (JavaScriptCore).
 */

const DEFAULT_SERVER_URL = "http://localhost:8090";
const PLUGIN_DISPLAY_NAME = "IINA to TorrServer Plugin by AiCoding";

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
  // defaultFile — первый подходящий файл в порядке торрента (для старта без истории просмотра);
  // file — самый крупный (сохранено для совместимости/кандидатов).
  const defaultFile = pool[0];
  pool.sort(function (a, b) {
    return (Number(b.length) || 0) - (Number(a.length) || 0);
  });
  return { file: pool[0], defaultFile: defaultFile, kind: kind, candidates: pool, mediaFiles: list };
}

function buildPlayUrl(serverUrl, hash, id) {
  const base = normalizeServerUrl(serverUrl);
  return base + "/play/" + encodeURIComponent(String(hash)) + "/" + encodeURIComponent(String(id));
}

/**
 * URL потока TorrServer с именем файла в пути (для элементов плейлиста IINA —
 * заголовок берётся из имени файла): /stream/<filename>?link=<hash>&index=<id>&play
 */
function buildStreamFileUrl(serverUrl, hash, id, filePath) {
  const base = normalizeServerUrl(serverUrl);
  const name = basename(filePath);
  return base + "/stream/" + encodeURIComponent(name) +
    "?link=" + encodeURIComponent(String(hash)) +
    "&index=" + encodeURIComponent(String(id)) + "&play";
}

/**
 * Список URL остальных медиафайлов торрента для плейлиста IINA (кроме выбранного файла).
 */
function buildPlaylistUrls(serverUrl, hash, mediaFiles, excludeId) {
  const list = Array.isArray(mediaFiles) ? mediaFiles : [];
  const excl = excludeId === undefined || excludeId === null ? "" : String(excludeId);
  const out = [];
  // Порядок записей — как в торренте (по порядку файлов).
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (!f || f.id === undefined || f.id === null) continue;
    if (excl && String(f.id) === excl) continue;
    out.push(buildStreamFileUrl(serverUrl, hash, f.id, f.path));
  }
  return out;
}

/**
 * План плейлиста: все медиафайлы торрента в порядке торрента, с отметкой выбранного файла.
 * { chosenIndex, entries: [{ id, url, title, chosen }] }
 */
function buildPlaylistEntries(serverUrl, hash, mediaFiles, chosenId) {
  const list = Array.isArray(mediaFiles) ? mediaFiles : [];
  const excl = chosenId === undefined || chosenId === null ? "" : String(chosenId);
  const entries = [];
  let chosenIndex = -1;
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (!f || f.id === undefined || f.id === null) continue;
    const isChosen = !!excl && String(f.id) === excl;
    entries.push({
      id: f.id,
      url: buildStreamFileUrl(serverUrl, hash, f.id, f.path),
      title: basename(f.path),
      chosen: isChosen,
    });
    if (isChosen) chosenIndex = entries.length - 1;
  }
  return { chosenIndex: chosenIndex, entries: entries };
}

/** Имя записи плейлиста по имени файла из URL /stream/<имя>?... (или из пути URL). */
function playlistTitleFromUrl(url) {
  const s = String(url == null ? "" : url);
  const m = s.match(/\/stream\/([^?#]+)/);
  if (m && m[1]) {
    try {
      return decodeURIComponent(m[1]);
    } catch (_) {
      return m[1];
    }
  }
  return basename(s.split(/[?#]/)[0]);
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
function normalizeTorrentFiles(rawFiles) {
  const out = [];
  const list = Array.isArray(rawFiles) ? rawFiles : [];
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (!f || typeof f.path !== "string" || f.id === undefined || f.id === null) continue;
    const length = Number(f.length) || 0;
    out.push({
      id: f.id,
      path: f.path,
      length: length,
      sizeLabel: formatBytes(length),
      media: isVideoFile(f.path) || isAudioFile(f.path),
    });
  }
  out.sort(function (a, b) { return Number(a.id) - Number(b.id); });
  return out;
}

function rawFilesOfItem(item) {
  if (Array.isArray(item.file_stats) && item.file_stats.length) return item.file_stats;
  if (typeof item.data === "string") {
    try {
      const data = JSON.parse(item.data);
      const files = data && data.TorrServer && data.TorrServer.Files;
      if (Array.isArray(files)) return files;
    } catch (_) {
      // ignore
    }
  }
  return [];
}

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
      files: normalizeTorrentFiles(rawFilesOfItem(item)),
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
  return redactUrl(normalizeServerUrl(url)).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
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
      error: ok ? "" : String(r.error || "TorrServer недоступен по адресу " + redactUrl(url)),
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
        files: Array.isArray(t.files) ? t.files : [],
        viewedFiles: t.viewedFiles && typeof t.viewedFiles === "object" ? t.viewedFiles : {},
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

/**
 * Клиентская фильтрация списка торрентов: поиск по названию/заголовку/hash (все слова запроса)
 * и фильтр по серверу (точное совпадение URL). Пустые query/server — без фильтрации.
 */
function filterTorrents(torrents, query, server) {
  const list = Array.isArray(torrents) ? torrents : [];
  const q = String(query == null ? "" : query).trim().toLowerCase();
  const srv = String(server == null ? "" : server).trim();
  const tokens = q ? q.split(/\s+/).filter(function (t) { return t.length > 0; }) : [];
  if (!tokens.length && !srv) return list.slice();
  return list.filter(function (t) {
    if (!t) return false;
    if (srv && String(t.server || "") !== srv) return false;
    if (!tokens.length) return true;
    const hay = ((t.name || "") + " " + (t.title || "") + " " + (t.hash || "")).toLowerCase();
    for (let i = 0; i < tokens.length; i++) {
      if (hay.indexOf(tokens[i]) < 0) return false;
    }
    return true;
  });
}

function parseStreamSource(url) {
  const s = String(url == null ? "" : url).trim();
  if (!s) return null;
  const originMatch = s.match(/^(https?:\/\/[^\/?#]+)/i);
  if (!originMatch) return null;
  const server = normalizeServerUrl(originMatch[1]);
  const withoutHash = s.split("#")[0];
  const qIndex = withoutHash.indexOf("?");
  const pathPart = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash;
  const query = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : "";
  let m = pathPart.match(/\/play\/([0-9a-fA-F]{40})\/(\d+)(?:\/|$)/);
  if (m) {
    return { server: server, hash: m[1].toLowerCase(), fileId: Number(m[2]) };
  }
  if (/\/stream(?:\/|$)/i.test(pathPart)) {
    const link = query.match(/(?:^|&)link=([^&]+)/);
    const index = query.match(/(?:^|&)index=(\d+)(?:&|$)/);
    if (link && index) {
      let hash = link[1];
      try { hash = decodeURIComponent(hash); } catch (_) { /* как есть */ }
      if (/^[0-9a-fA-F]{40}$/.test(hash)) {
        return { server: server, hash: hash.toLowerCase(), fileId: Number(index[1]) };
      }
    }
  }
  return null;
}

function buildViewedListArgs(serverUrl, hash) {
  // Поле hash передаём всегда (пустая строка для списка всех): TorrServer MatriX.141
  // отвечает 500 на action=list без ключа hash.
  const payload = { action: "list", hash: hash ? String(hash) : "" };
  return [
    "-sS", "-m", "8",
    "-X", "POST",
    "-H", "Content-Type: application/json",
    "--data-binary", JSON.stringify(payload),
    normalizeServerUrl(serverUrl) + "/viewed",
  ];
}



/** Просмотр засчитан: позиция достигла 90% длительности (и >0). */
function isWatchedPosition(position, duration) {
  const p = Number(position);
  const d = Number(duration);
  if (!isFinite(p) || !isFinite(d) || d <= 0 || p < 0) return false;
  return p >= d * 0.9;
}

/** Ответ /viewed action=list → { hash: { "<file_index>": true } } */
/**
 * Файл, с которого продолжить просмотр торрента:
 * 1) файл последней остановки (playbackState), если он ещё не просмотрен;
 * 2) иначе следующий непросмотренный медиафайл после него;
 * 3) иначе первый непросмотренный медиафайл, если что-то уже просмотрено;
 * 4) null — если смотреть «с начала» (ничего не просмотрено) или все медиафайлы просмотрены.
 * fileNumber — 1-based номер среди медиафайлов (порядок плейлиста/торрента).
 */
function computeResumeFile(files, viewedFiles, playbackState, currentFileId) {
  const list = Array.isArray(files) ? files : [];
  const media = [];
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (!f || f.id === undefined || f.id === null || !f.media) continue;
    media.push({ f: f, number: media.length + 1 });
  }
  if (!media.length) return null;
  const isViewed = function (f) {
    return !!(viewedFiles && viewedFiles[String(f.id)]);
  };
  const anyViewed = media.some(function (x) { return isViewed(x.f); });
  const stopId = playbackState && playbackState.fileId !== undefined && playbackState.fileId !== null
    ? Number(playbackState.fileId) : NaN;
  const stopPos = playbackState && isFinite(Number(playbackState.position)) && Number(playbackState.position) > 0
    ? Number(playbackState.position) : 0;
  // 1) Локальный статус "текущий" (файл в процессе просмотра) — продолжаем с него и с места остановки.
  if (currentFileId !== undefined && currentFileId !== null) {
    const cid = Number(currentFileId);
    if (isFinite(cid)) {
      for (let i = 0; i < media.length; i++) {
        if (Number(media[i].f.id) === cid) {
          return {
            fileId: media[i].f.id,
            fileNumber: media[i].number,
            source: "current",
            position: stopId === cid ? stopPos : 0,
          };
        }
      }
    }
  }
  let stopIdx = -1;
  if (isFinite(stopId)) {
    for (let i = 0; i < media.length; i++) {
      if (Number(media[i].f.id) === stopId) { stopIdx = i; break; }
    }
  }
  if (stopIdx >= 0 && !isViewed(media[stopIdx].f)) {
    return { fileId: media[stopIdx].f.id, fileNumber: media[stopIdx].number, source: "stop", position: stopPos };
  }
  if (stopIdx >= 0) {
    for (let i = stopIdx + 1; i < media.length; i++) {
      if (!isViewed(media[i].f)) {
        return { fileId: media[i].f.id, fileNumber: media[i].number, source: "next", position: 0 };
      }
    }
  }
  if (!anyViewed) return null;
  for (let i = 0; i < media.length; i++) {
    if (!isViewed(media[i].f)) {
      return { fileId: media[i].f.id, fileNumber: media[i].number, source: "next", position: 0 };
    }
  }
  return null;
}

function normalizeLocalStatus(status) {
  const s = String(status == null ? "" : status).toLowerCase();
  if (s === "viewed" || s === "current" || s === "unviewed") return s;
  return "unviewed";
}

/** Карта локальных статусов файлов {fid: status} → {fid: true} только для viewed. */
function localViewedIds(localStatuses) {
  const out = {};
  if (!localStatuses || typeof localStatuses !== "object") return out;
  const keys = Object.keys(localStatuses);
  for (let i = 0; i < keys.length; i++) {
    if (normalizeLocalStatus(localStatuses[keys[i]]) === "viewed") out[String(keys[i])] = true;
  }
  return out;
}

/** Записать локальный статус файла в карту (для current сбрасывает прежний current этого торрента). */
function setLocalStatusEntry(map, key, fileId, status) {
  const out = map && typeof map === "object" && !Array.isArray(map) ? map : {};
  const fid = String(fileId);
  const st = normalizeLocalStatus(status);
  if (!out[key] || typeof out[key] !== "object" || Array.isArray(out[key])) out[key] = {};
  if (st === "current") {
    const ids = Object.keys(out[key]);
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] !== fid && normalizeLocalStatus(out[key][ids[i]]) === "current") {
        out[key][ids[i]] = "unviewed";
      }
    }
  }
  out[key][fid] = st;
  return out;
}

function parseViewedResponse(text) {
  const raw = String(text == null ? "" : text).trim();
  const map = {};
  if (!raw) return map;
  let data = null;
  try { data = JSON.parse(raw); } catch (_) { return map; }
  const arr = Array.isArray(data) ? data : (data && Array.isArray(data.viewed) ? data.viewed : []);
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (!v || typeof v !== "object") continue;
    const hash = typeof v.hash === "string" ? v.hash.toLowerCase() : "";
    const idx = Number(v.file_index);
    if (!hash || !isFinite(idx)) continue;
    if (!map[hash]) map[hash] = {};
    map[hash][String(Math.trunc(idx))] = true;
  }
  return map;
}

function sanitizeUiState(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = { search: "", serverFilter: "", activeKey: "", scrollTop: 0, expandedKeys: {}, selectedFilesByKey: {} };
  if (typeof src.search === "string") out.search = src.search.slice(0, 200);
  if (typeof src.serverFilter === "string") out.serverFilter = src.serverFilter.slice(0, 400);
  if (typeof src.activeKey === "string") out.activeKey = src.activeKey.slice(0, 300);
  if (isFinite(Number(src.scrollTop)) && Number(src.scrollTop) > 0) out.scrollTop = Math.round(Number(src.scrollTop));
  if (src.expandedKeys && typeof src.expandedKeys === "object" && !Array.isArray(src.expandedKeys)) {
    const keys = Object.keys(src.expandedKeys).slice(0, 500);
    for (let i = 0; i < keys.length; i++) {
      const k = String(keys[i]).slice(0, 300);
      if (src.expandedKeys[keys[i]]) out.expandedKeys[k] = true;
    }
  }
  if (src.selectedFilesByKey && typeof src.selectedFilesByKey === "object" && !Array.isArray(src.selectedFilesByKey)) {
    const keys = Object.keys(src.selectedFilesByKey).slice(0, 300);
    for (let i = 0; i < keys.length; i++) {
      const sel = src.selectedFilesByKey[keys[i]];
      if (!sel || typeof sel !== "object") continue;
      const fids = Object.keys(sel).slice(0, 200);
      const clean = {};
      for (let j = 0; j < fids.length; j++) {
        const fid = String(fids[j]);
        if (!/^\d+$/.test(fid)) continue;
        if (sel[fids[j]]) clean[fid] = true;
      }
      if (Object.keys(clean).length) out.selectedFilesByKey[String(keys[i]).slice(0, 300)] = clean;
    }
  }
  return out;
}

function parseWindowGeometry(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    try { obj = JSON.parse(s); } catch (_) { return null; }
  }
  if (!obj || typeof obj !== "object") return null;
  const x = Number(obj.x), y = Number(obj.y), w = Number(obj.w), h = Number(obj.h);
  if (![x, y, w, h].every(function (v) { return isFinite(v); })) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    w: Math.round(w),
    h: Math.round(h),
    screen: typeof obj.screen === "string" ? obj.screen : "",
  };
}

function normalizeScreens(screens) {
  const out = [];
  const arr = Array.isArray(screens) ? screens : [];
  for (let i = 0; i < arr.length; i++) {
    const s = arr[i];
    if (!s || typeof s !== "object") continue;
    const x = Number(s.x), y = Number(s.y), width = Number(s.width), height = Number(s.height);
    if (![x, y, width, height].every(function (v) { return isFinite(v); })) continue;
    const vx = isFinite(Number(s.vx)) ? Number(s.vx) : x;
    const vy = isFinite(Number(s.vy)) ? Number(s.vy) : y;
    const vw = isFinite(Number(s.vw)) ? Number(s.vw) : width;
    const vh = isFinite(Number(s.vh)) ? Number(s.vh) : height;
    out.push({
      name: typeof s.name === "string" ? s.name : "",
      x: x, y: y, width: width, height: height,
      vx: vx, vy: vy, vw: vw, vh: vh,
    });
  }
  return out;
}

/**
 * Рамка окна TorrServer: сохранить позицию на сохранённом экране, если он доступен;
 * иначе (экран недоступен или сохранённой позиции нет) — отцентрировать на активном дисплее.
 */
function restoreWindowFrame(saved, screens, activeVisible) {
  const parsed = parseWindowGeometry(saved);
  const list = normalizeScreens(screens);
  const defaultSize = { width: 820, height: 580 };
  const clampSize = function (w, h) {
    const p = parseWindowSize(formatWindowSize(Number(w) || defaultSize.width, Number(h) || defaultSize.height), defaultSize);
    return { width: p.width, height: p.height };
  };
  let target = null;
  if (parsed && parsed.screen) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].name === parsed.screen) { target = list[i]; break; }
    }
  }
  let visible = null;
  if (target) {
    visible = { x: target.vx, y: target.vy, width: target.vw, height: target.vh };
  } else if (activeVisible && typeof activeVisible === "object") {
    const ax = Number(activeVisible.x), ay = Number(activeVisible.y);
    const aw = Number(activeVisible.width), ah = Number(activeVisible.height);
    if ([ax, ay, aw, ah].every(function (v) { return isFinite(v); }) && aw > 0 && ah > 0) {
      visible = { x: ax, y: ay, width: aw, height: ah };
    }
  }
  if (!visible) {
    const fallbackSize = clampSize(parsed ? parsed.w : defaultSize.width, parsed ? parsed.h : defaultSize.height);
    return {
      width: fallbackSize.width,
      height: fallbackSize.height,
      x: 0,
      y: 0,
      screen: target ? target.name : "",
    };
  }
  let size = clampSize(parsed ? parsed.w : defaultSize.width, parsed ? parsed.h : defaultSize.height);
  size.width = Math.min(size.width, Math.max(320, Math.round(visible.width)));
  size.height = Math.min(size.height, Math.max(240, Math.round(visible.height)));
  const centered = centerWindowPosition(size.width, size.height, visible);
  if (target && parsed && isFinite(parsed.x) && isFinite(parsed.y)) {
    const maxX = visible.x + visible.width - size.width;
    const maxY = visible.y + visible.height - size.height;
    const x = Math.round(Math.min(Math.max(parsed.x, visible.x), Math.max(visible.x, maxX)));
    const y = Math.round(Math.min(Math.max(parsed.y, visible.y), Math.max(visible.y, maxY)));
    return { width: size.width, height: size.height, x: x, y: y, screen: target.name };
  }
  return {
    width: size.width,
    height: size.height,
    x: centered.x,
    y: centered.y,
    screen: target ? target.name : "",
  };
}


function parseTorrServerVersion(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text) return "";
  let match = text.match(/MatriX[\s._-]*(\d+(?:\.\d+)*)/i);
  if (match) return "MatriX." + match[1];
  match = text.match(/\b(\d+(?:\.\d+)+)\b/);
  if (match) return match[1];
  match = text.match(/\b(\d+)\b/);
  return match ? match[1] : "";
}

function compareTorrServerVersions(left, right) {
  const a = parseTorrServerVersion(left);
  const b = parseTorrServerVersion(right);
  if (!a || !b) return 0;
  const pa = ((a.match(/\d+(?:\.\d+)*/) || [""])[0]).split(".").map(function (n) { return Number(n) || 0; });
  const pb = ((b.match(/\d+(?:\.\d+)*/) || [""])[0]).split(".").map(function (n) { return Number(n) || 0; });
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function isTorrServerUpdateAvailable(installed, latest) {
  if (!installed || !latest) return false;
  return compareTorrServerVersions(latest, installed) > 0;
}

function isTrustedTorrServerBinaryPath(path) {
  const p = String(path == null ? "" : path);
  if (!p || p.charAt(0) !== "/" || p.indexOf("..") >= 0 || p.indexOf("\0") >= 0) return false;
  const base = p.split("/").pop();
  const official = /^TorrServer(?:-gst)?-darwin-(?:arm64|amd64)$/.test(base);
  if (!official && base !== "TorrServer") return false;
  if (p.indexOf("/Users/Shared/TorrServer/") === 0) return true;
  if (/^\/Users\/[^/]+\/Library\/Application Support\/TorrServerMacInstaller\/bin\/(?:TorrServer(?:-gst)?-darwin-(?:arm64|amd64)|TorrServer)$/.test(p)) return true;
  if (p === "/usr/local/bin/" + base || p === "/opt/homebrew/bin/" + base) return true;
  if (/^\/Applications\/TorrServer\.app\/Contents\/MacOS\/(?:TorrServer(?:-gst)?-darwin-(?:arm64|amd64)|TorrServer)$/.test(p)) return true;
  if (/^\/Users\/[^/]+\/Applications\/TorrServer\.app\/Contents\/MacOS\/(?:TorrServer(?:-gst)?-darwin-(?:arm64|amd64)|TorrServer)$/.test(p)) return true;
  return false;
}

function filterTorrServerBinaryPaths(text) {
  const lines = String(text == null ? "" : text).split(/\r?\n/);
  const out = [];
  const seen = {};
  for (let i = 0; i < lines.length; i++) {
    const line = String(lines[i] || "").trim();
    if (!line || line.length > 2048) continue;
    if (!isTrustedTorrServerBinaryPath(line)) continue;
    if (seen[line]) continue;
    seen[line] = true;
    out.push(line);
    if (out.length >= 20) break;
  }
  return out;
}

function isLocalServerUrl(url) {
  const s = normalizeServerUrl(url);
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(s);
}


function isOfficialLocalTorrServerPath(path) {
  const p = String(path == null ? "" : path);
  return p.indexOf("/Users/Shared/TorrServer/") === 0 || p === "/Users/Shared/TorrServer";
}


function readBencodeString(bytes, pos) {
  if (pos >= bytes.length || bytes[pos] < 0x30 || bytes[pos] > 0x39) {
    throw new Error("bencode: ожидалась строка");
  }
  let p = pos;
  let len = 0;
  while (p < bytes.length && bytes[p] >= 0x30 && bytes[p] <= 0x39) {
    len = len * 10 + (bytes[p] - 0x30);
    p++;
  }
  if (p >= bytes.length || bytes[p] !== 0x3a) throw new Error("bencode: нет ':'");
  const start = p + 1;
  const end = start + len;
  if (end > bytes.length) throw new Error("bencode: строка выходит за границы");
  return { start: start, end: end };
}

function skipBencodeValue(bytes, pos) {
  const c = bytes[pos];
  if (c === 0x69) { // i...e
    let p = pos + 1;
    while (p < bytes.length && bytes[p] !== 0x65) p++;
    if (p >= bytes.length) throw new Error("bencode: незакрытое integer");
    return p + 1;
  }
  if (c === 0x6c) { // l...e
    let p = pos + 1;
    while (p < bytes.length && bytes[p] !== 0x65) p = skipBencodeValue(bytes, p);
    if (p >= bytes.length) throw new Error("bencode: незакрытый list");
    return p + 1;
  }
  if (c === 0x64) { // d...e
    let p = pos + 1;
    while (p < bytes.length && bytes[p] !== 0x65) {
      const key = readBencodeString(bytes, p);
      p = skipBencodeValue(bytes, key.end);
    }
    if (p >= bytes.length) throw new Error("bencode: незакрытый dict");
    return p + 1;
  }
  if (c >= 0x30 && c <= 0x39) return readBencodeString(bytes, pos).end;
  throw new Error("bencode: неизвестный тип");
}

function bytesToAscii(bytes, start, end) {
  let out = "";
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** SHA-1 (возвращает hex) для Uint8Array/массива байт. */
function sha1Hex(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const bitLen = bytes.length * 8;
  const total = (((bytes.length + 1 + 8 + 63) >> 6) << 6);
  const msg = new Uint8Array(total);
  msg.set(bytes);
  msg[bytes.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 4294967296));
  view.setUint32(total - 4, bitLen >>> 0);
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = ((x << 1) | (x >>> 31)) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | ((~b) & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map(function (n) { return ("00000000" + n.toString(16)).slice(-8); }).join("");
}

/** Infohash .torrent (SHA-1 bencoded-словаря info). При ошибке возвращает "". */
function torrentInfoHash(data) {
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!bytes.length || bytes[0] !== 0x64) return "";
    let p = 1;
    while (p < bytes.length && bytes[p] !== 0x65) {
      const key = readBencodeString(bytes, p);
      const keyName = bytesToAscii(bytes, key.start, key.end);
      const valStart = key.end;
      const valEnd = skipBencodeValue(bytes, valStart);
      if (keyName === "info") return sha1Hex(bytes.subarray(valStart, valEnd));
      p = valEnd;
    }
  } catch (_) { /* ignore */ }
  return "";
}

/**
 * Выбор стартового файла торрента при открытии .torrent из Finder/диалога:
 * при наличии локальной истории (current/просмотренные/playback_state) — продолжить с
 * текущего/следующего непросмотренного; иначе — первый медиафайл в порядке торрента.
 * Возвращает { file, fileId, startPosition, source } или null.
 */
function chooseTorrentStartFile(mediaFiles, localStatuses, playbackState, defaultFile) {
  const raw = (Array.isArray(mediaFiles) ? mediaFiles : []).filter(function (f) {
    return f && f.id !== undefined && f.id !== null && typeof f.path === "string";
  }).slice().sort(function (a, b) { return Number(a.id) - Number(b.id); });
  if (!raw.length) return null;
  const local = localStatuses && typeof localStatuses === "object" ? localStatuses : {};
  const media = [];
  const normalized = {};
  let currentFileId = null;
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i];
    const st = normalizeLocalStatus(local[String(f.id)]);
    normalized[String(f.id)] = st;
    if (st === "current" && currentFileId === null) currentFileId = f.id;
    media.push({ id: f.id, path: f.path, length: f.length, media: true });
  }
  const viewed = localViewedIds(normalized);
  const resume = computeResumeFile(media, viewed, playbackState, currentFileId);
  if (resume) {
    for (let i = 0; i < raw.length; i++) {
      if (String(raw[i].id) === String(resume.fileId)) {
        return {
          file: raw[i],
          fileId: raw[i].id,
          startPosition: resume.position > 0 ? resume.position : 0,
          source: resume.source,
        };
      }
    }
  }
  let first = raw[0];
  if (defaultFile && defaultFile.id !== undefined && defaultFile.id !== null) {
    for (let i = 0; i < raw.length; i++) {
      if (String(raw[i].id) === String(defaultFile.id)) { first = raw[i]; break; }
    }
  }
  return { file: first, fileId: first.id, startPosition: 0, source: "first" };
}

module.exports = {
  DEFAULT_SERVER_URL: DEFAULT_SERVER_URL,
  PLUGIN_DISPLAY_NAME: PLUGIN_DISPLAY_NAME,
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
  buildStreamFileUrl: buildStreamFileUrl,
  buildPlaylistUrls: buildPlaylistUrls,
  buildPlaylistEntries: buildPlaylistEntries,
  playlistTitleFromUrl: playlistTitleFromUrl,
  formatBytes: formatBytes,
  curlQuoteFileArg: curlQuoteFileArg,
  buildEchoArgs: buildEchoArgs,
  buildUploadArgs: buildUploadArgs,
  buildTorrentsArgs: buildTorrentsArgs,
  buildTorrentsListArgs: buildTorrentsListArgs,
  TORRENT_STAT_LABELS: TORRENT_STAT_LABELS,
  torrentStatusLabel: torrentStatusLabel,
  parseTorrentsListResponse: parseTorrentsListResponse,
  normalizeTorrentFiles: normalizeTorrentFiles,
  parseServersList: parseServersList,
  serverLabel: serverLabel,
  redactUrl: redactUrl,
  filterTorrents: filterTorrents,
  combineServerResults: combineServerResults,
  findEventEndpoint: findEventEndpoint,
  buildSwaggerArgs: buildSwaggerArgs,
  buildSseArgs: buildSseArgs,
  parseStreamSource: parseStreamSource,
  buildViewedListArgs: buildViewedListArgs,
  isWatchedPosition: isWatchedPosition,
  parseViewedResponse: parseViewedResponse,
  normalizeLocalStatus: normalizeLocalStatus,
  setLocalStatusEntry: setLocalStatusEntry,
  localViewedIds: localViewedIds,
  computeResumeFile: computeResumeFile,
  sanitizeUiState: sanitizeUiState,
  parseWindowGeometry: parseWindowGeometry,
  normalizeScreens: normalizeScreens,
  restoreWindowFrame: restoreWindowFrame,
  parseWindowSize: parseWindowSize,
  formatWindowSize: formatWindowSize,
  centerWindowPosition: centerWindowPosition,
  parseTorrServerVersion: parseTorrServerVersion,
  compareTorrServerVersions: compareTorrServerVersions,
  isTorrServerUpdateAvailable: isTorrServerUpdateAvailable,
  filterTorrServerBinaryPaths: filterTorrServerBinaryPaths,
  isLocalServerUrl: isLocalServerUrl,
  isOfficialLocalTorrServerPath: isOfficialLocalTorrServerPath,
  isTrustedTorrServerBinaryPath: isTrustedTorrServerBinaryPath,
  sha1Hex: sha1Hex,
  torrentInfoHash: torrentInfoHash,
  chooseTorrentStartFile: chooseTorrentStartFile,
};
