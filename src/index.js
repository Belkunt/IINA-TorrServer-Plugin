"use strict";

/**
 * Плагин TorrServer для IINA.
 * - Перехватывает загрузку локального .torrent в IINA через mpv on_load,
 *   загружает торрент в TorrServer и подменяет источник на <server>/play/{hash}/{id}.
 * - Показывает окно прогресса (проверка сервера, загрузка, буферизация).
 * Меню «Плагины → IINA to TorrServer Plugin by AiCoding» и окно списка торрентов реализованы в global-входе (global.js).
 */

const { core, event, file, global: iinaGlobal, mpv, playlist, preferences, standaloneWindow, utils } = iina;
const lib = require("./core.js");
const execLib = require("./safe-exec.js");

const PLUGIN = "torrserver";
const PLUGIN_DISPLAY_NAME = lib.PLUGIN_DISPLAY_NAME;
const ATTEMPT_WINDOW_MS = 30000;
const STREAM_LOAD_TIMEOUT_MS = 25000;

// Защита от падения IINA 1.5.x при «Reload All Plugins» (IINA issues #6514, #6647):
// старый экземпляр плагина может остаться живым, но его JavascriptPlugin уже освобождён
// (pluginInstance.plugin == nil). Любой вызов file/preferences/standaloneWindow из такого
// экземпляра — SIGTRAP. Поэтому устаревший экземпляр (instanceStale) ничего не вызывает,
// кроме безопасного event.off, а его хуки/таймеры/продолжения после await сразу выходят.
let instanceStale = false;
// true в течение первого тика после загрузки скрипта — в том же тике IINA выполняет
// перезагрузку плагинов (создание экземпляров + emit window-loaded/mpv-initialized).
let freshTick = true;
// Повторная доставка iina.window-loaded возможна только при Reload All Plugins;
// при уже открытом окне к моменту загрузки плагина отмечаем это отдельным тиком.
let windowLoadedSeen = false;
const registeredListeners = [];

const safeExec = execLib.create({
  utils: utils,
  file: file,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  isStale: function () { return instanceStale; },
  kind: "p",
});

function staleError() {
  const err = new Error("plugin instance is stale");
  err.stale = true;
  return err;
}

function assertAlive() {
  if (instanceStale) throw staleError();
}

let inFlight = false;
let inFlightPromise = null;
let lastAttempt = { source: "", at: 0, ok: false };
// Ожидание фактического старта воспроизведения (событие iina.file-loaded).
let pendingPlay = null;
let currentFileLoaded = false;
let externalPlaylistPlan = null;
const PLAYER_SESSION_ID = "p-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e9).toString(36);
let preparedPlayback = null;
let currentPlayback = null;
let endSessionTimer = null;
const END_SESSION_DELAY_MS = 1000;

// Standalone-окно прогресса (ui.html) для текущего окна плеера.
let uiInitialized = false;
let uiMode = null;
let lastUiMessage = null;

function log(msg) {
  try {
    console.log("[" + PLUGIN + "] " + msg);
  } catch (_) {
    // ignore
  }
}

function logError(msg) {
  try {
    console.error("[" + PLUGIN + "] " + msg);
  } catch (_) {
    // ignore
  }
}

function osd(text) {
  try {
    core.osd(text);
  } catch (_) {
    // окно ещё не готово — не критично
  }
}

function userError(message) {
  const err = new Error(message);
  err.userMessage = message;
  return err;
}

function getErrorMessage(error) {
  if (error && error.userMessage) return error.userMessage;
  if (error && error.message) return error.message;
  return String(error);
}

/**
 * Передача управления main-потоку (setTimeout в IINA выполняется на main run loop).
 * mpv-хуки on_load/on_load_fail вызываются из фонового потока MPVController.readEvents с
 * удерживаемым JSC lock; синхронные вызовы UI API (standaloneWindow.loadFile/setFrame/close)
 * делают DispatchQueue.main.sync и при одновременном событии свойства в main-потоке
 * (ожидающем тот же JSC lock) возникает взаимоблокировка. После await setTimeout продолжение
 * выполняется уже в main-потоке.
 */
function yieldToMain() {
  return new Promise(function (resolve) {
    setTimeout(resolve, 0);
  });
}

function boolPref(key, fallback) {
  let value;
  try {
    value = preferences.get(key);
  } catch (_) {
    value = undefined;
  }
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string") return value === "true" || value === "1" || value === "yes";
  return !!value;
}

function getServerUrl() {
  let value;
  try {
    value = preferences.get("servers");
  } catch (_) {
    value = "";
  }
  if (!value) {
    try {
      value = preferences.get("server_url");
    } catch (_) {
      value = "";
    }
  }
  // Для загрузки нового торрента используется первый (основной) сервер списка.
  return lib.parseServersList(value)[0];
}

/* ------------------------------------------------------------------ */
/* Standalone-окно плагина (ui.html)                                   */
/* ------------------------------------------------------------------ */

function uiAvailable() {
  return !!(standaloneWindow && typeof standaloneWindow.loadFile === "function");
}

