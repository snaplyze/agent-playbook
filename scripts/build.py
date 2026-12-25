#!/usr/bin/env python3
"""Сборка самодостаточных промптов, таблиц README и страницы GitHub Pages из src/.

  python3 scripts/build.py                собрать prompts/ и таблицы README
  python3 scripts/build.py --check        проверить, что все собрано из src/, и прогнать проверки; ничего не пишет
  python3 scripts/build.py --site _site   дополнительно собрать страницу в каталог _site

Полная проверка, как в CI (<tmp> — каталог вне репозитория): --check --site <tmp>/site --parity-cases <tmp>/cases.json,
затем node scripts/parity.mjs <tmp>/site/index.html <tmp>/cases.json и node scripts/smoke.mjs <tmp>/site/index.html <tmp>/cases.json.
"""
import sys

# Вывод всегда в UTF-8, непредставимое — экранируется: в локали C кириллица иначе роняет print (UnicodeEncodeError).
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="backslashreplace")
if sys.version_info < (3, 11):  # до импорта: tomllib появился в 3.11
    sys.exit(f"build: нужен Python 3.11 или новее (модуль tomllib), запущен {sys.version.split()[0]}")

import argparse
import base64
import functools
import hashlib
import html
from html.parser import HTMLParser
import importlib.util
import itertools
import json
import math
import os
import re
import tomllib
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
PROMPTS = ROOT / "prompts"
README = ROOT / "README.md"
PAGE = ROOT / "scripts" / "page"  # исходники страницы: разметка с метками, стили, логика сборки текста, интерфейс
REPO = "snaplyze/agent-playbook"
PARAMS, RULES = "{{ПАРАМЕТРЫ}}", "{{ПРАВИЛА}}"
PROMPT_LIMIT = 20000  # символов: промпт отправляется одним сообщением
# Пустое обязательное значение: агент должен спросить, а не взять пример из подсказки поля.
MISSING = "<не указано: спроси владельца, не угадывай>"
# Пробельные символы ввода: Юникодный White_Space, разделители C0 (\x1c-\x1f) и U+FEFF (его считает пробелом JS).
# Тело класса символов, одно и то же для re и для RegExp страницы: render_site подставляет его в скрипт
# страницы на место @WHITESPACE@, поэтому clean здесь и clean там не расходятся.
WHITESPACE = r"\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
SPACES = re.compile(f"[{WHITESPACE}]+")

# Промпты описывают возможности по сути: без названий клиентов, расширений, моделей и версий.
# Проверяется только src/: промпты и страница собраны из него. Список неполон по природе — это страховка, а не
# замена внимания. Решения по спорным случаям:
#  - кириллицей запрещены только формы, не совпадающие с обычными словами («Клод», «Копилот», «ЧатГПТ»);
#    «курсор», «кодекс», «сонет», «опус», «лама» — обычные слова, их названия клиентов и моделей латиницей ловятся;
#  - «Zed» запрещен только с заглавной буквы (редактор); «zed» строчными — не отдельное слово русского текста,
#    но и не имя клиента в тексте промпта, поэтому не запрещен;
#  - «$goal», «$skill-name» (строчные, как вызов навыка) запрещены, переменные окружения («$HOME», «$RUNNER_TEMP»)
#    и числа с «$» — нет; строчные переменные оболочки в тексте называй заглавными или пиши <tmp>;
#  - номер версии «1.2.3» запрещен, а четыре числа через точку («10.0.0.1») — нет: так записан IPv4-адрес
#    (версия из четырех частей тоже пройдет); дата с годом из четырех цифр («14.10.2026») не совпадает.
FORBIDDEN = [re.compile(pattern, re.I) for pattern in (
    r"\b(?:codex|claude|cursor|gemini|copilot|windsurf|aider|cline|roo|jules|opencode|antigravity|devin|augment|kiro|junie"
    r"|openai|anthropic|chatgpt|deepseek|mistral|qwen|grok|llama|sonnet|opus|haiku|jetbrains|intellij|vscode|plugins?)\b",
    r"\bgpt", r"(?-i:\bZed\b)", r"\bvs[\s-]?code\b", r"\bvisual studio\b",
    r"\b(?:клод|копайлот|копилот|джемини|виндсерф|антропик|опен\s?эй\s?ай|чат[\s-]?gpt"
    r"|чат[\s-]?джи[\s-]?пи[\s-]?ти|джи[\s-]?пи[\s-]?ти)\w*",
    r"\borchestration:", r"(?-i:\$[a-z][a-z0-9-]*\b)", r"create_goal", r"(?<![\w/-])/goal\b",
    r"policy-version", r"unified-agent-policy", r"\bv\d+\b",
    r"(?<![\d.])\d+\.\d+\.\d{1,3}\b(?!\.\d)",  # номер версии
    r"редакци\w*\s+\d", r"плагин",
)]
# Проверка самого списка: (текст, должен ли он быть запрещен).
FORBIDDEN_SAMPLES = [
    ("Клод", True), ("у Клода", True), ("ChatGPT", True), ("GPT-4o", True), ("чат-джи-пи-ти", True),
    ("Sonnet", True), ("Opus", True), ("Llama", True), ("VS Code", True), ("plugin", True), ("плагин", True),
    ("Cursor", True), ("CLAUDE.md", True), ("Zed", True), ("OpenCode", True), ("`$goal`", True), ("версия 3.11.4", True), ("v2", True),
    ("$HOME/x", False), ("$RUNNER_TEMP", False), ("10.0.0.1", False), ("192.168.1.10.", False),
    ("14.10.2026", False), ("курсор", False), ("кодекс", False), ("zed", False), ("organized", False),
    ("Python 3.11+", False),
]
# Ячейка Markdown-таблицы: (вход, ожидаемый текст). Таблицы README не должны ломаться от данных.
CELL_SAMPLES = [
    ("обычный", "обычный"),
    ("a | b", r"a \| b"),
    ("a\nb", "a b"),
    ("a\r\nb", "a b"),
    ("[a]", r"\[a\]"),
    ("a\\b", r"a\\b"),
]


def fail(message):
    sys.exit(f"build: {message}")


def read(path):
    """Текст файла в UTF-8; ошибка чтения — сообщение, а не трассировка."""
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        fail(f"{path.relative_to(ROOT)}: файл не в UTF-8")
    except OSError as error:
        fail(f"{path.relative_to(ROOT)}: {error.strerror or error}")


