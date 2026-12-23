"use strict";

/**
 * Плагин TorrServer для IINA.
 * - Перехватывает загрузку локального .torrent в IINA через mpv on_load,
 *   загружает торрент в TorrServer и подменяет источник на <server>/play/{hash}/{id}.
 * - Показывает окно прогресса (проверка сервера, загрузка, буферизация).
 * Меню «Плагины → TorrServer» и окно списка торрентов реализованы в global-входе (global.js).
 */

const { core, event, global: iinaGlobal, mpv, preferences, standaloneWindow, utils } = iina;
const lib = require("./core.js");

const PLUGIN = "torrserver";
const ATTEMPT_WINDOW_MS = 30000;
const STREAM_LOAD_TIMEOUT_MS = 25000;

let inFlight = false;
let lastAttempt = { source: "", at: 0, ok: false };
// Ожидание фактического старта воспроизведения (событие iina.file-loaded).
let pendingPlay = null;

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
  return { playUrl: playUrl, title: title, file: chosen, status: status };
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

function finishPendingPlayback(ok) {
  const p = pendingPlay;
  if (!p) return;
  clearPendingPlayback();
  uiCloseProgress();
  if (ok) {
    osd("TorrServer: " + lib.basename(p.file.path));
    log("playback started " + p.playUrl);
  } else {
    log("playback not started / ended " + p.playUrl);
  }
}

function beginPendingPlayback(target) {
  clearPendingPlayback();
  pendingPlay = { playUrl: target.playUrl, title: target.title, file: target.file, timerId: null };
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

    try {
      if (mode === "rewrite") {
        mpv.set("stream-open-filename", target.playUrl);
        mpv.set("file-local-options/force-media-title", target.title);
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

  safeEventOn("iina.file-loaded", function () {
    if (pendingPlay) finishPendingPlayback(true);
  });
  safeEventOn("mpv.end-file", function () {
    if (pendingPlay) finishPendingPlayback(false);
  });
  safeEventOn("iina.window-will-close", function () {
    if (pendingPlay) finishPendingPlayback(false);
    // «Загружать при запуске IINA»: сообщаем global-входу о закрытии окна плеера,
    // чтобы после просмотра открыть окно TorrServer.
    if (boolPref("open_on_start", false)) {
      try {
        iinaGlobal.postMessage("torrserver:player-window-closed", {});
      } catch (error) {
        logError("player-window-closed: " + getErrorMessage(error));
      }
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

// Окно плеера открыто — сообщаем global-входу (для «Загружать при запуске IINA»:
// пока открыто окно плеера, окно TorrServer не показывается).
safeEventOn("iina.window-loaded", function () {
  try {
    iinaGlobal.postMessage("torrserver:player-registered", {});
  } catch (error) {
    logError("player-registered: " + getErrorMessage(error));
  }
});

// При завершении IINA player core останавливает mpv (mpv.shutdown) — сообщаем global-входу,
// чтобы он не открывал окно TorrServer в процессе выхода из приложения.
safeEventOn("mpv.shutdown", function () {
  try {
    iinaGlobal.postMessage("torrserver:app-terminating", {});
  } catch (error) {
    logError("app-terminating: " + getErrorMessage(error));
  }
});

log("plugin loaded");