function ensureUi() {
  if (!uiAvailable()) {
    logError("standaloneWindow API недоступен");
    return false;
  }
  if (uiInitialized) return true;
  try {
    standaloneWindow.loadFile("src/ui.html");
    standaloneWindow.setProperty({ title: PLUGIN_DISPLAY_NAME, resizable: true });
    standaloneWindow.onMessage("ui-ready", function () {
      if (instanceStale) return;
      if (lastUiMessage) {
        try {
          standaloneWindow.postMessage(lastUiMessage.name, lastUiMessage.data);
        } catch (error) {
          logError("ui-ready post: " + getErrorMessage(error));
        }
      }
    });
    uiInitialized = true;
    return true;
  } catch (error) {
    logError("ui init: " + getErrorMessage(error));
    return false;
  }
}

function uiPost(name, data) {
  lastUiMessage = { name: name, data: data };
  if (!uiInitialized) return;
  try {
    standaloneWindow.postMessage(name, data);
  } catch (error) {
    logError("uiPost: " + getErrorMessage(error));
  }
}

function uiOpenProgress(stage, detail) {
  if (!ensureUi()) return;
  uiMode = "progress";
  try {
    standaloneWindow.setProperty({ title: PLUGIN_DISPLAY_NAME, resizable: false });
    standaloneWindow.setFrame(480, 220, null, null);
    standaloneWindow.open();
  } catch (error) {
    logError("uiOpenProgress: " + getErrorMessage(error));
  }
  uiPost("show-progress", { stage: stage || "Подготовка…", detail: detail || "", reset: true });
}

function uiProgress(stage, detail) {
  if (uiMode !== "progress") return;
  uiPost("show-progress", { stage: stage || "", detail: detail || "" });
  if (stage) osd("TorrServer: " + stage);
}

function uiCloseProgress() {
  if (uiMode !== "progress") return;
  uiMode = null;
  try {
    standaloneWindow.close();
  } catch (error) {
    logError("uiCloseProgress: " + getErrorMessage(error));
  }
}

/* ------------------------------------------------------------------ */
/* HTTP к TorrServer через /usr/bin/curl                               */
/* ------------------------------------------------------------------ */

async function curlRun(args) {
  try {
    const res = await safeExec("/usr/bin/curl", args);
    if (instanceStale || (res && res.stale)) throw staleError();
    return res;
  } catch (error) {
    if ((error && error.stale) || instanceStale) throw staleError();
    return { status: utils.ERROR_RUNTIME || -2, stdout: "", stderr: getErrorMessage(error) };
  }
}

function describeCurlError(base, res) {
  const status = res && typeof res.status === "number" ? res.status : -1;
  const stderr = res && res.stderr ? String(res.stderr).trim() : "";
  const safeBase = lib.redactUrl(base);
  if (status === 7 || status === 28 || status === 6) {
    return "TorrServer недоступен по адресу " + safeBase + ".\n\n" +
      "Проверьте, что сервис запущен (launchctl list | grep torrserver), " +
      "и адрес сервера в настройках плагина TorrServer.";
  }
  return "Ошибка обращения к TorrServer (" + safeBase + "): " + (stderr || "код " + status);
}

async function fetchServerVersion(base) {
  const res = await curlRun(lib.buildEchoArgs(base));
  if (!res || res.status !== 0) return null;
  return lib.parseEcho(res.stdout) || "ok";
}

async function uploadTorrentFile(base, path, saveToDb) {
  const res = await curlRun(lib.buildUploadArgs(base, path, saveToDb));
  if (!res || res.status !== 0) throw userError(describeCurlError(base, res));
  try {
    return lib.parseUploadResponse(res.stdout);
  } catch (error) {
    throw userError("TorrServer вернул неожиданный ответ на загрузку торрента: " + getErrorMessage(error));
  }
}

function readLocalFileBytes(path) {
  if (typeof file === "undefined" || !file || typeof file.handle !== "function") return null;
  const handle = file.handle(path, "read");
  if (!handle || typeof handle.readToEnd !== "function") return null;
  try {
    return handle.readToEnd();
  } finally {
    try { if (typeof handle.close === "function") handle.close(); } catch (_) { /* ignore */ }
  }
}

function computeTorrentInfoHash(path) {
  try {
    const bytes = readLocalFileBytes(path);
    if (!bytes) return "";
    return lib.torrentInfoHash(bytes);
  } catch (error) {
    logError("torrent hash: " + getErrorMessage(error));
    return "";
  }
}

async function getTorrentStatus(base, hash) {
  const res = await curlRun(lib.buildTorrentsArgs(base, { action: "get", hash: hash }));
  if (!res || res.status !== 0) throw userError(describeCurlError(base, res));
  const status = lib.parseTorrentStatus(res.stdout);
  if (!status.hash) status.hash = hash;
  return status;
}