def write(path, text):
    """Записывает текст в UTF-8 с LF, создавая родительский каталог; ошибка записи — fail, а не трассировка."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")
    except OSError as error:
        fail(f"{path}: {error.strerror or error}")


# --- Модель: сценарии, параметры, сборка текста -------------------------------------------------

# Схема scenarios.toml. Белый список ключей: новое поле добавляй сюда вместе с кодом, который его читает.
SCENARIO_KEYS = {"file", "name", "when", "result", "never", "param"}
OPTION_PARAM_KEYS = {"key", "help", "option"}
CHOICES_PARAM_KEYS = {"key", "help", "choices", "default", "all", "none", "some"}
OPTION_KEYS = {"label", "line", "input"}
FILE_NAME = re.compile(r"(\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md")


def check_keys(table, allowed, where):
    extra = sorted(set(table) - allowed)
    if extra:
        fail(f"{where}: неизвестные ключи {', '.join(f'«{key}»' for key in extra)}; "
             f"допустимы {', '.join(f'«{key}»' for key in sorted(allowed))}")


def string_field(table, key, where):
    if key not in table:
        fail(f"{where}: нет поля «{key}»")
    if not isinstance(table[key], str) or not table[key].strip():
        fail(f"{where}: поле «{key}» должно быть непустой строкой")
    return table[key]


def string_list(table, key, where):
    values = table.get(key)
    if key not in table:
        fail(f"{where}: нет поля «{key}»")
    if not isinstance(values, list) or not values or not all(isinstance(v, str) and v.strip() for v in values):
        fail(f"{where}: поле «{key}» должно быть непустым списком непустых строк")
    repeated = sorted({v for v in values if values.count(v) > 1})
    if repeated:
        fail(f"{where}: в поле «{key}» повторяются {', '.join(f'«{v}»' for v in repeated)}")
    return values


def single_line(where, key, *values):
    """Строка параметра в промпте — одна строка: страница находит раздел параметров и подсвечивает строки по номерам."""
    if any("\n" in value or "\r" in value for value in values):
        fail(f"{where}: поле «{key}» не должно содержать перевод строки")


def table_list(parent, key, where):
    items = parent.get(key, [])
    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        fail(f"{where}: «{key}» должно быть массивом таблиц [[...]]")
    return items


def validate_param(where, param):
    kinds = [kind for kind in ("option", "choices") if kind in param]
    if len(kinds) != 1:
        fail(f"{where}: нужно ровно одно из «option» (выбор одного) и «choices» (выбор нескольких)")
    check_keys(param, CHOICES_PARAM_KEYS if kinds[0] == "choices" else OPTION_PARAM_KEYS, where)
    string_field(param, "help", where)
    if kinds[0] == "choices":
        string_list(param, "choices", where)
        if param.get("default") not in ("all", "none"):
            fail(f"{where}: поле «default» должно быть «all» или «none»")
        for key in ("all", "none", "some"):
            single_line(where, key, string_field(param, key, where))
        single_line(where, "choices", *param["choices"])
        return
    options = table_list(param, "option", where)
    if not options:
        fail(f"{where}: нет вариантов")
    for number, option in enumerate(options, 1):
        label = option.get("label")
        place = f"{where}, вариант «{label}»" if isinstance(label, str) else f"{where}, вариант №{number}"
        check_keys(option, OPTION_KEYS, place)
        string_field(option, "label", place)
        line = string_field(option, "line", place)
        single_line(place, "line", line)
        if "input" in option:
            string_field(option, "input", place)
            if number == 1:
                fail(f"{place}: первый вариант — значение по умолчанию, он не может требовать ввода")
        if ("{input}" in line) != ("input" in option):
            fail(f"{place}: {{input}} и поле input должны быть вместе")


@functools.cache
def page_source():
    """Исходники страницы: имя файла в scripts/page/ → текст."""
    return {name: read(PAGE / name) for name in ("page.html", "page.css", "logic.js", "app.js")}


def load():
    """Читает src/, проверяет схему и возвращает (сценарии, текст общих правил)."""
    try:
        data = tomllib.loads(read(SRC / "scenarios.toml"))
    except tomllib.TOMLDecodeError as error:
        fail(f"scenarios.toml: {error}")
    check_keys(data, {"scenario"}, "scenarios.toml")
    items = table_list(data, "scenario", "scenarios.toml")
    if not items:
        fail("scenarios.toml: нет ни одного [[scenario]]")
    rules = read(SRC / "rules.md")
    scenarios, owners = [], {}
    for number, item in enumerate(items, 1):
        file = item.get("file")
        where = f"scenarios.toml, сценарий {file}" if isinstance(file, str) else f"scenarios.toml, сценарий №{number}"
        check_keys(item, SCENARIO_KEYS, where)
        for key in ("file", "name", "when", "result", "never"):
            string_field(item, key, where)
        match = FILE_NAME.fullmatch(file)
        if not match:
            fail(f"{where}: имя файла должно быть вида NN-имя.md: две цифры, дефис, имя из латинских строчных букв, "
                 f"цифр и дефисов")
        num, sid = match.groups()
        for kind, value in (("file", file), ("num", num), ("id", sid)):
            if (kind, value) in owners:
                fail(f"{where}: {kind} «{value}» уже занят сценарием {owners[kind, value]}")
            owners[kind, value] = file
        params = table_list(item, "param", where)
        keys = []
        for position, param in enumerate(params, 1):
            key = param.get("key")
            place = f"{where}, параметр «{key}»" if isinstance(key, str) else f"{where}, параметр №{position}"
            single_line(place, "key", string_field(param, "key", place))
            if key in keys:
                fail(f"{place}: имя параметра повторяется")
            keys.append(key)
            validate_param(place, param)
        scenarios.append(dict(item, id=sid, num=num, params=params))
    reserved = set(re.findall(r"""(?<![\w-])id=["']([^"'@{]+)""", "".join(page_source().values())))  # id служебных элементов страницы
    for s in scenarios:
        # Страница строит id вида «<id>», «<id>-title», «<id>-0-label»…: id сценария не должен совпасть с чужим
        # id (служебным или другого сценария) и не должен быть его началом или продолжением через дефис.
        others = reserved | {o["id"] for o in scenarios if o is not s}
        clash = [o for o in sorted(others) if s["id"] == o or s["id"].startswith(o + "-") or o.startswith(s["id"] + "-")]
        if clash:
            fail(f"scenarios.toml, сценарий {s['file']}: id «{s['id']}» пересекается с id «{clash[0]}» на странице; "
                 f"переименуй файл")
    listed = {s["file"] for s in scenarios}
    present = {path.name for path in (SRC / "scenarios").glob("*.md")}
    if listed != present:
        fail(f"src/scenarios/ и scenarios.toml расходятся: {sorted(listed ^ present)}")
    for scenario in scenarios:
        source = read(SRC / "scenarios" / scenario["file"])
        for token in (PARAMS, RULES):
            if source.count(token) != 1:
                fail(f"src/scenarios/{scenario['file']}: {token} должен встречаться ровно один раз")
        if not re.search(f"^{re.escape(PARAMS)}$", source, re.M):
            fail(f"src/scenarios/{scenario['file']}: {PARAMS} должен стоять отдельной строкой")
        scenario.update(source=source, text=source.replace(RULES, rules.strip()))
    return scenarios, rules


def default_state(param):
    if "choices" in param:
        return {"picked": list(param["choices"]) if param["default"] == "all" else []}
    return {"index": 0}


def clean(value):
    """Ввод пользователя: подряд идущие пробельные символы — один пробел, по краям пробелов нет."""
    return SPACES.sub(" ", value).strip(" ")


def param_text(param, state):
    """Строка параметра в промпте. Та же логика повторена в paramText на странице."""
    if "choices" in param:
        selected = [c for c in param["choices"] if c in state["picked"]]
        rest = [c for c in param["choices"] if c not in selected]
        template = param["none"] if not selected else param["all"] if not rest else param["some"]
        return (template.replace("{all}", ", ".join(param["choices"]))
                .replace("{selected}", ", ".join(selected)).replace("{rest}", ", ".join(rest)))
    option = param["option"][state["index"]]
    text = option["line"]
    if "input" in option:
        text = text.replace("{input}", clean(state.get("input", "")) or MISSING)
    return text


def params_block(scenario, states=None):
    if not scenario["params"]:
        return ""
    states = states or [default_state(param) for param in scenario["params"]]
    lines = [f"- {param['key']}: {param_text(param, state)}" for param, state in zip(scenario["params"], states)]
    return "## Параметры\n" + "\n".join(lines)


def split(scenario):
    """Текст до и после раздела параметров; страница собирает промпт так же."""
    if not scenario["params"]:
        return re.sub(rf"{re.escape(PARAMS)}\n?\n?", "", scenario["text"], count=1), ""
    return scenario["text"].split(PARAMS)


def assemble(scenario, states=None):
    before, after = split(scenario)
    return before + params_block(scenario, states) + after


# --- Случаи для проверок: сверка страницы с Python и предел длины ------------------------------

FULL_LIMIT = 100  # полный перебор сочетаний вариантов параметров, пока их не больше
# Пробельные символы во вводе: NBSP, табуляция, перевод строки, U+FEFF, U+0085, U+001C.
SPACE_PROBES = ("\u00a0", "\t", "\n", "\ufeff", "\x85", "\x1c")


def filled_input(index):
    """Ввод со своим номером параметра: общее состояние ввода у двух параметров дало бы чужое значение."""
    return f"  значение {index}   $& из поля "


def param_variants(param, index, thorough):
    """Состояния одного параметра: каждый вариант, у варианта с вводом — заполненный и пустой ввод (при thorough
    еще ввод с каждым пробельным символом по краям и внутри и ввод из одних пробельных символов); для множественного
    выбора — пустой, полный и два частичных набора."""
    if "choices" in param:
        picked = ([], param["choices"], param["choices"][:1], param["choices"][1:])
        return [{"picked": list(p)} for p in picked]
    variants = []
    for position, option in enumerate(param["option"]):
        inputs = [""]
        if "input" in option:
            inputs = [filled_input(index), ""]
            if thorough:
                inputs += [f"{c}ввод{c}{c}значение{c}" for c in SPACE_PROBES] + ["".join(SPACE_PROBES)]
        variants += [{"index": position, "input": value} for value in inputs]
    return variants


def contrast_state(param, index):
    """Состояние, отличное от состояния по умолчанию: последний вариант и его ввод."""
    if "choices" in param:
        return {"picked": param["choices"][1:] if param["default"] == "all" else param["choices"][:1]}
    position = len(param["option"]) - 1
    option = param["option"][position]
    return {"index": position, "input": filled_input(index) if "input" in option else ""}


def variant_states(scenario):
    """Наборы состояний параметров сценария:
    1) все по умолчанию; 2) каждый вариант каждого параметра при остальных по умолчанию (с вводом и пробельными
    символами); 3) полный перебор сочетаний, если их не больше FULL_LIMIT; 4) все параметры не по умолчанию сразу
    и худшее по длине сочетание вариантов (чтобы предел PROMPT_LIMIT проверялся и при >FULL_LIMIT сочетаний)."""
    params = scenario["params"]
    defaults = [default_state(param) for param in params]
    states = [defaults]
    for i, param in enumerate(params):
        states += [defaults[:i] + [variant] + defaults[i + 1:] for variant in param_variants(param, i, True)]
    if params:
        combos = [param_variants(param, i, False) for i, param in enumerate(params)]
        if math.prod(len(c) for c in combos) <= FULL_LIMIT:
            states += [list(combo) for combo in itertools.product(*combos)]
        states.append([contrast_state(param, i) for i, param in enumerate(params)])
        states.append([max(variants, key=lambda st, p=param: len(param_text(p, st)))
                       for param, variants in zip(params, combos)])
    unique = {json.dumps(s, ensure_ascii=False, sort_keys=True): s for s in states}
    return list(unique.values())


def all_variants(scenarios):
    """(сценарий, состояния, собранный текст) — один раз для проверки длины и меток и для сверки страницы."""
    return [(s, states, assemble(s, states)) for s in scenarios for states in variant_states(s)]


def stable_json(value):
    """Одна каноническая запись JSON для хеша случаев: ключи отсортированы, без пробелов."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def parity_cases(variants):
    cases = [
        {"id": s["id"], "states": states, "expected": text}
        for s, states, text in variants
    ]
    counts = {}
    for case in cases:
        counts[case["id"]] = counts.get(case["id"], 0) + 1
    return {
        "version": 1,
        "count": len(cases),
        "scenarios": counts,
        "sha256": hashlib.sha256(stable_json(cases).encode()).hexdigest(),
        "cases": cases,
    }


# --- Эталон: ожидаемые строки заданы вручную на синтетической модели, а не выводятся из кода сборки -----------

REFERENCE_PARAMS = [
    {"key": "Режим", "option": [
        {"label": "а", "line": "обычный."},
        {"label": "б", "line": "со вводом: {input}.", "input": "п"},
        {"label": "в", "line": "повтор: {input} и {input}.", "input": "п"}]},
    {"key": "Набор", "choices": ["x", "y", "z"], "default": "none",
     "all": "все: {selected}.", "none": "ничего: {all}.", "some": "часть: {selected}; остальное: {rest}."},
    {"key": "Пара", "choices": ["p", "q"], "default": "all", "all": "{all}!", "none": "нет", "some": "{selected}/{rest}"},
]
REFERENCE_SCENARIO = {"text": f"до\n\n{PARAMS}\n\nпосле", "params": REFERENCE_PARAMS}
REFERENCE_CASES = [  # (состояния параметров, ожидаемый текст)
    (None, "до\n\n## Параметры\n- Режим: обычный.\n- Набор: ничего: x, y, z.\n- Пара: p, q!\n\nпосле"),
    ([{"index": 1, "input": " \u00a0 привет\t мир\n"}, {"picked": ["y"]}, {"picked": []}],
     "до\n\n## Параметры\n- Режим: со вводом: привет мир.\n- Набор: часть: y; остальное: x, z.\n- Пара: нет\n\nпосле"),
    ([{"index": 1, "input": "\ufeff\x85"}, {"picked": ["z", "y", "x"]}, {"picked": ["q"]}],
     f"до\n\n## Параметры\n- Режим: со вводом: {MISSING}.\n- Набор: все: x, y, z.\n- Пара: q/p\n\nпосле"),
    ([{"index": 2, "input": "z$&"}, {"picked": ["z", "x"]}, {"picked": ["p", "q"]}],
     "до\n\n## Параметры\n- Режим: повтор: z$& и z$&.\n- Набор: часть: x, z; остальное: y.\n- Пара: p, q!\n\nпосле"),
    ([{"index": 2, "input": "a"}, {"picked": []}, {"picked": ["q", "p"]}],
     "до\n\n## Параметры\n- Режим: повтор: a и a.\n- Набор: ничего: x, y, z.\n- Пара: p, q!\n\nпосле"),
]
REFERENCE_NO_PARAMS = ({"text": f"до\n\n{PARAMS}\n\nпосле", "params": []}, "до\n\nпосле")


def check_reference(errors):
    for number, (states, expected) in enumerate(REFERENCE_CASES, 1):
        actual = assemble(REFERENCE_SCENARIO, states)
        if actual != expected:
            errors.append(f"эталон {number}: ожидалось {expected!r}, собрано {actual!r}")
    for scenario, expected in (
        REFERENCE_NO_PARAMS,
        ({"text": f"до\n{PARAMS}\nпосле", "params": []}, "до\nпосле"),
        ({"text": f"до\n{PARAMS}", "params": []}, "до\n"),
    ):
        if assemble(scenario) != expected:
            errors.append(f"эталон без параметров: ожидалось {expected!r}, собрано {assemble(scenario)!r}")


# --- README: таблицы между маркерами -----------------------------------------------------------

def option_label(option):
    note = " — со своим значением" if "input" in option else ""
    return option["label"].rstrip("…") + note


def md_cell(value):
    """Одна ячейка Markdown-таблицы: вертикальная черта и переводы строк не ломают строку, скобки — ссылку."""
    return (value.replace("\\", "\\\\")
            .replace("|", "\\|")
            .replace("\r\n", " ").replace("\n", " ").replace("\r", " ")
            .replace("[", "\\[").replace("]", "\\]"))


def readme_tables(scenarios, built):
    rows = ["| № | Промпт | Когда | Результат | Чего не делает | Символов |", "|---|---|---|---|---|---:|"]
    for s, text in zip(scenarios, built):
        size = f"{len(text):,}".replace(",", "\u00a0")
        rows.append(
            f"| {s['num']} | [{md_cell(s['name'])}](prompts/{s['file']}) | "
            f"{md_cell(s['when'])} | {md_cell(s['result'])} | {md_cell(s['never'])} | {size} |"
        )
    params = ["| Промпт | Параметр | Варианты |", "|---|---|---|"]
    for s in scenarios:
        for param in s["params"]:
            if "choices" in param:
                default = "все отмечены" if param["default"] == "all" else "ничего не отмечено"
                variants = f"любые из: {', '.join(param['choices'])} (по умолчанию {default})"
            else:
                labels = [option_label(o) for o in param["option"]]
                rest = "; ".join(labels[1:])
                variants = f"{labels[0]} (по умолчанию)" + (f"; {rest}" if rest else "")
            params.append(f"| {s['num']} {md_cell(s['name'])} | {md_cell(param['key'])} | {md_cell(variants)} |")
    return {"scenarios": "\n".join(rows), "params": "\n".join(params)}


def check_cells(errors):
    """Самопроверка ячеек README: данные не должны менять число колонок или добавлять строки."""
    for value, expected in CELL_SAMPLES:
        actual = md_cell(value)
        if actual != expected:
            errors.append(f"CELL: {value!r} -> {actual!r}, ожидалось {expected!r}")
    probe = {"num": "99", "file": "99-probe.md", "name": "a | b", "when": "c\nd",
             "result": "e", "never": "f", "params": []}
    row = readme_tables([probe], ["text"])["scenarios"].splitlines()[-1]
    cells = re.split(r"(?<!\\)\|", row)[1:-1]
    if len(cells) != 6 or "\n" in row:
        errors.append(f"CELL: таблица README сломана данными: {row!r}")


def render_readme(text, tables):
    for name, table in tables.items():
        pattern = rf"(<!-- {name}:begin -->\n)(?:.*?\n)?(<!-- {name}:end -->)"
        if not re.search(pattern, text, re.S):
            fail(f"README: нет маркеров {name}:begin / {name}:end")
        text = re.sub(pattern, lambda m: m.group(1) + table + "\n" + m.group(2), text, count=1, flags=re.S)
    return text


# --- Проверки ----------------------------------------------------------------------------------

MARK = re.compile(r"@([A-Z_]+)@")  # метка страницы (fill) и то, что похоже на нее в src/
LABEL = re.compile(r"\{[a-zа-яё_]+\}|\{\{|\}\}", re.I)  # незаполненная метка в собранном тексте
FENCE = re.compile(r" {0,3}(?:(`{3,})[^`]*$|(~{3,}))")
INLINE_CODE = re.compile(r"(`+)(?!`).*?(?<!`)\1(?!`)")
INLINE_LINK = re.compile(r"\]\(\s*(?:<([^>\n]*)>|((?:[^()\s]|\([^()\s]*\))*))")
REF_DEFINITION = re.compile(r"^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(?:<([^>\n]*)>|(\S+))", re.M)
REF_USE = re.compile(r"\[(?!\^)([^\]\n]+)\]\[([^\]\n]*)\]")
HTML_LINK = re.compile(r"""<(?:img\b[^>]*?(?<![\w-])src|a\b[^>]*?(?<![\w-])href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", re.I)
HTML_SRCSET = re.compile(r"""<(?:source|img)\b[^>]*?(?<![\w-])srcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", re.I)
HTML_ANCHOR = re.compile(r"""<\w+\b[^>]*?(?<![\w-])(?:id|name)\s*=\s*(?:"([^"]+)"|'([^']+)')""", re.I)
HEADING = re.compile(r"^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$", re.M)
CROSS_REF = re.compile(r"(?<!\w)(правил(?:о|а|у|ом|е|ам|ами|ах)?|шаг(?:а|у|ом|е|и|ов|ам|ами|ах)?|фаз(?:а|у|ы|е|ой|ам|ами|ах)?)\s+"
                       r"(\d+(?:\s*(?:,|и|или|–|—|-)\s*\d+)*)", re.I)
PHASE_HEADING = re.compile(r"^ {0,3}#{1,6}[ \t]+Фаза\s+(\d+)\.", re.M)
PROSE_RULES = re.compile(r"(?<!\w)защитные\s+правила\s*[—:-]\s*([^\n—]+)", re.I)
PROSE_STEPS = re.compile(r"(?<!\w)шаги\s+областей\s*:\s*([^\n]+)", re.I)


def repo_files():
    """Тексты проверяемых файлов: путь от корня → текст. Фиксированные корни, без git и без обхода всего дерева, чтобы
    неотслеживаемые файлы не давали красной проверки: *.md в корне и в docs/, src/, .github/ (собранный prompts/ не
    входит), *.toml — из src/."""
    paths = list(ROOT.glob("*.md"))
    for folder in ("docs", "src", ".github"):
        paths += (ROOT / folder).rglob("*.md")
    paths += SRC.rglob("*.toml")
    return {path.relative_to(ROOT).as_posix(): read(path) for path in sorted(set(paths)) if path.is_file()}


def line_of(text, offset):
    return text.count("\n", 0, offset) + 1


def strip_code(text):
    """Текст без кода: fenced-, inline- и indented-блоки заменены пробелами, номера строк и смещения сохранены."""
    lines, fence, indented, blank = [], None, False, True
    for line in text.split("\n"):
        if fence is not None:
            if re.fullmatch(rf" {{0,3}}{re.escape(fence[0])}{{{len(fence)},}}[ \t]*", line):
                fence = None
            line = " " * len(line)
        elif indented:
            if line.strip() and not re.match(r"^(?: {4}|\t)", line):
                indented = False
            else:
                line = " " * len(line)
        if fence is None and not indented:
            opening = FENCE.match(line)
            if opening:
                fence = opening.group(1) or opening.group(2)
                line = " " * len(line)
            elif blank and re.match(r"^(?: {4}|\t)", line):
                indented = True
                line = " " * len(line)
            else:
                line = INLINE_CODE.sub(lambda m: " " * len(m.group(0)), line)
        lines.append(line)
        blank = not line.strip()
    return "\n".join(lines)


def slug(heading):
    """Якорь заголовка по правилам GitHub: без разметки, строчные буквы, из знаков только дефис и подчеркивание."""
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading)
    text = re.sub(r"<[^>]+>", "", text.replace("`", "")).strip().lower()
    text = re.sub(r"(?<!\w)_+(?=\w)|(?<=\w)_+(?!\w)", "", text)  # _курсив_; подчеркивания внутри слов остаются
    return re.sub(r"[^\w\- ]", "", text).replace(" ", "-")


