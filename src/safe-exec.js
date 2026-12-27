"use strict";

/**
 * Безопасный запуск внешних команд через iina.utils.exec.
 *
 * Зачем это нужно
 * ---------------
 * В IINA 1.5.x при «Plugins → Reload All Plugins» старый экземпляр плагина может
 * быть освобождён (deinit) или остаться живым с уже освобождённым JavascriptPlugin,
 * пока Promise от utils.exec ещё не завершён (см. IINA issues #6514, #6647).
 * Продолжение await в старом JS-контексте затем вызывает API IINA
 * (file.exists / preferences.get и т.п.) с недействительным pluginInstance/plugin —
 * это EXC_BREAKPOINT (SIGTRAP) и падение IINA.
 *
 * Схема
 * -----
 * 1. Команда запускается через /bin/sh-обёртку, которая пишет stdout, stderr и код
 *    возврата в отдельные файлы @tmp и атомарно создаёт файл-признак завершения.
 * 2. Promise, которую возвращает utils.exec, НЕ ожидается и к ней не подключаются
 *    обработчики: её resolve не выполнит наш JS-код.
 * 3. Результат доставляется собственным Promise по опросу файла-признака из
 *    main-потока (setTimeout). При выгрузке экземпляра IINA инвалидирует таймеры
 *    (JavascriptPolyfill.removeAllTimers) — опрос прекращается, продолжение не
 *    выполняется.
 * 4. Если экземпляр помечен устаревшим (isStale), опрос сразу завершает Promise
 *    результатом со status = STALE_STATUS (stale: true); вызывающий код обязан
 *    проверить isStale() и не вызывать API IINA. Устаревший экземпляр к этому
 *    моменту уже может иметь plugin = nil.
 */

const WRAPPER_MARK = "TS_SAFE_EXEC_V1";
const WRAPPER_SCRIPT = [
  "# " + WRAPPER_MARK,
  "umask 077",
  'out="$1"; err="$2"; done="$3"; shift 3',
  '"$@" >"$out" 2>"$err"',
  "s=$?",
  'printf "%s" "$s" > "$done.tmp" 2>/dev/null && /bin/mv -f "$done.tmp" "$done" 2>/dev/null',
  'exit "$s"',
].join("\n");

const STREAM_WRAPPER_SCRIPT = [
  "# " + WRAPPER_MARK + "_STREAM",
  "umask 077",
  'pid="$1"; out="$2"; err="$3"; done="$4"; shift 4',
  'echo $$ > "$pid"',
  '"$@" >"$out" 2>"$err" &',
  'child=$!',
  "trap 'kill \"$child\" 2>/dev/null' TERM INT",
  'wait "$child"',
  "s=$?",
  'printf "%s" "$s" > "$done.tmp" 2>/dev/null && /bin/mv -f "$done.tmp" "$done" 2>/dev/null',
  'exit "$s"',
].join("\n");

const STALE_STATUS = -3;
const DEFAULT_TIMEOUT_MS = 190000; // JXA setDefaultApplication ждёт подтверждения до 180 с
const FAST_POLL_MS = 15;
const MEDIUM_POLL_MS = 100;
const SLOW_POLL_MS = 300;
const STREAM_POLL_MS = 150;
const STALE_FILE_AGE_MS = 60 * 60 * 1000;

