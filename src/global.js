"use strict";

/**
 * Глобальный вход плагина TorrServer (globalEntry).
 * Загружается при старте IINA и работает даже без открытого окна плеера:
 * пункты меню «Плагины → TorrServer», окно списка торрентов и диалог открытия .torrent.
 * Воспроизведение запускается через global.createPlayerInstance({ url }).
 * Перехват .torrent, открытого в плеере, выполняет основной вход (index.js).
 */

const { global: globalAPI, menu, preferences, standaloneWindow, utils } = iina;
const lib = require("./core.js");

const PLUGIN = "torrserver";
const ATTEMPT_LABEL = "TorrServer";
const STARTUP_OPEN_DELAY_MS = 1000;
const REOPEN_DELAY_MS = 500;
const DEFAULT_WINDOW_SIZE = { width: 820, height: 580 };
const WINDOW_SIZE_SAVE_DELAY_MS = 400;

let uiInitialized = false;
let uiMode = null; // "progress" | "list" | null
let lastUiMessage = null;
let listBusyKey = "";
let listState = { servers: [], torrents: [], loading: false, error: "", updatedAt: 0 };
let inFlight = false;
// Открытые окна плеера (регистрируются основным входом плагина каждого player core).
const activePlayers = {};
let reopenTimer = null;
let autoOpenedAt = 0;
let appTerminating = false;
// Размер окна плагина: сохраняется в preferences "window_size" (например, "900x660").
let mainFrame = { width: DEFAULT_WINDOW_SIZE.width, height: DEFAULT_WINDOW_SIZE.height };
let lastKnownFrame = null; // последний frame окна (для пересчёта innerWidth/Height -> frame)
let chromeW = 0;
let chromeH = 0;
let chromeMeasured = false;
let webviewReady = false;
let ignoreResizeUntil = 0;
let windowSizeSaveTimer = null;
let cachedScreenFrame = null;
// Прогрессивная загрузка списка и подписка на события TorrServer.
let listGeneration = 0;
let activeFetchResults = {};
let eventCapabilityCache = {};
let eventSubs = {};

function log(msg) {
  try {
    console.log("[" + PLUGIN + ":global] " + msg);
  } catch (_) {
    // ignore
  }
}