def anchors(text):
    """Якоря Markdown-текста: заголовки (повтор получает суффикс -1, -2…) и HTML-атрибуты id и name.
    Заголовки с подчеркиванием строкой (setext) не распознаются: ссылка на такой заголовок будет ложно битой.
    Ограничение slug: подчеркивание у границы слова считается курсивом (заголовок «_private» получит якорь «private»)."""
    code_free = strip_code(text)
    found, seen = set(), {}
    for match in HEADING.finditer(code_free):
        base = slug(text[match.start(1):match.end(1)])  # найден в тексте без кода, а слова берутся из исходника
        found.add(base if base not in seen else f"{base}-{seen[base]}")
        seen[base] = seen.get(base, 0) + 1
    found.update((a or b).lower() for a, b in (m.groups() for m in HTML_ANCHOR.finditer(code_free)))
    return found


def check_links(files, errors):
    """Ссылки во всех Markdown-файлах: inline, по определению, <img src>, <a href>; файлы и якоря должны существовать.
    Внешние (со схемой или //хост) не открываются."""
    cache = {}

    def anchors_of(path):
        if path not in cache:
            rel = path.relative_to(ROOT).as_posix()
            cache[path] = anchors(files[rel] if rel in files else read(path))
        return cache[path]

    def problem(doc, target):
        if target.startswith("//") or re.match(r"[A-Za-z][A-Za-z0-9+.-]*:", target):
            return None
        route, _, fragment = target.partition("#")
        route = unquote(route.partition("?")[0])
        if route:
            base = ROOT if route.startswith("/") else (ROOT / doc).parent
            path = Path(os.path.normpath(base / route.lstrip("/")))
            if ROOT != path and ROOT not in path.parents:
                return "ведет за пределы репозитория"
            if not path.exists():
                return "нет такого файла"
        else:
            path = ROOT / doc
        if fragment and path.suffix == ".md" and path.is_file() and unquote(fragment).lower() not in anchors_of(path):
            return f"нет якоря #{fragment}" + ("" if route else " в этом файле")
        return None

    for doc, text in files.items():
        if not doc.endswith(".md"):
            continue
        body = strip_code(text)
        labels = {" ".join(m.group(1).split()).casefold() for m in REF_DEFINITION.finditer(body)}
        targets = [(m.start(), m.group(1) if m.group(1) is not None else m.group(2)) for m in INLINE_LINK.finditer(body)]
        targets += [(m.start(), m.group(2) if m.group(2) is not None else m.group(3)) for m in REF_DEFINITION.finditer(body)]
        targets += [(m.start(), next(g for g in m.groups() if g is not None)) for m in HTML_LINK.finditer(body)]
        for m in HTML_SRCSET.finditer(body):
            raw = next(g for g in m.groups() if g is not None)
            for candidate in raw.split(","):
                parts = candidate.strip().split()
                if parts:
                    targets.append((m.start(), parts[0]))
        for offset, target in sorted(targets):
            reason = problem(doc, target)
            if reason:
                errors.append(f"{doc}:{line_of(body, offset)}: битая ссылка {target}: {reason}")
        for match in REF_USE.finditer(body):
            label = " ".join((match.group(2) or match.group(1)).split()).casefold()
            if label not in labels:
                errors.append(f"{doc}:{line_of(body, match.start())}: ссылка [{match.group(2) or match.group(1)}] без определения")


