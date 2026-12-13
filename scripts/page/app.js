(() => {
  const root = document.documentElement;
  root.classList.add("js");
  const { scenarios: data, missing, limit } = JSON.parse(document.getElementById("data").textContent);
  const { clean, model: modelOf, compose } = playbook;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const narrow = matchMedia("(max-width: 640px)");
  const coarse = matchMedia("(pointer: coarse)");
  const stacked = matchMedia("(max-width: 960px)");
  const popoverApi = "showPopover" in HTMLElement.prototype;
  const esc = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const plural = (n) => n % 10 === 1 && n % 100 !== 11 ? "символ" : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? "символа" : "символов";
  const count = (n) => n.toLocaleString("ru-RU") + " " + plural(n);
  const replay = (el, cls) => {
    if (el.classList.contains(cls)) { el.classList.remove(cls); void el.offsetWidth; }
    el.classList.add(cls);
  };

  // --- Тема: системная, светлая или тёмная; выбор хранится в localStorage. Цвет theme-color — фон страницы
  // (--paper) выбранной темы: единственный источник цветов — CSS.
  const themeButtons = [...document.querySelectorAll("[data-theme-set]")];
  const themeMetas = [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => [m, m.getAttribute("content")]);
  function applyTheme(value) {
    if (value) root.dataset.theme = value; else delete root.dataset.theme;
    const paper = getComputedStyle(root).getPropertyValue("--paper").trim();
    themeMetas.forEach(([m, initial]) => m.setAttribute("content", value ? paper : initial));
    themeButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeSet === (value || ""))));
  }
  themeButtons.forEach((b) => b.addEventListener("click", () => {
    applyTheme(b.dataset.themeSet);
    try { b.dataset.themeSet ? localStorage.setItem("theme", b.dataset.themeSet) : localStorage.removeItem("theme"); } catch {}
  }));
  applyTheme(root.dataset.theme || "");

  // --- Уведомления: контейнер role=status живёт в DOM постоянно, фокус не переводится,
  // исчезают сами (факт уже в буфере обмена или в файле), пауза при наведении, клик закрывает.
  const toasts = document.querySelector(".toasts");
  const TOAST_ICON = {
    ok: '<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><path d="M6.5 10.3l2.4 2.4L13.6 8"/></svg>',
    warn: '<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><path d="M10 6.5v4.2M10 13.6v.2"/></svg>'
  };
  function toast(kind, text, life = 4200) {
    const el = document.createElement("div");
    el.className = "toast " + kind;
    el.style.setProperty("--life", life + "ms");
    el.innerHTML = TOAST_ICON[kind] + "<span></span>";
    el.lastElementChild.textContent = text;
    let remaining = life, startedAt = Date.now(), timer = 0;
    const arm = () => {
      clearTimeout(timer);
      startedAt = Date.now();
      timer = setTimeout(leave, reduced.matches ? remaining : remaining + 200);
    };
    const leave = () => {
      clearTimeout(timer);
      if (!el.isConnected || el.classList.contains("is-leaving")) return;
      el.classList.add("is-leaving");
      el.addEventListener("animationend", (e) => { if (e.animationName === "toast-out") el.remove(); });
      setTimeout(() => el.remove(), 600);
    };
    el.addEventListener("pointerenter", () => {
      clearTimeout(timer);
      remaining = Math.max(400, remaining - (Date.now() - startedAt));
    });
    el.addEventListener("pointerleave", () => { if (!el.classList.contains("is-leaving")) arm(); });
    el.addEventListener("animationend", (e) => { if (e.animationName === "toast-life") leave(); });
    el.addEventListener("click", leave);
    while (toasts.children.length >= 3) toasts.firstElementChild.remove();
    toasts.append(el);
    arm();
  }

  // --- Кастомный select: WAI-ARIA APG «Select-Only Combobox» (фокус остаётся на кнопке,
  // aria-activedescendant указывает на подсвеченный пункт). Список — popover в верхнем слое;
  // на узких экранах и при сенсорном вводе — нижняя шторка.
  function makeSelect(field, param, onChange) {
    const trigger = field.querySelector(".select-trigger");
    const pop = field.querySelector(".listbox-pop");
    const options = [...pop.querySelectorAll('[role="option"]')];
    const valueEl = trigger.querySelector(".select-value");
    const labels = param.option.map((o) => o.label.toLowerCase());
    let current = Number(trigger.dataset.value), active = current, nextActive = null, typed = "", typeTimer = 0;
    const isOpen = () => popoverApi ? pop.matches(":popover-open") : pop.classList.contains("is-open");

    function place() {
      const sheet = narrow.matches || coarse.matches;
      pop.classList.toggle("sheet", sheet);
      pop.style.cssText = "";
      if (sheet) return;
      // Размеры списка задает CSS: предел высоты (--list-max), высота пункта и рамка с отступами — для оценки
      // высоты, пока список скрыт и scrollHeight равен нулю.
      const css = getComputedStyle(pop);
      const px = (value) => parseFloat(value);
      const frame = px(css.paddingTop) + px(css.paddingBottom) + px(css.borderTopWidth) + px(css.borderBottomWidth);
      const r = trigger.getBoundingClientRect();
      const need = Math.min(pop.scrollHeight || options.length * px(getComputedStyle(options[0]).minHeight) + frame, px(css.getPropertyValue("--list-max")));
      const below = innerHeight - r.bottom - 12, above = r.top - 12;
      const up = below < need && above > below;
      pop.dataset.side = up ? "top" : "bottom";
      pop.style.left = r.left + "px";
      pop.style.width = r.width + "px";
      pop.style.setProperty("--space", (up ? above : below) + "px");
      if (up) pop.style.bottom = (innerHeight - r.top + 6) + "px"; else pop.style.top = (r.bottom + 6) + "px";
    }
    function setActive(i, scroll) {
      active = Math.max(0, Math.min(options.length - 1, i));
      options.forEach((o, k) => o.classList.toggle("is-active", k === active));
      trigger.setAttribute("aria-activedescendant", options[active].id);
      if (scroll) options[active].scrollIntoView({ block: "nearest" });
    }
    let scrollRaf = 0;
    const onScroll = (e) => {
      if (e.target instanceof Node && pop.contains(e.target)) return;
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (!isOpen()) return;
        if (!(narrow.matches || coarse.matches)) {
          const r = trigger.getBoundingClientRect();
          if (r.bottom < 0 || r.top > innerHeight) { closeList(); return; }
        }
        place();
      });
    };
    function opened(on) {
      trigger.setAttribute("aria-expanded", String(on));
      if (on) {
        place();
        setActive(active, true);
        addEventListener("scroll", onScroll, { capture: true, passive: true });
        addEventListener("resize", place);
      } else {
        active = current;
        if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
        trigger.removeAttribute("aria-activedescendant");
        removeEventListener("scroll", onScroll, { capture: true });
        removeEventListener("resize", place);
      }
    }
    const outside = (e) => { if (!pop.contains(e.target) && !trigger.contains(e.target)) closeList(); };
    function openList(focusIndex) {
      if (isOpen()) { if (focusIndex !== undefined) setActive(focusIndex, true); return; }
      nextActive = focusIndex === undefined ? current : focusIndex;
      active = nextActive;
      if (popoverApi) pop.showPopover();
      else { nextActive = null; pop.classList.add("is-open"); opened(true); document.addEventListener("pointerdown", outside, true); }
    }
    function closeList() {
      if (!isOpen()) return;
      active = current;
      nextActive = null;
      if (popoverApi) pop.hidePopover();
      else { pop.classList.remove("is-open"); opened(false); document.removeEventListener("pointerdown", outside, true); }
    }
    function set(i) {
      if (i === current) { active = i; return false; }
      current = i;
      active = i;
      trigger.dataset.value = String(i);
      valueEl.textContent = param.option[i].label;
      options.forEach((o, k) => o.setAttribute("aria-selected", String(k === i)));
      return true;
    }
    function commit(i) { const changed = set(i); closeList(); if (changed) onChange(); }
    if (popoverApi) {
      pop.addEventListener("beforetoggle", (e) => {
        if (e.newState === "open") {
          active = nextActive !== null ? nextActive : current;
          nextActive = null;
          place();
        } else {
          active = current;
          nextActive = null;
        }
      });
      pop.addEventListener("toggle", (e) => opened(e.newState === "open"));
    } else {
      trigger.addEventListener("click", () => isOpen() ? closeList() : openList());
    }
    trigger.addEventListener("keydown", (e) => {
      const k = e.key, open = isOpen();
      switch (k) {
        case "ArrowDown": e.preventDefault(); return open ? setActive(active + 1, true) : openList();
        case "ArrowUp":
          e.preventDefault();
          if (!open) return openList(0);
          return e.altKey ? commit(active) : setActive(active - 1, true);
        case "Enter": case " ": e.preventDefault(); return open ? commit(active) : openList();
        case "Tab": if (open) { commit(active); if (document.activeElement !== trigger) e.preventDefault(); } return;
        case "Escape": if (open) { e.preventDefault(); closeList(); } return;
        case "Home": e.preventDefault(); return open ? setActive(0, true) : openList(0);
        case "End": e.preventDefault(); return open ? setActive(options.length - 1, true) : openList(options.length - 1);
        case "PageUp": if (open) { e.preventDefault(); setActive(active - 10, true); } return;
        case "PageDown": if (open) { e.preventDefault(); setActive(active + 10, true); } return;
      }
      if (k.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      clearTimeout(typeTimer);
      typed += k.toLowerCase();
      typeTimer = setTimeout(() => { typed = ""; }, 500);
      const same = typed.length > 1 && [...typed].every((c) => c === typed[0]);
      const needle = same ? typed[0] : typed;
      const start = same || typed.length === 1 ? active + 1 : active;
      for (let n = 0; n < labels.length; n++) {
        const i = (start + n) % labels.length;
        if (labels[i].startsWith(needle)) { open ? setActive(i, true) : openList(i); break; }
      }
    });
    trigger.addEventListener("keyup", (e) => { if (e.key === " ") e.preventDefault(); });
    pop.addEventListener("mousedown", (e) => e.preventDefault());
    options.forEach((o, i) => {
      o.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse" && i !== active) setActive(i); });
      o.addEventListener("click", () => { trigger.focus({ preventScroll: true }); commit(i); });
    });
    return { set, value: () => current };
  }

  // --- Переключение сценариев: один виден, остальные скрыты; переход через View Transitions, если есть.
  const sections = [...document.querySelectorAll(".scenario")];
  const links = [...document.querySelectorAll(".rail a[data-id]")];
  const rail = document.querySelector(".rail ul");
  function moveIndicator() {
    const link = rail.querySelector('a[aria-current="page"]');
    if (!link) return;
    rail.style.setProperty("--ind-top", link.offsetTop + "px");
    rail.style.setProperty("--ind-h", link.offsetHeight + "px");
    if (stacked.matches) rail.scrollTo({ left: link.offsetLeft - (rail.clientWidth - link.offsetWidth) / 2, behavior: reduced.matches ? "auto" : "smooth" });
  }
  const panels = new Map();
  function show(id, scroll) {
    panels.get(id)?.mount();
    sections.forEach((section) => { section.hidden = section.id !== id; });
    links.forEach((link) => link.dataset.id === id ? link.setAttribute("aria-current", "page") : link.removeAttribute("aria-current"));
    moveIndicator();
    const section = document.getElementById(id);
    if (scroll && section.getBoundingClientRect().top < 0) section.scrollIntoView({ block: "start" });
  }
  const sectionIds = new Set(sections.map((s) => s.id));
  function parseHash() {
    const raw = location.hash.slice(1);
    const q = raw.indexOf("?");
    const id = q < 0 ? raw : raw.slice(0, q);
    return { id: sectionIds.has(id) ? id : null, query: q < 0 ? "" : raw.slice(q + 1) };
  }
  const initHash = parseHash();
  let activeId = initHash.id || sections[0].id;
  function go(id, scroll) {
    if (activeId === id && !document.getElementById(id).hidden) return show(id, scroll);
    activeId = id;
    const run = () => show(id, scroll);
    if (document.startViewTransition && !reduced.matches) document.startViewTransition(run); else run();
  }
  document.querySelectorAll('.rail a[href^="#"]').forEach((link) => {
    const id = link.getAttribute("href").slice(1);
    if (!sectionIds.has(id)) return;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      const target = panels.get(id)?.getHash() || "#" + id;
      if (location.hash !== target) {
        try { history.pushState(null, "", target); } catch {}
      }
      go(id, true);
    });
  });
  const skipLink = document.querySelector(".skip");
  if (skipLink) {
    skipLink.addEventListener("click", (event) => {
      event.preventDefault();
      const main = document.getElementById("main");
      if (main) { main.focus(); main.scrollIntoView({ block: "start" }); }
    });
  }
  function syncFromHash() {
    const { id, query } = parseHash();
    if (id) {
      panels.get(id)?.applyQuery(query);
      if (id !== activeId) go(id, true);
      return;
    }
    if (!location.hash && activeId !== sections[0].id) go(sections[0].id, true);
  }
  addEventListener("popstate", syncFromHash);
  addEventListener("hashchange", syncFromHash);
  addEventListener("resize", moveIndicator);
  if (document.fonts) document.fonts.ready.then(moveIndicator);

  // Подсветка: один проход на строку, чтобы пересечение `` ` `` и `**` во вводе не ломало вложенность тегов.
  function highlightLine(line) {
    if (/^#{1,6} /.test(line)) return '<span class="h">' + esc(line) + "</span>";
    let prefix = "";
    const marker = line.match(/^(\s*)(- |\d+\. )/);
    if (marker) {
      prefix = marker[1] + '<span class="m">' + marker[2] + "</span>";
      line = line.slice(marker[0].length);
    }
    return prefix + esc(line).replace(/`([^`]+)`|\*\*([^`*]+(?:\*(?!\*)[^`*]*)*)\*\*/g, (match, code) =>
      code !== undefined ? '<span class="c">' + match + "</span>" : '<span class="b">' + match + "</span>"
    );
  }
  const highlightBlock = (block) => block.split("\n").map(highlightLine).join("\n");

  function isSameState(param, a, b) {
    if (param.choices) {
      if (a.picked.length !== b.picked.length) return false;
      const sa = [...a.picked].sort(), sb = [...b.picked].sort();
      return sa.every((v, k) => v === sb[k]);
    }
    if (a.index !== b.index) return false;
    return param.option[a.index].input === undefined || clean(a.input || "") === clean(b.input || "");
  }

  sections.forEach((section) => {
    const pre = section.querySelector(".prompt");
    // Текст по умолчанию — то, что собрала сборка и показывает <pre> до первой отрисовки.
    const defaultText = pre.textContent;
    const model = modelOf(data.find((item) => item.id === section.id), defaultText);
    const meta = section.querySelector(".meta");
    const budget = section.querySelector(".budget");
    const budgetFill = section.querySelector(".budget-fill");
    const changedPill = section.querySelector(".changed-pill");
    const bar = section.querySelector(".bar");
    const resetButton = section.querySelector('[data-action="reset"]');
    const fields = [...section.querySelectorAll(".field[data-index]")];
    const selects = new Map();
    const touched = new Set(); // поля, у которых пустое значение уже показано подсказкой
    let mounted = false, paramNodes = [], text = defaultText, previous = null, over = false;

    if ("IntersectionObserver" in window) {
      new IntersectionObserver(([entry]) => bar.classList.toggle("is-stuck", !entry.isIntersecting && entry.boundingClientRect.top < 0))
        .observe(section.querySelector(".bar-sentinel"));
    }
    fields.forEach((field) => {
      const param = model.params[field.dataset.index];
      if (param.choices) {
        const toggle = field.querySelector('[data-action="toggle-chips"]');
        if (toggle) {
          toggle.addEventListener("click", () => {
            const inputs = [...field.querySelectorAll("input")];
            const turnOn = inputs.every((input) => !input.checked);
            inputs.forEach((input) => { input.checked = turnOn; });
            render();
          });
        }
        return;
      }
      selects.set(field, makeSelect(field, param, () => {
        render();
        const input = field.querySelector(".extra-input:not([hidden])");
        if (input && !clean(input.value)) input.focus();
      }));
    });

    // Чтение состояния элементов управления, как в model.defaults и в states у compose; DOM не меняет.
    function read(field) {
      const param = model.params[field.dataset.index];
      if (param.choices) return { picked: [...field.querySelectorAll("input:checked")].map((input) => input.value) };
      const input = field.querySelector(".extra-input");
      return { index: selects.get(field).value(), input: input ? input.value : "" };
    }
    // Синхронизация: приводит элементы управления и то, что из них следует (видимость поля значения,
    // подсказка, aria-invalid), к состоянию. Повторный вызов с тем же состоянием ничего не меняет.
    function sync(field, state) {
      const index = Number(field.dataset.index);
      const param = model.params[index];
      const dirty = !isSameState(param, state, model.defaults[index]);
      field.dataset.dirty = String(dirty);
      if (param.choices) {
        field.querySelectorAll("input").forEach((input) => { input.checked = state.picked.includes(input.value); });
        const countEl = field.querySelector(".field-count");
        if (countEl) countEl.textContent = state.picked.length + " из " + param.choices.length;
        const toggle = field.querySelector('[data-action="toggle-chips"]');
        if (toggle) toggle.textContent = state.picked.length ? "Снять все" : "Выбрать все";
        return;
      }
      const badge = field.querySelector(".field-badge");
      if (badge) badge.hidden = !dirty;
      selects.get(field).set(state.index);
      const option = param.option[state.index];
      const input = field.querySelector(".extra-input");
      const extra = field.querySelector(".extra");
      if (input) {
        const value = state.input || "";
        const need = option.input !== undefined;
        const empty = need && !clean(value);
        const invalid = empty && touched.has(field);
        const note = field.querySelector(".note");
        if (input.value !== value) input.value = value;
        input.hidden = !need;
        input.required = need;
        input.placeholder = option.input || "";
        input.setAttribute("aria-invalid", String(invalid));
        note.hidden = !invalid;
        if (invalid) input.setAttribute("aria-describedby", note.id);
        else input.removeAttribute("aria-describedby");
      }
      if (extra) extra.dataset.open = String(Boolean(input && !input.hidden));
    }
    // Кодирование/декодирование не-default параметров в хэш URL (#<id>?p0=3&t0=...) с безопасным фолбэком на defaults.
    function encodeQuery(states) {
      const qs = new URLSearchParams();
      model.params.forEach((param, i) => {
        const st = states[i];
        if (isSameState(param, st, model.defaults[i])) return;
        if (param.choices) {
          const idxs = [];
          param.choices.forEach((c, k) => { if (st.picked.includes(c)) idxs.push(k); });
          qs.set("p" + i, idxs.join(","));
        } else {
          qs.set("p" + i, String(st.index));
          if (param.option[st.index].input !== undefined && st.input) qs.set("t" + i, st.input);
        }
      });
      const str = qs.toString();
      return str.length <= 2000 ? str : "";
    }
    function decodeQuery(query) {
      const qs = new URLSearchParams(query);
      return model.params.map((param, i) => {
        const def = model.defaults[i];
        if (!qs.has("p" + i)) return def;
        const raw = qs.get("p" + i);
        if (param.choices) {
          if (raw === "") return { picked: [] };
          const chosen = new Set();
          for (const tok of raw.split(",")) {
            if (!/^\d+$/.test(tok)) return def;
            const k = Number(tok);
            if (k >= param.choices.length) return def;
            chosen.add(param.choices[k]);
          }
          return { picked: param.choices.filter((c) => chosen.has(c)) };
        }
        if (!/^\d+$/.test(raw)) return def;
        const idx = Number(raw);
        if (idx >= param.option.length) return def;
        const opt = param.option[idx];
        return { index: idx, input: opt.input !== undefined ? (qs.get("t" + i) ?? "").replace(/[\r\n]+/g, " ") : "" };
      });
    }
    let lastQuery = "";
    function render({ initial = false, pulse = true, syncUrl = true } = {}) {
      if (!mounted) { mounted = true; initial = true; }
      const states = fields.map((field) => {
        const state = read(field);
        sync(field, state);
        return state;
      });
      const result = compose(model, states, missing);
      const lines = result.lines;
      text = result.text;
      const changed = previous ? lines.map((line, i) => line !== previous[i] ? i : -1).filter((i) => i >= 0) : [];
      previous = lines;
      if (initial) {
        if (lines.length) {
          const beforeHtml = highlightBlock(model.before + "## Параметры");
          const paramsHtml = lines.map((line) => '<span class="p">' + highlightLine(line) + "</span>").join("\n");
          const afterHtml = model.after ? "\n" + highlightBlock(model.after.slice(1)) : "";
          pre.innerHTML = beforeHtml + "\n" + paramsHtml + afterHtml;
          paramNodes = [...pre.querySelectorAll(":scope > .p")];
        } else {
          pre.innerHTML = highlightBlock(text);
          paramNodes = [];
        }
      } else {
        changed.forEach((i) => {
          const node = paramNodes[i];
          node.innerHTML = highlightLine(lines[i]);
          if (pulse) replay(node, "changed");
        });
      }
      const dirtyCount = fields.filter((field) => field.dataset.dirty === "true").length;
      if (changedPill) {
        changedPill.hidden = dirtyCount === 0;
        if (dirtyCount) changedPill.textContent = "Изменено: " + dirtyCount;
      }
      // Предел длины: пометка у счетчика всегда видна, объявление для чтения с экрана — один раз при пересечении
      // предела, а не на каждый символ ввода. Копирование и скачивание остаются доступны.
      const longer = text.length > limit;
      const ratio = Math.min(100, (text.length / limit) * 100);
      meta.textContent = count(text.length) + (longer ? " — больше " + limit.toLocaleString("ru-RU") : "");
      meta.classList.toggle("is-over", longer);
      if (budget && budgetFill) {
        budget.dataset.state = longer ? "over" : "ok";
        budgetFill.style.setProperty("--fill", ratio.toFixed(1) + "%");
      }
      if (longer && !over) toast("warn", "Промпт длиннее " + count(limit) + ": клиент может не принять его одним сообщением", 8000);
      over = longer;
      if (pulse) changed.forEach((i) => replay(fields[i], "is-pulse"));
      if (resetButton) {
        const cleanState = dirtyCount === 0;
        resetButton.disabled = cleanState;
        resetButton.setAttribute("aria-hidden", String(cleanState));
      }
      lastQuery = encodeQuery(states);
      if (syncUrl && activeId === section.id && (lastQuery || parseHash().id === section.id)) {
        const want = "#" + section.id + (lastQuery ? "?" + lastQuery : "");
        if (location.hash !== want) { try { history.replaceState(null, "", want); } catch {} }
      }
    }
    section.addEventListener("input", (event) => {
      const typing = event.target.matches(".extra-input");
      if (typing) touched.add(event.target.closest(".field"));
      render({ pulse: !typing });
    });
    pre.addEventListener("animationend", (e) => { if (e.animationName === "changed") e.target.classList.remove("changed"); });
    fields.forEach((field) => field.addEventListener("animationend", (e) => { if (e.animationName === "label-pulse") field.classList.remove("is-pulse"); }));
    panels.set(section.id, {
      mount: () => { if (!mounted) render({ initial: true, syncUrl: false }); },
      applyQuery: (query) => {
        touched.clear();
        const next = query ? decodeQuery(query) : model.defaults;
        fields.forEach((field, i) => sync(field, next[i]));
        render({ initial: !mounted, pulse: false, syncUrl: false });
      },
      getHash: () => "#" + section.id + (lastQuery ? "?" + lastQuery : ""),
    });

    // Пустое обязательное значение: не отдаём промпт с меткой «не указано», а ведём к полю.
    function blocked() {
      const input = [...section.querySelectorAll(".extra-input:not([hidden])")].find((candidate) => !clean(candidate.value));
      if (!input) return false;
      const field = input.closest(".field");
      touched.add(field);
      render();
      replay(input, "is-shake");
      toast("warn", "Заполните поле «" + field.querySelector(".label").textContent + "»");
      input.focus();
      return true;
    }
    function done(button, label, kind, message) {
      const text = button.querySelector(".btn-label");
      const original = button.dataset.label || (button.dataset.label = text.textContent);
      text.textContent = label;
      button.classList.toggle("is-done", kind === "ok");
      clearTimeout(button.timer);
      button.timer = setTimeout(() => { text.textContent = original; button.classList.remove("is-done"); }, 2200);
      toast(kind, message);
    }
    section.querySelector('[data-action="copy"]').addEventListener("click", (event) => {
      const button = event.currentTarget;
      if (blocked()) return;
      // writeText вызывается в обработчике клика: пока жива пользовательская активация. Промис из исполнителя ловит и
      // синхронный сбой (нет navigator.clipboard), и отказ: у обоих один запасной путь.
      new Promise((resolve) => resolve(navigator.clipboard.writeText(text))).then(
        () => done(button, "Скопировано", "ok", "Промпт скопирован: " + count(text.length)),
        () => {
          // Конец выделения — начало следующего узла: иначе браузер не включает в копию завершающий перевод строки.
          // Узел есть всегда: если разметка ничего не оставила после <pre>, это пустой текстовый узел.
          if (!pre.nextSibling) pre.after(document.createTextNode(""));
          const range = document.createRange();
          range.setStart(pre, 0);
          range.setEnd(pre.nextSibling, 0);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          done(button, "Выделено", "warn", "Буфер обмена недоступен. Текст выделен: нажмите Ctrl+C");
        });
    });
    section.querySelector('[data-action="download"]').addEventListener("click", (event) => {
      if (blocked()) return;
      const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
      const link = Object.assign(document.createElement("a"), { href: url, download: section.dataset.file });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      done(event.currentTarget, "Скачано", "ok", "Файл " + section.dataset.file + " скачан");
    });
    if (resetButton) resetButton.addEventListener("click", () => {
      const wasFocused = document.activeElement === resetButton;
      touched.clear();
      fields.forEach((field, i) => sync(field, model.defaults[i]));
      render();
      if (wasFocused) section.querySelector(".params-head h3")?.focus({ preventScroll: true });
      toast("ok", "Параметры сброшены");
    });
  });

  if (initHash.id && initHash.query) panels.get(initHash.id)?.applyQuery(initHash.query);
  show(activeId, false);
  // Браузер прокрутил к якорю до того, как скрипт спрятал остальные промпты: выравниваем заново.
  if (initHash.id) document.getElementById(activeId).scrollIntoView({ block: "start" });
})();
