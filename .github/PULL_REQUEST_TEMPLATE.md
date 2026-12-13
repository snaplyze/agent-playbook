## Что изменено

<!-- Коротко опишите цель и суть изменений. Заголовок PR должен быть в формате Conventional Commits: feat(scope): ..., fix(scope): ..., docs: ..., ci(deps): ... -->

## Проверки

- [ ] Заголовок PR соответствует Conventional Commits (проверяется в CI; локально: `python3 scripts/release.py check-title -- "<заголовок>"`)
- [ ] Пересобраны `prompts/` и таблицы `README.md` (`python3 scripts/build.py`) — если менялись `src/` или `scripts/build.py`
- [ ] `python3 scripts/build.py --check --site <tmp>/site --parity-cases <tmp>/cases.json` — PASS (все варианты ≤ 20 000 символов, ссылки, номера правил/шагов и `release.py` валидны)
- [ ] `node scripts/parity.mjs <tmp>/site/index.html <tmp>/cases.json` — PASS
- [ ] `node scripts/smoke.mjs <tmp>/site/index.html <tmp>/cases.json` — PASS (`<tmp>` — временный каталог вне репозитория; в CI запускается на каждый PR)

## Релиз

- [ ] Завершающий PR этапа или заметной пользовательской фичи → добавлена метка `release` (автоматическая публикация GitHub Release после слияния; без метки изменения накапливаются в живом Draft Release)

## Контекст / риски

<!-- Связанные issue, заметные решения, визуальные скриншоты при правке UI -->