def numbered(text):
    """Номера пунктов нумерованных списков."""
    return {int(n) for n in re.findall(r"^[ \t]{0,3}(\d+)\.\s", text, re.M)}


def strings(value, path=""):
    """Все строки значения TOML с путем к ним, например param[2].option[1].line."""
    if isinstance(value, str):
        yield path, value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from strings(item, f"{path}.{key}" if path else key)
    elif isinstance(value, list):
        for number, item in enumerate(value, 1):
            yield from strings(item, f"{path}[{number}]")


def check_numbers(scenarios, rules, errors):
    """«Правило N», «шаг N», «Фаза N» и прозаические перечни ссылаются на существующие пункты: правила — нумерованный
    список src/rules.md; шаги и фазы — списки и заголовки «Фаза N.» сценария."""
    rule_numbers = numbered(strip_code(rules))
    steps = {s["file"]: numbered(strip_code(s["source"])) for s in scenarios}
    phases = {s["file"]: {int(n) for n in PHASE_HEADING.findall(strip_code(s["source"]))} for s in scenarios}

    def expand_ranges(where, snippet, expr):
        numbers, previous, dash = [], None, False
        for token in re.findall(r"\d+|[–—-]", expr):  # «4 и 5», «4, 5», «4–6»
            if token.isdigit():
                value = int(token)
                if dash:
                    if value <= previous:
                        errors.append(f"{where}: «{snippet}» — неверный диапазон {previous}–{value}")
                        numbers.append(value)
                    else:
                        numbers += range(previous + 1, value + 1)
                else:
                    numbers.append(value)
                previous, dash = value, False
            else:
                dash = True
        return numbers

    def check_kind(where, snippet, kind, numbers, files):
        label = {"rule": "правила", "step": "шага", "phase": "фазы"}[kind]
        for number in numbers:
            if kind == "rule":
                lacking = [] if number in rule_numbers else ["src/rules.md"]
            elif kind == "step":
                lacking = [file for file in files if number not in steps[file]]
            else:
                lacking = [file for file in files if number not in phases[file]]
            if lacking:
                errors.append(f"{where}: «{snippet}» — нет {label} {number} в {', '.join(lacking)}")

    def verify(place, text, files):
        for match in CROSS_REF.finditer(text):
            head = match.group(1).lower()
            kind = "rule" if head.startswith("правил") else "phase" if head.startswith("фаз") else "step"
            numbers = expand_ranges(place(match), match.group(0), match.group(2))
            check_kind(place(match), match.group(0), kind, numbers, files)
        for pattern, kind in ((PROSE_RULES, "rule"), (PROSE_STEPS, "step")):
            for match in pattern.finditer(text):
                snippet = match.group(0)[:80]
                for chunk in re.findall(r"\d+(?:\s*[–—-]\s*\d+)?", match.group(1)):
                    numbers = expand_ranges(place(match), snippet, chunk)
                    check_kind(place(match), snippet, kind, numbers, files)

    verify(lambda m: f"src/rules.md:{line_of(rules, m.start())}", strip_code(rules), list(steps))
    for s in scenarios:
        verify(lambda m, s=s: f"src/scenarios/{s['file']}:{line_of(s['source'], m.start())}", strip_code(s["source"]), [s["file"]])
        for path, text in strings({key: s[key] for key in SCENARIO_KEYS if key in s}):
            verify(lambda m, path=path, s=s: f"scenarios.toml, {s['file']}, {path}", strip_code(text), [s["file"]])


