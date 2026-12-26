# Архитектура agent-playbook

Вечная карта структуры, конвейеров и технических ограничений проекта. Задачи, аудиты, матрицы, гипотезы, идеи и ход работ ведутся исключительно в [GitHub Issues и вехах](https://github.com/snaplyze/agent-playbook/issues).

## Структура репозитория

| Путь | Назначение |
|---|---|
| `src/rules.md` | Единый источник общих правил (`1–26`); сборка подставляет его в каждый промпт на место метки `{{ПРАВИЛА}}`. |
| `src/scenarios/00..06-*.md` | Специфика сценариев с метками `{{ПАРАМЕТРЫ}}` и `{{ПРАВИЛА}}`. |
| `src/scenarios.toml` | Единственный источник метаданных сценариев, параметров и строк вариантов (`option` / `choices`). |
| `prompts/*.md` | Артефакты сборки со значениями параметров по умолчанию; вручную не редактируются. |
| `scripts/build.py` | Сборка `prompts/`, автотаблиц `README.md` и `_site/index.html`; проверки схемы, длины (`≤ 20 000`), меток, `FORBIDDEN`, `check_tracker_only`, ссылок/якорей, номеров правил/шагов/фаз, CSP и самотест `scripts/release.py`. |
| `scripts/page/` | Исходники однофайловой страницы GitHub Pages (`page.html`, `page.css`, `logic.js`, `app.js`). |
| `scripts/parity.mjs` | Сверка `scripts/page/logic.js` со сборкой `build.py` и строгая проверка политики CSP и хешей. |
| `scripts/smoke.mjs` | E2E smoke-тест страницы в headless Chrome (выбор параметров, URL-хэш, копирование/запасной путь, скачивание, предел длины, адаптивность, отсутствие сети и нарушений CSP). |
| `scripts/test-util.mjs` | Общие помощники `parity.mjs` и `smoke.mjs` (разбор и проверка целостности манифеста `cases.json`). |
| `scripts/release.py` | Проверка заголовков PR (Conventional Commits), расчёт SemVer, экранирование заметок релиза и детерминированная упаковка `agent-playbook-prompts-vX.Y.Z.tar.gz` + `SHA256SUMS`. |
| `docs/assets/` | Светлый и тёмный SVG-баннеры (`banner-light.svg`, `banner-dark.svg`, синхронные 7 карточек `00–06`). |
| `README.md` | Пользовательская документация; таблицы промптов и параметров между маркерами генерирует `scripts/build.py`. |
| `AGENTS.md` | Компактные сведения о проекте, трекере, CI и правилах сопровождения для агентов. |
| `CONTRIBUTING.md` | Правила для контрибьюторов: где править, тексты, проверки, заголовки PR и релизы. |
| `LICENSE` | Лицензия Apache-2.0 (защищённый юридический файл). |
| `.github/workflows/ci.yml` | Обязательная проверка `check` (self-hosted с меткой `ci-linux` для владельца, hosted `ubuntu-24.04` для форков/ботов/`hosted=true`), разделённые `upload-pages` и `deploy`. |
| `.github/workflows/release.yml` | Живой Draft Release на `push main`; публикация по метке `release` (после `ci`), закрытию вехи или `workflow_dispatch` только после успешного `check`; постпроверка `sha256sum -c` и `gh release verify`. |
| `.github/ISSUE_TEMPLATE/` | YAML-формы GitHub Issues (`task.yml`, `bug_report.yml`, `prompt_improvement.yml`, `config.yml`). |
| `.github/PULL_REQUEST_TEMPLATE.md` | Шаблон PR: проверки, отметка `release`, контекст и риски. |
| `.github/dependabot.yml` | Еженедельные обновления GitHub Actions группами с Conventional-префиксом `ci`. |
| `.gitignore` | Игнорируемые локальные файлы: `.env`, `.env.*`, `_site/`, `__pycache__/`, `*.py[cod]`. |

## Поток сборки и ключевые инварианты

```text
src/rules.md + src/scenarios/*.md + src/scenarios.toml + scripts/page/*
        │
        ▼
  scripts/build.py
        ├── prompts/00..06-*.md          (дефолтные промпты в репозитории)
        ├── README.md                    (таблицы между маркерами scenarios/params)
        ├── _site/index.html             (однофайловая страница, 0 внешних запросов, sha256 CSP)
        └── cases.json                   (манифест version/count/scenarios/sha256)
                ├── scripts/parity.mjs   (100% паритет Python ↔ JS + CSP)
                └── scripts/smoke.mjs    (headless Chrome E2E)
```

- **Платформенная нейтральность:** `src/` описывает возможности по сути, без названий клиентов, моделей, расширений и версий.
- **Один источник правил:** общие правила живут только в `src/rules.md`; дубли в сценариях не допускаются.
- **Модель «трекер-как-источник»:** `check_tracker_only()` в `scripts/build.py` препятствует возврату предписаний создавать локальный `docs/plan.md` в `src/rules.md` и `00–05` (в `06` допускаются примеры удаляемых legacy-файлов).
- **Предел длины:** каждый собранный промпт на всех вариантах параметров укладывается в `20 000` символов (при >`100` комбинаций дополнительно проверяются контрастный и худший по длине случаи).
- **Страница и CSP:** встроенные `<script>` и `<style>` разрешены только по `sha256`-хешам; `default-src 'none'`, внешних запросов и шрифтов нет; тёмная палитра в `page.css` дублируется для системной и ручной тем (контролируется `theme_colors()`), навигация `.rail`/`.route` использует `history.pushState` + `popstate`, динамический маршрут собирается через `@ROUTE_REST@`.
- **Детерминированные релизы:** архив `agent-playbook-prompts-vX.Y.Z.tar.gz` собирается с фиксированными `mtime=0`, `uid/gid=0`, `mode=0o644`; включены GitHub Immutable Releases, защита тегов `release-tags` (`refs/tags/v*`), `strict_required_status_checks_policy: true` в ruleset `main`, Dependabot `automated-security-fixes: true`, `has_wiki: false` и `squash_merge_commit_title=PR_TITLE`.
- **Одобрение владельца для решений из файлов:** действуют только решения владельца из основной ветки; защитные правила ослабляет лишь прямое указание в поручении; `.claude/settings.json` отсутствует — ограничения живут в пользовательской области.

## Технические ограничения и известные особенности

- `FORBIDDEN` в `scripts/build.py` неполон по природе: новые названия клиентов и моделей могут пройти проверку и требуют внимания при ревью.
- `anchors()` в `scripts/build.py` не распознаёт setext-заголовки и трактует подчёркивания у границы слова как курсив.
- `strip_code()` может принимать indented-код внутри списков за обычный текст.
- `cases.json` требует валидный манифест (`version`/`count`/`scenarios`/`sha256`): усечённый или сторонний файл без манифеста отклоняется.
- Smoke-тест проверяет страницу в headless Chrome/Chromium; старые браузеры и не-хромовые движки не входят в автоматический прогон.
- `deploy` GitHub Pages разделён на `upload-pages` и `deploy` с паузой 10 с и одним повтором `deploy-pages` для защиты от гонки видимости артефакта; внешние сбои сервиса Pages возможны.
- Одобрение запусков из форков в настройках Actions рекомендуется периодически переподтверждать через API при смене настроек CI или раннера.
- История прошлых этапов, аудитов и миграции на трекер сохранена в закрытых вехах/задачах GitHub, релизах `v1.0.0`, `v1.1.0`, `v2.0.0` и в истории Git (прежний `docs/plan.md` доступен через `git show 16b9a96:docs/plan.md`).
