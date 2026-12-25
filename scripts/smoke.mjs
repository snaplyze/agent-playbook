// Smoke-тест собранной страницы в headless Chrome: страница работает так, как её видит пользователь. Без зависимостей:
// Node 22+ (WebSocket встроен) и Chrome DevTools Protocol. Запуск, как в CI (<tmp> — каталог вне репозитория):
//   python3 scripts/build.py --check --site <tmp>/site --parity-cases <tmp>/cases.json
//   node scripts/smoke.mjs <tmp>/site/index.html <tmp>/cases.json
// Аргументы: страница (файл или каталог с index.html) и случаи для сверки. Chrome: CHROME_BIN, иначе первый найденный
// из google-chrome, google-chrome-stable, chromium, chromium-browser.
//
// Пирамида проверок: parity.mjs проверяет 100% комбинаций cases.json (188/188), а smoke.mjs гоняет в реальном Chrome
// покрывающую выборку всех виджетов, вариантов, форм чипов, пробельной нормализации, пустых/пробельных вводов,
// копирования, скачивания (все сценарии по умолчанию и с изменениями + предел длины), сброса, тем, клавиатурного
// комбобокса, истории/хэшей, адаптивности (375/320/568×320), запасного пути копирования, CSP и отсутствия сети.
//
// Windows: системный буфер там хранит переводы строк как CRLF, поэтому текст из буфера приводится к LF (текст <pre> и
// скачанный файл сравниваются как есть), а дерево процессов Chrome завершается через taskkill.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { around, checkScenarioCoverage, firstDifference, loadCases, readText } from "./test-util.mjs";

const TOTAL_TIMEOUT = 120_000; // весь тест; обычно занимает несколько секунд
const CALL_TIMEOUT = 30_000; // один вызов CDP (холодный старт Chrome на нагруженном раннере может превысить 15 с)
const WAIT_TIMEOUT = 4_000; // ожидание изменения на странице
const DOWNLOAD_TIMEOUT = 15_000; // завершение записи файла менеджером загрузок Chrome
const QUIET = 50; // пауза, чтобы убедиться, что заблокированные копирование и скачивание не сработали
const SHOWN = 12; // сколько расхождений печатать подробно
const CHROME_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
const SENTINEL = "smoke: содержимое буфера до проверки";
const IS_WINDOWS = process.platform === "win32";

const started = Date.now();
const cleanups = [];
const failures = [];
let checks = 0;

// Фатальная ошибка прекращает тест; наверху её ловит обработчик, который закрывает Chrome и сервер.
class Fatal extends Error {}
function die(message) {
  throw new Fatal(message);
}

let finishing = false;
let chromeStderr = () => "";
function abort(message) {
  console.error(`smoke: ${message}`);
  const tail = chromeStderr().trim();
  if (tail) console.error(`smoke: stderr Chrome:\n${tail}`);
  finish(1);
}

// Код выхода задаётся сразу и никогда не понижается с ненулевого на 0.
// Очистки идут по очереди, в обратном порядке регистрации (Chrome, сервер, каталоги), асинхронно.
async function finish(code) {
  if (code !== 0 || process.exitCode === undefined) process.exitCode = code;
  if (finishing) return;
  finishing = true;
  const timer = setTimeout(() => process.exit(process.exitCode ?? 1), 15_000); // зависшая очистка не держит процесс
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      console.error(`smoke: очистка не удалась: ${error?.message ?? error}`);
    }
  }
  clearTimeout(timer);
  process.exit(process.exitCode ?? code);
}

const deadline = setTimeout(() => abort(`не уложились в ${TOTAL_TIMEOUT / 1000} с`), TOTAL_TIMEOUT);
deadline.unref();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => abort(`прервано сигналом ${signal}`));
for (const event of ["uncaughtException", "unhandledRejection"]) {
  process.on(event, (error) => abort(error instanceof Fatal ? error.message : `внутренняя ошибка теста: ${error?.stack ?? error}`));
}

// --- Аргументы и файлы ---------------------------------------------------------------------------

const rawArgs = process.argv.slice(2);
const showTimings = rawArgs.includes("--timings");
const [pageArg, casesPath] = rawArgs.filter((arg) => arg !== "--timings");
if (!pageArg || !casesPath) die("запуск: node scripts/smoke.mjs [--timings] <страница index.html или каталог> <cases.json>");
if (typeof WebSocket === "undefined") die(`нужен Node 22 или новее (встроенный WebSocket), запущен ${process.version}`);

const phases = [];
let phaseAt = started;
const markPhase = (name) => {
  const now = Date.now();
  phases.push([name, now - phaseAt]);
  phaseAt = now;
};

function pagePathOf(arg) {
  try {
    return statSync(arg).isDirectory() ? join(arg, "index.html") : arg;
  } catch (error) {
    return die(`${arg}: не прочитать (${error.code ?? error.message})`);
  }
}
const pagePath = pagePathOf(pageArg);
const pageHtml = readText(pagePath, die); // один раз читаем с диска и используем для сервера и DOMParser
const pageBytes = Buffer.from(pageHtml, "utf8");
const loadedCases = loadCases(casesPath, die);
const { cases } = loadedCases;

// --- Проверки --------------------------------------------------------------------------------------

function fault(where, message) {
  failures.push(`${where}: ${message}`);
}
function ok(condition, where, message) {
  checks += 1;
  if (!condition) fault(where, message);
  return condition;
}
function sameText(actual, expected, where, what) {
  checks += 1;
  if (actual === expected) return true;
  const at = firstDifference(actual, expected);
  fault(where, `${what}: расхождение с позиции ${at} (длина ${actual.length}, ожидалось ${expected.length})\n` +
    `    получено: ${around(actual, at)}\n    ожидалось: ${around(expected, at)}`);
  return false;
}
const show = (value) => JSON.stringify(value);

// --- Chrome ------------------------------------------------------------------------------------------

function findChrome() {
  const explicit = process.env.CHROME_BIN;
  const executable = (path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  if (explicit) {
    if (!executable(explicit)) die(`CHROME_BIN=${explicit}: не исполняемый файл`);
    return explicit;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const name of CHROME_NAMES) if (executable(join(dir, name))) return join(dir, name);
  }
  return die(`Chrome не найден: задайте CHROME_BIN или установите один из ${CHROME_NAMES.join(", ")}`);
}

const FLAGS = [
  "--headless=new",
  "--remote-debugging-port=0", // порт выберет Chrome и запишет в DevToolsActivePort
  "--no-first-run", "--no-default-browser-check",
  "--disable-gpu", "--no-proxy-server", // на headless Linux без дисплея/D-Bus иначе может зависать первая навигация
  "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update",
  "--disable-dev-shm-usage", // в контейнерах /dev/shm мал
  "--mute-audio", "--password-store=basic",
];