# Регрессионный контроль: модель «трекер-как-источник» запрещает возвращать предписания создавать локальный план.
TRACKER_ONLY_FORBIDDEN = [re.compile(pattern, re.I) for pattern in (
    r"создай\s+`?docs/plan\.md`?",
    r"план\s*[—:-]\s*реестр",
    r"запись\s+плана",
    r"сначала\s+в\s+план",
    r"только\s+план\s*[—:-]\s*меняются",
)]


def check_tracker_only(files, errors):
    """В src/rules.md и сценариях 00–05 не должно возвращаться предписание вести локальный файл плана."""
    for name, text in sorted(files.items()):
        if name == "src/rules.md" or (name.startswith("src/scenarios/") and not name.startswith("src/scenarios/06-")):
            for pattern in TRACKER_ONLY_FORBIDDEN:
                for match in pattern.finditer(text):
                    errors.append(f"{name}:{line_of(text, match.start())}: регрессия на локальный план «{match.group(0)}»")


def check_code(errors):
    """Самопроверка валидаторов: strip_code, check_links, check_numbers, variant_states (>FULL_LIMIT) и CSP."""
    if "missing.md" in strip_code("    [битая](missing.md)"):
        errors.append("CODE: indented-ссылка не убрана")
    link_errors = []
    check_links({"docs/probe.md": "    [битая](missing.md)\n"}, link_errors)
    if link_errors:
        errors.append(f"CODE: indented-ссылка дала ошибку: {link_errors[0]}")
    if "шаг 99" in strip_code("```\nшаг 99\n```"):
        errors.append("CODE: fenced-шаг не убран")
    step_errors = []
    check_numbers([{"file": "probe.md", "source": "```\nшаг 99\n```\n"}], "", step_errors)
    if step_errors:
        errors.append(f"CODE: fenced-шаг дал ошибку: {step_errors[0]}")
    # CommonMark §4.5: строчный ```foo``` не должен открывать незакрытый fenced-блок.
    inline_fence_errors = []
    check_links({"docs/probe.md": "```foo```\n[битая](missing.md)\n"}, inline_fence_errors)
    if not inline_fence_errors:
        errors.append("CODE: строчный ```foo``` заглушил проверку ссылок ниже")
    # check_links: <source srcset> проверяется, а data-href/data-src/data-id игнорируются.
    srcset_errors = []
    check_links({"docs/probe.md": '<picture><source srcset="missing.svg 1x, missing2.svg 2x"></picture>\n'}, srcset_errors)
    if len(srcset_errors) != 2:
        errors.append(f"CODE: <source srcset> дал {len(srcset_errors)} ошибок вместо 2")
    data_attr_errors = []
    check_links({"docs/probe.md": '<a data-href="missing.md" href="#ok">x</a><img data-src="missing.png" alt=""><div data-id="fake" id="ok"></div>\n'}, data_attr_errors)
    if data_attr_errors:
        errors.append(f"CODE: data-атрибуты ложно распознаны как ссылки/якоря: {data_attr_errors[0]}")
    if "fake" in anchors('<div data-id="fake" id="ok"></div>'):
        errors.append("CODE: data-id попал в anchors()")
    # check_numbers: нумерация в код-блоках не считается правилом/шагом, перевёрнутый диапазон — ошибка.
    code_num_errors = []
    check_numbers([{"file": "probe.md", "source": "```\n1. ложный шаг\n```\nСм. шаг 1.\n"}], "```\n1. ложное правило\n```\nСм. правило 1.\n", code_num_errors)
    if len(code_num_errors) < 2:
        errors.append(f"CODE: нумерация внутри код-блока не отсеяна ({code_num_errors})")
    rev_errors = []
    check_numbers([{"file": "probe.md", "source": "1. Первый\n2. Второй\nСм. шаги 2–0.\n"}], "", rev_errors)
    if not any("неверный диапазон" in e for e in rev_errors):
        errors.append("CODE: перевёрнутый диапазон «шаги 2–0» не пойман")
    # IDEA-3: прозаические ссылки (Защитные правила — ..., Шаги областей: ...) и «Фаза N».
    prose_errors = []
    check_numbers(
        [{"file": "probe.md", "source": "### Фаза 1. Начало\n1. Первый\n- Шаги областей: 1; 99.\nСм. Фазу 2.\n"}],
        "Защитные правила — 1 (ок), 99 (нет) — конец.\n1. Правило.\n",
        prose_errors,
    )
    for needle in ("нет правила 99", "нет шага 99", "нет фазы 2"):
        if not any(needle in e for e in prose_errors):
            errors.append(f"CODE: прозаическая ссылка/фаза не поймана ({needle}): {prose_errors}")
    # variant_states при >FULL_LIMIT сочетаний включает точный максимум длины (даже если самый длинный не последний).
    big_params = [
        {"key": f"P{i}", "option": [
            {"label": "a", "line": "x"},
            {"label": "b", "line": "L" * 40},
            {"label": "c", "line": "y"},
            {"label": "d", "line": "z"},
            {"label": "e", "line": "w"},
        ]} for i in range(3)
    ]
    big_scenario = {"text": f"{PARAMS}\n", "params": big_params}
    big_states = variant_states(big_scenario)
    if max(len(assemble(big_scenario, st)) for st in big_states) < 120:
        errors.append("CODE: variant_states при >FULL_LIMIT не включил худший по длине вариант")
    # CSP (HTMLParser): регистронезависимость, комментарии игнорируются, src/type отвергаются.
    try:
        csp_upper = build_csp("<STYLE>body{}</STYLE><!-- <script>evil()</script> --><SCRIPT>1</SCRIPT>")
        expected_s = f"'sha256-{base64.b64encode(hashlib.sha256(b'1').digest()).decode()}'"
        expected_c = f"'sha256-{base64.b64encode(hashlib.sha256(b'body{}').digest()).decode()}'"
        if f"script-src {expected_s}" not in csp_upper or f"style-src {expected_c}" not in csp_upper:
            errors.append(f"CODE: build_csp неверно обработал верхний регистр или комментарий: {csp_upper}")
    except ValueError as err:
        errors.append(f"CODE: build_csp упал на валидном HTML в верхнем регистре: {err}")
    for bad_html, label in (
        ('<script SRC="a.js"></script>', "SRC в верхнем регистре"),
        ('<script type="application/json" src="a.json">{}</script>', "JSON-скрипт с src"),
        ('<script TYPE="module">1</script>', "script с TYPE"),
        ('<style TYPE="text/css">a{}</style>', "style с TYPE"),
    ):
        try:
            build_csp(bad_html)
            errors.append(f"CODE: build_csp пропустил {label}")
        except ValueError:
            pass
    # Якоря страницы: битые #anchor у <a> и <use> в page.html ловятся check_page_anchors().
    page_anchor_errors = []
    check_page_anchors('<a href="#ok">1</a><a href="#broken">2</a><use href="#missing-icon"/><main id="ok"></main>', page_anchor_errors)
    if len(page_anchor_errors) != 2 or not any("#broken" in e for e in page_anchor_errors) or not any("#missing-icon" in e for e in page_anchor_errors):
        errors.append(f"CODE: check_page_anchors не поймал битые якоря: {page_anchor_errors}")
    # Регрессионный контроль трекер-как-источник: ловит возврат к локальному плану в rules/00–05, пропускает 06.
    tracker_errors = []
    check_tracker_only({
        "src/rules.md": "создай `docs/plan.md`\nплан — реестр\n",
        "src/scenarios/06-migrate-tracker.md": "создай `docs/plan.md` как пример\n",
    }, tracker_errors)
    if len(tracker_errors) != 2 or any("06-migrate-tracker" in e for e in tracker_errors):
        errors.append(f"CODE: check_tracker_only дал неверный результат: {tracker_errors}")


