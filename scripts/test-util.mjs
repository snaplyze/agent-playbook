// Общие помощники для scripts/parity.mjs и scripts/smoke.mjs: чтение файлов, сравнение строк,
// разбор и проверка целостности (version/count/scenarios/sha256) файла cases.json.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function readText(path, die) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    return die(`${path}: не прочитать (${error.code ?? error.message})`);
  }
}

// Индекс первого различия в единицах UTF-16 (как у slice и индексов строк), до длины большей строки.
export function firstDifference(a, b) {
  const shared = Math.min(a.length, b.length);
  let i = 0;
  while (i < shared && a[i] === b[i]) i += 1;
  return i;
}

export const around = (text, at) => JSON.stringify(text.slice(Math.max(0, at - 30), at + 50));

export const stableJson = (value) => Array.isArray(value)
  ? `[${value.map(stableJson).join(",")}]`
  : value && typeof value === "object"
    ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`
    : JSON.stringify(value);

// Читает cases.json, проверяет формат манифеста, хеш sha256 и согласованность карты scenarios со случаями.
export function loadCases(casesPath, die) {
  let payload;
  try {
    payload = JSON.parse(readText(casesPath, die));
  } catch (error) {
    die(`${casesPath}: не разбирается как JSON: ${error.message}`);
  }
  if (!payload || payload.version !== 1 || !Array.isArray(payload.cases) || payload.count !== payload.cases.length) {
    die(`${casesPath}: нужен cases.json с манифестом version/count/scenarios/sha256 и полным набором случаев`);
  }
  const cases = payload.cases;
  if (!cases.length) die(`${casesPath}: нет ни одного случая`);
  if (!payload.scenarios || typeof payload.scenarios !== "object" || Array.isArray(payload.scenarios)) {
    die(`${casesPath}: в манифесте нет карты scenarios`);
  }
  const digest = createHash("sha256").update(stableJson(cases)).digest("hex");
  if (payload.sha256 !== digest) die(`${casesPath}: хеш случаев не совпадает с манифестом; файл изменен или усечен`);
  const perScenario = new Map();
  cases.forEach((item, i) => {
    if (!item || typeof item.id !== "string" || !Array.isArray(item.states) || typeof item.expected !== "string") {
      die(`${casesPath}, случай ${i}: нужны id (строка), states (массив) и expected (строка)`);
    }
    perScenario.set(item.id, (perScenario.get(item.id) ?? 0) + 1);
  });
  const manifestIds = Object.keys(payload.scenarios);
  if (manifestIds.length !== perScenario.size || manifestIds.some((id) => payload.scenarios[id] !== perScenario.get(id))) {
    die(`${casesPath}: карта scenarios в манифесте не совпадает со случаями`);
  }
  return { payload, cases, perScenario };
}

// Проверяет, что cases.json покрывает ровно те же сценарии, что есть на странице.
export function checkScenarioCoverage(casesPath, loaded, scenarioIds, die) {
  const known = new Set(scenarioIds);
  const { payload, perScenario } = loaded;
  const extra = [...perScenario.keys()].filter((id) => !known.has(id));
  if (extra.length) die(`${casesPath}: неизвестные сценарии ${extra.join(", ")}; на странице: ${scenarioIds.join(", ")}`);
  const uncovered = scenarioIds.filter((id) => !perScenario.has(id));
  if (uncovered.length) die(`${casesPath}: нет случаев для сценариев страницы: ${uncovered.join(", ")}`);
  const manifestIds = Object.keys(payload.scenarios);
  if (manifestIds.length !== known.size || manifestIds.some((id) => !known.has(id))) {
    die(`${casesPath}: манифест перечисляет не те сценарии: ${manifestIds.join(", ")}`);
  }
}