function logError(msg) {
  try {
    console.error("[" + PLUGIN + ":global] " + msg);
  } catch (_) {
    // ignore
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

function getServers() {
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
  return lib.parseServersList(value);
}

function getServerUrl() {
  // Основной (первый) сервер списка: используется для загрузки новых торрентов и «Веб-интерфейса».
  return getServers()[0];
}

/* ------------------------------------------------------------------ */
/* Standalone-окно (ui.html): прогресс и список торрентов              */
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
    standaloneWindow.setProperty({ title: ATTEMPT_LABEL, resizable: true });
    standaloneWindow.onMessage("ui-ready", function () {
      webviewReady = true;
      if (lastUiMessage) {
        try {
          standaloneWindow.postMessage(lastUiMessage.name, lastUiMessage.data);
        } catch (error) {
          logError("ui-ready post: " + getErrorMessage(error));
        }
      }
      // Запрашиваем устоявшиеся размеры webview (после отрисовки) для расчёта рамки окна.
      requestWindowMetrics();
      // Гарантированно перечитываем список после загрузки webview: сообщения, отправленные
      // до ui-ready, могли быть потеряны (evaluateJavaScript до загрузки страницы).
      if (uiMode === "list") {
        void fetchTorrentsList();
      }
    });
    standaloneWindow.onMessage("ui-metrics", function (payload) {
      if (!payload || uiMode !== "list") return;
      updateChromeMetrics(payload.innerWidth, payload.innerHeight);
    });
    standaloneWindow.onMessage("ui-resized", function (payload) {
      handleWindowResized(payload);
    });
    standaloneWindow.onMessage("ui-close", function () {
      stopEventSubscriptions();
    });
    standaloneWindow.onMessage("ui-refresh", function () {
      void fetchTorrentsList();
    });
    standaloneWindow.onMessage("ui-play", function (payload) {
      void playTorrentFromList(payload && payload.hash, payload && payload.server);
    });
    standaloneWindow.onMessage("ui-open-web", function () {
      openWebInterface();
    });
    standaloneWindow.onMessage("ui-open-torrent", function () {
      void openTorrentFromDialog();
    });
    standaloneWindow.onMessage("ui-save-settings", function (payload) {
      saveSettingsFromUi(payload);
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
  const alreadyOpen = uiMode === "list";
  uiMode = "progress";
  try {
    standaloneWindow.setProperty({ title: "TorrServer — загрузка", resizable: false });
    standaloneWindow.setFrame(480, 220, null, null);
    // Если окно уже открыто (режим списка) — переключаем его содержимое на прогресс,
    // повторно open() не вызываем.
    if (!alreadyOpen) {
      standaloneWindow.open();
    }
  } catch (error) {
    logError("uiOpenProgress: " + getErrorMessage(error));
  }
  uiPost("show-progress", { stage: stage || "Подготовка…", detail: detail || "", reset: true });
}

function uiProgress(stage, detail) {
  if (uiMode !== "progress") return;
  uiPost("show-progress", { stage: stage || "", detail: detail || "" });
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
/* Размер окна плагина                                                 */
/* ------------------------------------------------------------------ */

function getSavedWindowSize() {
  let raw = "";
  try {
    raw = preferences.get("window_size");
  } catch (_) {
    raw = "";
  }
  return lib.parseWindowSize(raw, DEFAULT_WINDOW_SIZE);
}

function saveWindowSizeDebounced(width, height) {
  const value = lib.formatWindowSize(width, height);
  if (windowSizeSaveTimer) clearTimeout(windowSizeSaveTimer);
  windowSizeSaveTimer = setTimeout(function () {
    windowSizeSaveTimer = null;
    try {
      preferences.set("window_size", value);
      if (typeof preferences.sync === "function") preferences.sync();
    } catch (error) {
      logError("window_size save: " + getErrorMessage(error));
    }
    log("window size saved: " + value);
  }, WINDOW_SIZE_SAVE_DELAY_MS);
}

async function getScreenVisibleFrame() {
  if (cachedScreenFrame) return cachedScreenFrame;
  try {
    const res = await utils.exec("/usr/bin/osascript", [
      "-l", "JavaScript", "-e",
      'ObjC.import("AppKit"); var f = $.NSScreen.mainScreen.visibleFrame; JSON.stringify([f.origin.x, f.origin.y, f.size.width, f.size.height]);',
    ]);
    if (res && res.status === 0) {
      const arr = JSON.parse(String(res.stdout || "").trim());
      if (Array.isArray(arr) && arr.length === 4 && arr.every(function (v) { return isFinite(Number(v)); })) {
        cachedScreenFrame = { x: Number(arr[0]), y: Number(arr[1]), width: Number(arr[2]), height: Number(arr[3]) };
        return cachedScreenFrame;
      }
    }
  } catch (error) {
    logError("screen frame: " + getErrorMessage(error));
  }
  return null;
}

async function applyMainFrame(center) {
  const size = getSavedWindowSize();
  mainFrame = { width: size.width, height: size.height };
  lastKnownFrame = { w: size.width, h: size.height };
  let x = null;
  let y = null;
  if (center) {
    const screen = await getScreenVisibleFrame();
    if (screen) {
      const pos = lib.centerWindowPosition(size.width, size.height, screen);
      x = pos.x;
      y = pos.y;
    }
  }
  try {
    standaloneWindow.setProperty({ title: "TorrServer", resizable: true });
    standaloneWindow.setFrame(size.width, size.height, x, y);
  } catch (error) {
    logError("applyMainFrame: " + getErrorMessage(error));
  }
  // События resize от программной смены frame не должны сохраняться как пользовательский размер.
  ignoreResizeUntil = Date.now() + 500;
  requestWindowMetrics();
  return size;
}

function updateChromeMetrics(innerWidth, innerHeight) {
  if (!lastKnownFrame) return;
  const iw = Number(innerWidth);
  const ih = Number(innerHeight);
  if (!isFinite(iw) || !isFinite(ih) || iw < 100 || ih < 100) return;
  const cw = lastKnownFrame.w - iw;
  const ch = lastKnownFrame.h - ih;
  let measured = false;
  if (cw >= 0 && cw <= 80) { chromeW = cw; measured = true; }
  if (ch >= 0 && ch <= 80) { chromeH = ch; measured = true; }
  if (measured) chromeMeasured = true;
}

function requestWindowMetrics() {
  if (!uiInitialized || !webviewReady) return;
  try {
    standaloneWindow.postMessage("ui-request-metrics", {});
  } catch (error) {
    logError("requestWindowMetrics: " + getErrorMessage(error));
  }
}

function handleWindowResized(payload) {
  if (uiMode !== "list" || !payload) return;
  if (!chromeMeasured) return; // ждём устоявшихся размеров webview (иначе рамка окна считается неверно)
  if (Date.now() < ignoreResizeUntil) return; // программная смена размера (открытие/возврат из прогресса)
  const iw = Number(payload.width);
  const ih = Number(payload.height);
  if (!isFinite(iw) || !isFinite(ih) || iw < 100 || ih < 100) return;
  const size = lib.parseWindowSize(
    lib.formatWindowSize(iw + chromeW, ih + chromeH),
    mainFrame || DEFAULT_WINDOW_SIZE,
  );
  lastKnownFrame = { w: size.width, h: size.height };
  mainFrame = { width: size.width, height: size.height };
  saveWindowSizeDebounced(size.width, size.height);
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
  return { playUrl: playUrl, title: title, file: chosen, status: status };
}

function createPlayerForUrl(playUrl) {
  if (!globalAPI || typeof globalAPI.createPlayerInstance !== "function") {
    throw userError("API IINA global.createPlayerInstance недоступно.");
  }
  const playerId = globalAPI.createPlayerInstance({ url: playUrl });
  log("player instance created: " + playerId + " -> " + playUrl);
  return playerId;
}

async function showErrorDialog(message) {
  const text = String(message || "Неизвестная ошибка");
  logError(text);
  try {
    utils.ask("TorrServer: " + text);
  } catch (error) {
    logError("dialog failed: " + getErrorMessage(error));
  }
}

/* ------------------------------------------------------------------ */
/* Список торрентов TorrServer                                         */
/* ------------------------------------------------------------------ */

function openWebInterface() {
  const base = getServerUrl();
  try {
    utils.open(base);
  } catch (error) {
    logError("open web: " + getErrorMessage(error));
  }
}

function settingsPayload() {
  return {
    servers: getServers().join("\n"),
    save_to_db: boolPref("save_to_db", true),
    ask_on_multiple: boolPref("ask_on_multiple", false),
    open_on_start: boolPref("open_on_start", false),
  };
}

function listPayload() {
  return {
    servers: listState.servers || [],
    torrents: listState.torrents || [],
    loading: listState.loading,
    error: listState.error,
    busyKey: listBusyKey,
    updatedAt: listState.updatedAt,
    settings: settingsPayload(),
  };
}

function showMainWithError(message) {
  logError(message);
  uiMode = "list";
  void applyMainFrame(false);
  const payload = listPayload();
  payload.loading = false;
  payload.error = message;
  payload.updatedAt = Date.now();
  uiPost("show-list", payload);
}

function saveSettingsFromUi(payload) {
  payload = payload || {};
  const servers = lib.parseServersList(payload.servers);
  const saveDb = !!payload.save_to_db;
  const ask = !!payload.ask_on_multiple;
  const openOnStart = !!payload.open_on_start;
  try {
    preferences.set("servers", servers.join("\n"));
    preferences.set("server_url", servers[0]);
    preferences.set("save_to_db", saveDb);
    preferences.set("ask_on_multiple", ask);
    preferences.set("open_on_start", openOnStart);
    // IINA сохраняет настройки плагина на диск только по sync() (иначе теряются при перезапуске).
    if (typeof preferences.sync === "function") {
      preferences.sync();
    }
  } catch (error) {
    logError("preferences.set: " + getErrorMessage(error));
  }
  log("settings saved: servers=" + servers.map(lib.redactUrl).join(", ") + " save_to_db=" + saveDb + " ask_on_multiple=" + ask + " open_on_start=" + openOnStart);
  listState = {
    servers: [],
    torrents: listState.torrents || [],
    loading: true,
    error: "",
    updatedAt: listState.updatedAt || 0,
  };
  uiMode = "list";
  void applyMainFrame(false);
  uiPost("show-list", listPayload());
  void fetchTorrentsList();
}

function rebuildListStateFromResults(serversOrder) {
  const results = [];
  for (let i = 0; i < serversOrder.length; i++) {
    const url = serversOrder[i];
    results.push(activeFetchResults[url] || { server: url, pending: true, version: "", torrents: [] });
  }
  const combined = lib.combineServerResults(results);
  listState = {
    servers: combined.servers,
    torrents: combined.torrents,
    loading: !!combined.pending,
    error: combined.error,
    updatedAt: Date.now(),
  };
  if (uiMode === "list") uiPost("show-list", listPayload());
}

async function loadServerProgressive(url, gen, serversOrder) {
  // 1. Проверка доступности (GET /echo).
  const version = await fetchServerVersion(url);
  if (gen !== listGeneration) return;
  if (!version) {
    activeFetchResults[url] = {
      server: url,
      pending: false,
      ok: false,
      version: "",
      error: "TorrServer недоступен по адресу " + url + ".",
      torrents: [],
    };
    rebuildListStateFromResults(serversOrder);
    return;
  }
  // 2. Подключение состоялось — сразу помечаем сервер доступным (версия) и грузим список.
  activeFetchResults[url] = { server: url, pending: false, ok: true, version: version, error: "", torrents: [] };
  rebuildListStateFromResults(serversOrder);
  // Подписка на события — параллельно, если сервер её поддерживает.
  void ensureEventSubscription(url);

  // 3. Список торрентов: как только получен — сразу показываем (не ждём остальные серверы).
  const res = await curlRun(lib.buildTorrentsListArgs(url));
  if (gen !== listGeneration) return;
  if (!res || res.status !== 0) {
    activeFetchResults[url] = {
      server: url,
      pending: false,
      ok: false,
      version: version,
      error: describeCurlError(url, res),
      torrents: [],
    };
    rebuildListStateFromResults(serversOrder);
    return;
  }
  let torrents = [];
  try {
    torrents = lib.parseTorrentsListResponse(res.stdout);
  } catch (error) {
    logError("list parse (" + url + "): " + getErrorMessage(error));
  }
  activeFetchResults[url] = { server: url, pending: false, ok: true, version: version, error: "", torrents: torrents };
  rebuildListStateFromResults(serversOrder);
}

async function fetchTorrentsList() {
  const servers = getServers();
  const gen = ++listGeneration;
  activeFetchResults = {};
  for (let i = 0; i < servers.length; i++) {
    activeFetchResults[servers[i]] = { server: servers[i], pending: true, version: "", torrents: [] };
  }
  listState = {
    servers: [],
    torrents: [],
    loading: true,
    error: "",
    updatedAt: listState.updatedAt || 0,
  };
  rebuildListStateFromResults(servers);
  for (let i = 0; i < servers.length; i++) {
    void loadServerProgressive(servers[i], gen, servers);
  }
  return listState;
}

/* ------------------------------------------------------------------ */
/* Подписка на события TorrServer (если поддерживается, SSE)            */
/* ------------------------------------------------------------------ */

function stopEventSubscriptions() {
  const urls = Object.keys(eventSubs);
  for (let i = 0; i < urls.length; i++) {
    const sub = eventSubs[urls[i]];
    if (!sub) continue;
    sub.stopped = true;
    if (sub.refreshTimer) {
      clearTimeout(sub.refreshTimer);
      sub.refreshTimer = null;
    }
    if (sub.reconnectTimer) {
      clearTimeout(sub.reconnectTimer);
      sub.reconnectTimer = null;
    }
    killSubProcess(sub);
  }
  eventSubs = {};
}

async function detectEventEndpoint(url) {
  const key = lib.normalizeServerUrl(url);
  if (Object.prototype.hasOwnProperty.call(eventCapabilityCache, key)) {
    return eventCapabilityCache[key];
  }
  let endpoint = null;
  const res = await curlRun(lib.buildSwaggerArgs(key));
  if (res && res.status === 0) {
    try {
      endpoint = lib.findEventEndpoint(JSON.parse(res.stdout));
    } catch (error) {
      logError("swagger parse (" + key + "): " + getErrorMessage(error));
    }
  }
  eventCapabilityCache[key] = endpoint;
  log("event subscription " + lib.redactUrl(key) + ": " + (endpoint ? "supported (" + endpoint + ")" : "not supported"));
  return endpoint;
}

const EVENTS_REFRESH_MIN_INTERVAL_MS = 1500;
let lastEventsRefreshAt = 0;
let eventsRefreshTimer = null;

function triggerEventsRefresh(url) {
  if (uiMode !== "list") return;
  const now = Date.now();
  const run = function () {
    lastEventsRefreshAt = Date.now();
    if (uiMode === "list") {
      log("torrent list event from " + lib.redactUrl(url) + " -> refresh list");
      void fetchTorrentsList();
    }
  };
  if (now - lastEventsRefreshAt >= EVENTS_REFRESH_MIN_INTERVAL_MS) {
    run();
  } else if (!eventsRefreshTimer) {
    eventsRefreshTimer = setTimeout(function () {
      eventsRefreshTimer = null;
      run();
    }, EVENTS_REFRESH_MIN_INTERVAL_MS - (now - lastEventsRefreshAt));
  }
}

const MAX_EVENT_STREAM_BYTES = 2 * 1024 * 1024;

function killSubProcess(sub) {
  if (!sub || !sub.pidFile) return;
  try {
    void utils.exec("/bin/sh", [
      "-c",
      'p="$(cat "$1" 2>/dev/null)"; case "$p" in ""|*[!0-9]*) ;; *) kill "$p" 2>/dev/null || true ;; esac; rm -f "$1"',
      "sh",
      sub.pidFile,
    ]);
  } catch (error) {
    logError("kill subscription: " + getErrorMessage(error));
  }
}

async function runEventStream(sub) {
  if (sub.stopped) return;
  const args = ["/usr/bin/curl"].concat(lib.buildSseArgs(sub.url + sub.endpoint));
  const script = 'echo $$ > "$1"; shift; exec "$@"';
  let receivedBytes = 0;
  try {
    const res = await utils.exec(
      "/bin/sh",
      ["-c", script, "sh", sub.pidFile].concat(args),
      null,
      function (chunk) {
        if (!chunk || !/\S/.test(chunk)) return;
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_EVENT_STREAM_BYTES) {
          logError("event stream limit exceeded (" + lib.redactUrl(sub.url) + "), stop subscription");
          sub.stopped = true;
          if (sub.refreshTimer) {
            clearTimeout(sub.refreshTimer);
            sub.refreshTimer = null;
          }
          if (sub.reconnectTimer) {
            clearTimeout(sub.reconnectTimer);
            sub.reconnectTimer = null;
          }
          killSubProcess(sub);
          return;
        }
        if (sub.refreshTimer) clearTimeout(sub.refreshTimer);
        sub.refreshTimer = setTimeout(function () {
          sub.refreshTimer = null;
          triggerEventsRefresh(sub.url);
        }, 400);
      },
      null,
    );
    if (sub.stopped) return;
    log("event stream closed (" + lib.redactUrl(sub.url) + "), status=" + (res && res.status));
  } catch (error) {
    if (sub.stopped) return;
    logError("event stream error (" + lib.redactUrl(sub.url) + "): " + getErrorMessage(error));
  }
  if (sub.stopped) return;
  sub.reconnectTimer = setTimeout(function () {
    sub.reconnectTimer = null;
    void runEventStream(sub);
  }, 3000);
}

async function ensureEventSubscription(url) {
  const key = lib.normalizeServerUrl(url);
  if (eventSubs[key]) return;
  const endpoint = await detectEventEndpoint(key);
  if (!endpoint || eventSubs[key]) return;
  const safe = lib.serverLabel(key).replace(/[^a-zA-Z0-9._-]/g, "_");
  let pidFile = "";
  try {
    pidFile = utils.resolvePath("@tmp/torrserver-events-" + safe + ".pid");
  } catch (error) {
    logError("resolvePath(@tmp): " + getErrorMessage(error));
  }
  if (!pidFile) return;
  // Убиваем возможный старый процесс подписки (например, после перезагрузки плагина).
  try {
    await utils.exec("/bin/sh", [
      "-c",
      'if [ -f "$1" ]; then p="$(cat "$1" 2>/dev/null)"; case "$p" in ""|*[!0-9]*) ;; *) kill "$p" 2>/dev/null || true ;; esac; rm -f "$1"; fi',
      "sh",
      pidFile,
    ]);
  } catch (_) {
    // ignore
  }
  if (eventSubs[key]) return;
  const sub = {
    url: key,
    endpoint: endpoint,
    pidFile: pidFile,
    stopped: false,
    refreshTimer: null,
    reconnectTimer: null,
  };
  eventSubs[key] = sub;
  log("subscribed to events: " + lib.redactUrl(key) + endpoint);
  void runEventStream(sub);
}

async function openMainWindow() {
  if (!ensureUi()) return;
  uiMode = "list";
  listState = { servers: [], torrents: [], loading: true, error: "", updatedAt: 0 };
  // Размер — из настроек, позиция — по центру области экрана.
  await applyMainFrame(true);
  if (uiMode !== "list") return;
  try {
    standaloneWindow.open();
  } catch (error) {
    logError("openMainWindow: " + getErrorMessage(error));
    return;
  }
  uiPost("show-list", listPayload());
  void fetchTorrentsList();
}

async function playTorrentFromList(hash, server) {
  if (!hash || typeof hash !== "string") return;
  const servers = getServers();
  let base = server ? lib.normalizeServerUrl(server) : servers[0];
  if (servers.indexOf(base) < 0) base = servers[0];
  const busyKey = base + "|" + hash;
  if (listBusyKey || inFlight) return;
  listBusyKey = busyKey;
  if (uiMode === "list") uiPost("show-list", listPayload());
  try {
    const status = await getTorrentStatus(base, hash);
    if (!status.hash) throw userError("Торрент не найден в TorrServer (" + base + ").");
    const picked = lib.pickMediaFile(status.fileStats);
    if (!picked) {
      throw userError(
        "В торренте «" + (status.name || status.title || hash) + "» не найдено видео- или аудиофайлов.",
      );
    }
    const chosen = await resolveChosenFile(picked, status);
    const playUrl = lib.buildPlayUrl(base, status.hash, chosen.id);
    listBusyKey = "";
    if (uiMode === "list") {
      uiMode = null;
      try {
        standaloneWindow.close();
      } catch (_) {
        // ignore
      }
    }
    createPlayerForUrl(playUrl);
  } catch (error) {
    listBusyKey = "";
    if (uiMode === "list") {
      const payload = listPayload();
      payload.error = getErrorMessage(error);
      uiPost("show-list", payload);
    } else {
      await showErrorDialog(getErrorMessage(error));
    }
  }
}

/* ------------------------------------------------------------------ */
/* Меню и действия                                                     */
/* ------------------------------------------------------------------ */

async function openTorrentFromDialog() {
  let path;
  try {
    // В IINA 1.5.1 utils.chooseFile() возвращает Promise (результат — путь к файлу);
    // поддерживаем и синхронный вариант (строка) для совместимости.
    const chosen = utils.chooseFile("Выберите .torrent для TorrServer", { allowedFileTypes: ["torrent"] });
    path = chosen && typeof chosen.then === "function" ? await chosen : chosen;
  } catch (error) {
    logError("chooseFile: " + getErrorMessage(error));
    return;
  }
  if (!path || typeof path !== "string") return;
  const parsed = lib.parseTorrentSource(path);
  if (!parsed) {
    try {
      utils.ask("TorrServer: выбран не .torrent файл.");
    } catch (_) {
      // ignore
    }
    return;
  }
  if (inFlight) return;
  inFlight = true;
  try {
    uiOpenProgress("Проверка TorrServer…", lib.basename(path));
    const target = await buildPlaybackTarget(parsed);
    uiProgress("Запуск воспроизведения…", target.title);
    uiCloseProgress();
    createPlayerForUrl(target.playUrl);
  } catch (error) {
    showMainWithError(getErrorMessage(error));
  } finally {
    inFlight = false;
  }
}

function setupMenu() {
  try {
    menu.removeAllItems();
    menu.addItem(menu.item("Открыть TorrServer…", function () {
      openMainWindow();
    }));
    log("global menu initialized");
  } catch (error) {
    logError("menu setup: " + getErrorMessage(error));
  }
}

function setupLifecycle() {
  try {
    globalAPI.onMessage("torrserver:player-registered", function (data, playerID) {
      const id = String(playerID || "player");
      activePlayers[id] = true;
      // Окно плеера уже открыто — стартовое окно TorrServer не показываем.
      if (reopenTimer) {
        clearTimeout(reopenTimer);
        reopenTimer = null;
      }
      // Если окно TorrServer было автооткрыто при старте, а IINA запущен для просмотра файла —
      // уступаем место окну плеера.
      if (autoOpenedAt && Date.now() - autoOpenedAt < 5000) {
        autoOpenedAt = 0;
        if (uiMode === "list") {
          uiMode = null;
          try {
            standaloneWindow.close();
          } catch (_) {
            // ignore
          }
        }
      }
    });
    globalAPI.onMessage("torrserver:player-window-closed", function (data, playerID) {
      const id = String(playerID || "player");
      delete activePlayers[id];
      if (appTerminating) return;
      if (!boolPref("open_on_start", false)) return;
      if (reopenTimer) clearTimeout(reopenTimer);
      reopenTimer = setTimeout(function () {
        reopenTimer = null;
        if (appTerminating) return;
        if (!boolPref("open_on_start", false)) return;
        if (Object.keys(activePlayers).length > 0) return;
        openMainWindow();
      }, REOPEN_DELAY_MS);
    });
    globalAPI.onMessage("torrserver:app-terminating", function () {
      appTerminating = true;
      if (reopenTimer) {
        clearTimeout(reopenTimer);
        reopenTimer = null;
      }
    });
  } catch (error) {
    logError("lifecycle setup: " + getErrorMessage(error));
  }

  // «Загружать при запуске IINA»: окно TorrServer при старте приложения
  // (если IINA запущен не для открытия файла — окна плеера ещё нет).
  setTimeout(function () {
    if (!boolPref("open_on_start", false)) return;
    if (Object.keys(activePlayers).length > 0) return;
    openMainWindow();
    if (uiMode === "list") autoOpenedAt = Date.now();
  }, STARTUP_OPEN_DELAY_MS);
}

setupLifecycle();
setupMenu();
log("global entry loaded");