def describe(states):
    return "по умолчанию" if states is None else json.dumps(states, ensure_ascii=False)[:200]


def check_release(errors):
    """Самопроверка инструмента релизов scripts/release.py."""
    path = Path(__file__).with_name("release.py")
    spec = importlib.util.spec_from_file_location("_release_check", path)
    if spec is None or spec.loader is None:
        errors.append("RELEASE: не найден scripts/release.py")
        return
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    for err in mod.self_test():
        errors.append(f"RELEASE: {err}")


def check(scenarios, rules, built, variants, files, readme, current_readme, page=None):
    errors = []
    # Собранное совпадает с файлами в репозитории.
    expected = {f"prompts/{s['file']}": text for s, text in zip(scenarios, built)}
    actual = {f"prompts/{p.name}": read(p) for p in PROMPTS.glob("*.md")}
    stale = [path for path in sorted(expected.keys() | actual.keys()) if expected.get(path) != actual.get(path)]
    if current_readme != readme:
        stale.append("README.md")
    if stale:
        errors.append(f"{', '.join(stale)}: не совпадает со сборкой из src/ — запусти python3 scripts/build.py")
    # Названия клиентов, моделей и версий — только в src/: промпты и страница собраны из него.
    for name, text in files.items():
        if name.startswith("src/"):
            for pattern in FORBIDDEN:
                for match in pattern.finditer(text):
                    errors.append(f"{name}:{line_of(text, match.start())}: недопустимое упоминание «{match.group(0)}»")
            for match in MARK.finditer(text):
                errors.append(f"{name}:{line_of(text, match.start())}: «{match.group(0)}» выглядит как метка шаблона страницы; "
                              f"перефразируй")
    for sample, forbidden in FORBIDDEN_SAMPLES:
        if any(p.search(sample) for p in FORBIDDEN) != forbidden:
            errors.append(f"FORBIDDEN: «{sample}» должно {'запрещаться' if forbidden else 'проходить'}")
    # Предел длины и метки: по умолчанию и на всех вариантах, одна строка на сценарий и причину.
    for s, text in zip(scenarios, built):
        texts = [(states, t) for v, states, t in variants if v is s]
        if not any(t == text for _, t in texts):
            texts.insert(0, (None, text))
        long = [(len(t), states) for states, t in texts if len(t) > PROMPT_LIMIT]
        if long:
            size, states = max(long, key=lambda item: item[0])
            errors.append(f"{s['file']}: {len(long)} из {len(texts)} вариантов длиннее {PROMPT_LIMIT}; "
                          f"худший — {size} символов при состояниях: {describe(states)}")
        unfilled = [(sorted({m.group(0) for m in LABEL.finditer(t)}), states) for states, t in texts if LABEL.search(t)]
        if unfilled:
            labels, states = unfilled[0]
            errors.append(f"{s['file']}: незаполненные метки {', '.join(labels)} в {len(unfilled)} из {len(texts)} вариантов, "
                          f"например при состояниях: {describe(states)}")
    check_reference(errors)
    check_cells(errors)
    check_code(errors)
    check_release(errors)
    check_links(files, errors)
    check_numbers(scenarios, rules, errors)
    check_tracker_only(files, errors)
    if page is not None:
        check_page_anchors(page, errors)
    return errors


# --- Страница ----------------------------------------------------------------------------------

# Повторяющиеся иконки вынесены в один SVG-спрайт (<symbol>/<use>): меньше размер HTML и меньше DOM-узлов без потери no-JS.
SPRITE_SYMBOLS = {
    "file": '<path d="M4 2.2h5.2L12.5 5.5v8.3a.8.8 0 0 1-.8.8H4.3a.8.8 0 0 1-.8-.8V3a.8.8 0 0 1 .5-.8Z"/><path d="M9 2.3V5.8h3.4"/>',
    "check": '<path d="M3.5 8.6l2.8 2.8 6.2-6.6"/>',
    "chevron": '<path d="M4 6.5l4 3.5 4-3.5"/>',
    "copy": '<rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.6A1.1 1.1 0 0 0 9.4 2.5H3.6A1.1 1.1 0 0 0 2.5 3.6v5.8a1.1 1.1 0 0 0 1.1 1.1h1.9"/>',
    "download": '<path d="M8 2.5v8M4.6 7.3L8 10.7l3.4-3.4M3 13.5h10"/>',
    "reset": '<path d="M3.2 8a4.8 4.8 0 1 0 1.4-3.4M3 2.6v2.8h2.8"/>',
}
ICON_SPRITE = (
    '<svg class="sprite" aria-hidden="true">'
    + "".join(f'<symbol id="i-{name}" viewBox="0 0 16 16">{body}</symbol>' for name, body in SPRITE_SYMBOLS.items())
    + "</svg>"
)
ICON = {
    "brand": '<svg class="icon icon-brand" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4.5" stroke-width="1.8"/>'
             '<path d="M8 8.5h8M8 12h5.5M8 15.5h8" stroke-width="1.8"/><circle cx="16.2" cy="12" r="1.2" fill="currentColor" stroke="none"/></svg>',
    "github": '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M8 1.5a6.5 6.5 0 0 0-2.05 12.67c.32.06.44-.14.44-.31v-1.1c-1.8.39-2.18-.77-2.18-.77-.3-.75-.72-.95-.72-.95-.59-.4.04-.39.04-.39.65.05 1 .67 1 .67.58 1 1.52.71 1.9.54.06-.42.23-.71.41-.87-1.44-.16-2.95-.72-2.95-3.2 0-.71.25-1.29.67-1.74-.07-.16-.29-.82.06-1.72 0 0 .55-.18 1.79.66a6.2 6.2 0 0 1 3.26 0c1.24-.84 1.79-.66 1.79-.66.35.9.13 1.56.06 1.72.42.45.67 1.03.67 1.74 0 2.49-1.52 3.04-2.96 3.2.23.2.44.6.44 1.2v1.79c0 .17.12.37.45.31A6.5 6.5 0 0 0 8 1.5Z"/></svg>',
    "file": '<svg class="icon" aria-hidden="true"><use href="#i-file"/></svg>',
    "check": '<svg class="icon icon-check" aria-hidden="true"><use href="#i-check"/></svg>',
    "chevron": '<svg class="icon icon-chevron" aria-hidden="true"><use href="#i-chevron"/></svg>',
    "copy": '<svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>',
    "download": '<svg class="icon" aria-hidden="true"><use href="#i-download"/></svg>',
    "reset": '<svg class="icon" aria-hidden="true"><use href="#i-reset"/></svg>',
    "auto": '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none"/></svg>',
    "sun": '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.8"/>'
           '<path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2"/></svg>',
    "moon": '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8z"/></svg>',
}


