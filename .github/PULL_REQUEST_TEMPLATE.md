## Что изменено

<!-- Коротко опишите цель и суть изменений -->

## Проверки

- [ ] Пересобраны `prompts/` и таблицы `README.md` (`python3 scripts/build.py`) — если менялись `src/` или `scripts/build.py`
- [ ] `python3 scripts/build.py --check --site <tmp>/site --parity-cases <tmp>/cases.json` — PASS (все варианты ≤ 20 000 символов, ссылки и номера правил/шагов валидны)
- [ ] `node scripts/parity.mjs <tmp>/site/index.html <tmp>/cases.json` — PASS
- [ ] `node scripts/smoke.mjs <tmp>/site/index.html <tmp>/cases.json` — PASS (`<tmp>` — временный каталог вне репозитория; в CI запускается на каждый PR)

## Контекст / риски

<!-- Связанные issue, заметные решения, визуальные скриншоты при правке UI -->