/** Проверяет, есть ли торрент с указанным infohash в списке TorrServer; возвращает статус или null. */
async function findExistingTorrent(base, hash) {
  const target = String(hash || "").toLowerCase();
  if (!target) return null;
  try {
    const res = await curlRun(lib.buildTorrentsListArgs(base));
    if (!res || res.status !== 0) return null;
    let list = [];
    try { list = lib.parseTorrentsListResponse(res.stdout); } catch (_) { return null; }
    let exists = false;
    for (let i = 0; i < list.length; i++) {
      if (String((list[i] && list[i].hash) || "").toLowerCase() === target) { exists = true; break; }
    }
    if (!exists) return null;
    const status = await getTorrentStatus(base, hash);
    if (!status || !status.hash || !Array.isArray(status.fileStats) || !status.fileStats.length) return null;
    log("torrent already in TorrServer: " + hash);
    return status;
  } catch (error) {
    if ((error && error.stale) || instanceStale) throw staleError();
    logError("find existing torrent: " + getErrorMessage(error));
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Выбор файла и подготовка воспроизведения                            */
/* ------------------------------------------------------------------ */

/**
 * Загружает торрент в TorrServer и формирует параметры воспроизведения.
 * Бросает ошибку с userMessage при проблемах.
 */
async function buildPlaybackTarget(parsed) {
  const base = getServerUrl();
  const safeBase = lib.redactUrl(base);
  uiProgress("Проверка TorrServer…", safeBase);
  const version = await fetchServerVersion(base);
  if (!version) {
    throw userError(
      "TorrServer недоступен по адресу " + safeBase + ".\n\n" +
        "Проверьте, что сервис запущен (launchctl list | grep torrserver), " +
        "и адрес сервера в настройках плагина TorrServer.",
    );
  }
  const saveToDb = boolPref("save_to_db", true);

  if (!utils.fileInPath(parsed.path)) {
    throw userError("Файл .torrent не найден: " + parsed.path);
  }
  const infoHash = computeTorrentInfoHash(parsed.path);
  let status = null;
  if (infoHash) {
    uiProgress("Проверка списка торрентов…", lib.basename(parsed.path));
    status = await findExistingTorrent(base, infoHash);
  }
  if (!status) {
    uiProgress("Загрузка торрента в TorrServer…", lib.basename(parsed.path));
    status = await uploadTorrentFile(base, parsed.path, saveToDb);
  }
  uiProgress("Обработка списка файлов…", status.name || lib.basename(parsed.path));

  const picked = lib.pickMediaFile(status.fileStats);
  if (!picked) {
    throw userError(
      "В торренте «" + (status.name || status.title || "без названия") + "» не найдено видео- или аудиофайлов.",
    );
  }
  // При наличии истории просмотра продолжаем с текущего/следующего файла, иначе — первый файл.
  const stateKey = lib.normalizeServerUrl(base) + "|" + String(status.hash || "").toLowerCase();
  const localMap = loadLocalStatusMap();
  const pbMap = loadPlaybackStates();
  const chosenInfo = lib.chooseTorrentStartFile(
    picked.mediaFiles,
    localMap[stateKey] && typeof localMap[stateKey] === "object" ? localMap[stateKey] : {},
    pbMap[stateKey] || null,
    picked.defaultFile || picked.file
  );
  const chosen = chosenInfo ? chosenInfo.file : picked.file;
  const startPosition = chosenInfo ? chosenInfo.startPosition : 0;

  const playUrl = lib.buildPlayUrl(base, status.hash, chosen.id);
  const title = lib.buildStreamTitle(status.name || status.title, chosen.path);
  // Все медиафайлы торрента добавляются в плейлист IINA в порядке торрента; выбор файла — в окне плагина.
  const playlistPlan = picked.mediaFiles.length > 1
    ? lib.buildPlaylistEntries(base, status.hash, picked.mediaFiles, chosen.id)
    : null;
  if (chosenInfo) log("start file: " + chosenInfo.fileId + " (" + chosenInfo.source + ")" + (startPosition > 0 ? " pos=" + startPosition : ""));
  return {
    playUrl: playUrl,
    title: title,
    file: chosen,
    status: status,
    playlistPlan: playlistPlan,
    startPosition: startPosition,
  };
}

/* ------------------------------------------------------------------ */
/* Ожидание старта воспроизведения (окно прогресса до file-loaded)      */
/* ------------------------------------------------------------------ */

function clearPendingPlayback() {
  if (pendingPlay && pendingPlay.timerId) {
    clearTimeout(pendingPlay.timerId);
  }
  pendingPlay = null;
}

function takePendingPlaylistPlan(source) {
  if (!source || typeof file === "undefined" || !file || typeof file.list !== "function") return null;
  let items = [];
  try {
    items = file.list("@data/") || [];
  } catch (_) {
    return null;
  }
  const now = Date.now();
  for (let i = 0; i < items.length; i++) {
    const name = String((items[i] && items[i].filename) || "");
    if (name.indexOf("pending-playlist-") !== 0 || !/\.json$/.test(name)) continue;
    const rel = "@data/" + name;
    let content = null;
    try { content = file.read(rel); } catch (_) { content = null; }
    if (!content) continue;
    let data = null;
    try { data = JSON.parse(String(content)); } catch (_) { data = null; }
    const at = Number(data && data.at);
    const stale = isFinite(at) && at > 0 && now - at > 10 * 60 * 1000;
    const startPos = Number(data && data.startPosition);
    const hasStart = isFinite(startPos) && startPos > 0;
    if (!data || !data.url || (!data.plan && !hasStart) || stale) {
      try { file.delete(rel); } catch (_) {}
      continue;
    }
    if (String(data.url) === String(source)) {
      try { file.delete(rel); } catch (_) {}
      return { plan: data.plan || null, startPosition: hasStart ? startPos : 0 };
    }
  }
  return null;
}

function emitLifecycleEvent(type) {
  if (instanceStale) return;
  try {
    if (typeof file === "undefined" || !file || typeof file.write !== "function") return;
    const name = "@data/torr-evt-" + Date.now() + "-" + Math.floor(Math.random() * 1e6).toString(36) + ".json";
    file.write(name, JSON.stringify({ type: String(type), id: PLAYER_SESSION_ID, at: Date.now() }));
  } catch (error) {
    logError("lifecycle event " + type + ": " + getErrorMessage(error));
  }
}

function prepareViewSession(source) {
  const parsed = lib.parseStreamSource(source);
  if (!parsed || !parsed.hash || !parsed.fileId) {
    preparedPlayback = null;
    return null;
  }
  preparedPlayback = {
    server: parsed.server,
    hash: parsed.hash,
    fileId: parsed.fileId,
    url: String(source),
  };
  return preparedPlayback;
}

function loadLocalStatusMap() {
  try {
    const raw = preferences.get("local_view_status");
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function getLocalFileStatus(server, hash, fileId) {
  const map = loadLocalStatusMap();
  const key = server + "|" + hash;
  const entry = map[key];
  if (!entry || typeof entry !== "object") return "unviewed";
  return lib.normalizeLocalStatus(entry[String(fileId)]);
}

function setLocalFileStatus(server, hash, fileId, status) {
  try {
    const map = loadLocalStatusMap();
    lib.setLocalStatusEntry(map, server + "|" + hash, fileId, status);
    const keys = Object.keys(map);
    if (keys.length > 300) {
      for (let i = 0; i < keys.length - 300; i++) delete map[keys[i]];
    }
    preferences.set("local_view_status", JSON.stringify(map));
    if (typeof preferences.sync === "function") preferences.sync();
  } catch (error) {
    logError("local_view_status save: " + getErrorMessage(error));
  }
}

function loadPlaybackStates() {
  try {
    const raw = preferences.get("playback_state");
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function savePlaybackState(sess) {
  if (!sess || !sess.server || !sess.hash) return;
  if (!(sess.watched || sess.lastPos > 1)) return;
  try {
    const map = loadPlaybackStates();
    map[sess.server + "|" + sess.hash] = {
      fileId: sess.fileId,
      position: Math.round((sess.lastPos || 0) * 10) / 10,
      duration: Math.round((sess.duration || 0) * 10) / 10,
      watched: !!sess.watched,
      at: Date.now(),
    };
    const keys = Object.keys(map);
    if (keys.length > 200) {
      keys.sort(function (a, b) { return ((map[a] && map[a].at) || 0) - ((map[b] && map[b].at) || 0); });
      for (let i = 0; i < keys.length - 200; i++) delete map[keys[i]];
    }
    preferences.set("playback_state", JSON.stringify(map));
    if (typeof preferences.sync === "function") preferences.sync();
  } catch (error) {
    logError("playback_state save: " + getErrorMessage(error));
  }
}

function clearEndSessionTimer() {
  if (endSessionTimer) {
    clearTimeout(endSessionTimer);
    endSessionTimer = null;
  }
}


function beginPlaybackSession(urlArg) {
  clearEndSessionTimer();
  const url = String(urlArg || "");
  if (currentPlayback) finishPlaybackSession();
  let sess = null;
  if (preparedPlayback) {
    let matches = true;
    if (url && preparedPlayback.url !== url) {
      const p1 = lib.parseStreamSource(preparedPlayback.url);
      const p2 = lib.parseStreamSource(url);
      if (p2) {
        // Событие file-loaded с другим потоковым URL — используем его, только если это тот же поток.
        matches = !!(p1 && p1.server === p2.server && p1.hash === p2.hash && p1.fileId === p2.fileId);
      }
      // Не-потоковый URL (исходный .torrent или локальный путь после подмены stream-open-filename)
      // относится к подготовленному потоку — preparedPlayback сохраняем.
    }
    if (matches) sess = preparedPlayback;
  }
  preparedPlayback = null;
  if (!sess && url) {
    const parsed = lib.parseStreamSource(url);
    if (parsed && parsed.hash && parsed.fileId) {
      sess = { server: parsed.server, hash: parsed.hash, fileId: parsed.fileId, url: url };
    }
  }
  currentPlayback = sess;
  if (!sess) return;
  sess.prevStatus = getLocalFileStatus(sess.server, sess.hash, sess.fileId);
  if (sess.prevStatus === "current") sess.prevStatus = "unviewed";
  sess.watched = false;
  sess.duration = 0;
  sess.lastPos = 0;
  // Локальный статус: файл в процессе просмотра (отметка-стрелка).
  setLocalFileStatus(sess.server, sess.hash, sess.fileId, "current");
  log("playback session: " + sess.hash + "/" + sess.fileId + " prevStatus=" + sess.prevStatus);
}

function completePlaybackSession(pos, duration) {
  if (!currentPlayback || currentPlayback.watched) return;
  currentPlayback.watched = true;
  if (duration > 0) currentPlayback.duration = duration;
  if (pos > currentPlayback.lastPos) currentPlayback.lastPos = pos;
  // Просмотр >= 90%: сеанс считается просмотренным (локальный статус — по завершении/переключении).
  savePlaybackState(currentPlayback);
  log("watched >= 90%: " + currentPlayback.hash + "/" + currentPlayback.fileId);
}

function finishPlaybackSession() {
  clearEndSessionTimer();
  const sess = currentPlayback;
  currentPlayback = null;
  if (!sess) return;
  if (!sess.watched && sess.duration > 0 && lib.isWatchedPosition(sess.lastPos, sess.duration)) {
    sess.watched = true;
  }
  // Локальный статус: >=90% -> просмотрено; ранее просмотренный при ранней остановке остаётся viewed;
  // иначе при наличии прогресса -> current (файл в процессе, продолжить с места остановки), иначе unviewed.
  const target = sess.watched
    ? "viewed"
    : (sess.prevStatus === "viewed" ? "viewed" : (sess.lastPos > 0 ? "current" : "unviewed"));
  setLocalFileStatus(sess.server, sess.hash, sess.fileId, target);
  savePlaybackState(sess);
}

function onPlaybackPosition(posArg) {
  if (instanceStale) return;
  if (!currentPlayback || currentPlayback.watched) return;
  let pos = Number(posArg);
  if (!isFinite(pos)) {
    try { pos = Number(mpv.getNumber("time-pos")); } catch (_) { return; }
  }
  if (!isFinite(pos) || pos < 0) return;
  if (pos > currentPlayback.lastPos) currentPlayback.lastPos = pos;
  let dur = currentPlayback.duration;
  if (!isFinite(dur) || dur <= 0) {
    try { dur = Number(mpv.getNumber("duration")); } catch (_) { dur = 0; }
    if (isFinite(dur) && dur > 0) currentPlayback.duration = dur;
  }
  if (currentPlayback.duration > 0 && lib.isWatchedPosition(pos, currentPlayback.duration)) {
    completePlaybackSession(pos, currentPlayback.duration);
  }
}

function setLoadingMediaTitle(title) {
  if (!title) return;
  try {
    // mpv 0.41: playlist/N/title только для чтения; заголовок текущей записи задаём
    // через force-media-title — mpv по METADATA_UPDATE запишет его в playlist-entry title.
    mpv.set("file-local-options/force-media-title", String(title));
  } catch (error) {
    logError("force-media-title: " + getErrorMessage(error));
  }
}

function m3uPlaylistContent(entries) {
  let out = "#EXTM3U\n";
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] || {};
    if (!e.url) continue;
    let title = String(e.title || "");
    title = title.replace(/[\r\n]+/g, " ").trim();
    out += "#EXTINF:-1," + title + "\n" + e.url + "\n";
  }
  return out;
}

function insertEntriesViaM3u(entries, insertIndex, tag) {
  if (!entries || !entries.length) return true;
  if (typeof file === "undefined" || !file || typeof file.write !== "function" ||
      typeof utils === "undefined" || !utils || typeof utils.resolvePath !== "function") {
    logError("файловый API IINA недоступен для плейлиста");
    return false;
  }
  const rel = "@tmp/torrserver-" + tag + "-" + Date.now() + "-" +
    Math.floor(Math.random() * 1e6).toString(36) + ".m3u";
  const content = m3uPlaylistContent(entries);
  try {
    file.write(rel, content);
    const abs = utils.resolvePath(rel);
    if (!abs) {
      logError("insertEntriesViaM3u: resolvePath вернул пустой путь");
      return false;
    }
    mpv.command("loadlist", [abs, "insert-at", String(insertIndex)]);
    log("playlist: loadlist insert-at " + insertIndex + " (" + entries.length + " item(s))");
    try {
      if (typeof file.delete === "function") file.delete(rel);
    } catch (_) {
      // временный файл в @tmp; не критично
    }
    return true;
  } catch (error) {
    logError("loadlist: " + getErrorMessage(error));
    return false;
  }
}

function applyPlaylistPlan(plan) {
  if (!plan || !Array.isArray(plan.entries) || plan.entries.length < 2) return;
  if (typeof playlist === "undefined" || !playlist || typeof playlist.list !== "function") {
    logError("playlist API недоступно");
    return;
  }
  const entries = plan.entries.filter(function (e) { return e && typeof e.url === "string" && e.url; });
  const chosenIndex = Number.isInteger(plan.chosenIndex) ? plan.chosenIndex : -1;
  let list = [];
  try {
    list = playlist.list() || [];
  } catch (error) {
    logError("playlist.list: " + getErrorMessage(error));
  }
  const existing = {};
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].filename) existing[String(list[i].filename)] = true;
  }
  let currentPos = -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].isPlaying) { currentPos = i; break; }
  }
  if (currentPos < 0) {
    try { currentPos = Math.round(mpv.getNumber("playlist-playing-pos")); } catch (_) { currentPos = -1; }
  }
  const chosenEntry = (chosenIndex >= 0 && chosenIndex < entries.length) ? entries[chosenIndex] : null;
  if (chosenEntry) setLoadingMediaTitle(chosenEntry.title);

  if (chosenIndex < 0 || !chosenEntry || currentPos < 0) {
    // Запасной путь: добавить отсутствующие файлы в порядке торрента в конец
    const rest = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (existing[e.url]) continue;
      rest.push(e);
      existing[e.url] = true;
    }
    if (rest.length) insertEntriesViaM3u(rest, 0x7fffffff, "append");
    try { if (typeof playlist.add === "function") playlist.add([], -1); } catch (_) { /* ignore */ }
    return;
  }

  const before = [];
  for (let i = 0; i < chosenIndex; i++) {
    const e = entries[i];
    if (!e || existing[e.url]) continue;
    before.push(e);
    existing[e.url] = true;
  }
  const after = [];
  for (let i = chosenIndex + 1; i < entries.length; i++) {
    const e = entries[i];
    if (!e || existing[e.url]) continue;
    after.push(e);
    existing[e.url] = true;
  }

  // Файлы до выбранного — перед текущей записью; после выбранного — сразу за ней.
  // Титлы записей берутся из #EXTINF (mpv 0.41 не позволяет менять playlist/N/title).
  let beforeAdded = 0;
  if (before.length) {
    if (insertEntriesViaM3u(before, currentPos, "before")) beforeAdded = before.length;
  }
  const chosenFinalPos = currentPos + beforeAdded;
  if (after.length) {
    insertEntriesViaM3u(after, chosenFinalPos + 1, "after");
  }
  // Обновить кэш плейлиста IINA и уведомить UI (пустой add вызывает getPlaylist + iinaPlaylistChanged)
  try {
    if (typeof playlist.add === "function") playlist.add([], -1);
  } catch (error) {
    logError("playlist refresh: " + getErrorMessage(error));
  }
  log("playlist: applied plan in torrent order (" + entries.length + " item(s))");
}