def inline(text):
    text = html.escape(text, quote=False)
    return re.sub(r"`([^`]+)`", r"<code>\1</code>", text)


def param_field(scenario, index, param):
    fid = html.escape(f"{scenario['id']}-{index}")
    esc = html.escape
    state = default_state(param)  # начальная разметка показывает то же, что вернет сброс на странице
    help_html = f'<p class="help" id="{fid}-help">{inline(param["help"])}</p>'
    if "choices" in param:
        chips = "".join(f'<label class="chip"><input type="checkbox" value="{esc(c)}"{" checked" if c in state["picked"] else ""}>'
                        f'<span class="chip-box" aria-hidden="true">{ICON["check"]}</span><span>{esc(c)}</span></label>'
                        for c in param["choices"])
        return (f'<div class="field wide" data-index="{index}" role="group" aria-labelledby="{fid}-label" '
                f'aria-describedby="{fid}-help"><div class="field-head"><span class="label" id="{fid}-label">{esc(param["key"])}</span>'
                f'<div class="field-tools"><span class="field-count"></span>'
                f'<button type="button" class="chip-toggle" data-action="toggle-chips"></button></div></div>'
                f'<div class="chips">{chips}</div>{help_html}</div>')
    options = "".join(
        f'<li class="option" role="option" id="{fid}-o{i}" data-value="{i}" aria-selected="{"true" if i == state["index"] else "false"}">'
        f'<span>{esc(o["label"])}</span>{ICON["check"]}</li>' for i, o in enumerate(param["option"]))
    extra = ""
    if any("input" in o for o in param["option"]):
        extra += (f'<input type="text" class="extra-input" hidden autocomplete="off" spellcheck="false" '
                  f'aria-label="{esc(param["key"])}: значение">'
                  f'<p class="note" id="{fid}-note" hidden>Нужно значение: без него промпт не скопируется и не скачается.</p>')
    extra = f'<div class="extra" data-open="false"><div>{extra}</div></div>' if extra else ""
    # Комбобокс по образцу WAI-ARIA APG «Select-Only Combobox»: кнопка-триггер + список в popover.
    return (f'<div class="field" data-index="{index}"><div class="field-head"><label class="label" id="{fid}-label" for="{fid}">{esc(param["key"])}</label>'
            f'<span class="field-badge" hidden>изменено</span></div>'
            f'<div class="select"><button type="button" class="select-trigger" id="{fid}" role="combobox" '
            f'aria-haspopup="listbox" aria-expanded="false" aria-controls="{fid}-list" '
            f'aria-labelledby="{fid}-label {fid}-val" aria-describedby="{fid}-help" '
            f'popovertarget="{fid}-pop" data-value="{state["index"]}"><span class="select-value" id="{fid}-val">{esc(param["option"][state["index"]]["label"])}</span>'
            f'{ICON["chevron"]}</button><div class="listbox-pop" id="{fid}-pop" popover>'
            f'<p class="listbox-title" aria-hidden="true">{esc(param["key"])}</p>'
            f'<ul class="listbox" id="{fid}-list" role="listbox" aria-labelledby="{fid}-label">{options}</ul></div></div>'
            f'{extra}{help_html}</div>')


def scenario_section(scenario, built):
    fields = "".join(param_field(scenario, i, p) for i, p in enumerate(scenario["params"]))
    sid, num, file = (html.escape(scenario[key]) for key in ("id", "num", "file"))
    params = (f'<div class="params" role="group" aria-labelledby="{sid}-params"><div class="params-head">'
              f'<div class="params-title"><h3 id="{sid}-params" tabindex="-1">Параметры</h3><span class="changed-pill" hidden></span></div>'
              f'<button type="button" class="btn-text" data-action="reset" disabled aria-hidden="true">'
              f'{ICON["reset"]}<span>Сбросить</span></button></div><div class="fields">{fields}</div></div>') if fields else ""
    return f"""
<section class="scenario" id="{sid}" aria-labelledby="{sid}-title" data-file="{file}">
  <div class="scenario-head">
    <h2 id="{sid}-title"><span class="num">{num}</span> <span>{html.escape(scenario['name'])}</span></h2>
    <span class="file-pill" aria-hidden="true">{ICON["file"]}<span>{file}</span></span>
  </div>
  <dl class="facts">
    <div><dt>Когда</dt><dd>{inline(scenario['when'])}</dd></div>
    <div><dt>Результат</dt><dd>{inline(scenario['result'])}</dd></div>
    <div><dt>Чего не делает</dt><dd>{inline(scenario['never'])}</dd></div>
  </dl>
  {params}
  <div class="bar-sentinel" aria-hidden="true"></div>
  <div class="bar">
    <div class="bar-actions">
      <button type="button" class="btn btn-primary" data-action="copy"><span class="btn-icons">{ICON["copy"]}{ICON["check"]}</span><span class="btn-label">Скопировать промпт</span></button>
      <button type="button" class="btn btn-secondary" data-action="download"><span class="btn-icons">{ICON["download"]}{ICON["check"]}</span><span class="btn-label">Скачать .md</span></button>
    </div>
    <div class="bar-meta">
      <span class="meta"></span>
      <span class="budget" aria-hidden="true"><span class="budget-fill"></span></span>
    </div>
  </div>
  <pre class="prompt" tabindex="0" aria-label="Текст промпта">
{html.escape(built, quote=False)}</pre>
</section>"""


# Метки страницы вида @ИМЯ@ подставляются за один проход: вставленный текст (сценарии, данные, правила) повторно не
# разбирается, поэтому метка в тексте сценария остается буквальным текстом. Тот же вид меток запрещен в src/.
# Данные лежат в <script type="application/json">: эти символы заменены escape-последовательностями JSON, чтобы текст
# не мог ни закрыть скрипт или открыть комментарий (<!--, </script>), ни сломаться на разделителях строк JS.
JSON_ESCAPES = {ord(c): f"\\u{ord(c):04x}" for c in "<>&\u2028\u2029"}


def fill(text, values, where):
    """Подставляет метки @ИМЯ@ из словаря за один проход; неизвестная метка и неиспользованное значение — ошибка."""
    unused = sorted(set(values) - {m[1] for m in MARK.finditer(text)})
    if unused:
        fail(f"{where}: нет меток {', '.join(f'@{name}@' for name in unused)}")

    def put(match):
        if match[1] not in values:
            fail(f"{where}: неизвестная метка {match[0]}")
        return values[match[1]]
    return MARK.sub(put, text)


PAGE_PARAM_KEYS = ("key", "choices", "none", "all", "some", "option")  # поля параметра, которые читает страница


def page_scenario(scenario):
    """Данные сценария для страницы. Текста промпта в них нет: страница берет его из <pre> и по at (номер строки
    заголовка раздела параметров) находит место параметров; defaults — состояния по умолчанию, их же показывает разметка."""
    data = {"id": scenario["id"]}
    if scenario["params"]:
        data["at"] = split(scenario)[0].count("\n")
    data["defaults"] = [default_state(param) for param in scenario["params"]]
    data["params"] = [{key: param[key] for key in PAGE_PARAM_KEYS if key in param} for param in scenario["params"]]
    return data


# Палитры в page.css: светлая в :root, темная записана дважды (системная тема и выбор вручную).
LIGHT_PALETTE = re.compile(r"^:root \{\n(.*?)\n\}", re.S | re.M)
DARK_PALETTES = re.compile(r':root(?::not\(\[data-theme="light"\]\)|\[data-theme="dark"\]) \{\n(.*?)\n\s*\}', re.S)
PAPER = re.compile(r"--paper:\s*(#[0-9A-Fa-f]{6})\s*;")


def theme_colors(css):
    """Цвета theme-color (фон страницы --paper) для светлой и темной темы из page.css; две копии темной палитры
    должны совпадать."""
    light, dark = LIGHT_PALETTE.search(css), DARK_PALETTES.findall(css)
    if not light or len(dark) != 2:
        fail("page.css: ожидались светлая палитра в :root и два блока темной (системная тема и data-theme=\"dark\")")
    lines = [[line.strip() for line in body.splitlines()] for body in dark]
    if lines[0] != lines[1]:
        fail("page.css: два блока темной палитры расходятся; правь их парно")
    colors = [PAPER.search(body) for body in (light[1], dark[0])]
    if not all(colors):
        fail("page.css: в палитре нет --paper: #RRGGBB")
    return colors[0][1], colors[1][1]


