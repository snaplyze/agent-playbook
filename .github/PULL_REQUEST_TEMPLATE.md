## Что изменено

<!-- Коротко опишите цель и суть изменений -->

## Проверки

- [ ] Пересобраны `prompts/` и таблицы `README.md` (`python3 scripts/build.py`) — если менялись `src/` или `scripts/build.py`
- [ ] `python3 scripts/build.py --check` — PASS (все варианты ≤ 20 000 символов, ссылки и номера правил/шагов валидны)
- [ ] `node scripts/parity.mjs` — PASS
- [ ] `node scripts/smoke.mjs` — PASS (если менялись `scripts/page/`, `scripts/build.py` или параметры в `src/scenarios.toml`)

## Контекст / риски

<!-- Связанные issue, заметные решения, визуальные скриншоты при правке UI -->