function finishPendingPlayback(ok) {
  const p = pendingPlay;
  if (!p) return;
  clearPendingPlayback();
  uiCloseProgress();
  if (ok) {
    osd("TorrServer: " + lib.basename(p.file.path));
    log("playback started " + p.playUrl);
    if (p.playlistPlan) {
      applyPlaylistPlan(p.playlistPlan);
    }
  } else {
    log("playback not started / ended " + p.playUrl);
  }
}

function beginPendingPlayback(target) {
  clearPendingPlayback();
  pendingPlay = {
    playUrl: target.playUrl,
    title: target.title,
    file: target.file,
    playlistPlan: target.playlistPlan || null,
    timerId: null,
  };
  pendingPlay.timerId = setTimeout(function () {
    if (instanceStale) {
      pendingPlay = null;
      return;
    }
    if (pendingPlay && pendingPlay.playUrl === target.playUrl) {
      log("stream load timeout: closing progress window");
      finishPendingPlayback(false);
    }
  }, STREAM_LOAD_TIMEOUT_MS);
  uiProgress("Буферизация потока…", target.title + " — ожидание первых данных от TorrServer");
}

async function showErrorDialog(message) {
  if (instanceStale) return;
  const text = String(message || "Неизвестная ошибка");
  logError(text);
  osd("TorrServer: ошибка");
  try {
    utils.ask("TorrServer: " + text);
  } catch (error) {
    logError("dialog failed: " + getErrorMessage(error));
  }
}

