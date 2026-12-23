"use strict";

/**
 * Плагин TorrServer для IINA.
 * - Перехватывает загрузку локального .torrent в IINA через mpv on_load,
 *   загружает торрент в TorrServer и подменяет источник на <server>/play/{hash}/{id}.
 * - Показывает окно прогресса (проверка сервера, загрузка, буферизация).
 * Меню «Плагины → TorrServer» и окно списка торрентов реализованы в global-входе (global.js).
 */

const { core, event, file, global: iinaGlobal, mpv, playlist, preferences, standaloneWindow, utils } = iina;
const lib = require("./core.js");

const PLUGIN = "torrserver";
const ATTEMPT_WINDOW_MS = 30000;
const STREAM_LOAD_TIMEOUT_MS = 25000;

let inFlight = false;
let lastAttempt = { source: "", at: 0, ok: false };
// Ожидание фактического старта воспроизведения (событие iina.file-loaded).
let pendingPlay = null;
let currentFileLoaded = false;
let externalPlaylistPlan = null;
const PLAYER_SESSION_ID = "p-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e9).toString(36);
const lastMarkedViewed = {};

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

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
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
    standaloneWindow.setProperty({ title: "TorrServer", resizable: true });
    standaloneWindow.onMessage("ui-ready", function () {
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
    standaloneWindow.setProperty({ title: "TorrServer — загрузка", resizable: false });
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
    return await utils.exec("/usr/bin/curl", args);
  } catch (error) {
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

async function getTorrentStatus(base, hash) {
  const res = await curlRun(lib.buildTorrentsArgs(base, { action: "get", hash: hash }));
  if (!res || res.status !== 0) throw userError(describeCurlError(base, res));
  const status = lib.parseTorrentStatus(res.stdout);
  if (!status.hash) status.hash = hash;
  return status;
}

/* ------------------------------------------------------------------ */
/* Выбор файла и подготовка воспроизведения                            */
/* ------------------------------------------------------------------ */

async function chooseFromList(promptText, items) {
  const script = lib.buildChooseScript(promptText, items);
  try {
    const res = await utils.exec("/usr/bin/osascript", ["-e", script]);
    if (!res || res.status !== 0) return undefined;
    const out = String(res.stdout || "").trim();
    if (!out || out.indexOf("__TORRSERVER_CANCEL__") >= 0) return undefined;
    const idx = items.indexOf(out);
    return idx >= 0 ? items[idx] : out;
  } catch (_) {
    return undefined;
  }
}

async function resolveChosenFile(picked, status) {
  let chosen = picked.file;
  const mediaChoices = picked.mediaFiles.slice().sort(function (a, b) {
    return String(a.path).localeCompare(String(b.path));
  });
  if (boolPref("ask_on_multiple", false) && mediaChoices.length > 1) {
    const labels = mediaChoices.map(function (f) { return lib.formatFileChoiceLabel(f); });
    const choice = await chooseFromList(
      "Выберите файл торрента «" + (status.name || status.title || "") + "»:",
      labels,
    );
    if (!choice) throw userError("Выбор файла отменён.");
    const idx = labels.indexOf(choice);
    if (idx >= 0) chosen = mediaChoices[idx];
  }
  return chosen;
}

/**
 * Загружает торрент в TorrServer и формирует параметры воспроизведения.
 * Бросает ошибку с userMessage при проблемах.
 */
async function buildPlaybackTarget(parsed) {
  const base = getServerUrl();
  uiProgress("Проверка TorrServer…", base);
  const version = await fetchServerVersion(base);
  if (!version) {
    throw userError(
      "TorrServer недоступен по адресу " + base + ".\n\n" +
        "Проверьте, что сервис запущен (launchctl list | grep torrserver), " +
        "и адрес сервера в настройках плагина TorrServer.",
    );
  }
  const saveToDb = boolPref("save_to_db", true);

  if (!utils.fileInPath(parsed.path)) {
    throw userError("Файл .torrent не найден: " + parsed.path);
  }
  uiProgress("Загрузка торрента в TorrServer…", lib.basename(parsed.path));
  const status = await uploadTorrentFile(base, parsed.path, saveToDb);
  uiProgress("Обработка списка файлов…", status.name || lib.basename(parsed.path));

  const picked = lib.pickMediaFile(status.fileStats);
  if (!picked) {
    throw userError(
      "В торренте «" + (status.name || status.title || "без названия") + "» не найдено видео- или аудиофайлов.",
    );
  }
  uiProgress("Выбор файла для просмотра…", lib.basename(picked.file.path));
  const chosen = await resolveChosenFile(picked, status);

  const playUrl = lib.buildPlayUrl(base, status.hash, chosen.id);
  const title = lib.buildStreamTitle(status.name || status.title, chosen.path);
  // Если «Спрашивать файл при нескольких видео» выключено — все медиафайлы торрента
  // добавляются в плейлист IINA в порядке торрента.
  const playlistPlan = (!boolPref("ask_on_multiple", false) && picked.mediaFiles.length > 1)
    ? lib.buildPlaylistEntries(base, status.hash, picked.mediaFiles, chosen.id)
    : null;
  return { playUrl: playUrl, title: title, file: chosen, status: status, playlistPlan: playlistPlan };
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
    if (!data || !data.url || !data.plan || stale) {
      if (stale || !data) { try { file.delete(rel); } catch (_) {} }
      continue;
    }
    if (String(data.url) === String(source)) {
      try { file.delete(rel); } catch (_) {}
      return data.plan;
    }
  }
  return null;
}

function emitLifecycleEvent(type) {
  try {
    if (typeof file === "undefined" || !file || typeof file.write !== "function") return;
    const name = "@data/torr-evt-" + Date.now() + "-" + Math.floor(Math.random() * 1e6).toString(36) + ".json";
    file.write(name, JSON.stringify({ type: String(type), id: PLAYER_SESSION_ID, at: Date.now() }));
  } catch (error) {
    logError("lifecycle event " + type + ": " + getErrorMessage(error));
  }
}

function markViewedFromUrl(url) {
  const parsed = lib.parseStreamSource(url);
  if (!parsed || !parsed.hash || !parsed.fileId) return;
  const key = parsed.server + "|" + parsed.hash + "|" + parsed.fileId;
  if (lastMarkedViewed[key]) return;
  lastMarkedViewed[key] = true;
  try {
    const args = lib.buildViewedSetArgs(parsed.server, parsed.hash, parsed.fileId, 0);
    const promise = utils.exec("/usr/bin/curl", args);
    if (promise && typeof promise.catch === "function") {
      promise.catch(function (error) {
        logError("viewed mark: " + getErrorMessage(error));
      });
    }
  } catch (error) {
    logError("viewed mark: " + getErrorMessage(error));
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
    if (pendingPlay && pendingPlay.playUrl === target.playUrl) {
      log("stream load timeout: closing progress window");
      finishPendingPlayback(false);
    }
  }, STREAM_LOAD_TIMEOUT_MS);
  uiProgress("Буферизация потока…", target.title + " — ожидание первых данных от TorrServer");
}

