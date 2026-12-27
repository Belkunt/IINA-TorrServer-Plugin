"use strict";

/**
 * Глобальный вход плагина TorrServer (globalEntry).
 * Загружается при старте IINA и работает даже без открытого окна плеера:
 * пункты меню «Плагины → IINA to TorrServer Plugin by AiCoding», окно списка торрентов и диалог открытия .torrent.
 * Воспроизведение открывается в обычном окне IINA через `/usr/bin/open iina://open?...`.
 * Перехват .torrent, открытого в плеере, выполняет основной вход (index.js).
 */

const { file, global: globalAPI, menu, preferences, standaloneWindow, utils } = iina;
const lib = require("./core.js");
const execLib = require("./safe-exec.js");

// Безопасный запуск команд: результат доставляется опросом файлов в @tmp, Promise от
// utils.exec не ожидается (защита от падения IINA 1.5.x при Reload All Plugins, см. safe-exec.js).
const safeExec = execLib.create({
  utils: utils,
  file: file,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  isStale: function () { return false; },
  kind: "g",
});

const PLUGIN = "torrserver";
const ATTEMPT_LABEL = lib.PLUGIN_DISPLAY_NAME;
const STARTUP_OPEN_DELAY_MS = 1000;
const REOPEN_DELAY_MS = 500;
const DEFAULT_WINDOW_SIZE = { width: 820, height: 580 };
const TORRENT_HANDLER_PREF = "torrent_handler_registered";
const TORRENT_HANDLER_REQUEST_PREF = "torrent_handler_request";
const TORRENT_HANDLER_RESULT_PREF = "torrent_handler_result";
const WINDOW_SIZE_SAVE_DELAY_MS = 400;

let uiInitialized = false;
let uiMode = null; // "progress" | "list" | null
let lastUiMessage = null;
let listBusyKey = "";
let removingKey = "";
let playlistBusyKey = "";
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
let windowGeometrySaveTimer = null;
let lastSavedGeometryKey = "";
let cachedScreenFrame = null;
let cachedScreensInfo = null;
// Состояние окна списка (поиск, фильтр, развёрнутые строки, выбранные файлы, активный элемент, прокрутка).
let uiState = null;
let uiStateSaveTimer = null;
// События жизненного цикла от основного входа (файловая очередь в @data — без global postMessage,
// который в IINA 1.5.1 падает при перезагрузке плагинов).
const LIFECYCLE_POLL_MS = 250;
let lifecyclePollTimer = null;
// Синхронизация отметок просмотра (получение из TorrServer, пока окно списка открыто).
const VIEWED_REFRESH_MS = 3000;
let viewedRefreshTimer = null;
let viewedRefreshInFlight = false;
let lastPlaybackStateRaw = "";
let lastLocalStatusRaw = "";
// Прогрессивная загрузка списка и подписка на события TorrServer.
let listGeneration = 0;
let activeFetchResults = {};
let eventCapabilityCache = {};
let eventSubs = {};
// Локальный TorrServer: обнаружение на диске, проверка версии/обновлений, установка/обновление.
let localServerState = {
  checked: false,
  checking: false,
  detected: false,
  binaryPath: "",
  version: "",
  latestVersion: "",
  updateAvailable: false,
  installing: "",
  error: "",
};
let localServerCheckPromise = null;
let localServerLastCheckAt = 0;
let latestTorrServerCache = { version: "", at: 0 };
let localServerInstallInFlight = false;
let localServerInstallTimer = null;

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

function getUiState() {
  if (uiState) return uiState;
  let raw = null;
  try {
    const stored = preferences.get("ui_state");
    if (stored) raw = JSON.parse(stored);
  } catch (_) {
    raw = null;
  }
  uiState = lib.sanitizeUiState(raw);
  return uiState;
}

function setUiStateFromUi(payload) {
  uiState = lib.sanitizeUiState(payload);
  if (uiStateSaveTimer) clearTimeout(uiStateSaveTimer);
  uiStateSaveTimer = setTimeout(function () {
    uiStateSaveTimer = null;
    flushUiState();
  }, 300);
}