/**
 * Обработка источника загрузки.
 * mode = "rewrite"  — подмена stream-open-filename в хуке on_load (до начала загрузки);
 * mode = "loadfile" — запасной вариант из on_load_fail через команду loadfile.
 */
async function tryHandle(source, mode) {
  if (instanceStale) return false;
  const parsed = lib.parseTorrentSource(source);
  if (!parsed) return false;
  // Если предыдущая загрузка ещё выполняется — дожидаемся её, чтобы не потерять
  // новый .torrent и не дать mpv открыть его как медиафайл.
  if (inFlightPromise) {
    try { await inFlightPromise; } catch (_) { /* ignore */ }
  }
  if (instanceStale) return false;
  if (lastAttempt.source === source && !lastAttempt.ok && Date.now() - lastAttempt.at < ATTEMPT_WINDOW_MS) {
    return false;
  }

  inFlight = true;
  let flightResolve = null;
  const flightPromise = new Promise(function (resolve) { flightResolve = resolve; });
  inFlightPromise = flightPromise;
  try {
    log("handling file: " + source);
    const label = lib.basename(parsed.path);
    // Сразу показываем плеер IINA и информационное окно прогресса.
    try {
      mpv.set("force-window", "yes");
    } catch (_) {
      // не критично
    }
    uiOpenProgress("Проверка TorrServer…", label);

    const target = await buildPlaybackTarget(parsed);
    assertAlive();
    // Состояние просмотра до запроса потока (TorrServer отмечает viewed при открытии потока).
    prepareViewSession(target.playUrl);

    // Имя текущей записи: при плейлисте — по имени файла (mpv пишет его в playlist-entry title),
    // иначе — название торрента с именем файла.
    const mediaTitle = target.playlistPlan ? lib.basename(target.file.path) : target.title;
    if (target.startPosition > 0) {
      try {
        mpv.set("file-local-options/start", String(target.startPosition));
        log("resume position: " + target.startPosition);
      } catch (error) {
        logError("start position: " + getErrorMessage(error));
      }
    }
    try {
      if (mode === "rewrite") {
        mpv.set("stream-open-filename", target.playUrl);
        mpv.set("file-local-options/force-media-title", mediaTitle);
      } else {
        mpv.command("loadfile", [target.playUrl, "replace"]);
      }
    } catch (error) {
      throw userError("Не удалось переключить IINA на поток TorrServer: " + getErrorMessage(error));
    }
    lastAttempt = { source: source, at: Date.now(), ok: true };
    // Окно прогресса остаётся открытым со стадией «Буферизация…»,
    // пока IINA не загрузит поток (событие iina.file-loaded) или не истечёт таймаут.
    beginPendingPlayback(target);
    log("stream requested " + target.playUrl);
    return true;
  } catch (error) {
    lastAttempt = { source: source, at: Date.now(), ok: false };
    if (instanceStale || (error && error.stale)) {
      // Плагин перезагружен посреди обработки: никаких API-вызовов из старого экземпляра.
      pendingPlay = null;
      return false;
    }
    uiCloseProgress();
    await showErrorDialog(getErrorMessage(error));
    return false;
  } finally {
    inFlight = false;
    if (inFlightPromise === flightPromise) inFlightPromise = null;
    if (flightResolve) flightResolve();
  }
}

