// Сверка страницы со сборкой: все встроенные скрипты страницы компилируются и перечислены в политике CSP по хешу, а
// логика сборки текста даёт тот же текст, что build.py. Модель сценария строится так же, как на странице: из данных
// и текста <pre>. Запуск, как в CI (<tmp> — каталог вне репозитория):
//   python3 scripts/build.py --check --site <tmp>/site --parity-cases <tmp>/cases.json
//   node scripts/parity.mjs <tmp>/site/index.html <tmp>/cases.json
// Случаи: все параметры по умолчанию; каждый вариант каждого параметра при остальных по умолчанию (с вводом,
// в том числе с разными пробельными символами); полный перебор сочетаний, где их мало; все параметры не по умолчанию.
import { createHash } from "node:crypto";
import vm from "node:vm";
import { around, checkScenarioCoverage, firstDifference, loadCases, readText } from "./test-util.mjs";

const SHOWN = 10; // сколько расхождений печатать подробно

function die(message) {
  console.error(`parity: ${message}`);
  process.exit(1);
}

const [pagePath, casesPath] = process.argv.slice(2);
if (!pagePath || !casesPath) die("запуск: node scripts/parity.mjs <страница index.html> <cases.json>");

const page = readText(pagePath, die);

// Разбор атрибутов тега независимо от порядка и регистра; булевы атрибуты получают "".
function parseAttributes(raw) {
  const attrs = {};
  for (const match of raw.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return attrs;
}
const tagAttributes = (tag) => parseAttributes(tag.replace(/^<\w+\b/, "").replace(/\/?>$/, ""));

// Встроенные скрипты и стили: один проход, чтобы <!-- ... --> игнорировались, а <!-- внутри JS/CSS не трогались.
const scripts = [];
const styles = [];
let firstCode = -1;
for (const match of page.matchAll(/<!--[\s\S]*?-->|<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
  const [, tagName, attrs, code] = match;
  if (!tagName) continue;
  if (firstCode < 0) firstCode = match.index;
  const tag = tagName.toLowerCase();
  const parsed = parseAttributes(attrs);
  if ("src" in parsed) die(`<${tag}> с атрибутом src не допускается`);
  if (tag === "style") {
    if ("type" in parsed) die(`<style type=${JSON.stringify(parsed.type)}> не допускается`);
    styles.push({ code, label: `<style #${styles.length + 1}>` });
    continue;
  }
  const id = parsed.id;
  const type = (parsed.type ?? "").trim().toLowerCase();
  const label = `<script #${scripts.length + 1}${id ? ` id="${id}"` : ""}>`;
  if (!["", "text/javascript", "application/javascript", "application/json"].includes(type)) {
    die(`${label}: неподдерживаемый type=${JSON.stringify(type)}`);
  }
  scripts.push({ code, id, type, label });
}
const executable = scripts.filter((s) => s.type !== "application/json");
if (!executable.length) die(`${pagePath}: нет ни одного исполняемого встроенного скрипта`);
if (!styles.length) die(`${pagePath}: нет ни одного встроенного <style>`);
const broken = [];
for (const script of executable) {
  try {
    new vm.Script(script.code, { filename: script.label });
  } catch (error) {
    broken.push(`${script.label}: синтаксическая ошибка: ${error.message}\n${String(error.stack).split("\n").slice(0, 4).join("\n")}`);
  }
}
if (broken.length) die(broken.join("\n"));

// Политика CSP: каждый встроенный исполняемый скрипт и стиль указан хешем, лишних директив и источников нет.
// Разметка без комментариев и тел <script>/<style> (с сохранением смещений) исключает ложные совпадения <meta>/<head>.
const markupOnly = page.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, (m) => " ".repeat(m.length));
if (/<(?:script|style)\b/i.test(markupOnly)) die(`${pagePath}: незакрытый или некорректный тег <script>/<style>`);
const htmlUnescape = (value) => value
  .replaceAll("&#x27;", "'").replaceAll("&#39;", "'").replaceAll("&quot;", "\"")
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const cspTag = [...markupOnly.matchAll(/<meta\b[^>]*>/gi)]
  .find((match) => tagAttributes(match[0])["http-equiv"]?.toLowerCase() === "content-security-policy") ?? die(`${pagePath}: нет <meta http-equiv="Content-Security-Policy">`);
const policy = htmlUnescape(tagAttributes(cspTag[0]).content ?? "");
if (!policy) die(`${pagePath}: у <meta http-equiv="Content-Security-Policy"> нет content`);
if (htmlUnescape(tagAttributes('<meta content="default-src &#x27;none&#x27;" http-equiv="Content-Security-Policy">').content ?? "") !== "default-src 'none'") {
  die("CSP: разбор meta зависит от порядка атрибутов");
}
// Политика действует только на то, что идет после нее: <meta> стоит в <head> раньше любого скрипта и стиля.
const metaAt = cspTag.index;
const headStart = markupOnly.search(/<head\b/i);
const headEnd = markupOnly.search(/<\/head\s*>/i);
if (headStart < 0 || headEnd < 0 || metaAt < headStart || metaAt > headEnd || firstCode < 0 || metaAt > firstCode) {
  die("CSP: <meta> должен стоять в <head> раньше первого <script> и <style>");
}
if (/unsafe-/i.test(policy)) die(`CSP разрешает небезопасное: ${policy}`);
const directives = new Map();
for (const rawPart of policy.split(";")) {
  const part = rawPart.trim();
  if (!part) continue;
  const [name, ...vals] = part.split(/\s+/);
  const key = name.toLowerCase();
  if (directives.has(key)) die(`CSP: дублируется директива ${key}: ${policy}`);
  directives.set(key, vals);
}
const expectedDirectives = ["default-src", "script-src", "style-src", "img-src", "base-uri", "form-action"];
const extraDirectives = [...directives.keys()].filter((k) => !expectedDirectives.includes(k));
const missingDirectives = expectedDirectives.filter((k) => !directives.has(k));
if (extraDirectives.length || missingDirectives.length) {
  die(`CSP: неверный набор директив (лишние: ${extraDirectives.join(", ") || "нет"}, нет: ${missingDirectives.join(", ") || "нет"}): ${policy}`);
}
const exactSources = (name, expected) => {
  const actual = directives.get(name);
  if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) {
    die(`CSP: ${name} = ${actual.join(" ")}, ожидалось ${expected.join(" ")}`);
  }
};
exactSources("default-src", ["'none'"]);
exactSources("img-src", ["data:"]);
exactSources("base-uri", ["'none'"]);
exactSources("form-action", ["'none'"]);
const hash = (code) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`;
const checkHashSet = (directive, items, kind) => {
  const expected = new Set(items.map((item) => hash(item.code)));
  const actual = directives.get(directive);
  const actualSet = new Set(actual);
  if (actual.length !== actualSet.size) die(`CSP: повторяющиеся источники в ${directive}: ${policy}`);
  if (actualSet.size !== expected.size || [...expected].some((h) => !actualSet.has(h))) {
    die(`CSP: ${directive} не совпадает с хешами ${kind} (${actualSet.size} в политике, ${expected.size} в странице): ${policy}`);
  }
};
checkHashSet("script-src", executable, "скриптов");
checkHashSet("style-src", styles, "стилей");

const logic = scripts.find((s) => s.id === "logic")?.code ?? die(`${pagePath}: нет скрипта <script id="logic">`);
const dataText = scripts.find((s) => s.id === "data")?.code ?? die(`${pagePath}: нет данных <script id="data">`);
let data;
try {
  data = JSON.parse(dataText);
} catch (error) {
  die(`${pagePath}: данные страницы не разбираются как JSON: ${error.message}`);
}
const loaded = loadCases(casesPath, die);
const { cases } = loaded;
const { model: modelOf, compose } = vm.runInNewContext(`${logic}\nplaybook`, {}, { filename: "<script id=\"logic\">" });

// Текст по умолчанию каждого сценария — содержимое его <pre>, как его читает страница (textContent). В разметке
// экранированы только <, > и &; любая другая сущность значила бы, что разбор здесь разошелся с браузером.
const unescape = (text) => text.replace(/&(lt|gt|amp);|&[#\w]+;/g, (entity, name) => ({ lt: "<", gt: ">", amp: "&" })[name] ?? die(`<pre>: неожиданная сущность ${entity}`));
const noComments = page.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, (m, tag) => tag ? m : "");
const texts = new Map();
for (const [, secAttrs, body] of noComments.matchAll(/<section\b([^>]*)>([\s\S]*?)<\/section\s*>/gi)) {
  const sa = parseAttributes(secAttrs);
  if (!(sa.class ?? "").split(/\s+/).includes("scenario")) continue;
  if (!sa.id) die(`${pagePath}: у <section class="scenario"> нет id`);
  if (texts.has(sa.id)) die(`${pagePath}: дублируется <section class="scenario" id="${sa.id}">`);
  const preMatch = [...body.matchAll(/<pre\b([^>]*)>([\s\S]*?)<\/pre\s*>/gi)]
    .find(([, preAttrs]) => (parseAttributes(preAttrs).class ?? "").split(/\s+/).includes("prompt"));
  if (!preMatch) die(`${pagePath}: у <section class="scenario" id="${sa.id}"> нет <pre class="prompt">`);
  texts.set(sa.id, unescape(preMatch[2].replace(/^\n/, ""))); // браузер отбрасывает один перевод строки сразу после <pre>
}
if (texts.size !== data.scenarios.length) {
  die(`${pagePath}: на странице ${texts.size} разделов .scenario, а в данных ${data.scenarios.length}`);
}
const models = new Map(data.scenarios.map((scenario) => {
  const text = texts.get(scenario.id) ?? die(`${pagePath}: у сценария ${scenario.id} нет <pre> с текстом`);
  return [scenario.id, { model: modelOf(scenario, text), text }];
}));
if (!models.size) die(`${pagePath}: на странице нет сценариев`);
checkScenarioCoverage(casesPath, loaded, [...models.keys()], die);

function checkLines(model, result, where) {
  const { lines, first, text } = result;
  if (!model.params.length) {
    return lines.length === 0 && first === 0 ? null : `${where}: без параметров ожидались lines=[], first=0`;
  }
  if (lines.length !== model.params.length) return `${where}: lines.length=${lines.length}, параметров ${model.params.length}`;
  const slice = text.split("\n").slice(first, first + lines.length);
  if (slice.length !== lines.length || slice.some((line, i) => line !== lines[i])) {
    return `${where}: compose().lines/first=${first} расходятся со строками текста`;
  }
  return null;
}
let failed = 0;
let defaultsFailed = 0;
// Состояния по умолчанию из данных дают текст, который страница показывает без JS.
for (const [id, { model, text }] of models) {
  let result;
  try {
    result = compose(model, model.defaults, data.missing);
  } catch (error) {
    result = { text: `<ошибка: ${error.message}>`, lines: [], first: -1 };
  }
  if (result.text !== text) {
    defaultsFailed += 1;
    const at = firstDifference(result.text, text);
    console.error(`${id}: состояния по умолчанию из данных дают другой текст, чем <pre> (с позиции ${at}):\n  данные: ${around(result.text, at)}\n  <pre>:  ${around(text, at)}`);
  } else {
    const lineError = checkLines(model, result, `${id} (по умолчанию)`);
    if (lineError) { defaultsFailed += 1; console.error(lineError); }
  }
}
for (const { id, states, expected } of cases) {
  const { model } = models.get(id);
  if (states.length !== model.params.length) die(`${casesPath}: у случая ${id} ${states.length} состояний, параметров ${model.params.length}`);
  let result;
  try {
    result = compose(model, states, data.missing);
  } catch (error) {
    result = { text: `<ошибка: ${error.message}>`, lines: [], first: -1 };
  }
  const lineError = result.text === expected ? checkLines(model, result, `${id} ${JSON.stringify(states)}`) : null;
  if (result.text !== expected || lineError) {
    failed += 1;
    if (failed <= SHOWN) {
      if (lineError) console.error(lineError);
      else {
        const at = firstDifference(result.text, expected);
        console.error(`${id} ${JSON.stringify(states)}: расхождение с позиции ${at} (длина страницы ${result.text.length}, build.py ${expected.length}):\n  страница: ${around(result.text, at)}\n  build.py: ${around(expected, at)}`);
      }
    }
  }
}
if (failed > SHOWN) console.error(`... и еще ${failed - SHOWN} расхождений`);
console.log(`сверка страницы с build.py: ${cases.length - failed}/${cases.length} совпадают (и ${models.size} текстов по умолчанию); скриптов проверено: ${executable.length}; сценариев: ${models.size}`);
process.exit(failed || defaultsFailed ? 1 : 0);