// Запускает Chrome и ждет DevToolsActivePort. Возвращает { child, gone, wsUrl, stderr } или { error, early }.
async function launch(bin, extraFlags, profile) {
  // chrome-headless-shell всегда headless сам по себе и не требует --headless=new.
  const baseFlags = basename(bin).startsWith("chrome-headless-shell")
    ? FLAGS.filter((flag) => flag !== "--headless=new")
    : FLAGS;
  const child = spawn(bin, [...baseFlags, ...extraFlags, `--user-data-dir=${profile}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"], detached: true });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-3000); });
  let exited = null;
  const gone = new Promise((done) => {
    child.on("exit", (code, signal) => { exited = { code, signal }; done(); });
    child.on("error", (error) => { exited = { code: null, signal: null, error }; done(); });
  });
  // Очистка знает о Chrome сразу после запуска, но не шлёт сигналы уже завершившемуся PID.
  cleanups.push(async () => {
    if (exited) return;
    await killTree(child);
    await Promise.race([gone, sleep(5_000)]); // профиль удаляется только после выхода Chrome
  });
  const portFile = join(profile, "DevToolsActivePort");
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    if (exited) break;
    let text = "";
    try {
      text = readFileSync(portFile, "utf8");
    } catch {
      // Файла еще нет или Chrome его пишет (на Windows чтение дает EBUSY): ждем дальше.
    }
    const [port, path] = text.replace(/\r/g, "").split("\n");
    if (/^\d+$/.test(port ?? "") && path?.startsWith("/")) {
      return { child, gone, wsUrl: `ws://127.0.0.1:${port}${path}`, stderr: () => stderr };
    }
    await sleep(40);
  }
  const early = Boolean(exited && !exited.error); // завершился сам, не успев открыть порт: признак отказа песочницы
  const why = exited ? `завершился сразу (код ${exited.code ?? exited.signal ?? exited.error?.message})` : "не открыл порт за 20 с";
  if (!exited) {
    await killTree(child);
    await Promise.race([gone, sleep(3_000)]);
  }
  return { error: `Chrome ${why}${stderr.trim() ? `:\n${stderr.trim()}` : ""}`, early };
}

// Завершает Chrome вместе со вспомогательными процессами и ждет, пока это произойдет: до тех пор профиль занят.
async function killTree(child) {
  if (!child.pid) return;
  if (IS_WINDOWS) {
    await new Promise((done) => spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      .on("error", done).on("exit", done));
    return;
  }
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try {
      process.kill(-child.pid, signal); // вся группа: Chrome порождает вспомогательные процессы
    } catch {
      /* уже завершен */
    }
  }
}

// --- CDP ---------------------------------------------------------------------------------------------

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.next = 1;
    this.pending = new Map();
    this.handlers = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`));
        else call.resolve(message.result);
      } else {
        for (const handler of this.handlers) handler(message);
      }
    });
    socket.addEventListener("close", () => {
      for (const call of this.pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error(`${call.method}: соединение с Chrome закрыто`));
      }
      this.pending.clear();
    });
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        try { socket.close(); } catch {}
        reject(new Error(`${url}: не подключиться за ${CALL_TIMEOUT / 1000} с`));
      }, CALL_TIMEOUT);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(new Cdp(socket)); });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error(`${url}: ошибка соединения`)); });
    });
  }

  send(method, params = {}, sessionId) {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`${method}: соединение с Chrome закрыто`));
    }
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: нет ответа за ${CALL_TIMEOUT / 1000} с`));
      }, CALL_TIMEOUT);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  on(handler) {
    this.handlers.push(handler);
  }
}

async function waitFor(predicate, what, timeout = WAIT_TIMEOUT) {
  const until = Date.now() + timeout;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > until) throw new Error(`не дождались: ${typeof what === "function" ? what() : what}`);
    await sleep(5);
  }
}

// --- Запуск ----------------------------------------------------------------------------------------