function currentSource() {
  try {
    return mpv.getString("stream-open-filename") || "";
  } catch (_) {
    return "";
  }
}

function setupHooks() {
  mpv.addHook("on_load", 50, async function (next) {
    if (instanceStale) {
      try { next(); } catch (_) { /* ignore */ }
      return;
    }
    try {
      // Источник захватываем до yield: за время ожидания main-потока он может смениться.
      const source = currentSource();
      // Переходим в main-поток: нельзя вызывать UI API (standaloneWindow) из
      // фонового потока mpv-хука, удерживая JSC lock (deadlock с main-потоком).
      await yieldToMain();
      if (instanceStale) return;
      clearEndSessionTimer();
      if (lib.parseTorrentSource(source)) {
        if (currentPlayback) finishPlaybackSession();
        await tryHandle(source, "rewrite");
      } else {
        if (currentPlayback) {
          // Переключение/новый файл: предыдущий сеанс завершаем как остановку.
          // Отметка о просмотре ставится только при достижении 90% (completePlaybackSession).
          finishPlaybackSession();
        }
        if (lib.parseStreamSource(source)) {
          prepareViewSession(source);
        }
        if (!externalPlaylistPlan && lib.parseStreamSource(source)) {
          const pending = takePendingPlaylistPlan(source);
          if (pending) {
            if (pending.plan && Array.isArray(pending.plan.entries) && pending.plan.entries.length) {
              externalPlaylistPlan = pending.plan;
            }
            if (pending.startPosition > 0) {
              try {
                mpv.set("file-local-options/start", String(pending.startPosition));
              } catch (error) {
                logError("start position: " + getErrorMessage(error));
              }
              log("resume position: " + pending.startPosition);
            }
          }
        }
        if (externalPlaylistPlan) {
          const ci = Number.isInteger(externalPlaylistPlan.chosenIndex) ? externalPlaylistPlan.chosenIndex : -1;
          const entries = Array.isArray(externalPlaylistPlan.entries) ? externalPlaylistPlan.entries : [];
          if (ci >= 0 && entries[ci] && entries[ci].title) {
            setLoadingMediaTitle(entries[ci].title);
          }
        }
      }
    } catch (error) {
      if (!instanceStale) logError("on_load: " + getErrorMessage(error));
    } finally {
      try { next(); } catch (_) { /* ignore */ }
    }
  });

  mpv.addHook("on_load_fail", 50, async function (next) {
    if (instanceStale) {
      try { next(); } catch (_) { /* ignore */ }
      return;
    }
    try {
      const source = currentSource();
      await yieldToMain();
      if (instanceStale) return;
      if (lib.parseTorrentSource(source)) {
        await tryHandle(source, "loadfile");
      }
    } catch (error) {
      if (!instanceStale) logError("on_load_fail: " + getErrorMessage(error));
    } finally {
      try { next(); } catch (_) { /* ignore */ }
    }
  });

  safeEventOn("iina.file-loaded", function (urlArg) {
    if (instanceStale) return;
    currentFileLoaded = true;
    beginPlaybackSession(typeof urlArg === "string" ? urlArg : "");
    if (pendingPlay) finishPendingPlayback(true);
    if (externalPlaylistPlan) {
      const plan = externalPlaylistPlan;
      externalPlaylistPlan = null;
      applyPlaylistPlan(plan);
    }
  });
  safeEventOn("mpv.time-pos.changed", onPlaybackPosition);
  safeEventOn("mpv.end-file", function () {
    if (instanceStale) return;
    if (pendingPlay) finishPendingPlayback(false);
    clearEndSessionTimer();
    if (currentPlayback) {
      // Даём шанс прийти on_load следующего файла плейлиста (завершит сеанс как остановку);
      // если нового файла нет — по таймауту фиксируем остановку.
      endSessionTimer = setTimeout(function () {
        endSessionTimer = null;
        if (instanceStale) return;
        finishPlaybackSession();
      }, END_SESSION_DELAY_MS);
    }
  });
  safeEventOn("iina.window-will-close", function () {
    if (instanceStale) return;
    finishPlaybackSession();
    if (pendingPlay) finishPendingPlayback(false);
    // Всегда сообщаем global-входу о закрытии окна плеера (учёт activePlayers и
    // опция open_on_start проверяются на стороне global-входа).
    emitLifecycleEvent("player-window-closed");
  });
}