function createExec(options) {
  const opts = options || {};
  const utils = opts.utils;
  const file = opts.file;
  const setT = opts.setTimeout || setTimeout;
  const clearT = opts.clearTimeout || clearTimeout;
  const isStale = typeof opts.isStale === "function" ? opts.isStale : function () { return false; };
  const kind = String(opts.kind || "x");
  let seq = 0;

  function runtimeError(message) {
    return {
      status: (utils && utils.ERROR_RUNTIME) || -2,
      stdout: "",
      stderr: String(message || ""),
    };
  }

  function errorMessage(error) {
    if (error && error.message) return error.message;
    return String(error);
  }

  function canUseTempFiles() {
    return !!(file &&
      typeof file.exists === "function" &&
      typeof file.read === "function" &&
      typeof file.delete === "function" &&
      utils &&
      typeof utils.exec === "function" &&
      typeof utils.resolvePath === "function");
  }

  // Убираем давние временные файлы своего вида (остаются, если IINA перезагрузил
  // плагины посреди выполнения команды). Свежие файлы других окон/экземпляров не трогаем.
  function sweepStaleFiles() {
    if (!file || typeof file.list !== "function" || typeof file.delete !== "function") return;
    try {
      const items = file.list("@tmp/") || [];
      const prefix = "ts-exec-" + kind + "-";
      const limit = Date.now() - STALE_FILE_AGE_MS;
      for (let i = 0; i < items.length; i++) {
        const name = String((items[i] && items[i].filename) || "");
        if (name.indexOf(prefix) !== 0) continue;
        const parts = name.split("-");
        const at = Number(parts[3]);
        if (isFinite(at) && at > 0 && at < limit) {
          try { file.delete("@tmp/" + name); } catch (_) { /* ignore */ }
        }
      }
    } catch (_) {
      // уборка не критична
    }
  }
  sweepStaleFiles();

  function deleteTemp(rel) {
    try {
      if (file && typeof file.delete === "function") file.delete(rel);
    } catch (_) {
      // ignore
    }
  }

  function readTemp(rel) {
    try {
      const value = file.read(rel);
      return value === undefined || value === null ? "" : String(value);
    } catch (_) {
      return "";
    }
  }

  function fallbackExec(filePath, argv) {
    try {
      return Promise.resolve(utils.exec(filePath, argv)).catch(function (error) {
        return runtimeError(errorMessage(error));
      });
    } catch (error) {
      return Promise.resolve(runtimeError(errorMessage(error)));
    }
  }

  function execAsync(filePath, args, callOptions) {
    const argv = Array.isArray(args) ? args.map(String) : [];
    if (isStale()) {
      return Promise.resolve({ status: STALE_STATUS, stdout: "", stderr: "plugin reloaded", stale: true });
    }
    if (!canUseTempFiles()) {
      return fallbackExec(filePath, argv);
    }
    const timeoutMs = (callOptions && callOptions.timeoutMs) || DEFAULT_TIMEOUT_MS;
    seq += 1;
    const base = "ts-exec-" + kind + "-" + Date.now() + "-" +
      Math.floor(Math.random() * 1e9).toString(36) + "-" + seq;
    const outRel = "@tmp/" + base + "-out.txt";
    const errRel = "@tmp/" + base + "-err.txt";
    const doneRel = "@tmp/" + base + "-done.txt";
    let outAbs = "";
    let errAbs = "";
    let doneAbs = "";
    try {
      outAbs = utils.resolvePath(outRel) || "";
      errAbs = utils.resolvePath(errRel) || "";
      doneAbs = utils.resolvePath(doneRel) || "";
    } catch (_) {
      outAbs = "";
      errAbs = "";
      doneAbs = "";
    }
    if (!outAbs || !errAbs || !doneAbs) {
      return fallbackExec(filePath, argv);
    }
    try {
      // Promise от utils.exec намеренно не ожидается: её resolve не должен выполнять
      // JS-код после выгрузки экземпляра плагина.
      utils.exec("/bin/sh", ["-c", WRAPPER_SCRIPT, "sh", outAbs, errAbs, doneAbs, String(filePath)].concat(argv));
    } catch (error) {
      return Promise.resolve(runtimeError(errorMessage(error)));
    }

    return new Promise(function (resolve) {
      let settled = false;
      let timer = null;
      let immediateRetry = true;
      const startedAt = Date.now();

      function cleanupTimer() {
        if (timer !== null) {
          try { clearT(timer); } catch (_) { /* ignore */ }
          timer = null;
        }
      }

      function finish(result) {
        if (settled) return;
        settled = true;
        cleanupTimer();
        resolve(result);
      }

      function poll() {
        timer = null;
        if (settled) return;
        if (isStale()) {
          // Файловый API устаревшего экземпляра не трогаем: только чистый JS.
          finish({ status: STALE_STATUS, stdout: "", stderr: "plugin reloaded", stale: true });
          return;
        }
        let done = false;
        try { done = !!file.exists(doneRel); } catch (_) { done = false; }
        if (done) {
          const statusText = readTemp(doneRel).trim();
          const status = statusText !== "" && isFinite(Number(statusText)) ? parseInt(statusText, 10) : -1;
          const stdout = readTemp(outRel);
          const stderr = readTemp(errRel);
          deleteTemp(doneRel);
          deleteTemp(outRel);
          deleteTemp(errRel);
          deleteTemp(doneRel + ".tmp");
          finish({ status: status, stdout: stdout, stderr: stderr });
          return;
        }
        const elapsed = Date.now() - startedAt;
        if (elapsed >= timeoutMs) {
          deleteTemp(doneRel);
          deleteTemp(outRel);
          deleteTemp(errRel);
          deleteTemp(doneRel + ".tmp");
          finish(runtimeError("Таймаут выполнения команды"));
          return;
        }
        let interval;
        if (immediateRetry) {
          // Вторая проверка — на ближайшем тике (0 мс), затем обычный интервал опроса.
          immediateRetry = false;
          interval = 0;
        } else {
          interval = elapsed < 2000 ? FAST_POLL_MS : (elapsed < 15000 ? MEDIUM_POLL_MS : SLOW_POLL_MS);
        }
        try {
          timer = setT(poll, interval);
        } catch (_) {
          finish(runtimeError("Таймер недоступен"));
        }
      }

      // Первая проверка сразу: в тестах (mock) и для очень быстрых команд результат уже готов.
      poll();
    });
  }

  /**
   * Потоковый запуск (длинная команда с выводом порциями, например SSE-поток curl).
   * Вывод читается из файла в @tmp опросом из main-потока; onData/onExit вызываются
   * только пока экземпляр жив и не помечен устаревшим. Возвращает { stop() }.
   */
  function streamAsync(filePath, args, callOptions, onData, onExit) {
    let timer = null;
    let stopped = false;
    const handle = {
      stop: function () {
        if (timer !== null) {
          try { clearT(timer); } catch (_) { /* ignore */ }
          timer = null;
        }
        stopped = true;
      },
    };
    const argv = Array.isArray(args) ? args.map(String) : [];
    if (isStale() || !canUseTempFiles() || !callOptions || !callOptions.pidFile) {
      return handle;
    }
    seq += 1;
    const base = "ts-exec-" + kind + "-" + Date.now() + "-" +
      Math.floor(Math.random() * 1e9).toString(36) + "-s" + seq;
    const outRel = "@tmp/" + base + "-out.txt";
    const errRel = "@tmp/" + base + "-err.txt";
    const doneRel = "@tmp/" + base + "-done.txt";
    let outAbs = "";
    let errAbs = "";
    let doneAbs = "";
    try {
      outAbs = utils.resolvePath(outRel) || "";
      errAbs = utils.resolvePath(errRel) || "";
      doneAbs = utils.resolvePath(doneRel) || "";
    } catch (_) {
      outAbs = "";
      errAbs = "";
      doneAbs = "";
    }
    if (!outAbs || !errAbs || !doneAbs) {
      return handle;
    }
    try {
      utils.exec("/bin/sh",
        ["-c", STREAM_WRAPPER_SCRIPT, "sh", String(callOptions.pidFile), outAbs, errAbs, doneAbs, String(filePath)].concat(argv));
    } catch (_) {
      return handle;
    }
    let offset = 0;

    function finishStream(result) {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        try { clearT(timer); } catch (_) { /* ignore */ }
        timer = null;
      }
      deleteTemp(doneRel);
      deleteTemp(outRel);
      deleteTemp(errRel);
      deleteTemp(doneRel + ".tmp");
      if (typeof onExit === "function") onExit(result);
    }

    function pollStream() {
      timer = null;
      if (stopped) return;
      if (isStale()) {
        // Устаревший экземпляр: никаких колбэков и файловых операций.
        stopped = true;
        return;
      }
      let done = false;
      try { done = !!file.exists(doneRel); } catch (_) { done = false; }
      const content = readTemp(outRel);
      if (content.length > offset) {
        const chunk = content.slice(offset);
        offset = content.length;
        if (!done && typeof onData === "function") {
          try { onData(chunk); } catch (_) { /* ignore */ }
          if (stopped) return;
        } else if (done && typeof onData === "function" && chunk) {
          try { onData(chunk); } catch (_) { /* ignore */ }
          if (stopped) return;
        }
      }
      if (done) {
        const statusText = readTemp(doneRel).trim();
        const status = statusText !== "" && isFinite(Number(statusText)) ? parseInt(statusText, 10) : -1;
        finishStream({ status: status, stderr: readTemp(errRel) });
        return;
      }
      try {
        timer = setT(pollStream, STREAM_POLL_MS);
      } catch (_) {
        stopped = true;
      }
    }

    try {
      timer = setT(pollStream, STREAM_POLL_MS);
    } catch (_) {
      stopped = true;
    }
    return handle;
  }

  execAsync.STALE_STATUS = STALE_STATUS;
  execAsync.stream = streamAsync;
  return execAsync;
}

module.exports = { create: createExec, STALE_STATUS: STALE_STATUS, WRAPPER_MARK: WRAPPER_MARK };