class _CspParser(HTMLParser):
    """Собирает встроенные <script> и <style> для CSP: игнорирует HTML-комментарии, проверяет регистронезависимо."""

    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.hashes = {"script": [], "style": []}
        self.active = None
        self.buf = []

    def handle_starttag(self, tag, attrs):
        if tag not in ("script", "style"):
            return
        names = {name for name, _ in attrs}
        types = [val for name, val in attrs if name == "type"]
        if "src" in names:
            raise ValueError(f"page.html: <{tag}> с атрибутом src не поддерживается политикой CSP")
        if tag == "style":
            if "type" in names:
                raise ValueError("page.html: <style> с атрибутом type не поддерживается политикой CSP")
            self.active, self.buf = "style", []
            return
        if "type" in names:
            if len(types) == 1 and (types[0] or "").strip().lower() == "application/json":
                return
            raise ValueError(f"page.html: <script> с type={types!r} не поддерживается политикой CSP")
        self.active, self.buf = "script", []

    def handle_data(self, data):
        if self.active:
            self.buf.append(data)

    def handle_endtag(self, tag):
        if self.active == tag:
            digest = base64.b64encode(hashlib.sha256("".join(self.buf).encode()).digest()).decode()
            token = f"'sha256-{digest}'"
            if token not in self.hashes[tag]:
                self.hashes[tag].append(token)
            self.active, self.buf = None, []


def build_csp(page):
    """Строит строку CSP по итоговому HTML; бросает ValueError при недопустимых тегах."""
    parser = _CspParser()
    parser.feed(page)
    parser.close()
    if parser.active is not None:
        raise ValueError(f"page.html: незакрытый тег <{parser.active}>")
    parts = ["default-src 'none'"]
    parts += [f"{tag}-src {' '.join(items)}" for tag, items in parser.hashes.items() if items]
    return "; ".join(parts + ["img-src data:", "base-uri 'none'", "form-action 'none'"])


def content_security_policy(page):
    """Политика для <meta>: хеш sha256 каждого встроенного исполняемого скрипта и стиля по итоговому тексту страницы;
    скрипт с src и скрипты других типов, кроме данных JSON, не поддерживаются."""
    try:
        return build_csp(page)
    except ValueError as error:
        fail(str(error))


class _AnchorCollector(HTMLParser):
    """Собирает id и внутренние ссылки href='#...' итоговой HTML-страницы."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ids = set()
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        for name, value in attrs:
            if name == "id" and value:
                self.ids.add(value)
            elif tag in ("a", "use") and name == "href" and value and value.startswith("#"):
                self.hrefs.append(value[1:])


def check_page_anchors(page, errors):
    """Проверяет, что все внутренние ссылки href='#...' на собранной странице ведут на существующий id."""
    collector = _AnchorCollector()
    collector.feed(page)
    collector.close()
    for target in sorted(set(collector.hrefs) - collector.ids):
        errors.append(f"page.html: битый внутренний якорь #{target} (нет элемента с id=\"{target}\")")


ROUTE_PRIMARY = ("audit", "execute")
ROUTE_SHORT = {
    "setup": "подготовка",
    "plan": "трекер",
    "publish": "публикация",
    "ci-speedup": "CI и тесты",
    "migrate-tracker": "перенос",
}


def route_rest_html(scenarios):
    """Ссылки на вспомогательные сценарии в блоке .route: собираются из scenarios.toml, чтобы новые не терялись."""
    items = [
        f'<a href="#{html.escape(s["id"])}"><code>{html.escape(s["num"])}</code> {html.escape(ROUTE_SHORT.get(s["id"], s["name"]))}</a>'
        for s in scenarios if s["id"] not in ROUTE_PRIMARY
    ]
    return " · ".join(items)


def render_site(scenarios, built):
    """Текст страницы из scripts/page/ и сценариев; ошибка шаблона (неизвестная метка и т. п.) — fail."""
    data = [page_scenario(s) for s in scenarios]
    rail = "".join(f'<li><a href="#{html.escape(s["id"])}" data-id="{html.escape(s["id"])}">'
                   f'<span class="num">{html.escape(s["num"])}</span> <span>{html.escape(s["name"])}</span></a></li>'
                   for s in scenarios)
    sha = html.escape(os.environ.get("GITHUB_SHA", "")[:7])
    built_from = f' Собрано из коммита <a href="https://github.com/{html.escape(REPO)}/commit/{sha}">{sha}</a>.' if sha else ""
    source = page_source()
    if source["page.html"].count("@CSP@") != 1:
        fail("page.html: метка @CSP@ должна встречаться в шаблоне ровно один раз")
    csp_sentinel = f"__CSP_{hashlib.sha256(source['page.html'].encode()).hexdigest()}__"
    css = fill(source["page.css"], {}, "page.css")
    paper_light, paper_dark = theme_colors(css)
    num_range = f"{scenarios[0]['num']}–{scenarios[-1]['num']}" if len(scenarios) > 1 else scenarios[0]["num"]
    page = fill(source["page.html"], {
        "STYLE": css,
        "PAPER_LIGHT": paper_light, "PAPER_DARK": paper_dark,
        "CSP": csp_sentinel,  # место политики: хеши считаются по готовой странице, ниже маркер заменяется ею
        "LOGIC": fill(source["logic.js"], {"WHITESPACE": WHITESPACE}, "logic.js"),
        "APP": fill(source["app.js"], {}, "app.js"),
        "RAIL": rail,
        "ROUTE_REST": route_rest_html(scenarios),
        "RANGE": html.escape(num_range),
        "SPRITE": ICON_SPRITE,
        "SECTIONS": "".join(scenario_section(s, t) for s, t in zip(scenarios, built)),
        "DATA": json.dumps({"missing": MISSING, "limit": PROMPT_LIMIT, "scenarios": data}, ensure_ascii=False, separators=(",", ":")).translate(JSON_ESCAPES),
        "ICON_BRAND": ICON["brand"], "ICON_GITHUB": ICON["github"],
        "ICON_AUTO": ICON["auto"], "ICON_SUN": ICON["sun"], "ICON_MOON": ICON["moon"],
        "REPO": html.escape(REPO), "BUILT": built_from,
    }, "page.html")
    if page.count(csp_sentinel) != 1:
        fail("page.html: маркер CSP повреждён при сборке страницы")
    return page.replace(csp_sentinel, html.escape(content_security_policy(page)))


def build_site(page, out):
    write(out / "index.html", page)
    print(f"{out / 'index.html'}: {len(page.encode())} байт")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="проверить сборку и тесты; не обновляет prompts/ и README.md")
    parser.add_argument("--site", type=Path, help="каталог для страницы GitHub Pages")
    parser.add_argument("--parity-cases", type=Path, help="записать случаи для scripts/parity.mjs")
    args = parser.parse_args()
    scenarios, rules = load()
    built = [assemble(s) for s in scenarios]
    current_readme = read(README)
    readme = render_readme(current_readme, readme_tables(scenarios, built))
    variants = all_variants(scenarios) if args.check or args.parity_cases else []
    page = render_site(scenarios, built) if args.check or args.site else None  # --check собирает страницу и без записи
    if args.check:
        errors = check(scenarios, rules, built, variants, repo_files(), readme, current_readme, page=page)
        for s, text in zip(scenarios, built):
            print(f"prompts/{s['file']}: {len(text)} символов")
        if errors:
            sys.stdout.flush()
            print("\n".join(["", "ОШИБКИ:", *errors]), file=sys.stderr)
            sys.exit(1)
        print("OK")
    else:
        PROMPTS.mkdir(exist_ok=True)
        for stale in set(PROMPTS.glob("*.md")) - {PROMPTS / s["file"] for s in scenarios}:
            stale.unlink()
        for s, text in zip(scenarios, built):
            write(PROMPTS / s["file"], text)
        write(README, readme)
        print(f"собрано: {len(built)} промптов, таблицы README")
    if args.site:
        build_site(page, args.site)
    if args.parity_cases:
        write(args.parity_cases, json.dumps(parity_cases(variants), ensure_ascii=False))
        print(f"{args.parity_cases}: случаев {len(variants)}")


if __name__ == "__main__":
    main()