function safeEventOn(name, callback) {
  try {
    const id = event.on(name, callback);
    if (id) registeredListeners.push({ name: name, id: String(id) });
  } catch (error) {
    logError("event " + name + ": " + getErrorMessage(error));
  }
}

/**
 * Помечает экземпляр устаревшим после Reload All Plugins.
 * Единственный безопасный вызов API здесь — event.off (использует только player,
 * не pluginInstance/plugin); file/preferences/standaloneWindow уже недоступны.
 */
function markInstanceStale() {
  if (instanceStale) return;
  instanceStale = true;
  for (let i = 0; i < registeredListeners.length; i++) {
    const item = registeredListeners[i];
    if (!item || !item.id) continue;
    try {
      if (event && typeof event.off === "function") event.off(item.name, item.id);
    } catch (_) {
      // ignore
    }
  }
  registeredListeners.length = 0;
  // Отложенные действия устаревшего экземпляра не должны выполняться.
  pendingPlay = null;
  clearEndSessionTimer();
}

setupHooks();

// Сообщение от global-входа: добавить URL в плейлист этого окна плеера (после загрузки файла).
try {
  if (iinaGlobal && typeof iinaGlobal.onMessage === "function") {
    iinaGlobal.onMessage("torrserver:playlist-add", function (data) {
      if (instanceStale) return;
      const plan = data && data.plan ? data.plan : null;
      if (!plan || !Array.isArray(plan.entries) || !plan.entries.length) return;
      if (currentFileLoaded) {
        applyPlaylistPlan(plan);
      } else {
        externalPlaylistPlan = plan;
      }
    });
  }
} catch (error) {
  logError("global.onMessage: " + getErrorMessage(error));
}