function flushUiState() {
  if (uiStateSaveTimer) {
    clearTimeout(uiStateSaveTimer);
    uiStateSaveTimer = null;
  }
  if (!uiState) return;
  try {
    preferences.set("ui_state", JSON.stringify(uiState));
    if (typeof preferences.sync === "function") preferences.sync();
  } catch (error) {
    logError("ui_state save: " + getErrorMessage(error));
  }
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
    standaloneWindow.onMessage("ui-state", function (payload) {
      setUiStateFromUi(payload);
    });
    standaloneWindow.onMessage("ui-visible", function () {
      void refreshViewedMarks();
    });
    standaloneWindow.onMessage("ui-close", function () {
      flushUiState();
      stopGeometryPolling();
      stopEventSubscriptions();
    });
    standaloneWindow.onMessage("ui-refresh", function () {
      void fetchTorrentsList();
      void refreshLocalTorrServerStatus(false, true);
    });
    standaloneWindow.onMessage("ui-open-web", function () {
      openWebInterface();
    });
    standaloneWindow.onMessage("ui-install-torrserver", function () {
      void installOrUpdateTorrServer("install");
    });
    standaloneWindow.onMessage("ui-update-torrserver", function () {
      void installOrUpdateTorrServer("update");
    });
    standaloneWindow.onMessage("ui-open-torrent", function () {
      void openTorrentFromDialog();
    });
    standaloneWindow.onMessage("ui-save-settings", function (payload) {
      saveSettingsFromUi(payload);
    });
    standaloneWindow.onMessage("ui-register-torrent-handler", function (payload) {
      const requestId = String((payload && payload.id) || ("ui-" + Date.now()));
      void handleManualTorrentHandlerRequest(requestId).then(function (result) {
        uiPost("torrent-handler-result", result || { requestId: requestId, status: "failed", app: "", error: "" });
      });
    });
    standaloneWindow.onMessage("ui-remove", function (payload) {
      void removeTorrentFromList(payload && payload.hash, payload && payload.server);
    });
    standaloneWindow.onMessage("ui-local-status", function (payload) {
      setLocalStatus(
        payload && payload.hash,
        payload && payload.server,
        payload && payload.fileId,
        payload && payload.status
      );
    });
    standaloneWindow.onMessage("ui-add-playlist", function (payload) {
      void addSelectedFilesToPlaylist(
        payload && payload.hash,
        payload && payload.server,
        payload && payload.ids,
        payload && payload.activeKey,
        payload && payload.startFileId,
        payload && payload.startPosition
      );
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
    standaloneWindow.setProperty({ title: ATTEMPT_LABEL, resizable: false });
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
  stopGeometryPolling();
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
    const res = await safeExec("/usr/bin/osascript", [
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

function buildScreensInfoScript() {
  return "/*screensInfo*/ObjC.import(\"AppKit\");" +
    "var out=[];var ss=$.NSScreen.screens;var n=ObjC.unwrap(ss.count);" +
    "for(var i=0;i<n;i++){var s=ss.objectAtIndex(i);var f=s.frame;var v=s.visibleFrame;" +
    "out.push({name:ObjC.unwrap(s.localizedName)||\"\",x:f.origin.x,y:f.origin.y,width:f.size.width,height:f.size.height," +
    "vx:v.origin.x,vy:v.origin.y,vw:v.size.width,vh:v.size.height});}" +
    "var act=$.NSScreen.mainScreen;var ml=$.NSEvent.mouseLocation;" +
    "for(var j=0;j<n;j++){var s2=ss.objectAtIndex(j);var f2=s2.frame;" +
    "if(ml.x>=f2.origin.x&&ml.x<=f2.origin.x+f2.size.width&&ml.y>=f2.origin.y&&ml.y<=f2.origin.y+f2.size.height){act=s2;break;}}" +
    "var vf=act.visibleFrame;" +
    "JSON.stringify({screens:out,active:{x:vf.origin.x,y:vf.origin.y,width:vf.size.width,height:vf.size.height}});";
}

async function getScreensInfo() {
  try {
    const res = await safeExec("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildScreensInfoScript()]);
    if (res && res.status === 0) {
      const data = JSON.parse(String(res.stdout || "").trim());
      if (data && Array.isArray(data.screens) && data.screens.length) {
        cachedScreensInfo = {
          screens: lib.normalizeScreens ? lib.normalizeScreens(data.screens) : data.screens,
          active: data.active || null,
        };
        if (cachedScreensInfo.active) cachedScreenFrame = cachedScreensInfo.active;
        return cachedScreensInfo;
      }
    }
  } catch (error) {
    logError("screens info: " + getErrorMessage(error));
  }
  return null;
}

function loadSavedWindowGeometry() {
  let raw = "";
  try {
    raw = preferences.get("window_geometry");
  } catch (_) {
    raw = "";
  }
  return lib.parseWindowGeometry(raw);
}

function saveWindowGeometryDebounced(geom) {
  if (!geom) return;
  const key = [geom.x, geom.y, geom.w, geom.h, geom.screen || ""].join("|");
  if (key === lastSavedGeometryKey) return;
  lastSavedGeometryKey = key;
  if (windowGeometrySaveTimer) clearTimeout(windowGeometrySaveTimer);
  windowGeometrySaveTimer = setTimeout(function () {
    windowGeometrySaveTimer = null;
    if (uiMode !== "list") return;
    try {
      preferences.set("window_size", lib.formatWindowSize(geom.w, geom.h));
      preferences.set("window_geometry", JSON.stringify({
        x: Math.round(geom.x), y: Math.round(geom.y),
        w: Math.round(geom.w), h: Math.round(geom.h),
        screen: geom.screen || "",
      }));
      if (typeof preferences.sync === "function") preferences.sync();
    } catch (error) {
      logError("window_geometry save: " + getErrorMessage(error));
    }
    log("window geometry saved: " + key);
  }, WINDOW_SIZE_SAVE_DELAY_MS);
}

function buildWindowGeometryScript() {
  // Окно текущего процесса IINA: osascript — дочерний процесс IINA, его PPID = PID IINA.
  return "/*windowGeometry*/ObjC.import(\"Foundation\");ObjC.import(\"CoreGraphics\");" +
    "var pid=$.NSProcessInfo.processInfo.processIdentifier;" +
    "var t=$.NSTask.alloc.init;t.launchPath=\"/bin/ps\";t.arguments=[\"-o\",\"ppid=\",\"-p\",String(pid)];" +
    "var p=$.NSPipe.pipe;t.standardOutput=p;t.launch;t.waitUntilExit;" +
    "var ppid=Number($.NSString.alloc.initWithDataEncoding(p.fileHandleForReading.readDataToEndOfFile,$.NSUTF8StringEncoding).js.trim());" +
    "var raw=$.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly|$.kCGWindowListExcludeDesktopElements,0);" +
    "var arr=ObjC.castRefToObject(raw);var n=arr.count;var out=[];" +
    "for(var i=0;i<n;i++){var w=arr.objectAtIndex(i);var op=Number(ObjC.unwrap(w.objectForKey(\"kCGWindowOwnerPID\")));" +
    "if(op===ppid){var b=ObjC.deepUnwrap(w.objectForKey(\"kCGWindowBounds\"));" +
    "out.push({x:Number(b.X),y:Number(b.Y),w:Number(b.Width),h:Number(b.Height)});}}" +
    "JSON.stringify(out);";
}

async function captureWindowGeometryFromOS() {
  if (uiMode !== "list") return;
  let res = null;
  try {
    res = await safeExec("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildWindowGeometryScript()]);
  } catch (error) {
    logError("window geometry capture: " + getErrorMessage(error));
    return;
  }
  if (!res || res.status !== 0) return;
  let wins = null;
  try { wins = JSON.parse(String(res.stdout || "").trim()); } catch (_) { return; }
  if (!Array.isArray(wins) || !wins.length) return;
  let win = null;
  if (lastKnownFrame) {
    // Окно плагина — по совпадению внешних размеров с известной рамкой этого окна.
    let bestDiff = Infinity;
    for (let i = 0; i < wins.length; i++) {
      const w = wins[i];
      const diff = Math.abs(Number(w.w) - lastKnownFrame.w) + Math.abs(Number(w.h) - lastKnownFrame.h);
      if (diff <= 4 && diff < bestDiff) { bestDiff = diff; win = w; }
    }
  }
  if (!win && wins.length === 1) win = wins[0];
  if (!win || ![win.x, win.y, win.w, win.h].every(function (v) { return isFinite(Number(v)); })) return;
  const width = Math.round(Number(win.w));
  const height = Math.round(Number(win.h));
  if (width < 100 || height < 100) return;
  let info = cachedScreensInfo;
  if (!info) info = await getScreensInfo();
  if (!info || !Array.isArray(info.screens) || !info.screens.length) return;
  const screens = info.screens;
  let primary = screens[0];
  for (let i = 0; i < screens.length; i++) {
    if (Number(screens[i].x) === 0 && Number(screens[i].y) === 0) { primary = screens[i]; break; }
  }
  const primaryHeight = Number(primary.height) || 900;
  // CGWindowBounds: начало — левый верхний угол основного экрана, Y вниз.
  const appX = Math.round(Number(win.x));
  const appY = Math.round(primaryHeight - Number(win.y) - height);
  const centerX = appX + width / 2;
  const centerY = appY + height / 2;
  let screenName = "";
  for (let i = 0; i < screens.length; i++) {
    const sc = screens[i];
    if (centerX >= sc.x && centerX <= sc.x + sc.width && centerY >= sc.y && centerY <= sc.y + sc.height) {
      screenName = sc.name || "";
      break;
    }
  }
  if (!screenName) return;
  saveWindowGeometryDebounced({ x: appX, y: appY, w: width, h: height, screen: screenName });
}

let geometryPollTimer = null;

function startGeometryPolling() {
  if (geometryPollTimer) return;
  try {
    setTimeout(function () { void captureWindowGeometryFromOS(); }, 300);
    geometryPollTimer = setInterval(function () { void captureWindowGeometryFromOS(); }, 900);
    if (geometryPollTimer && typeof geometryPollTimer.unref === "function") geometryPollTimer.unref();
  } catch (error) {
    logError("geometry polling: " + getErrorMessage(error));
  }
}

function stopGeometryPolling() {
  if (geometryPollTimer) {
    clearInterval(geometryPollTimer);
    geometryPollTimer = null;
  }
}

async function applyMainFrame(center) {
  const size = getSavedWindowSize();
  let width = size.width;
  let height = size.height;
  let x = null;
  let y = null;
  if (center) {
    const info = await getScreensInfo();
    const geom = loadSavedWindowGeometry();
    const saved = geom && geom.w > 0 && geom.h > 0
      ? { x: geom.x, y: geom.y, w: geom.w, h: geom.h, screen: geom.screen }
      : { x: 0, y: 0, w: size.width, h: size.height, screen: "" };
    let frame = null;
    if (info && Array.isArray(info.screens) && info.screens.length) {
      frame = lib.restoreWindowFrame(saved, info.screens, info.active);
    } else {
      const screen = await getScreenVisibleFrame();
      if (screen) {
        const pos = lib.centerWindowPosition(size.width, size.height, screen);
        frame = { width: size.width, height: size.height, x: pos.x, y: pos.y, screen: "" };
      }
    }
    if (frame) {
      width = frame.width;
      height = frame.height;
      x = frame.x;
      y = frame.y;
    }
  }
  mainFrame = { width: width, height: height };
  lastKnownFrame = { w: width, h: height };
  try {
    standaloneWindow.setProperty({ title: ATTEMPT_LABEL, resizable: true });
    standaloneWindow.setFrame(width, height, x, y);
  } catch (error) {
    logError("applyMainFrame: " + getErrorMessage(error));
  }
  // События resize от программной смены frame не должны сохраняться как пользовательский размер.
  ignoreResizeUntil = Date.now() + 500;
  requestWindowMetrics();
  return { width: width, height: height };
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
    return await safeExec("/usr/bin/curl", args);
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
    logError("find existing torrent: " + getErrorMessage(error));
    return null;
  }
}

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
  const stateKey = lib.normalizeServerUrl(base) + "|" + String(status.hash || "").toLowerCase();
  const localStates = getLocalStatuses();
  const pbStates = getPlaybackStates();
  const chosenInfo = lib.chooseTorrentStartFile(
    picked.mediaFiles,
    localStates[stateKey] && typeof localStates[stateKey] === "object" ? localStates[stateKey] : {},
    pbStates[stateKey] || null,
    picked.defaultFile || picked.file
  );
  const chosen = chosenInfo ? chosenInfo.file : picked.file;
  const startPosition = chosenInfo ? chosenInfo.startPosition : 0;

  const playUrl = lib.buildPlayUrl(base, status.hash, chosen.id);
  const title = lib.buildStreamTitle(status.name || status.title, chosen.path);
  // Все медиафайлы торрента идут в плейлист IINA в порядке торрента; выбор файла — в окне плагина.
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

async function createPlayerForUrl(playUrl, playlistPlan, startPosition) {
  if (!playUrl) throw userError("Не задан URL воспроизведения.");
  const hasPlan = playlistPlan && Array.isArray(playlistPlan.entries) && playlistPlan.entries.length > 1;
  const sp = Number(startPosition);
  const startPos = isFinite(sp) && sp > 0 ? Math.round(sp * 10) / 10 : 0;
  // План плейлиста / позиция продолжения передаются новому окну через файл в @data (основной вход
  // забирает его в on_load: план плейлиста и file-local-options/start).
  let pendingRel = "";
  if (hasPlan || startPos > 0) {
    if (typeof file === "undefined" || !file || typeof file.write !== "function") {
      throw userError("Файловый API IINA недоступен для передачи плейлиста.");
    }
    pendingRel = "@data/pending-playlist-" + Date.now() + "-" +
      Math.floor(Math.random() * 1e6).toString(36) + ".json";
    file.write(pendingRel, JSON.stringify({
      url: playUrl,
      plan: hasPlan ? playlistPlan : null,
      startPosition: startPos,
      at: Date.now(),
    }));
  }
  const cleanupPending = function () {
    if (!pendingRel) return;
    try { if (file && typeof file.delete === "function") file.delete(pendingRel); } catch (_) { /* ignore */ }
    pendingRel = "";
  };
  // Открываем обычное окно IINA через URL-схему (utils.open в IINA 1.5.1 не поддерживает
  // пользовательские схемы; /usr/bin/open передаёт iina:// активному экземпляру IINA).
  // Не createPlayerInstance: управляемые окна IINA закрывает при перезагрузке плагинов,
  // что приводило к падению плеера.
  let schemeUrl = "iina://open?url=" + encodeURIComponent(playUrl) + "&new_window=1";
  if (startPos > 0) schemeUrl += "&mpv_start=" + encodeURIComponent(String(startPos));
  let res = null;
  try {
    res = await safeExec("/usr/bin/open", [schemeUrl]);
  } catch (error) {
    cleanupPending();
    throw userError("Не удалось открыть новое окно плеера IINA: " + getErrorMessage(error));
  }
  if (!res || res.status !== 0) {
    cleanupPending();
    const detail = res && res.stderr ? String(res.stderr).trim() : "";
    throw userError("Не удалось открыть новое окно плеера IINA" + (detail ? ": " + detail : "."));
  }
  log("player window opened: " + lib.redactUrl(playUrl) + (hasPlan ? " (playlist " + playlistPlan.entries.length + ")" : "") +
    (startPos > 0 ? " start=" + startPos : ""));
  return true;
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
    open_on_start: boolPref("open_on_start", false),
  };
}

function getPlaybackStateRaw() {
  try {
    const raw = preferences.get("playback_state");
    return typeof raw === "string" ? raw : "";
  } catch (_) {
    return "";
  }
}

function getPlaybackStates() {
  const raw = getPlaybackStateRaw();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function getLocalStatusRaw() {
  try {
    const raw = preferences.get("local_view_status");
    return typeof raw === "string" ? raw : "";
  } catch (_) {
    return "";
  }
}

function getLocalStatuses() {
  const raw = getLocalStatusRaw();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function decorateTorrents(torrents) {
  const states = getPlaybackStates();
  const localStates = getLocalStatuses();
  const list = Array.isArray(torrents) ? torrents : [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i] || {};
    const key = (t.server || "") + "|" + (t.hash || "");
    const st = states[key] || null;
    const files = Array.isArray(t.files) ? t.files : [];
    const rawLocal = localStates[key] && typeof localStates[key] === "object" ? localStates[key] : {};
    const localStatuses = {};
    let currentFileId = null;
    for (let j = 0; j < files.length; j++) {
      const f = files[j] || {};
      if (f.id === undefined || f.id === null) continue;
      const lst = lib.normalizeLocalStatus(rawLocal[String(f.id)]);
      localStatuses[String(f.id)] = lst;
      if (lst === "current" && currentFileId === null) currentFileId = f.id;
    }
    const localViewed = lib.localViewedIds(localStatuses);
    const copy = Object.assign({}, t, {
      resume: lib.computeResumeFile(files, localViewed, st, currentFileId),
      localStatuses: localStatuses,
    });
    if (st) {
      copy.playbackState = {
        fileId: st.fileId,
        position: Number(st.position) || 0,
      };
    }
    out.push(copy);
  }
  return out;
}

const TORRSERVER_INSTALL_SCRIPT_URL = "https://raw.githubusercontent.com/YouROK/TorrServer/master/installTorrServerMac.sh";
const TORRSERVER_LATEST_API_URL = "https://api.github.com/repos/YouROK/TorrServer/releases/latest";
const TORRSERVER_LATEST_TTL_MS = 15 * 60 * 1000;
const LOCAL_TORRSERVER_CHECK_MIN_INTERVAL_MS = 5000;
const LOCAL_TORRSERVER_INSTALL_POLL_MS = 2000;
const LOCAL_TORRSERVER_INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

const LOCAL_TORRSERVER_DISCOVERY_SCRIPT = [
  ": torrentServerDiscovery",
  "set -u",
  "HOME_DIR=\"${HOME:-}\"",
  "emit() {",
  "  [ -n \"$1\" ] || return 0",
  "  [ -f \"$1\" ] && [ -x \"$1\" ] && printf '%s\\n' \"$1\"",
  "}",
  "ARCH_TAG=arm64",
  "if [ \"$(/usr/bin/uname -m 2>/dev/null)\" = \"x86_64\" ]; then ARCH_TAG=amd64; fi",
  "OTHER_TAG=arm64",
  "if [ \"$ARCH_TAG\" = \"arm64\" ]; then OTHER_TAG=amd64; fi",
  "for tag in \"$ARCH_TAG\" \"$OTHER_TAG\"; do",
  "  emit \"/Users/Shared/TorrServer/TorrServer-darwin-$tag\"",
  "  emit \"/Users/Shared/TorrServer/TorrServer-gst-darwin-$tag\"",
  "  emit \"$HOME_DIR/Library/Application Support/TorrServerMacInstaller/bin/TorrServer-darwin-$tag\"",
  "done",
  "emit \"/usr/local/bin/TorrServer\"",
  "emit \"/opt/homebrew/bin/TorrServer\"",
  "emit \"/Applications/TorrServer.app/Contents/MacOS/TorrServer\"",
  "emit \"$HOME_DIR/Applications/TorrServer.app/Contents/MacOS/TorrServer\"",
  "emit \"$HOME_DIR/Library/Application Support/TorrServerMacInstaller/bin/TorrServer\"",
  "for plist in /Library/LaunchDaemons/torrserver.plist /Library/LaunchAgents/torrserver.plist \"$HOME_DIR/Library/LaunchAgents/torrserver.plist\"; do",
  "  [ -f \"$plist\" ] || continue",
  "  p=$(/usr/bin/plutil -extract ProgramArguments.0 raw -o - \"$plist\" 2>/dev/null || true)",
  "  if [ -z \"$p\" ]; then p=$(/usr/bin/plutil -extract Program raw -o - \"$plist\" 2>/dev/null || true); fi",
  "  emit \"$p\"",
  "done",
  "/bin/ps ax -o command= 2>/dev/null | while IFS= read -r line; do",
  "  set -- $line",
  "  p=\"${1:-}\"",
  "  case \"${p##*/}\" in",
  "    TorrServer|TorrServer-darwin-arm64|TorrServer-darwin-amd64|TorrServer-gst-darwin-*) emit \"$p\" ;;",
  "  esac",
  "done",
  "/usr/bin/mdfind -onlyin /Users/Shared -onlyin /usr/local -onlyin /opt/homebrew -onlyin /Applications -onlyin \"$HOME_DIR/Applications\" -onlyin \"$HOME_DIR/Library/Application Support/TorrServerMacInstaller\" -name TorrServer 2>/dev/null | while IFS= read -r p; do",
  "  case \"${p##*/}\" in",
  "    TorrServer|TorrServer-darwin-*|TorrServer-gst-darwin-*) emit \"$p\" ;;",
  "  esac",
  "done",
  "for dir in /Users/Shared/TorrServer \"$HOME_DIR/Library/Application Support/TorrServerMacInstaller/bin\" \"$HOME_DIR/Applications/TorrServer.app/Contents/MacOS\" /usr/local/bin /opt/homebrew/bin; do",
  "  [ -d \"$dir\" ] || continue",
  "  /usr/bin/find \"$dir\" -maxdepth 2 -type f \\( -name 'TorrServer' -o -name 'TorrServer-darwin-*' -o -name 'TorrServer-gst-darwin-*' \\) -perm -111 -print 2>/dev/null | head -20 | while IFS= read -r p; do emit \"$p\"; done",
  "done",
  "exit 0"
].join("\n");

function localServerPublicState() {
  return {
    checked: !!localServerState.checked,
    checking: !!localServerState.checking,
    detected: !!localServerState.detected,
    binaryPath: localServerState.binaryPath || "",
    version: localServerState.version || "",
    latestVersion: localServerState.latestVersion || "",
    updateAvailable: !!localServerState.updateAvailable,
    installing: localServerState.installing || "",
    error: localServerState.error || "",
  };
}

async function discoverLocalTorrServerBinaryPaths() {
  try {
    if (typeof utils === "undefined" || !utils || typeof utils.exec !== "function") return [];
    const res = await safeExec("/bin/sh", ["-c", LOCAL_TORRSERVER_DISCOVERY_SCRIPT]);
    const out = res && res.status === 0 ? String(res.stdout || "") : "";
    return lib.filterTorrServerBinaryPaths(out);
  } catch (error) {
    logError("local TorrServer discovery: " + getErrorMessage(error));
    return [];
  }
}

async function probeLocalTorrServerEcho() {
  try {
    if (typeof utils === "undefined" || !utils || typeof utils.exec !== "function") return null;
    const urls = [];
    const addUrl = function (url) {
      const normalized = lib.normalizeServerUrl(url);
      if (!normalized || !lib.isLocalServerUrl(normalized)) return;
      if (urls.indexOf(normalized) < 0) urls.push(normalized);
    };
    const configured = getServers();
    for (let i = 0; i < configured.length; i++) addUrl(configured[i]);
    addUrl("http://127.0.0.1:8090");
    for (let i = 0; i < urls.length; i++) {
      try {
        const res = await safeExec("/usr/bin/curl", ["-sS", "-m", "2", urls[i] + "/echo"]);
        if (res && res.status === 0) {
          const text = String(res.stdout || "").trim();
          if (text) {
            const version = lib.parseTorrServerVersion(text) || text.slice(0, 64);
            return { version: version, url: urls[i] };
          }
        }
      } catch (_) { /* ignore */ }
    }
  } catch (error) {
    logError("local TorrServer echo: " + getErrorMessage(error));
  }
  return null;
}

async function fetchLatestTorrServerVersion(force) {
  const now = Date.now();
  if (!force && latestTorrServerCache.version && now - latestTorrServerCache.at < TORRSERVER_LATEST_TTL_MS) {
    return latestTorrServerCache.version;
  }
  try {
    if (typeof utils === "undefined" || !utils || typeof utils.exec !== "function") return latestTorrServerCache.version || "";
    const res = await safeExec("/usr/bin/curl", [
      "-fsSL", "-m", "12",
      "-H", "User-Agent: IINA-TorrServer-Plugin",
      "-H", "Accept: application/vnd.github+json",
      TORRSERVER_LATEST_API_URL,
    ]);
    if (!res || res.status !== 0) {
      logError("TorrServer latest version: GitHub API error status=" + (res && res.status));
      return latestTorrServerCache.version || "";
    }
    let data = null;
    try { data = JSON.parse(String(res.stdout || "")); } catch (_) { data = null; }
    const raw = data && (data.tag_name || data.name);
    const version = lib.parseTorrServerVersion(raw);
    if (version) {
      latestTorrServerCache = { version: version, at: Date.now() };
      return version;
    }
  } catch (error) {
    logError("TorrServer latest version: " + getErrorMessage(error));
  }
  return latestTorrServerCache.version || "";
}

async function refreshLocalTorrServerStatus(forceLatest, forceCheck) {
  if (localServerCheckPromise) return localServerCheckPromise;
  const now = Date.now();
  if (!forceCheck && localServerState.checked && now - localServerLastCheckAt < LOCAL_TORRSERVER_CHECK_MIN_INTERVAL_MS) {
    return localServerState;
  }
  localServerState = Object.assign({}, localServerState, { checking: true });
  localServerCheckPromise = (async function () {
    try {
      const paths = await discoverLocalTorrServerBinaryPaths();
      const binaryPath = paths.length ? paths[0] : "";
      let version = "";
      if (binaryPath) {
        try {
          const vres = await safeExec(binaryPath, ["--version"]);
          if (vres && vres.status === 0) version = lib.parseTorrServerVersion(vres.stdout);
        } catch (error) {
          logError("local TorrServer --version: " + getErrorMessage(error));
        }
      }
      let echoInfo = null;
      if (!version) {
        echoInfo = await probeLocalTorrServerEcho();
        if (echoInfo && echoInfo.version) version = echoInfo.version;
      }
      const detected = !!(binaryPath || echoInfo);
      const latestVersion = await fetchLatestTorrServerVersion(forceLatest);
      const officialLocal = lib.isOfficialLocalTorrServerPath(binaryPath);
      const updateAvailable = !!(officialLocal && binaryPath && version && latestVersion && lib.isTorrServerUpdateAvailable(version, latestVersion));
      const installing = localServerInstallInFlight ? (localServerState.installing || "install") : "";
      localServerState = {
        checked: true,
        checking: false,
        detected: detected,
        binaryPath: binaryPath,
        version: version,
        latestVersion: latestVersion,
        updateAvailable: updateAvailable,
        installing: installing,
        error: "",
      };
      localServerLastCheckAt = Date.now();
    } catch (error) {
      logError("local TorrServer check: " + getErrorMessage(error));
      localServerState = Object.assign({}, localServerState, { checked: true, checking: false });
    } finally {
      localServerCheckPromise = null;
    }
    if (uiMode === "list") uiPost("show-list", listPayload());
    return localServerState;
  })();
  return localServerCheckPromise;
}

function stopLocalTorrServerInstallPoll() {
  if (localServerInstallTimer) {
    clearTimeout(localServerInstallTimer);
    localServerInstallTimer = null;
  }
}

function startLocalTorrServerInstallPoll(mode, startedAt) {
  stopLocalTorrServerInstallPoll();
  const tick = async function () {
    localServerInstallTimer = null;
    if (!localServerInstallInFlight) return;
    await refreshLocalTorrServerStatus(false, true);
    if (!localServerInstallInFlight) return;
    const st = localServerState;
    const done = mode === "update"
      ? !!(st.binaryPath && st.version && st.latestVersion && !st.updateAvailable)
      : !!(st.binaryPath && st.version);
    if (done || Date.now() - startedAt >= LOCAL_TORRSERVER_INSTALL_TIMEOUT_MS) {
      localServerInstallInFlight = false;
      localServerState = Object.assign({}, localServerState, {
        installing: "",
        error: done ? "" : "Установка/обновление TorrServer не завершена (закройте Terminal и повторите при необходимости).",
      });
      if (uiMode === "list") uiPost("show-list", listPayload());
      if (done) void fetchTorrentsList();
      return;
    }
    localServerInstallTimer = setTimeout(tick, LOCAL_TORRSERVER_INSTALL_POLL_MS);
    if (localServerInstallTimer && typeof localServerInstallTimer.unref === "function") localServerInstallTimer.unref();
  };
  localServerInstallTimer = setTimeout(tick, LOCAL_TORRSERVER_INSTALL_POLL_MS);
  if (localServerInstallTimer && typeof localServerInstallTimer.unref === "function") localServerInstallTimer.unref();
}

async function installOrUpdateTorrServer(mode) {
  if (localServerInstallInFlight) return;
  const action = mode === "update" ? "update" : "install";
  if (typeof utils === "undefined" || !utils || typeof utils.exec !== "function" ||
      typeof utils.resolvePath !== "function" || typeof file === "undefined" || !file || typeof file.write !== "function") {
    logError("TorrServer " + action + ": API плагина недоступны");
    return;
  }
  localServerInstallInFlight = true;
  localServerState = Object.assign({}, localServerState, { installing: action, error: "" });
  if (uiMode === "list") uiPost("show-list", listPayload());
  try {
    const installDir = utils.resolvePath("@data/torrserver-install");
    if (!installDir) throw new Error("Не удалось определить каталог @data");
    await safeExec("/bin/mkdir", ["-p", installDir]);
    const scriptPath = installDir + "/installTorrServerMac.sh";
    const dl = await safeExec("/usr/bin/curl", ["-fsSL", "-m", "30", "-o", scriptPath, TORRSERVER_INSTALL_SCRIPT_URL]);
    if (!dl || dl.status !== 0) throw new Error("Не удалось загрузить официальный скрипт установки TorrServer");
    let scriptText = "";
    try { scriptText = String(file.read(scriptPath) || ""); } catch (_) { scriptText = ""; }
    if (scriptText.length < 100 || scriptText.indexOf("#!/usr/bin/env bash") !== 0 ||
        scriptText.indexOf("TorrServer") < 0) {
      throw new Error("Загруженный скрипт установки TorrServer не прошёл проверку");
    }
    await safeExec("/bin/chmod", ["755", scriptPath]);
    const wrapperRel = "@data/torrserver-install/run_torrserver_" + action + ".command";
    const wrapperPath = installDir + "/run_torrserver_" + action + ".command";
    const argsText = action === "update" ? "--update --silent" : "--install --silent";
    const wrapper = "#!/bin/bash\n" +
      "cd " + shellQuote(installDir) + " || exit 1\n" +
      "echo \"IINA to TorrServer Plugin: " + (action === "update" ? "обновление" : "установка") + " TorrServer (официальный скрипт YouROK/TorrServer)\"\n" +
      "echo \"bash ./installTorrServerMac.sh " + argsText + "\"\n" +
      "/bin/bash ./installTorrServerMac.sh " + argsText + "\n" +
      "status=$?\n" +
      "echo\n" +
      "if [ $status -eq 0 ]; then echo \"Готово. Закройте окно Terminal и вернитесь в IINA.\"; else echo \"Ошибка установки (код $status).\"; fi\n" +
      "exit $status\n";
    file.write(wrapperRel, wrapper);
    await safeExec("/bin/chmod", ["755", wrapperPath]);
    const openRes = await safeExec("/usr/bin/open", ["-a", "Terminal", wrapperPath]);
    if (!openRes || openRes.status !== 0) throw new Error("Не удалось открыть Terminal для установки TorrServer");
    log("TorrServer " + action + ": official installer started in Terminal");
    startLocalTorrServerInstallPoll(action, Date.now());
  } catch (error) {
    logError("TorrServer " + action + ": " + getErrorMessage(error));
    localServerInstallInFlight = false;
    localServerState = Object.assign({}, localServerState, { installing: "", error: getErrorMessage(error) });
    if (uiMode === "list") uiPost("show-list", listPayload());
  }
}

function listPayload() {
  lastPlaybackStateRaw = getPlaybackStateRaw();
  lastLocalStatusRaw = getLocalStatusRaw();
  return {
    servers: listState.servers || [],
    torrents: decorateTorrents(listState.torrents || []),
    loading: listState.loading,
    error: listState.error,
    busyKey: listBusyKey,
    removingKey: removingKey,
    playlistBusyKey: playlistBusyKey,
    updatedAt: listState.updatedAt,
    settings: settingsPayload(),
    uiState: getUiState(),
    localServer: localServerPublicState(),
  };
}

function showMainWithError(message) {
  logError(message);
  const wasOpen = uiMode === "list";
  uiMode = "list";
  if (!ensureUi()) {
    void showErrorDialog(message);
    return;
  }
  void applyMainFrame(false);
  if (!wasOpen) {
    try { standaloneWindow.open(); } catch (error) { logError("showMainWithError open: " + getErrorMessage(error)); }
    startGeometryPolling();
  }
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
  const openOnStart = !!payload.open_on_start;
  try {
    preferences.set("servers", servers.join("\n"));
    preferences.set("server_url", servers[0]);
    preferences.set("save_to_db", saveDb);
    preferences.set("open_on_start", openOnStart);
    // IINA сохраняет настройки плагина на диск только по sync() (иначе теряются при перезапуске).
    if (typeof preferences.sync === "function") {
      preferences.sync();
    }
  } catch (error) {
    logError("preferences.set: " + getErrorMessage(error));
  }
  log("settings saved: servers=" + servers.map(lib.redactUrl).join(", ") + " save_to_db=" + saveDb + " open_on_start=" + openOnStart);
  listState = {
    servers: [],
    torrents: listState.torrents || [],
    loading: true,
    error: "",
    updatedAt: listState.updatedAt || 0,
  };
  // Настройки серверов могли измениться — останавливаем старые SSE-подписки и сбрасываем кэш.
  stopEventSubscriptions();
  eventCapabilityCache = {};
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
      error: "TorrServer недоступен по адресу " + lib.redactUrl(url) + ".",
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

  // 3. Список торрентов (и отметки просмотра /viewed, если сервер поддерживает) — сразу показываем.
  const [res, viewedRes] = await Promise.all([
    curlRun(lib.buildTorrentsListArgs(url)),
    curlRun(lib.buildViewedListArgs(url)),
  ]);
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
  let viewedMap = {};
  if (viewedRes && viewedRes.status === 0) {
    try {
      viewedMap = lib.parseViewedResponse(viewedRes.stdout);
    } catch (error) {
      logError("viewed parse (" + url + "): " + getErrorMessage(error));
    }
  }
  for (let ti = 0; ti < torrents.length; ti++) {
    const th = String(torrents[ti].hash || "").toLowerCase();
    torrents[ti].viewedFiles = viewedMap[th] || {};
  }
  activeFetchResults[url] = { server: url, pending: false, ok: true, version: version, error: "", torrents: torrents };
  rebuildListStateFromResults(serversOrder);
}

function viewedMapsEqual(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return false;
    if (!!(a || {})[ka[i]] !== !!(b || {})[kb[i]]) return false;
  }
  return true;
}

/** Получить актуальные отметки просмотра /viewed со всех серверов и обновить список. */
async function refreshViewedMarks() {
  if (uiMode !== "list" || viewedRefreshInFlight) return;
  const servers = getServers();
  if (!servers.length) return;
  const gen = listGeneration;
  viewedRefreshInFlight = true;
  try {
    const contents = await Promise.all(servers.map(async function (url) {
      const entry = activeFetchResults[url];
      if (!entry || entry.pending || !entry.ok) return null;
      const res = await curlRun(lib.buildViewedListArgs(url));
      if (!res || res.status !== 0) return null;
      return { url: url, map: lib.parseViewedResponse(res.stdout) };
    }));
    if (gen !== listGeneration || uiMode !== "list") return;
    let changed = false;
    for (let i = 0; i < contents.length; i++) {
      const c = contents[i];
      if (!c) continue;
      const entry = activeFetchResults[c.url];
      if (!entry || entry.pending || !entry.ok || !Array.isArray(entry.torrents)) continue;
      for (let j = 0; j < entry.torrents.length; j++) {
        const t = entry.torrents[j];
        if (!t || !t.hash) continue;
        const nv = c.map[String(t.hash).toLowerCase()] || {};
        if (!viewedMapsEqual(t.viewedFiles, nv)) {
          t.viewedFiles = nv;
          changed = true;
        }
      }
    }
    const pbRaw = getPlaybackStateRaw();
    if (pbRaw !== lastPlaybackStateRaw) {
      lastPlaybackStateRaw = pbRaw;
      changed = true;
    }
    const lvRaw = getLocalStatusRaw();
    if (lvRaw !== lastLocalStatusRaw) {
      lastLocalStatusRaw = lvRaw;
      changed = true;
    }
    if (changed) {
      log("viewed marks / playback state updated");
      rebuildListStateFromResults(getServers());
    }
  } catch (error) {
    logError("viewed refresh: " + getErrorMessage(error));
  } finally {
    viewedRefreshInFlight = false;
  }
}

function startViewedRefresh() {
  if (viewedRefreshTimer) return;
  try {
    viewedRefreshTimer = setInterval(function () {
      if (uiMode === "list") void refreshViewedMarks();
    }, VIEWED_REFRESH_MS);
    if (viewedRefreshTimer && typeof viewedRefreshTimer.unref === "function") viewedRefreshTimer.unref();
  } catch (error) {
    logError("viewed refresh timer: " + getErrorMessage(error));
  }
}

async function fetchTorrentsList() {
  void refreshLocalTorrServerStatus(false, false);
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
    if (sub.streamHandle) {
      sub.streamHandle.stop();
      sub.streamHandle = null;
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
    void safeExec("/bin/sh", [
      "-c",
      'p="$(cat "$1" 2>/dev/null)"; case "$p" in ""|*[!0-9]*) ;; *) kill "$p" 2>/dev/null || true ;; esac; rm -f "$1"',
      "sh",
      sub.pidFile,
    ]);
  } catch (error) {
    logError("kill subscription: " + getErrorMessage(error));
  }
}

function runEventStream(sub) {
  if (sub.stopped) return;
  const sseArgs = lib.buildSseArgs(sub.url + sub.endpoint);
  let receivedBytes = 0;
  sub.streamHandle = safeExec.stream(
    "/usr/bin/curl",
    sseArgs,
    { pidFile: sub.pidFile },
    function (chunk) {
      if (sub.stopped) return;
      if (!chunk || !/\S/.test(chunk)) return;
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_EVENT_STREAM_BYTES) {
        logError("event stream limit exceeded (" + lib.redactUrl(sub.url) + "), stop subscription");
        sub.stopped = true;
        if (sub.streamHandle) {
          sub.streamHandle.stop();
          sub.streamHandle = null;
        }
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
    function (res) {
      sub.streamHandle = null;
      if (sub.stopped) return;
      log("event stream closed (" + lib.redactUrl(sub.url) + "), status=" + (res && res.status));
      sub.reconnectTimer = setTimeout(function () {
        sub.reconnectTimer = null;
        if (sub.stopped) return;
        runEventStream(sub);
      }, 3000);
    },
  );
}

async function ensureEventSubscription(url) {
  const key = lib.normalizeServerUrl(url);
  const gen = listGeneration;
  if (eventSubs[key]) return;
  const endpoint = await detectEventEndpoint(key);
  if (gen !== listGeneration || !endpoint || eventSubs[key]) return;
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
    await safeExec("/bin/sh", [
      "-c",
      'if [ -f "$1" ]; then p="$(cat "$1" 2>/dev/null)"; case "$p" in ""|*[!0-9]*) ;; *) kill "$p" 2>/dev/null || true ;; esac; rm -f "$1"; fi',
      "sh",
      pidFile,
    ]);
  } catch (_) {
    // ignore
  }
  if (gen !== listGeneration || eventSubs[key]) return;
  const sub = {
    url: key,
    endpoint: endpoint,
    pidFile: pidFile,
    stopped: false,
    refreshTimer: null,
    reconnectTimer: null,
    streamHandle: null,
  };
  eventSubs[key] = sub;
  log("subscribed to events: " + lib.redactUrl(key) + endpoint);
  runEventStream(sub);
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
  startGeometryPolling();
  uiPost("show-list", listPayload());
  void fetchTorrentsList();
}

async function addSelectedFilesToPlaylist(hash, server, ids, activeKey, startFileId, startPosition) {
  if (!hash || typeof hash !== "string") return;
  if (playlistBusyKey || removingKey || listBusyKey) return;
  const servers = getServers();
  const base = server ? lib.normalizeServerUrl(server) : "";
  if (!base || servers.indexOf(base) < 0) {
    if (uiMode === "list") {
      const payload = listPayload();
      payload.error = "Сервер не найден в настройках плагина: " + lib.redactUrl(server || "");
      uiPost("show-list", payload);
    }
    return;
  }
  const idSet = {};
  const idList = Array.isArray(ids) ? ids : [];
  for (let i = 0; i < idList.length; i++) {
    const n = Number(idList[i]);
    if (isFinite(n) && n > 0) idSet[String(Math.trunc(n))] = true;
  }
  const hasSelection = Object.keys(idSet).length > 0;
  if (typeof activeKey === "string" && activeKey) {
    const st = getUiState();
    st.activeKey = activeKey.slice(0, 300);
  }
  playlistBusyKey = base + "|" + hash;
  if (uiMode === "list") uiPost("show-list", listPayload());
  try {
    const status = await getTorrentStatus(base, hash);
    if (!status.hash) throw userError("Торрент не найден в TorrServer.");
    const allFiles = (status.fileStats || []).slice().sort(function (a, b) {
      return Number(a.id) - Number(b.id);
    });
    // Без выбранных файлов — все медиафайлы торрента; с выбранными — только отмеченные.
    // Порядок всегда как в торренте (по id файла).
    const selected = allFiles.filter(function (f) {
      const media = lib.isVideoFile(f.path) || lib.isAudioFile(f.path);
      if (!media) return false;
      return hasSelection ? !!idSet[String(f.id)] : true;
    });
    if (!selected.length) {
      throw userError(hasSelection ? "Не выбрано ни одного медиафайла." : "В торренте нет медиафайлов.");
    }
    let chosen = selected[0];
    let startPos = 0;
    if (!hasSelection && startFileId !== undefined && startFileId !== null) {
      const sid = Number(startFileId);
      if (isFinite(sid)) {
        for (let i = 0; i < selected.length; i++) {
          if (Number(selected[i].id) === Math.trunc(sid)) {
            chosen = selected[i];
            const sp = Number(startPosition);
            if (isFinite(sp) && sp > 0) startPos = sp;
            break;
          }
        }
      }
    }
    const plan = lib.buildPlaylistEntries(base, status.hash, selected, chosen.id);
    const playUrl = lib.buildPlayUrl(base, status.hash, chosen.id);
    playlistBusyKey = "";
    flushUiState();
    if (uiMode === "list") {
      uiMode = null;
      stopGeometryPolling();
      stopEventSubscriptions();
      try {
        standaloneWindow.close();
      } catch (_) {
        // ignore
      }
    }
    await createPlayerForUrl(playUrl, plan, startPos);
    log("playlist from selection: " + selected.length + " file(s)");
  } catch (error) {
    playlistBusyKey = "";
    if (uiMode === "list") {
      const payload = listPayload();
      payload.error = getErrorMessage(error);
      uiPost("show-list", payload);
    } else {
      await showErrorDialog(getErrorMessage(error));
    }
  }
}

function setLocalStatus(hash, server, fileId, status) {
  if (!hash || typeof hash !== "string") return;
  const fid = Number(fileId);
  if (!isFinite(fid) || fid <= 0) return;
  const stRaw = String(status || "").toLowerCase();
  if (stRaw !== "viewed" && stRaw !== "unviewed" && stRaw !== "current") return;
  const idx = Math.trunc(fid);
  const servers = getServers();
  const base = server ? lib.normalizeServerUrl(server) : "";
  if (!base || servers.indexOf(base) < 0) {
    if (uiMode === "list") {
      const payload = listPayload();
      payload.error = "Сервер не найден в настройках плагина: " + lib.redactUrl(server || "");
      uiPost("show-list", payload);
    }
    return;
  }
  try {
    const map = getLocalStatuses();
    lib.setLocalStatusEntry(map, base + "|" + hash, idx, stRaw);
    const keys = Object.keys(map);
    if (keys.length > 300) {
      for (let i = 0; i < keys.length - 300; i++) delete map[keys[i]];
    }
    preferences.set("local_view_status", JSON.stringify(map));
    if (typeof preferences.sync === "function") preferences.sync();
    lastLocalStatusRaw = getLocalStatusRaw();
    log("local status set: " + hash + "/" + idx + " = " + stRaw);
    if (uiMode === "list") rebuildListStateFromResults(getServers());
  } catch (error) {
    if (uiMode === "list") {
      const payload = listPayload();
      payload.error = getErrorMessage(error);
      uiPost("show-list", payload);
    } else {
      void showErrorDialog(getErrorMessage(error));
    }
  }
}

async function removeTorrentFromList(hash, server) {
  if (!hash || typeof hash !== "string") return;
  if (removingKey || playlistBusyKey) return;
  const servers = getServers();
  const base = server ? lib.normalizeServerUrl(server) : "";
  if (!base || servers.indexOf(base) < 0) {
    if (uiMode === "list") {
      const payload = listPayload();
      payload.error = "Сервер не найден в настройках плагина: " + lib.redactUrl(server || "");
      uiPost("show-list", payload);
    }
    return;
  }
  removingKey = base + "|" + hash;
  if (uiMode === "list") uiPost("show-list", listPayload());
  try {
    const res = await curlRun(lib.buildTorrentsArgs(base, { action: "rem", hash: hash }));
    if (!res || res.status !== 0) throw userError(describeCurlError(base, res));
    log("torrent removed from " + lib.redactUrl(base) + ": " + hash);
    removingKey = "";
    await fetchTorrentsList();
  } catch (error) {
    removingKey = "";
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
    await createPlayerForUrl(target.playUrl, target.playlistPlan, target.startPosition);
  } catch (error) {
    showMainWithError(getErrorMessage(error));
  } finally {
    inFlight = false;
  }
}

function setupMenu() {
  try {
    menu.removeAllItems();
    menu.addItem(menu.item("Открыть IINA to TorrServer Plugin by AiCoding…", function () {
      openMainWindow();
    }));
    log("global menu initialized");
  } catch (error) {
    logError("menu setup: " + getErrorMessage(error));
  }
}

function lifecyclePlayerRegistered(playerID) {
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
      stopGeometryPolling();
      stopEventSubscriptions();
      try {
        standaloneWindow.close();
      } catch (_) {
        // ignore
      }
    }
  }
}

function lifecyclePlayerWindowClosed(playerID) {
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
}

function lifecycleAppTerminating() {
  appTerminating = true;
  if (reopenTimer) {
    clearTimeout(reopenTimer);
    reopenTimer = null;
  }
}

function handleLifecycleEvent(evt) {
  if (!evt || typeof evt !== "object") return;
  const type = String(evt.type || "");
  const id = String(evt.id || "player");
  if (type === "player-registered") lifecyclePlayerRegistered(id);
  else if (type === "player-window-closed") lifecyclePlayerWindowClosed(id);
  else if (type === "app-terminating") lifecycleAppTerminating();
}

function pollLifecycleEvents() {
  checkTorrentHandlerRequest();
  if (typeof file === "undefined" || !file || typeof file.list !== "function") return;
  let items = [];
  try {
    items = file.list("@data/") || [];
  } catch (_) {
    return;
  }
  for (let i = 0; i < items.length; i++) {
    const name = String((items[i] && items[i].filename) || "");
    if (name.indexOf("torr-evt-") !== 0 || !/\.json$/.test(name)) continue;
    const rel = "@data/" + name;
    let content = null;
    try {
      content = file.read(rel);
    } catch (_) {
      content = null;
    }
    try {
      if (typeof file.delete === "function") file.delete(rel);
    } catch (_) {
      // ignore
    }
    if (!content) continue;
    let evt = null;
    try {
      evt = JSON.parse(String(content));
    } catch (_) {
      continue;
    }
    const at = Number(evt && evt.at);
    if (isFinite(at) && at > 0 && Date.now() - at > 15000) continue;
    handleLifecycleEvent(evt);
  }
}

function startLifecyclePolling() {
  if (lifecyclePollTimer) return;
  try {
    setTimeout(pollLifecycleEvents, 0);
    lifecyclePollTimer = setInterval(pollLifecycleEvents, LIFECYCLE_POLL_MS);
    // В Node (интеграционные тесты) таймер не должен удерживать процесс; в IINA это число.
    if (lifecyclePollTimer && typeof lifecyclePollTimer.unref === "function") lifecyclePollTimer.unref();
  } catch (error) {
    logError("lifecycle polling: " + getErrorMessage(error));
  }
}

let torrentHandlerCheckStarted = false;
const TORRENT_TYPE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleIdentifier</key><string>com.belkunt.iina-torrserver.torrenttype</string>
  <key>CFBundleName</key><string>TorrServer Torrent Type</string>
  <key>CFBundleDisplayName</key><string>TorrServer Torrent Type</string>
  <key>CFBundleExecutable</key><string>TorrentType</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
  <key>UTExportedTypeDeclarations</key>
  <array>
    <dict>
      <key>UTTypeIdentifier</key><string>org.bittorrent.torrent</string>
      <key>UTTypeDescription</key><string>BitTorrent metainfo file</string>
      <key>UTTypeConformsTo</key><array><string>public.data</string></array>
      <key>UTTypeTagSpecification</key>
      <dict>
        <key>public.filename-extension</key><array><string>torrent</string></array>
        <key>public.mime-type</key><string>application/x-bittorrent</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;

/** Регистрация IINA обработчиком .torrent (UTI org.bittorrent.torrent).
 * Создаёт в @data минимальный bundle только с объявлением UTI (не обработчик и не отдельное
 * приложение), регистрирует его в LaunchServices и назначает IINA обработчиком .torrent.
 * Возвращает { status: "set"|"already"|"failed"|"timeout", app, error }.
 */
let torrentHandlerRegistrationPromise = null;
async function registerTorrentFileHandler() {
  if (torrentHandlerRegistrationPromise) return torrentHandlerRegistrationPromise;
  torrentHandlerRegistrationPromise = (async function () {
    if (typeof file === "undefined" || !file || typeof file.write !== "function" ||
        typeof utils === "undefined" || !utils || typeof utils.exec !== "function" ||
        typeof utils.resolvePath !== "function") {
      return { status: "failed", app: "", error: "API плагина недоступны" };
    }
    try {
      const bundleAbs = utils.resolvePath("@data/TorrentType.app");
      if (!bundleAbs) return { status: "failed", app: "", error: "не удалось определить путь @data" };
      const macosAbs = bundleAbs + "/Contents/MacOS";
      await safeExec("/bin/mkdir", ["-p", macosAbs]);
      file.write("@data/TorrentType.app/Contents/Info.plist", TORRENT_TYPE_PLIST);
      file.write("@data/TorrentType.app/Contents/MacOS/TorrentType", "#!/bin/sh\nexit 0\n");
      await safeExec("/bin/chmod", ["755", macosAbs + "/TorrentType"]);
      await safeExec(
        "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
        ["-f", bundleAbs]
      );
      file.write("@tmp/torrserver-handler-probe.torrent", "");
      const probeAbs = utils.resolvePath("@tmp/torrserver-handler-probe.torrent");
      if (!probeAbs) return { status: "failed", app: "", error: "не удалось создать файл-пробу" };
      const script = "/*torrentHandler*/ObjC.import(\"AppKit\");" +
        "var ws=$.NSWorkspace.sharedWorkspace;" +
        "var appURL=ws.URLForApplicationWithBundleIdentifier(\"com.colliderli.iina\");" +
        "if(!appURL||appURL.isNil()){appURL=$.NSURL.fileURLWithPath(\"/Applications/IINA.app\");}" +
        "var fileURL=$.NSURL.fileURLWithPath(" + JSON.stringify(probeAbs) + ");" +
        "var appPath=ObjC.unwrap(appURL.path);" +
        "function curPath(){var c=ws.URLForApplicationToOpenURL(fileURL);if(!c||c.isNil())return \"\";try{return ObjC.unwrap(c.path);}catch(e){return \"\";}}" +
        "if(curPath()===appPath){JSON.stringify({status:\"already\",app:appPath});}" +
        "else{var done=false;var errStr=\"\";" +
        "ws.setDefaultApplicationAtURLToOpenContentTypeOfFileAtURLCompletionHandler(appURL,fileURL,function(err){done=true;if(err){try{errStr=String(err.localizedDescription);}catch(e){}}});" +
        "var deadline=Date.now()+60000;" +
        "while(!done&&Date.now()<deadline){if(curPath()===appPath){done=true;break;}$.NSRunLoop.currentRunLoop.runModeBeforeDate($.NSDefaultRunLoopMode,$.NSDate.dateWithTimeIntervalSinceNow(0.1));}" +
        "JSON.stringify({status:curPath()===appPath?\"set\":(done?\"failed\":\"timeout\"),app:appPath,error:errStr});}";
      let res = null;
      try {
        res = await safeExec("/usr/bin/osascript", ["-l", "JavaScript", "-e", script]);
      } finally {
        try { if (typeof file.delete === "function") file.delete("@tmp/torrserver-handler-probe.torrent"); } catch (_) { /* ignore */ }
      }
      if (!res || res.status !== 0) {
        const msg = String((res && res.stderr) || "osascript error").slice(0, 200);
        logError("torrent handler: " + msg);
        return { status: "failed", app: "", error: msg };
      }
      let data = null;
      try { data = JSON.parse(String(res.stdout || "").trim()); } catch (_) { data = null; }
      if (!data) {
        logError("torrent handler: неожиданный ответ");
        return { status: "failed", app: "", error: "неожиданный ответ osascript" };
      }
      log("torrent handler: " + data.status + " (" + (data.app || "") + ")");
      return data;
    } catch (error) {
      const msg = getErrorMessage(error);
      logError("torrent handler: " + msg);
      return { status: "failed", app: "", error: msg };
    }
  })();
  try {
    return await torrentHandlerRegistrationPromise;
  } finally {
    torrentHandlerRegistrationPromise = null;
  }
}

async function ensureTorrentFileHandler() {
  if (torrentHandlerCheckStarted) return;
  torrentHandlerCheckStarted = true;
  try {
    if (preferences.get(TORRENT_HANDLER_PREF)) return;
  } catch (_) { /* ignore */ }
  const data = await registerTorrentFileHandler();
  if (data && data.status) {
    try {
      // Запоминаем и неуспешную попытку (failed/timeout), чтобы не показывать системный
      // запрос при каждом запуске; ручная кнопка «Назначить для .torrent» работает всегда.
      preferences.set(TORRENT_HANDLER_PREF, String(data.status));
      if (typeof preferences.sync === "function") preferences.sync();
    } catch (error) {
      logError("torrent handler prefs: " + getErrorMessage(error));
    }
  }
}

let torrentHandlerRequestSeen = "";
try {
  const existingReq = preferences.get(TORRENT_HANDLER_REQUEST_PREF);
  torrentHandlerRequestSeen = existingReq == null ? "" : String(existingReq);
} catch (_) { /* ignore */ }

async function handleManualTorrentHandlerRequest(requestId) {
  const id = String(requestId || "").trim();
  if (!id) return { status: "failed", app: "", error: "пустой идентификатор запроса" };
  let data;
  try {
    data = await registerTorrentFileHandler();
  } catch (error) {
    data = { status: "failed", app: "", error: getErrorMessage(error) };
  }
  const status = (data && data.status) || "failed";
  const app = String((data && data.app) || "");
  const errorText = String((data && data.error) || "").replace(/\|/g, " ").slice(0, 300);
  if (status === "already" || status === "set") {
    try { preferences.set(TORRENT_HANDLER_PREF, status); } catch (_) { /* ignore */ }
  }
  try {
    preferences.set(TORRENT_HANDLER_RESULT_PREF, id + "|" + status + "|" + app + "|" + errorText);
    if (typeof preferences.sync === "function") preferences.sync();
  } catch (error) {
    logError("torrent handler result prefs: " + getErrorMessage(error));
  }
  return { requestId: id, status: status, app: app, error: errorText };
}

function checkTorrentHandlerRequest() {
  let requestId = "";
  try {
    const value = preferences.get(TORRENT_HANDLER_REQUEST_PREF);
    requestId = value == null ? "" : String(value).trim();
  } catch (_) {
    return;
  }
  if (!requestId || requestId === torrentHandlerRequestSeen) return;
  torrentHandlerRequestSeen = requestId;
  log("torrent handler: manual request " + requestId);
  void handleManualTorrentHandlerRequest(requestId);
}


let cleanupSetupStarted = false;

function shellQuote(text) {
  return "'" + String(text).replace(/'/g, "'\\''") + "'";
}

function getUninstallPaths() {
  try {
    if (typeof file === "undefined" || !file || typeof utils === "undefined" || !utils ||
        typeof utils.resolvePath !== "function") return null;
    const dataAbsRaw = utils.resolvePath("@data/");
    if (!dataAbsRaw) return null;
    const dataDir = String(dataAbsRaw).replace(/\/+$/, "");
    const marker = "/.data/com.belkunt.iina-torrserver";
    if (!dataDir.endsWith(marker)) return null;
    const pluginsDir = dataDir.slice(0, -marker.length);
    return {
      dataDir: dataDir,
      pluginsDir: pluginsDir,
      pluginDir: pluginsDir + "/com.belkunt.iina-torrserver.iinaplugin",
      prefsFile: pluginsDir + "/.preferences/com.belkunt.iina-torrserver.plist",
      cleanupScript: dataDir + "/cleanup_after_uninstall.sh",
      helperBin: dataDir + "/clear_torrent_handler",
    };
  } catch (_) {
    return null;
  }
}

function buildCleanupScript(paths) {
  return "#!/bin/sh\n" +
    "# Удаляет системные настройки .torrent после удаления плагина из IINA.\n" +
    "PLUGIN_DIR=" + shellQuote(paths.pluginDir) + "\n" +
    "DATA_DIR=" + shellQuote(paths.dataDir) + "\n" +
    "PREFS_FILE=" + shellQuote(paths.prefsFile) + "\n" +
    "LSREG=\"/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister\"\n" +
    "if [ -d \"$PLUGIN_DIR\" ]; then exit 0; fi\n" +
    "if [ -x \"$DATA_DIR/clear_torrent_handler\" ]; then\n" +
    "  \"$DATA_DIR/clear_torrent_handler\" >/dev/null 2>&1 || true\n" +
    "fi\n" +
    "if [ -d \"$DATA_DIR/TorrentType.app\" ]; then\n" +
    "  \"$LSREG\" -u \"$DATA_DIR/TorrentType.app\" >/dev/null 2>&1 || true\n" +
    "fi\n" +
    "rm -rf \"$DATA_DIR\"\n" +
    "rm -f \"$PREFS_FILE\"\n" +
    "/usr/bin/defaults delete com.colliderli.iina \"PluginEnabled.com.belkunt.iina-torrserver\" >/dev/null 2>&1 || true\n" +
    "exit 0\n";
}

function buildWatcherScript(paths) {
  return "#!/bin/sh\n" +
    "# Транзиентный наблюдатель на время работы IINA: при удалении плагина из интерфейса IINA\n" +
    "# (каталог плагина удаляется без вызова JS) очищает настройки .torrent и завершается.\n" +
    "# Один watcher на PID IINA (lock-каталог), пауза 8 с защищает от ложного срабатывания при обновлении.\n" +
    "IINA_PID=\"$1\"\n" +
    "PLUGIN_DIR=" + shellQuote(paths.pluginDir) + "\n" +
    "DATA_DIR=" + shellQuote(paths.dataDir) + "\n" +
    "CLEANUP=" + shellQuote(paths.cleanupScript) + "\n" +
    "LOCK=\"$DATA_DIR/cleanup-watcher-$IINA_PID.lock\"\n" +
    "if ! /bin/mkdir \"$LOCK\" 2>/dev/null; then\n" +
    "  old=$(/bin/cat \"$LOCK/pid\" 2>/dev/null || true)\n" +
    "  if [ -n \"$old\" ] && /bin/kill -0 \"$old\" 2>/dev/null; then exit 0; fi\n" +
    "  /bin/rm -rf \"$LOCK\"\n" +
    "  /bin/mkdir \"$LOCK\" 2>/dev/null || exit 0\n" +
    "fi\n" +
    "echo $$ > \"$LOCK/pid\"\n" +
    "trap '/bin/rm -rf \"$LOCK\"' EXIT\n" +
    "while /bin/kill -0 \"$IINA_PID\" 2>/dev/null; do\n" +
    "  if [ ! -d \"$PLUGIN_DIR\" ]; then\n" +
    "    /bin/sleep 8\n" +
    "    if [ ! -d \"$PLUGIN_DIR\" ]; then\n" +
    "      /bin/sh \"$CLEANUP\" >/dev/null 2>&1\n" +
    "      exit 0\n" +
    "    fi\n" +
    "  fi\n" +
    "  /bin/sleep 2\n" +
    "done\n" +
    "exit 0\n";
}

/**
 * Подготовка очистки при удалении плагина штатными средствами IINA.
 * IINA удаляет только каталог плагина и не вызывает JS-код, поэтому на время работы IINA
 * запускается транзиентный наблюдатель (завершается вместе с IINA): если каталог плагина
 * исчез — очищает настройки .torrent (обработчик по умолчанию, helper UTI, prefs/data плагина).
 * При обычном запуске/обновлении плагина наблюдатель ничего не меняет.
 */
async function ensureUninstallCleanup() {
  if (cleanupSetupStarted) return;
  cleanupSetupStarted = true;
  if (typeof file === "undefined" || !file || typeof file.write !== "function" ||
      typeof utils === "undefined" || !utils || typeof utils.exec !== "function" ||
      typeof utils.resolvePath !== "function") return;
  const paths = getUninstallPaths();
  if (!paths) return;
  try {
    try {
      if (file.exists(paths.pluginDir + "/src/bin/clear_torrent_handler")) {
        await safeExec("/bin/cp", [paths.pluginDir + "/src/bin/clear_torrent_handler", paths.helperBin]);
        await safeExec("/bin/chmod", ["755", paths.helperBin]);
      }
    } catch (error) {
      logError("cleanup helper copy: " + getErrorMessage(error));
    }
    file.write("@data/cleanup_after_uninstall.sh", buildCleanupScript(paths));
    file.write("@data/cleanup_watcher.sh", buildWatcherScript(paths));
    const launch = "IINA_PID=$PPID; /usr/bin/nohup /bin/sh \"$1\" \"$IINA_PID\" </dev/null >/dev/null 2>&1 &";
    await safeExec("/bin/sh", ["-c", launch, "sh", paths.dataDir + "/cleanup_watcher.sh"]);
    log("uninstall cleanup watcher started");
  } catch (error) {
    logError("cleanup watcher: " + getErrorMessage(error));
  }
}


function setupLifecycle() {
  try {
    globalAPI.onMessage("torrserver:player-registered", function (data, playerID) {
      lifecyclePlayerRegistered(playerID);
    });
    globalAPI.onMessage("torrserver:player-window-closed", function (data, playerID) {
      lifecyclePlayerWindowClosed(playerID);
    });
    globalAPI.onMessage("torrserver:app-terminating", function () {
      lifecycleAppTerminating();
    });
  } catch (error) {
    logError("lifecycle setup: " + getErrorMessage(error));
  }
  startLifecyclePolling();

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
startViewedRefresh();
ensureTorrentFileHandler();
ensureUninstallCleanup();
log("global entry loaded");