async function showErrorDialog(message) {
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
  const parsed = lib.parseTorrentSource(source);
  if (!parsed) return false;
  if (inFlight) return false;
  if (lastAttempt.source === source && Date.now() - lastAttempt.at < ATTEMPT_WINDOW_MS) {
    return false;
  }

  inFlight = true;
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

    // Имя текущей записи: при плейлисте — по имени файла (mpv пишет его в playlist-entry title),
    // иначе — название торрента с именем файла.
    const mediaTitle = target.playlistPlan ? lib.basename(target.file.path) : target.title;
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
    uiCloseProgress();
    await showErrorDialog(getErrorMessage(error));
    return false;
  } finally {
    inFlight = false;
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
    try {
      const source = currentSource();
      if (lib.parseTorrentSource(source)) {
        await tryHandle(source, "rewrite");
      } else {
        if (!externalPlaylistPlan && lib.parseStreamSource(source)) {
          const pendingPlan = takePendingPlaylistPlan(source);
          if (pendingPlan) externalPlaylistPlan = pendingPlan;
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
      logError("on_load: " + getErrorMessage(error));
    } finally {
      next();
    }
  });

  mpv.addHook("on_load_fail", 50, async function (next) {
    try {
      const source = currentSource();
      if (lib.parseTorrentSource(source)) {
        await tryHandle(source, "loadfile");
      }
    } catch (error) {
      logError("on_load_fail: " + getErrorMessage(error));
    } finally {
      next();
    }
  });

  safeEventOn("iina.file-loaded", function (urlArg) {
    currentFileLoaded = true;
    // Отмечаем файл просмотренным в TorrServer (POST /viewed action=set).
    if (pendingPlay && pendingPlay.playUrl) markViewedFromUrl(pendingPlay.playUrl);
    if (typeof urlArg === "string" && urlArg) markViewedFromUrl(urlArg);
    if (pendingPlay) finishPendingPlayback(true);
    if (externalPlaylistPlan) {
      const plan = externalPlaylistPlan;
      externalPlaylistPlan = null;
      applyPlaylistPlan(plan);
    }
  });
  safeEventOn("mpv.end-file", function () {
    if (pendingPlay) finishPendingPlayback(false);
  });
  safeEventOn("iina.window-will-close", function () {
    if (pendingPlay) finishPendingPlayback(false);
    // «Загружать при запуске IINA»: сообщаем global-входу о закрытии окна плеера,
    // чтобы после просмотра открыть окно TorrServer.
    if (boolPref("open_on_start", false)) {
      emitLifecycleEvent("player-window-closed");
    }
  });
}

function safeEventOn(name, callback) {
  try {
    event.on(name, callback);
  } catch (error) {
    logError("event " + name + ": " + getErrorMessage(error));
  }
}

setupHooks();

// Сообщение от global-входа: добавить URL в плейлист этого окна плеера (после загрузки файла).
try {
  if (iinaGlobal && typeof iinaGlobal.onMessage === "function") {
    iinaGlobal.onMessage("torrserver:playlist-add", function (data) {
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
  emitLifecycleEvent("player-registered");
});

// При завершении IINA player core останавливает mpv (mpv.shutdown) — сообщаем global-входу,
// чтобы он не открывал окно TorrServer в процессе выхода из приложения.
safeEventOn("mpv.shutdown", function () {
  emitLifecycleEvent("app-terminating");
});

log("plugin loaded");