const temp = mkdtempSync(join(tmpdir(), "playbook-smoke-"));
// Профиль Chrome может оставаться занятым доли секунды после выхода процессов (на Windows это EBUSY): асинхронное удаление с повторами.
cleanups.push(() => rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

const server = createServer((request, response) => {
  const path = (request.url ?? "").split("?")[0];
  if (request.method === "GET" && (path === "/" || path === "/index.html")) {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(pageBytes);
  } else {
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found");
  }
});
server.on("error", (error) => abort(`локальный сервер: ${error.message}`));
await new Promise((done) => server.listen(0, "127.0.0.1", done));
cleanups.push(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
const origin = `http://127.0.0.1:${server.address().port}`;

const bin = findChrome();
let launched = await launch(bin, [], join(temp, "profile"));
if (launched.error && !launched.early) die(launched.error);
if (launched.error) {
  // Без песочницы: на машинах, где пользовательские пространства имен запрещены (контейнеры, запуск от root),
  // Chrome с песочницей завершается сразу после запуска. Только в этом случае допустим повтор без песочницы.
  const retry = await launch(bin, ["--no-sandbox"], join(temp, "profile-no-sandbox"));
  if (retry.error) die(`${launched.error}\nповтор с --no-sandbox:\n${retry.error}`);
  console.error("smoke: Chrome с песочницей не стартовал, запущен с --no-sandbox");
  launched = retry;
}
chromeStderr = launched.stderr;

const cdp = await Cdp.connect(launched.wsUrl);
// Штатное закрытие идет до завершения процессов: только после Browser.close Chrome удаляет свой каталог
// com.google.Chrome.* во временной папке системы, а после сигналов каталог остается.
cleanups.push(async () => {
  await Promise.race([cdp.send("Browser.close").catch(() => {}), sleep(3_000)]);
  await Promise.race([launched.gone, sleep(3_000)]);
});
const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
const { sessionId: sid } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
const page = (method, params) => cdp.send(method, params, sid);

// Ошибки страницы: необработанные исключения, console.error/assert и записи журнала уровня error.
// Внешние запросы: все, кроме локального сервера и адресов без сети (data:, blob:, about:).
const pageErrors = [];
const externalRequests = [];
cdp.on((message) => {
  if (message.sessionId !== sid) return;
  const { method, params } = message;
  if (method === "Runtime.exceptionThrown") {
    const d = params.exceptionDetails;
    pageErrors.push(`исключение: ${d.exception?.description ?? d.text} (${d.url ?? ""}:${d.lineNumber ?? "?"})`);
  } else if (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(params.type)) {
    pageErrors.push(`console.${params.type}: ${params.args.map((a) => a.value ?? a.description).join(" ")}`);
  } else if (method === "Log.entryAdded" && params.entry.level === "error") {
    pageErrors.push(`журнал: ${params.entry.text} ${params.entry.url ?? ""}`);
  } else if (method === "Fetch.requestPaused") {
    const url = params.request.url;
    const local = url.startsWith(`${origin}/`) || /^(?:data|blob|about):/.test(url);
    if (!local) externalRequests.push(url);
    (local
      ? page("Fetch.continueRequest", { requestId: params.requestId })
      : page("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }))
      .catch((error) => pageErrors.push(`Fetch: ${error.message}`));
  }
});

// Скачивания приходят событиями браузера, а не страницы.
const downloads = [];
cdp.on((message) => {
  if (message.method === "Browser.downloadWillBegin") downloads.push({ ...message.params, state: "begin" });
  if (message.method === "Browser.downloadProgress") {
    const item = downloads.find((d) => d.guid === message.params.guid);
    if (item) {
      item.receivedBytes = message.params.receivedBytes;
      item.totalBytes = message.params.totalBytes;
      if (message.params.state !== "inProgress" || item.state === "begin") item.state = message.params.state;
    }
  }
});

await page("Page.enable");
await page("Runtime.enable");
await page("Log.enable");
// Перехватываем только сетевые схемы: внешние запросы блокируются, а внутренние blob:/data: не ставятся на паузу
// в FetchHandler (иначе в chrome-headless-shell blob-скачивание может зависать в inProgress при 100% байт).
await page("Fetch.enable", {
  patterns: ["http://*", "https://*", "ws://*", "wss://*", "ftp://*"].map((urlPattern) => ({ urlPattern })),
});
// Нарушения CSP страницы: событие securitypolicyviolation собирается с самого начала загрузки документа.
await page("Page.addScriptToEvaluateOnNewDocument", { source: `window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + (e.blockedURI || e.sample || "")), true);` });
// Страница по адресу /?no-clipboard открывается без Clipboard API: он удален до выполнения ее скриптов, как в небезопасном контексте.
await page("Page.addScriptToEvaluateOnNewDocument", { source: `if (location.search === "?no-clipboard") delete Navigator.prototype.clipboard;` });
const setViewport = (width, height, mobile = false) =>
  page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
await setViewport(1280, 1000, false);
await page("Emulation.setFocusEmulationEnabled", { enabled: true });
await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
const downloadDir = mkdtempSync(join(temp, "downloads-"));
await cdp.send("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
// Однократная настройка каталога загрузок с allowAndName (имя файла на диске = guid): исключает коллизии
// одинаковых имён и гонку пересоздания делегата загрузок при многократных вызовах setDownloadBehavior.
await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloadDir, eventsEnabled: true });

async function ev(expression, { awaitPromise = false, userGesture = false } = {}) {
  const result = await page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise, userGesture });
  if (result.exceptionDetails) {
    throw new Error(`в странице: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}\n      выражение: ${expression.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  return result.result.value;
}

// --- Действия пользователя ------------------------------------------------------------------------------

async function click(selector, { scroll = true } = {}) {
  const point = await ev(`(() => {
    const el = document.querySelector(${show(selector)});
    if (!el) return { error: "нет элемента" };
    if (${scroll}) el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return { error: "элемент не виден" };
    const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
    if (!hit || !el.contains(hit)) return { error: "перекрыт: " + (hit ? hit.tagName + "." + hit.className : "ничем") };
    return { x, y };
  })()`);
  if (point.error) throw new Error(`${selector}: ${point.error}`);
  const { x, y } = point;
  await page("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function pressKey(key, code = key, extra = {}) {
  await page("Input.dispatchKeyEvent", { type: "keyDown", key, code, ...extra });
  await page("Input.dispatchKeyEvent", { type: "keyUp", key, code, ...extra });
}

// Ввод в текстовое поле: щелчок, «выделить все» и вставка текста вместо выделенного (или Backspace для пустого).
async function type(selector, text) {
  await click(selector);
  await pressKey("a", "KeyA", { modifiers: 2, commands: ["selectAll"] });
  if (text) {
    await page("Input.insertText", { text });
  } else {
    await pressKey("Backspace", "Backspace", { windowsVirtualKeyCode: 8, commands: ["deleteBackward"] });
  }
}

const field = (scenario, i) => `#${scenario.id} .field[data-index="${i}"]`;
const shownText = (scenario) => ev(`document.querySelector(${show(`#${scenario.id} .prompt`)}).textContent`);
const readPrompt = (scenario) => ev(`(() => {
  const pre = document.querySelector(${show(`#${scenario.id} .prompt`)});
  return { text: pre.textContent, marked: [...pre.querySelectorAll(".p")].map((el) => el.textContent) };
})()`);

// Состояние элементов управления сценария, как в cases.json: options — индекс и ввод; chips — отмеченные.
const readControls = (scenario) => ev(`[...document.querySelectorAll(${show(`#${scenario.id} .field[data-index]`)})].map((field) => {
  if (field.querySelector(".chips")) return { picked: [...field.querySelectorAll("input:checked")].map((i) => i.value) };
  const input = field.querySelector(".extra-input");
  return { index: Number(field.querySelector(".select-trigger").dataset.value), input: input ? input.value : "" };
})`);

async function openScenario(scenario) {
  await click(`.rail a[data-id="${scenario.id}"]`);
  await waitFor(() => ev(`!document.getElementById(${show(scenario.id)}).hidden`), `сценарий ${scenario.id} не показан`);
}

async function choose(scenario, i, index) {
  const f = field(scenario, i);
  await click(`${f} .select-trigger`);
  const pop = show(`${f} .listbox-pop`);
  await waitFor(() => ev(`document.querySelector(${pop}).matches(":popover-open")`), `список ${f} не открылся`);
  await click(`${f} .option[data-value="${index}"]`, { scroll: false });
  await waitFor(() => ev(`!document.querySelector(${pop}).matches(":popover-open")`), `список ${f} не закрылся`);
}

// Приводит элементы управления к состояниям случая теми же действиями, что и пользователь.
// Использует «Снять все / Выбрать все» для чипов, когда это экономит клики.
async function applyStates(scenario, states) {
  const controls = await readControls(scenario);
  for (const [i, param] of scenario.params.entries()) {
    const want = states[i];
    const have = controls[i];
    const f = field(scenario, i);
    if (param.choices) {
      let current = new Set(have.picked);
      const target = new Set(want.picked);
      const all = param.choices;
      const direct = all.filter((c) => current.has(c) !== target.has(c)).length;
      const fromCleared = (current.size > 0 ? 1 : 0) + target.size;
      const toAllToggles = current.size === 0 ? 1 : current.size === all.length ? 0 : 2;
      const fromAll = toAllToggles + (all.length - target.size);
      const toggleSel = `${f} [data-action="toggle-chips"]`;
      if (fromCleared < direct && fromCleared <= fromAll) {
        if (current.size > 0) { await click(toggleSel); current = new Set(); }
      } else if (fromAll < direct) {
        for (let t = 0; t < toAllToggles; t += 1) await click(toggleSel);
        current = new Set(all);
      }
      for (const [k, name] of all.entries()) {
        if (target.has(name) !== current.has(name)) await click(`${f} .chips > .chip:nth-child(${k + 1})`);
      }
      continue;
    }
    if (want.index !== have.index) {
      await choose(scenario, i, want.index);
      have.index = want.index;
    }
    const option = param.option[want.index];
    if (option.input !== undefined && want.input !== have.input) {
      await type(`${f} .extra-input`, want.input);
      have.input = want.input;
    }
  }
}

// Текст из системного буфера: конвенция платформы (CRLF на Windows) не дефект страницы, остальное сравнивается как есть.
const fromSystem = (text) => IS_WINDOWS ? text.replace(/\r\n/g, "\n") : text;
const clipboard = async () => fromSystem(await ev("navigator.clipboard.readText()", { awaitPromise: true, userGesture: true }));
const setClipboard = (text) => ev(`navigator.clipboard.writeText(${show(text)})`, { awaitPromise: true, userGesture: true });

async function copy(scenario) {
  await setClipboard(SENTINEL);
  // Чистим только непустое выделение (безусловный removeAllRanges() при сфокусированном <input> сбивает прокрутку Chrome
  // перед mousedown) и убираем старые тосты, чтобы проверять свежий .toast.ok от текущего клика.
  await ev(`if (!getSelection().isCollapsed) getSelection().removeAllRanges(); document.querySelectorAll(".toast").forEach((t) => t.remove())`);
  await click(`#${scenario.id} [data-action="copy"]`);
  const text = await waitFor(async () => { const value = await clipboard(); return value !== SENTINEL && value; }, "буфер не изменился");
  // Запись удалась: свежий .toast.ok, кнопка «Скопировано», выделения и подсказки про Ctrl+C нет.
  const copyLabelSel = show(`#${scenario.id} [data-action="copy"] .btn-label`);
  const after = await waitFor(() => ev(`(() => {
    const toastOk = document.querySelector(".toasts .toast.ok");
    if (!toastOk) return null;
    const label = document.querySelector(${copyLabelSel}).textContent;
    return { label, collapsed: getSelection().isCollapsed, hint: [...document.querySelectorAll(".toast.warn")].some((t) => t.textContent.includes("Ctrl+C")) };
  })()`), "кнопка или тост не показали результат копирования");
  const where = `${scenario.id} копирование`;
  ok(after.label === "Скопировано", where, `метка кнопки после успешной записи ${show(after.label)}`);
  ok(after.collapsed, where, "после успешной записи текст выделен");
  ok(!after.hint, where, "после успешной записи показана подсказка про Ctrl+C");
  return text;
}

async function download(scenario) {
  const before = downloads.length;
  await click(`#${scenario.id} [data-action="download"]`);
  const diag = () => {
    const items = downloads.slice(before).map((d) => ({
      file: d.suggestedFilename, state: d.state, bytes: d.receivedBytes, total: d.totalBytes,
    }));
    return `события: ${show(items)}, файлы: ${show(readdirSync(downloadDir))}`;
  };
  let item;
  try {
    item = await waitFor(() => {
      const slice = downloads.slice(before);
      const canceled = slice.find((d) => d.state === "canceled");
      if (canceled) throw new Error(`скачивание отменено браузером (${diag()})`);
      return slice.find((d) => d.state === "completed");
    }, () => `скачивание не завершилось (${diag()})`, DOWNLOAD_TIMEOUT);
  } catch (error) {
    for (const d of downloads.slice(before)) {
      if (d.state !== "completed" && d.state !== "canceled" && d.guid) {
        await cdp.send("Browser.cancelDownload", { guid: d.guid }).catch(() => {});
      }
    }
    throw error;
  }
  const startedDownloads = downloads.slice(before);
  if (startedDownloads.length !== 1) {
    throw new Error(`скачиваний ${startedDownloads.length}, ожидалось одно: ${show(startedDownloads.map((d) => `${d.suggestedFilename} ← ${d.url}`))}`);
  }
  return { name: item.suggestedFilename, text: readFileSync(join(downloadDir, item.guid), "utf8") };
}

// Нарушения CSP собираются по каждому документу: перед уходом со страницы они переносятся в общий список.
const violations = [];
const takeViolations = async () => violations.push(...await ev("window.__violations"));
async function loadPage(path) {
  await takeViolations();
  const target = new URL(path, origin);
  await page("Page.navigate", { url: target.href });
  await waitFor(() => ev(`location.pathname === ${show(target.pathname)} && location.search === ${show(target.search)} && ` +
    `location.hash === ${show(target.hash)} && document.readyState === "complete" && document.documentElement.classList.contains("js")`),
  `страница ${path} не загрузилась`, 20_000);
}

// --- Проверки сценариев -----------------------------------------------------------------------------------

await page("Page.navigate", { url: `${origin}/` });
await waitFor(() => ev(`document.readyState === "complete"`), "страница не загрузилась", 20_000);

const loaded = await ev(`document.documentElement.classList.contains("js")`);
if (!loaded) die(`страница не запустила скрипты (нет класса js на html)${pageErrors.length ? `:\n  ${pageErrors.join("\n  ")}` : ""}`);
const data = JSON.parse(await ev(`document.getElementById("data").textContent`));
const scenarios = data.scenarios;
const sectionIds = await ev(`[...document.querySelectorAll(".scenario")].map((s) => s.id)`);
ok(show(sectionIds) === show(scenarios.map((s) => s.id)), "страница", `разделы ${show(sectionIds)} не совпадают со сценариями данных`);
checkScenarioCoverage(casesPath, loadedCases, scenarios.map((s) => s.id), die);
markPhase("launch");

const normal = (state) => state.picked ? { picked: [...state.picked].sort() } : { index: state.index, input: state.input || "" };
const defaultStates = (scenario) => scenario.defaults.map(normal);
const isDefault = (scenario, states) => show(states.map(normal)) === show(defaultStates(scenario));
const fileName = async (scenario) => `${await ev(`document.querySelector(${show(`#${scenario.id} h2 .num`)}).textContent`)}-${scenario.id}.md`;
const typeable = (states) => states.every((s) => !/[\n\r]/.test(s.input ?? "")); // <input> не хранит переводы строк

// Выбирает непустой контрастный случай (не по умолчанию и без MISSING) для проверки копирования/скачивания с изменениями.
function pickContrast(scenario, own, base) {
  if (!scenario.params.length) return base;
  const defs = defaultStates(scenario);
  const valid = own.filter((c) => typeable(c.states) && !c.expected.includes(data.missing) && !isDefault(scenario, c.states));
  if (!valid.length) return null;
  const score = (c) => c.states.reduce((sum, st, i) => {
    const changed = show(normal(st)) !== show(defs[i]) ? 10 : 0;
    const hasInput = st.input ? 100 : 0;
    return sum + changed + hasInput;
  }, 0);
  return valid.reduce((best, cur) => score(cur) > score(best) ? cur : best);
}

// Компактная покрывающая выборка из cases.json для браузера (полный перебор 188/188 делает parity.mjs):
// каждый не-default вариант/ввод каждого параметра, 1 пробельная проба на сценарий со вводом и 4 формы чипов.
// Случай по умолчанию (base) и контраст (contrast) проверяются отдельно с copy/download до и после цикла.
function selectSmokeCases(scenario, own, base, contrast) {
  const chosen = new Set();
  const add = (item) => { if (item && item !== base && item !== contrast && typeable(item.states)) chosen.add(item); };
  const typeableOwn = own.filter((c) => typeable(c.states));
  let addedSpaceProbe = false;
  for (const [i, param] of scenario.params.entries()) {
    if (param.choices) {
      const shapes = [[], param.choices, param.choices.slice(1), param.choices.slice(0, 1)];
      for (const shape of shapes) {
        const key = show([...shape].sort());
        add(typeableOwn.find((c) => show([...c.states[i].picked].sort()) === key));
      }
      continue;
    }
    for (const [idx, opt] of param.option.entries()) {
      if (opt.input === undefined) {
        add(typeableOwn.find((c) => c.states[i].index === idx));
      } else {
        add(typeableOwn.find((c) => c.states[i].index === idx && c.states[i].input === ""));
        add(typeableOwn.find((c) => c.states[i].index === idx && c.states[i].input && !/[\u00a0\t\ufeff\x85\x1c]/.test(c.states[i].input)));
        if (!addedSpaceProbe) {
          const probe = typeableOwn.find((c) => c.states[i].index === idx && /[\u00a0\t\ufeff\x85\x1c]/.test(c.states[i].input ?? ""));
          if (probe) { add(probe); addedSpaceProbe = true; }
        }
      }
    }
  }
  return own.filter((item) => chosen.has(item));
}

// Исходный HTML без выполнения скриптов: запасной вариант страницы без JS показывает тот же текст.
const staticTexts = await ev(`(() => {
  const doc = new DOMParser().parseFromString(${show(pageHtml)}, "text/html");
  return Object.fromEntries([...doc.querySelectorAll(".scenario")].map((s) => [s.id, s.querySelector(".prompt").textContent]));
})()`);
const policy = await ev(`document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? ""`);
ok(/default-src 'none'/.test(policy) && /script-src 'sha256-/.test(policy) && !/unsafe-/.test(policy), "страница", `нет политики CSP без небезопасных источников: ${show(policy)}`);

let driven = 0;
let totalDownloads = 0;
for (const scenario of scenarios) {
  const where = `${scenario.id}`;
  try {
    const own = cases.filter((c) => c.id === scenario.id);
    const base = own.find((c) => c.states.length === scenario.params.length && isDefault(scenario, c.states));
    if (!ok(base, where, "в cases.json нет случая «все по умолчанию»")) continue;
    const contrast = pickContrast(scenario, own, base);
    if (!ok(contrast, where, "в cases.json нет непустого контрастного случая без MISSING")) continue;
    const expected = base.expected;
    const reset = scenario.params.length ? `#${scenario.id} [data-action="reset"]` : null;

    await openScenario(scenario);
    sameText(await shownText(scenario), expected, where, "начальный текст на странице");
    sameText(staticTexts[scenario.id] ?? "", expected, where, "текст в исходном HTML");
    if (reset) ok(await ev(`document.querySelector(${show(reset)}).disabled`), where, "кнопка сброса не отключена при значениях по умолчанию");
    sameText(await copy(scenario), expected, where, "начальный текст в буфере");
    const file = await download(scenario);
    totalDownloads += 1;
    const name = await fileName(scenario);
    ok(file.name === name, where, `имя скачанного файла ${show(file.name)}, ожидалось ${show(name)}`);
    sameText(file.text, expected, where, "скачанный текст при значениях по умолчанию");

    // Покрывающая выборка из cases.json: все виджеты, варианты, формы чипов и пробельная нормализация.
    const selected = selectSmokeCases(scenario, own, base, contrast);
    for (const item of selected) {
      driven += 1;
      await applyStates(scenario, item.states);
      const label = `${where} ${show(item.states).slice(0, 160)}`;
      const { text: shown, marked } = await readPrompt(scenario);
      sameText(shown, item.expected, label, "текст на странице");
      ok(marked.length === scenario.params.length && marked.every((line, k) => line.startsWith(`- ${scenario.params[k].key}: `)) &&
        (!marked.length || shown.includes(marked.join("\n"))), label, `подсвечены не строки параметров: ${show(marked).slice(0, 200)}`);
    }

    // Копирование и скачивание при изменённых значениях (ДО сброса): ровно показанный текст для всех сценариев.
    driven += 1;
    await applyStates(scenario, contrast.states);
    const { text: shownContrast, marked: markedContrast } = await readPrompt(scenario);
    sameText(shownContrast, contrast.expected, where, "контрастный текст на странице");
    ok(markedContrast.length === scenario.params.length && markedContrast.every((line, k) => line.startsWith(`- ${scenario.params[k].key}: `)) &&
      (!markedContrast.length || shownContrast.includes(markedContrast.join("\n"))), where, `подсвечены не строки параметров (контраст): ${show(markedContrast).slice(0, 200)}`);
    sameText(await copy(scenario), shownContrast, where, "в буфере не тот текст, что показан (контраст)");
    const changed = await download(scenario);
    totalDownloads += 1;
    sameText(changed.text, shownContrast, where, "в скачанном файле не тот текст, что показан (контраст)");
    ok(changed.name === name, where, `имя файла ${show(changed.name)} при измененных значениях, ожидалось ${show(name)}`);

    // Пустое и чисто пробельное обязательное поле: копирование и скачивание заблокированы, поле подсвечено.
    let testedWhitespace = false;
    for (const [i, param] of scenario.params.entries()) {
      const index = param.option?.findIndex((o) => o.input !== undefined) ?? -1;
      if (index < 0) continue;
      const probes = testedWhitespace ? [""] : ["", " \u00a0\t\ufeff "];
      testedWhitespace = true;
      for (const badValue of probes) {
        const blockedLabel = `${where} параметр «${param.key}» (${badValue ? "пробелы" : "пусто"})`;
        await applyStates(scenario, defaultStates(scenario).map((s, k) => k === i ? { index, input: badValue } : s));
        ok((await shownText(scenario)).includes(data.missing), blockedLabel, "нет метки MISSING при пустом/пробельном вводе");
        await setClipboard(SENTINEL);
        const filesBefore = downloads.length;
        await click(`#${scenario.id} [data-action="copy"]`);
        const marked = await ev(`(() => {
          const field = document.querySelector(${show(field(scenario, i))}), input = field.querySelector(".extra-input");
          const probe = Object.assign(document.createElement("i"), { style: "color: var(--warn)" });
          document.body.append(probe);
          const warn = getComputedStyle(probe).color;
          probe.remove();
          return { invalid: input.getAttribute("aria-invalid"), hidden: input.hidden, note: !field.querySelector(".note").hidden,
            focused: document.activeElement === input,
            warned: getComputedStyle(input).borderTopColor === warn,
            toast: [...document.querySelectorAll(".toast.warn")].some((t) => t.textContent.includes(${show(`Заполните поле «${param.key}»`)})) };
        })()`);
        ok(marked.invalid === "true" && !marked.hidden, blockedLabel, "пустое обязательное поле не помечено aria-invalid");
        ok(marked.note, blockedLabel, "нет подсказки у пустого обязательного поля");
        ok(marked.focused, blockedLabel, "фокус не переведен на пустое обязательное поле");
        ok(marked.toast, blockedLabel, "нет уведомления о пустом поле");
        ok(marked.warned, blockedLabel, "рамка пустого обязательного поля не окрашена цветом предупреждения");
        await click(`#${scenario.id} [data-action="download"]`);
        await sleep(QUIET);
        ok((await clipboard()) === SENTINEL, blockedLabel, "копирование не заблокировано: буфер изменился");
        ok(downloads.length === filesBefore, blockedLabel, "скачивание не заблокировано: файл скачан");
      }
    }

    // Сброс: предусловие — все поля ввода заполнены (исключает тавтологию), затем сброс очищает ввод и чипы.
    if (reset) {
      const preReset = contrast.states.map((st, i) => {
        const param = scenario.params[i];
        const idx = param.option?.findIndex((o) => o.input !== undefined) ?? -1;
        return idx >= 0 ? { index: idx, input: `сброс-${scenario.id}-${i}` } : st;
      });
      await applyStates(scenario, preReset);
      const beforeReset = await readControls(scenario);
      scenario.params.forEach((param, i) => {
        if (param.option?.some((o) => o.input !== undefined)) {
          ok(beforeReset[i].input !== "", where, `предусловие сброса: поле ввода «${param.key}» оказалось пустым до сброса`);
        }
      });
      ok(!(await ev(`document.querySelector(${show(reset)}).disabled`)), where, "кнопка сброса отключена при измененных значениях");
      await click(reset);
      sameText(await shownText(scenario), expected, where, "текст после сброса");
      const controls = await readControls(scenario);
      scenario.params.forEach((param, i) => {
        const now = controls[i];
        if (param.choices) {
          ok(show(normal(now)) === show(defaultStates(scenario)[i]), where,
            `чипы «${param.key}» после сброса: отмечено ${show(now.picked)}`);
        } else {
          ok(now.index === 0 && now.input === "", where, `параметр «${param.key}» после сброса: ${show(now)}`);
        }
      });
      ok(await ev(`document.querySelector(${show(reset)}).disabled`), where, "кнопка сброса не отключена после сброса");
      sameText(await copy(scenario), expected, where, "текст в буфере после сброса");
      // Очищенный ввод виден и пользователю: вариант с вводом снова пуст и требует значения.
      for (const [i, param] of scenario.params.entries()) {
        const index = param.option?.findIndex((o) => o.input !== undefined) ?? -1;
        if (index < 0) continue;
        await choose(scenario, i, index);
        const again = (await readControls(scenario))[i];
        ok(again.input === "", where, `ввод «${param.key}» после сброса и повторного выбора не пуст`);
        ok((await shownText(scenario)).includes(data.missing), where, `текст после сброса и повторного выбора «${param.key}» без пометки о пустом вводе`);
        await click(reset);
      }
    }
  } catch (error) {
    fault(where, `тест прерван: ${error.message}`);
  }
}
ok(driven > 0, "случаи", "не воспроизведено ни одного случая из cases.json");
markPhase("scenarios");

// --- Поведенческие проверки UI (TEST-15, регрессии UI-1..UI-4) -------------------------------------------------

try {
  // 1. toggle-chips, .field-count, .changed-pill, рассинхрон Reset (UI-1) и бейджи/автофокус/aria-invalid (UI-2)
  const setup = scenarios.find((s) => s.id === "setup");
  const audit = scenarios.find((s) => s.id === "audit");
  if (setup && audit) {
    await openScenario(setup);
    const ciInputIdx = setup.params[0].option.findIndex((o) => o.input !== undefined);
    await choose(setup, 0, ciInputIdx);
    const afterOpen = await ev(`(() => {
      const f = document.querySelector('#setup .field[data-index="0"]'), inp = f.querySelector(".extra-input");
      return {
        badge: !f.querySelector(".field-badge").hidden,
        focused: document.activeElement === inp,
        invalid: inp.getAttribute("aria-invalid"),
        noteHidden: f.querySelector(".note").hidden,
      };
    })()`);
    ok(afterOpen.badge, "UI бейджи", "нет бейджа «изменено» при смене параметра");
    ok(afterOpen.focused, "UI автофокус", "фокус не перешёл в открывшееся поле ввода");
    ok(afterOpen.invalid === "false" && afterOpen.noteHidden, "UI валидация", "aria-invalid/.note включились до ввода");
    await type('#setup .field[data-index="0"] .extra-input', "test");
    await choose(setup, 0, 0);
    const caseA = await ev(`({
      dirty: document.querySelector('#setup .field[data-index="0"]').dataset.dirty,
      pillHidden: document.querySelector("#setup .changed-pill").hidden,
      resetDisabled: document.querySelector('#setup [data-action="reset"]').disabled,
    })`);
    ok(caseA.dirty === "false" && caseA.pillHidden && caseA.resetDisabled, "UI-1 сброс ввода", `рассинхрон после возврата к default: ${show(caseA)}`);

    await openScenario(audit);
    const chipsIdx = audit.params.findIndex((p) => p.choices);
    const totalChips = audit.params[chipsIdx].choices.length;
    const chipToggle = `#audit .field[data-index="${chipsIdx}"] [data-action="toggle-chips"]`;
    ok(await ev(`document.querySelector('#audit .field[data-index="${chipsIdx}"] .field-count').textContent`) === `${totalChips} из ${totalChips}`, "UI чипы", "неверный начальный счётчик чипов");
    await click(chipToggle);
    const caseB = await ev(`({
      count: document.querySelector('#audit .field[data-index="${chipsIdx}"] .field-count').textContent,
      toggle: document.querySelector(${show(chipToggle)}).textContent,
      pill: document.querySelector("#audit .changed-pill").textContent,
      resetDisabled: document.querySelector('#audit [data-action="reset"]').disabled,
    })`);
    ok(caseB.count === `0 из ${totalChips}` && caseB.toggle === "Выбрать все" && caseB.pill === "Изменено: 1" && !caseB.resetDisabled, "UI-1 чипы", `неверное состояние после «Снять все»: ${show(caseB)}`);
    await click('#audit [data-action="reset"]');
    ok(await ev(`document.querySelector('#audit .field[data-index="${chipsIdx}"] .field-count').textContent`) === `${totalChips} из ${totalChips}`, "UI чипы", "сброс не восстановил все чипы");
    // IDEA-1: SVG-спрайт (<symbol>/<use>) и анимация stroke-dashoffset на .chip-box .icon.
    const spriteCheck = await ev(`(() => {
      const syms = document.querySelectorAll("svg.sprite symbol").length;
      const chip = document.querySelector('#audit .field[data-index="${chipsIdx}"] .chip');
      const icon = chip.querySelector(".chip-box .icon");
      const useHref = icon?.querySelector("use")?.getAttribute("href");
      const checkedOffset = parseFloat(getComputedStyle(icon).strokeDashoffset);
      return { syms, useHref, checkedOffset };
    })()`);
    ok(spriteCheck.syms >= 6 && spriteCheck.useHref === "#i-check" && spriteCheck.checkedOffset === 0, "IDEA-1 SVG-спрайт", `неверное состояние спрайта/иконки: ${show(spriteCheck)}`);
    await click(`#audit .field[data-index="${chipsIdx}"] .chips > .chip:nth-child(1)`);
    ok(await ev(`parseFloat(getComputedStyle(document.querySelector('#audit .field[data-index="${chipsIdx}"] .chips > .chip:nth-child(1) .chip-box .icon')).strokeDashoffset)`) === 16, "IDEA-1 SVG-спрайт", "снятый чип не вернул stroke-dashoffset: 16");
    await click('#audit [data-action="reset"]');
  }

  // 2. Клавиатурный комбобокс + hover→Escape→reopen (UI-4) + фокус Reset на h3 (UI-2)
  if (setup) {
    await openScenario(setup);
    await ev(`document.querySelector('#setup .field[data-index="0"] .select-trigger').focus()`);
    await pressKey("ArrowDown", "ArrowDown");
    await waitFor(() => ev(`document.querySelector('#setup .field[data-index="0"] .listbox-pop').matches(":popover-open")`), "комбобокс не открылся с ArrowDown");
    await pressKey("ArrowDown", "ArrowDown");
    const activeDesc = await ev(`document.querySelector('#setup .field[data-index="0"] .select-trigger').getAttribute("aria-activedescendant")`);
    ok(activeDesc === "setup-0-o1", "UI комбобокс", `aria-activedescendant=${show(activeDesc)}, ожидалось setup-0-o1`);
    await pressKey("Enter", "Enter");
    ok(await ev(`document.querySelector('#setup .field[data-index="0"] .select-trigger').dataset.value`) === "1", "UI комбобокс", "Enter не выбрал пункт 1");
    // Hover на пункт 3 + Escape + повторное открытие: активный пункт должен сброситься к текущему (1).
    await click('#setup .field[data-index="0"] .select-trigger');
    await waitFor(() => ev(`document.querySelector('#setup .field[data-index="0"] .select-trigger').getAttribute("aria-expanded") === "true"`), "комбобокс не открылся");
    await ev(`document.querySelector('#setup .field[data-index="0"] .option[data-value="3"]').dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", bubbles: true }))`);
    await pressKey("Escape", "Escape", { windowsVirtualKeyCode: 27 });
    await waitFor(() => ev(`document.querySelector('#setup .field[data-index="0"] .select-trigger').getAttribute("aria-expanded") === "false"`), "Escape не закрыл комбобокс");
    await pressKey("ArrowDown", "ArrowDown", { windowsVirtualKeyCode: 40 });
    await waitFor(() => ev(`document.querySelector('#setup .field[data-index="0"] .select-trigger').getAttribute("aria-expanded") === "true"`), "ArrowDown не открыл комбобокс повторно");
    const reopened = await ev(`document.querySelector('#setup .field[data-index="0"] .select-trigger').getAttribute("aria-activedescendant")`);
    ok(reopened === "setup-0-o1", "UI-4 комбобокс", `после hover+Escape активен ${show(reopened)}, ожидалось setup-0-o1`);
    await pressKey("Escape", "Escape", { windowsVirtualKeyCode: 27 });
    // Клавиатурный Reset переводит фокус на .params-head h3.
    await ev(`document.querySelector('#setup [data-action="reset"]').focus()`);
    await pressKey("Enter", "Enter", { windowsVirtualKeyCode: 13, text: "\r" });
    ok(await ev(`document.activeElement === document.querySelector('#setup .params-head h3')`), "UI-2 фокус Reset", "фокус после Reset не перешёл на заголовок Параметры");
  }

  // 3. Ручной переключатель темы, сохранение после перезагрузки и восстановление двух theme-color в «Авто» (UI-2)
  await click('[data-theme-set="dark"]');
  ok(await ev(`document.documentElement.dataset.theme === "dark" && document.querySelector('[data-theme-set="dark"]').getAttribute("aria-pressed") === "true"`), "UI тема", "тёмная тема не включилась");
  await loadPage("/");
  ok(await ev(`document.documentElement.dataset.theme === "dark"`), "UI тема", "выбранная тема не сохранилась после перезагрузки");
  await click('[data-theme-set="light"]');
  ok(await ev(`document.documentElement.dataset.theme === "light"`), "UI тема", "светлая тема не включилась");
  await click('[data-theme-set=""]');
  const autoTheme = await ev(`({
    theme: document.documentElement.dataset.theme ?? null,
    metas: [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.getAttribute("content")),
  })`);
  ok(autoTheme.theme === null && autoTheme.metas.length === 2 && autoTheme.metas[0] !== autoTheme.metas[1], "UI-2 theme-color", `Авто не восстановил пару theme-color: ${show(autoTheme)}`);

  // 4. #hash deep-link, skip #main (UI-1), .route, history.back() (UI-4) и невалидный хэш
  await loadPage("/#execute");
  ok(await ev(`!document.getElementById("execute").hidden && document.getElementById("setup").hidden`), "UI навигация", "deep-link #execute не открыл сценарий");
  await ev(`document.querySelector(".skip").click()`);
  const afterSkip = await ev(`({ execVisible: !document.getElementById("execute").hidden, activeId: document.activeElement?.id })`);
  ok(afterSkip.execVisible && afterSkip.activeId === "main", "UI-1 skip #main", `skip-ссылка сломала сценарий или фокус: ${show(afterSkip)}`);
  await click('.route a[href="#audit"]');
  await waitFor(() => ev(`!document.getElementById("audit").hidden && location.hash === "#audit"`), "переход по .route #audit не сработал");
  const routeIds = await ev(`[...document.querySelectorAll('.route a[href^="#"]')].map((a) => a.getAttribute("href").slice(1))`);
  ok(scenarios.every((s) => routeIds.includes(s.id)), "UI .route", `не все сценарии представлены в .route: ${show(routeIds)}`);
  await ev(`history.back()`);
  await waitFor(() => ev(`!document.getElementById("execute").hidden && location.hash === "#execute"`), "history.back() не вернул #execute");
  await takeViolations();
  await page("Page.navigate", { url: "about:blank" });
  await waitFor(() => ev(`location.href === "about:blank"`), "about:blank не открылся");
  await page("Page.navigate", { url: `${origin}/#no-such-scenario` });
  await waitFor(() => ev(`location.hash === "#no-such-scenario" && document.readyState === "complete" && document.documentElement.classList.contains("js")`), "страница /#no-such-scenario не загрузилась", 20_000);
  ok(await ev(`!document.getElementById(${show(scenarios[0].id)}).hidden`), "UI навигация", "невалидный хэш не открыл первый сценарий");

  // 4b. IDEA-2: передача параметров в URL hash (#setup?p0=...&t0=...), восстановление после перезагрузки и фолбэк при битых параметрах
  if (setup && audit) {
    await loadPage("/");
    await openScenario(setup);
    const ciInputIdx = setup.params[0].option.findIndex((o) => o.input !== undefined);
    await applyStates(setup, [{ index: ciInputIdx, input: "share-ci" }, defaultStates(setup)[1], defaultStates(setup)[2]]);
    const sharedHash = await ev(`location.hash`);
    const expectedShared = await shownText(setup);
    ok(sharedHash.startsWith("#setup?") && sharedHash.includes(`p0=${ciInputIdx}`) && sharedHash.includes("t0=share-ci"), "IDEA-2 URL-хэш", `неожиданный хэш: ${show(sharedHash)}`);
    // Полная перезагрузка по сохранённой ссылке (через about:blank) восстанавливает состояние и текст промпта.
    await takeViolations();
    await page("Page.navigate", { url: "about:blank" });
    await waitFor(() => ev(`location.href === "about:blank"`), "about:blank не открылся");
    await page("Page.navigate", { url: `${origin}/${sharedHash}` });
    await waitFor(() => ev(`location.hash === ${show(sharedHash)} && document.readyState === "complete" && document.documentElement.classList.contains("js")`), "shared URL не загрузился", 20_000);
    sameText(await shownText(setup), expectedShared, "IDEA-2 URL-хэш", "после перезагрузки текст не совпал с сохранённым в URL");
    await click('#setup [data-action="reset"]');
    ok(await ev(`location.hash === "#setup"`), "IDEA-2 URL-хэш", `сброс не очистил параметры из хэша: ${show(await ev("location.hash"))}`);
    // Битые параметры в URL безопасно падают на умолчания без ошибок.
    await takeViolations();
    await page("Page.navigate", { url: "about:blank" });
    await waitFor(() => ev(`location.href === "about:blank"`), "about:blank не открылся");
    await page("Page.navigate", { url: `${origin}/#audit?p0=999&p1=bogus` });
    await waitFor(() => ev(`document.readyState === "complete" && document.documentElement.classList.contains("js") && !document.getElementById("audit").hidden`), "битый хэш не открыл audit", 20_000);
    ok(await ev(`document.querySelector('#audit [data-action="reset"]').disabled`), "IDEA-2 URL-хэш", "битые параметры не откатились на значения по умолчанию");
    await loadPage("/");
  }

  // 5. Адаптивность: 375×812 (overflow + .listbox-pop.sheet), 320×568 (overflow), 568×320 (статичный .bar)
  try {
    await setViewport(375, 812, true);
    ok(await ev(`document.documentElement.scrollWidth <= window.innerWidth`), "UI адаптивность 375px", "горизонтальный переполненный скролл на 375px");
    await click(`#${scenarios[0].id} .field[data-index="0"] .select-trigger`);
    await waitFor(() => ev(`document.querySelector('#${scenarios[0].id} .field[data-index="0"] .listbox-pop').classList.contains("sheet")`), "на 375px список не стал нижней шторкой .sheet");
    await pressKey("Escape", "Escape");
    await setViewport(320, 568, true);
    ok(await ev(`document.documentElement.scrollWidth <= window.innerWidth`), "UI адаптивность 320px", "горизонтальный переполненный скролл на 320px");
    await setViewport(568, 320, true);
    ok(await ev(`getComputedStyle(document.querySelector('#${scenarios[0].id} .bar')).position === "static"`), "UI-2 landscape 568×320", ".bar остался sticky на низком экране 568×320");
  } finally {
    await setViewport(1280, 1000, false);
  }
} catch (error) {
  fault("UI проверки", `тест прерван: ${error.message}`);
}
markPhase("ui");

// --- Запасной путь копирования -------------------------------------------------------------------------------

const pressCopy = async () => {
  await pressKey("c", "KeyC", { modifiers: 2, commands: ["copy"] });
};

// Клик «Скопировать» там, где запись в буфер не удалась: текст выделен целиком, подсказка показана, исключений нет;
// после этого Ctrl+C кладет в буфер ровно показанный текст.
async function fallbackCopy(scenario, where) {
  const errors = pageErrors.length;
  await click(`#${scenario.id} [data-action="copy"]`);
  const state = await waitFor(() => ev(`(() => {
    const label = document.querySelector(${show(`#${scenario.id} [data-action="copy"] .btn-label`)}).textContent;
    if (label !== "Выделено") return null;
    return { selected: getSelection().toString(), shown: document.querySelector(${show(`#${scenario.id} .prompt`)}).textContent,
      hint: [...document.querySelectorAll(".toasts .toast.warn")].some((t) => t.textContent.includes("Ctrl+C")) };
  })()`), "после клика нет выделения и подсказки");
  ok(state.hint, where, "нет подсказки про Ctrl+C в области уведомлений");
  sameText(state.selected, state.shown, where, "выделенный текст не совпадает с показанным (завершающий перевод строки)");
  ok(pageErrors.length === errors, where, `при копировании возникли ошибки: ${pageErrors.slice(errors).join("; ")}`);
  await pressCopy();
  return state.shown;
}

try {
  const scenario = scenarios[0];
  await openScenario(scenario);
  await applyStates(scenario, defaultStates(scenario));
  // Запись отклонена: Clipboard API есть, но writeText отвергает вызов (запрет разрешения).
  await setClipboard(SENTINEL);
  await ev(`navigator.clipboard.writeText = () => Promise.reject(new DOMException("denied", "NotAllowedError"))`);
  let shown;
  try {
    shown = await fallbackCopy(scenario, "копирование при отказе записи");
  } finally {
    await ev(`delete navigator.clipboard.writeText`);
  }
  sameText(await waitFor(async () => { const text = await clipboard(); return text !== SENTINEL && text; }, "Ctrl+C не изменил буфер"), shown, "копирование при отказе записи", "Ctrl+C после выделения: в буфере не показанный текст");

  // Clipboard API нет совсем.
  await setClipboard(SENTINEL);
  let bare;
  await loadPage("/?no-clipboard");
  try {
    ok(await ev(`navigator.clipboard === undefined`), "копирование без Clipboard API", "в странице остался navigator.clipboard");
    await openScenario(scenario);
    bare = await fallbackCopy(scenario, "копирование без Clipboard API");
  } finally {
    await loadPage("/");
  }
  sameText(await waitFor(async () => { const text = await clipboard(); return text !== SENTINEL && text; }, "Ctrl+C не изменил буфер"), bare, "копирование без Clipboard API", "Ctrl+C после выделения: в буфере не показанный текст");
} catch (error) {
  fault("запасной путь копирования", `тест прерван: ${error.message}`);
}
markPhase("fallback");

// --- Предел длины промпта ---------------------------------------------------------------------------------------

try {
  const limit = data.limit;
  ok(Number.isInteger(limit) && limit > 0, "предел длины", `в данных страницы нет предела: ${show(limit)}`);
  const scenario = scenarios.find((s) => s.params.some((p) => p.option?.some((o) => o.input !== undefined)));
  const i = scenario.params.findIndex((p) => p.option?.some((o) => o.input !== undefined));
  const index = scenario.params[i].option.findIndex((o) => o.input !== undefined);
  const where = `предел длины ${scenario.id}`;
  const input = `${field(scenario, i)} .extra-input`;
  const reset = `#${scenario.id} [data-action="reset"]`;
  const counter = () => ev(`(() => {
    const meta = document.querySelector(${show(`#${scenario.id} .meta`)});
    const probe = Object.assign(document.createElement("i"), { style: "color: var(--warn); background-color: var(--warn-wash)" });
    document.body.append(probe);
    const want = getComputedStyle(probe);
    const result = { over: meta.classList.contains("is-over"), text: meta.textContent, tinted: getComputedStyle(meta).color === want.color && getComputedStyle(meta).backgroundColor === want.backgroundColor };
    probe.remove();
    return result;
  })()`);
  await ev(`window.__notices = 0;
    new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach((n) => {
      if (n.classList?.contains("warn") && n.textContent.includes("длиннее")) window.__notices += 1;
    }))).observe(document.querySelector(".toasts"), { childList: true })`);
  const announced = async (phase, expected, action) => {
    await ev(`window.__notices = 0`);
    await action();
    const got = await ev(`window.__notices`);
    ok(got === expected, `${where} ${phase}`, `объявлений о превышении ${got}, ожидалось ${expected} (одно при каждом пересечении предела, без повтора на каждый символ)`);
  };
  const exceed = async (extra) => {
    await type(input, "а".repeat(limit + 100 + extra));
    return waitFor(async () => { const c = await counter(); return c.over && c; }, "пометка о превышении предела не появилась");
  };
  const within = async () => {
    await type(input, "а");
    return waitFor(async () => { const c = await counter(); return !c.over && c; }, "пометка осталась при тексте в пределах");
  };
  const digits = (text) => text.replace(/\D/g, "");

  await openScenario(scenario);
  await applyStates(scenario, defaultStates(scenario));
  ok(!(await counter()).over, where, "пометка есть у промпта по умолчанию");
  await choose(scenario, i, index);
  for (const scheme of ["light", "dark"]) {
    await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: scheme }] });
    let long;
    await announced(scheme, scheme === "light" ? 1 : 0, async () => { long = await exceed(scheme === "dark" ? 1 : 0); });
    ok(digits(long.text).endsWith(String(limit)), `${where} (${scheme})`, `в пометке нет предела ${limit}: ${show(long.text)}`);
    ok(long.tinted, `${where} (${scheme})`, "пометка не окрашена цветами предупреждения (--warn, --warn-wash)");
    ok((await shownText(scenario)).length > limit, where, "текст не превышает предел: проверка не проверяет превышение");
  }
  await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  ok(await ev(`document.querySelector(".toasts").matches('[role="status"][aria-live="polite"]')`), where, "область уведомлений не объявляется для чтения с экрана");
  const longText = await shownText(scenario);
  sameText(await copy(scenario), longText, where, "в буфере не тот текст, что показан, при превышении");
  sameText((await download(scenario)).text, longText, where, "в файле не тот текст, что показан, при превышении");
  totalDownloads += 1;
  let short;
  await announced("возврат в предел", 0, async () => { short = await within(); });
  ok(!/больше/.test(short.text) && !short.tinted, where, `в пределах счетчик похож на пометку: ${show(short.text)}`);
  ok((await shownText(scenario)).length <= limit, where, "текст в пределах длиннее предела");
  await announced("повторное превышение", 1, () => exceed(2));
  await announced("сброс", 0, async () => {
    await click(reset);
    await waitFor(async () => !(await counter()).over, "пометка осталась после сброса");
  });
  await choose(scenario, i, index);
  await announced("превышение после сброса", 1, () => exceed(3));
  await click(reset);
} catch (error) {
  fault("предел длины", `тест прерван: ${error.message}`);
}
markPhase("limit");
await takeViolations();

ok(totalDownloads === scenarios.length * 2 + 1, "скачивания", `выполнено ${totalDownloads} скачиваний, ожидалось ${scenarios.length * 2 + 1}`);
ok(externalRequests.length === 0, "сеть", `внешние запросы со страницы:\n    ${externalRequests.join("\n    ")}`);
ok(violations.length === 0, "CSP", `нарушения политики страницы:\n    ${violations.join("\n    ")}`);
ok(pageErrors.length === 0, "консоль", `ошибки на странице:\n    ${pageErrors.join("\n    ")}`);

const totalMs = Date.now() - started;
const seconds = (totalMs / 1000).toFixed(1);
const printTimings = (stream) => {
  const sum = phases.reduce((acc, [, ms]) => acc + ms, 0);
  const parts = phases.map(([name, ms]) => `${name}=${ms}`).join(" ");
  stream(`smoke: фазы (мс): ${parts} sum=${sum} total=${totalMs}`);
};
if (failures.length) {
  console.error(`smoke: ПРОВАЛ, ${failures.length} из ${checks} проверок:`);
  for (const message of failures.slice(0, SHOWN)) console.error(`  ${message}`);
  if (failures.length > SHOWN) console.error(`  ... и еще ${failures.length - SHOWN}`);
  printTimings(console.error);
  const tail = chromeStderr().trim();
  if (tail) console.error(`smoke: stderr Chrome:\n${tail}`);
  console.error(`smoke: ${seconds} с`);
  finish(1);
} else {
  console.log(`smoke: страница работает: проверок ${checks}, сценариев ${scenarios.length}, случаев воспроизведено ${driven} из ${cases.length}, скачиваний ${totalDownloads}, ${seconds} с`);
  if (showTimings || totalMs > 15_000) printTimings(console.log);
  finish(0);
}