// Окно плеера открыто — сообщаем global-входу (для «Загружать при запуске IINA»:
// пока открыто окно плеера, окно TorrServer не показывается).
safeEventOn("iina.window-loaded", function () {
  if (instanceStale) return;
  if (windowLoadedSeen) {
    // Повторная доставка iina.window-loaded бывает только при «Reload All Plugins»:
    // старый экземпляр ещё жив, но его JavascriptPlugin уже освобождён — выходим без API.
    markInstanceStale();
    return;
  }
  windowLoadedSeen = true;
  emitLifecycleEvent("player-registered");
});

// iina.mpv-initialized приходит плагинам только при «Reload All Plugins» (при старте
// PlayerCore событие испускается до загрузки плагинов). Новый экземпляр получает его
// в том же тике, в котором создан (freshTick=true); старый — позже: он устарел.
safeEventOn("iina.mpv-initialized", function () {
  if (instanceStale) return;
  if (freshTick) return;
  markInstanceStale();
});

// При завершении IINA player core останавливает mpv (mpv.shutdown) — сообщаем global-входу,
// чтобы он не открывал окно TorrServer в процессе выхода из приложения.
safeEventOn("mpv.shutdown", function () {
  if (instanceStale) return;
  finishPlaybackSession();
  emitLifecycleEvent("app-terminating");
});

setTimeout(function () {
  freshTick = false;
}, 0);

// Плагин включён/загружен при уже открытом окне плеера: иначё iina.window-loaded
// до следующей перезагрузки не придёт; отмечаем, чтобы распознать её повтор.
try {
  if (core && core.window && core.window.loaded) {
    setTimeout(function () {
      if (!instanceStale) windowLoadedSeen = true;
    }, 0);
  }
} catch (_) {
  // ignore
}

log("plugin loaded");
