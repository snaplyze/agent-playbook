#!/usr/bin/env python3
"""Инструмент релизов agent-playbook: проверка заголовков PR (Conventional Commits),
расчёт следующей SemVer-версии, генерация русских заметок релиза и детерминированная упаковка
артефактов (prompts-*.tar.gz + SHA256SUMS) без CHANGELOG.md в репозитории.

  python3 scripts/release.py check-title "<заголовок PR>"
  python3 scripts/release.py plan [--version vX.Y.Z] [--highlights "..."] [--milestone "..."] [--json]
  python3 scripts/release.py package --version vX.Y.Z --out <dir>
  python3 scripts/release.py --self-test
"""
import sys

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="backslashreplace")
if sys.version_info < (3, 11):
    sys.exit(f"release: нужен Python 3.11 или новее, запущен {sys.version.split()[0]}")

import argparse
import contextlib
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO = "snaplyze/agent-playbook"
PAGES_URL = "https://snaplyze.github.io/agent-playbook/"

ALLOWED_TYPES = ("feat", "fix", "perf", "docs", "test", "ci", "build", "refactor", "chore", "revert")
CONVENTIONAL = re.compile(
    rf"^(?P<type>{'|'.join(ALLOWED_TYPES)})"
    r"(?:\((?P<scope>[a-z0-9][a-z0-9._/-]*(?:,[a-z0-9][a-z0-9._/-]*)*)\))?"
    r"(?P<bang>!)?"
    r":\s+(?P<desc>\S.*)$"
)
REVERT_TITLE = re.compile(r'^Revert\s+"(.+)"$')
MERGE_PR = re.compile(r"^Merge pull request #(\d+) from ")
PR_SUFFIX = re.compile(r"\s*\(#(\d+)\)\s*$")
SEMVER = re.compile(r"^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
BREAKING_FOOTER = re.compile(r"^BREAKING[ -]CHANGE:\s*\S", re.M)

PROMPT_SCOPES = {"prompts", "prompt", "rules", "audit", "plan", "execute", "publish", "setup", "ci-speedup"}
PAGE_SCOPES = {"page", "ui", "ux", "a11y", "assets"}
INFRA_TYPES = {"docs", "test", "ci", "build", "chore"}


def fail(message):
    sys.exit(f"release: {message}")


def parse_semver(tag):
    match = SEMVER.fullmatch(tag)
    if not match:
        return None
    return tuple(int(part) for part in match.groups())


def validate_title(title):
    """Проверяет заголовок PR на формат Conventional Commits. Возвращает None при успехе или текст ошибки."""
    if not isinstance(title, str) or not title.strip():
        return "пустой заголовок PR"
    if "\n" in title or "\r" in title:
        return "заголовок PR должен быть в одну строку"
    cleaned = title.strip()
    revert = REVERT_TITLE.fullmatch(cleaned)
    if revert:
        return None if CONVENTIONAL.fullmatch(revert.group(1).strip()) else (
            f"заголовок Revert должен ссылаться на Conventional Commit: {cleaned!r}"
        )
    if not CONVENTIONAL.fullmatch(cleaned):
        allowed = ", ".join(ALLOWED_TYPES)
        return (
            f"заголовок PR не соответствует Conventional Commits: {cleaned!r}\n"
            f"Ожидается: <type>(<scope>): <описание> (или <type>: <описание>), "
            f"где type ∈ {{{allowed}}}, например: feat(page): ..., fix(build): ..., ci(deps): ..."
        )
    return None


def git(*args, cwd=ROOT):
    proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, encoding="utf-8")
    if proc.returncode != 0:
        fail(f"git {' '.join(args)}: {proc.stderr.strip() or f'exit {proc.returncode}'}")
    return proc.stdout


def latest_tag(ref="HEAD", root=ROOT):
    out = git("tag", "--merged", ref, "--list", "v*.*.*", "--sort=-v:refname", cwd=root)
    for line in out.splitlines():
        tag = line.strip()
        if parse_semver(tag):
            return tag
    return None


def tag_exists(tag, root=ROOT):
    proc = subprocess.run(["git", "rev-parse", "-q", "--verify", f"refs/tags/{tag}"], cwd=root, capture_output=True, text=True)
    return proc.returncode == 0


def parse_commit(sha, subject, body, files):
    """Разбирает один first-parent коммит (squash или merge PR) в структурированную запись."""
    pr_number = None
    headline = subject.strip()
    merge_match = MERGE_PR.match(headline)
    if merge_match:
        pr_number = int(merge_match.group(1))
        body_lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
        if body_lines:
            headline = body_lines[0]
    else:
        pr_match = PR_SUFFIX.search(headline)
        if pr_match:
            pr_number = int(pr_match.group(1))
            headline = headline[:pr_match.start()].strip()

    breaking = bool(BREAKING_FOOTER.search(body))
    ctype, scopes, desc = "other", [], headline
    revert = REVERT_TITLE.fullmatch(headline)
    if revert:
        ctype, desc = "revert", f"Откат: {revert.group(1)}"
    else:
        match = CONVENTIONAL.fullmatch(headline)
        if match:
            ctype = match.group("type")
            scopes = [s.strip() for s in (match.group("scope") or "").split(",") if s.strip()]
            desc = match.group("desc").strip()
            if match.group("bang"):
                breaking = True

    return {
        "sha": sha[:7],
        "type": ctype,
        "scopes": scopes,
        "breaking": breaking,
        "desc": desc,
        "pr": pr_number,
        "files": files,
    }


def collect_commits(prev_tag, ref="HEAD", root=ROOT):
    rev_range = f"{prev_tag}..{ref}" if prev_tag else ref
    # Разделители \x1e (запись) и \x1f (поля): устойчивы к переносам строк и кавычкам в теле коммитов.
    raw = git("log", "--first-parent", "--name-only", "--format=%x1e%H%x1f%s%x1f%b%x1f", rev_range, cwd=root)
    commits = []
    for chunk in raw.split("\x1e"):
        if not chunk.strip():
            continue
        parts = chunk.split("\x1f")
        if len(parts) < 4:
            continue
        sha, subject, body, files_raw = parts[0].strip(), parts[1], parts[2], parts[3]
        files = [ln.strip() for ln in files_raw.splitlines() if ln.strip()]
        commits.append(parse_commit(sha, subject, body, files))
    return commits


def next_version(prev_tag, commits, explicit=None):
    if explicit:
        parsed = parse_semver(explicit)
        if not parsed:
            fail(f"некорректная версия {explicit!r}: ожидается формат vMAJOR.MINOR.PATCH (например v1.0.0)")
        if prev_tag and parsed <= parse_semver(prev_tag):
            fail(f"версия {explicit} должна быть больше последнего тега {prev_tag}")
        return explicit
    if not prev_tag:
        return "v1.0.0"
    major, minor, patch = parse_semver(prev_tag)
    if not commits:
        return prev_tag
    if any(c["breaking"] for c in commits):
        return f"v{major + 1}.0.0"
    if any(c["type"] == "feat" for c in commits):
        return f"v{major}.{minor + 1}.0"
    return f"v{major}.{minor}.{patch + 1}"


def plan_release(ref="HEAD", explicit=None, highlights="", milestone="", root=ROOT):
    prev = latest_tag(ref, root=root)
    commits = collect_commits(prev, ref, root=root)
    version = next_version(prev, commits, explicit=explicit)
    has_changes = bool(commits)
    if has_changes and tag_exists(version, root=root):
        fail(f"тег {version} уже существует; укажите более новую версию или оставьте --version пустым")
    notes = render_notes(version, prev, commits, highlights=highlights, milestone=milestone) if has_changes else ""
    return {
        "version": version,
        "prev_tag": prev or "",
        "commit_count": len(commits),
        "has_changes": has_changes,
        "notes": notes,
    }


def categorize(commit):
    """Распределяет коммит по категории ценности для читателя релиза."""
    if commit["breaking"]:
        return "breaking"
    ctype = commit["type"]
    scopes = set(commit["scopes"])
    files = commit["files"]
    is_prompt = bool(scopes & PROMPT_SCOPES) or any(f.startswith(("src/", "prompts/")) for f in files)
    is_page = bool(scopes & PAGE_SCOPES) or any(f.startswith(("scripts/page/", "docs/assets/")) for f in files)
    if ctype == "fix":
        return "fixes"
    if ctype in INFRA_TYPES:
        return "infra"
    if is_prompt:
        return "prompts"
    if is_page:
        return "page"
    if ctype == "feat":
        return "features"
    if ctype in ("perf", "refactor", "revert"):
        return "fixes"
    return "infra"


MARKDOWN_ESCAPE = str.maketrans({
    "\\": "\\\\", "`": "\\`", "*": "\\*", "_": "\\_", "~": "\\~",
    "[": "\\[", "]": "\\]", "|": "\\|", "<": "\\<", ">": "\\>", "&": "\\&",
})


def escape_markdown(text):
    """Экранирует Markdown/HTML в динамическом тексте заметок релиза."""
    return text.translate(MARKDOWN_ESCAPE)


def format_entry(commit):
    scopes = ", ".join(escape_markdown(scope) for scope in commit["scopes"])
    prefix = f"**{scopes}:** " if scopes else ""
    if isinstance(commit["pr"], int):
        ref = f" (#{commit['pr']})"
    else:
        ref = f" (`{escape_markdown(str(commit['sha']))}`)"
    return f"- {prefix}{escape_markdown(commit['desc'])}{ref}"


def render_notes(version, prev_tag, commits, highlights="", milestone=""):
    """Формирует структурированные русские заметки релиза для GitHub Releases."""
    sections = []
    if highlights.strip():
        sections.append("### Главное\n\n" + highlights.strip())
    elif milestone.strip():
        sections.append(f"### Главное\n\nРелиз по итогам этапа **{escape_markdown(milestone.strip())}**.")

    buckets = {"breaking": [], "prompts": [], "page": [], "features": [], "fixes": [], "infra": []}
    for commit in commits:
        buckets[categorize(commit)].append(format_entry(commit))

    titles = (
        ("breaking", "Критические изменения"),
        ("prompts", "Промпты и правила"),
        ("page", "Страница и интерфейс"),
        ("features", "Новые возможности"),
        ("fixes", "Исправления и улучшения"),
    )
    if prev_tag is None and highlights.strip():
        # Первый релиз с явным блоком «Главное»: длинную стартовую историю сворачиваем.
        all_items = [format_entry(c) for c in commits]
        if all_items:
            sections.append(
                f"<details>\n<summary>История изменений до {version} ({len(all_items)})</summary>\n\n"
                + "\n".join(all_items)
                + "\n</details>"
            )
    else:
        for key, title in titles:
            if buckets[key]:
                sections.append(f"### {title}\n\n" + "\n".join(buckets[key]))
        if buckets["infra"]:
            sections.append(
                f"<details>\n<summary>Инфраструктура, сборка, тесты и документация ({len(buckets['infra'])})</summary>\n\n"
                + "\n".join(buckets["infra"])
                + "\n</details>"
            )

    archive_name = f"agent-playbook-prompts-{version}.tar.gz"
    footer_lines = [
        f"**Страница параметров:** {PAGES_URL}",
        f"**Проверка артефакта:** `sha256sum -c SHA256SUMS` (`{archive_name}`) и `gh release verify {version}`",
    ]
    if prev_tag:
        footer_lines.append(f"**Полный список изменений:** https://github.com/{REPO}/compare/{prev_tag}...{version}")
    else:
        footer_lines.append(f"**Список коммитов:** https://github.com/{REPO}/commits/{version}")
    sections.append("\n".join(footer_lines))
    return "\n\n".join(sections) + "\n"


def build_package(version, out_dir, root=ROOT):
    """Собирает детерминированный tar.gz с prompts/*.md, README.md, LICENSE и файл SHA256SUMS."""
    if not parse_semver(version):
        fail(f"некорректная версия {version!r}: ожидается vMAJOR.MINOR.PATCH")
    root = Path(root)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    prefix = f"agent-playbook-prompts-{version}"
    archive_path = out / f"{prefix}.tar.gz"
    files = sorted((root / "prompts").glob("*.md")) + [root / "README.md", root / "LICENSE"]
    missing = [p for p in files if not p.is_file()]
    if missing:
        fail(f"нет файлов для упаковки: {', '.join(str(p.relative_to(root)) for p in missing)}")

    with archive_path.open("wb") as raw_file:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_file, mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
                for path in files:
                    rel = path.relative_to(root).as_posix()
                    data = path.read_bytes()
                    info = tarfile.TarInfo(name=f"{prefix}/{rel}")
                    info.size = len(data)
                    info.mtime = 0
                    info.uid = 0
                    info.gid = 0
                    info.uname = ""
                    info.gname = ""
                    info.mode = 0o644
                    tar.addfile(info, io.BytesIO(data))

    digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
    sums_path = out / "SHA256SUMS"
    sums_path.write_text(f"{digest}  {archive_path.name}\n", encoding="utf-8", newline="\n")
    return archive_path, sums_path, digest


def self_test():
    """Самопроверка логики заголовков, SemVer, категоризации, заметок и воспроизводимости упаковки."""
    errors = []
    good_titles = (
        "feat(page): добавить URL-параметры",
        "fix(build,ci): поправить проверку CSP",
        "feat!: сменить формат параметров",
        "ci(deps): bump actions/checkout from 7.0.1 to 7.0.2",
        "docs: обновить README",
        'Revert "feat(page): добавить URL-параметры"',
    )
    bad_titles = (
        "",
        "update readme",
        "Feature: add thing",
        "feat(Page): uppercase scope",
        "feat: строка 1\nстрока 2",
        'Revert "плохой заголовок"',
    )
    for t in good_titles:
        err = validate_title(t)
        if err:
            errors.append(f"check-title отклонил валидный {t!r}: {err}")
    for t in bad_titles:
        if validate_title(t) is None:
            errors.append(f"check-title пропустил невалидный {t!r}")

    c_fix = parse_commit("1111111", "fix(page): починить фокус (#10)", "", ["scripts/page/app.js"])
    c_feat = parse_commit("2222222", "feat(prompts): новый параметр (#11)", "", ["src/scenarios.toml"])
    c_break = parse_commit("3333333", "feat(prompts)!: новый формат (#12)", "", ["src/rules.md"])
    c_footer_break = parse_commit("5555555", "feat(page): смена URL (#14)", "Описание\n\nBREAKING CHANGE: новый формат хэша", ["scripts/page/app.js"])
    c_merge = parse_commit("4444444", "Merge pull request #13 from snaplyze/fix/ci", "ci(deps): обновить action\n", [".github/workflows/ci.yml"])

    if next_version(None, [c_fix]) != "v1.0.0":
        errors.append("первый релиз без тега должен быть v1.0.0")
    if next_version("v1.0.0", [c_fix]) != "v1.0.1":
        errors.append("fix должен поднимать patch до v1.0.1")
    if next_version("v1.0.0", [c_fix, c_feat]) != "v1.1.0":
        errors.append("feat должен поднимать minor до v1.1.0")
    if next_version("v1.2.3", [c_feat, c_break]) != "v2.0.0":
        errors.append("breaking должен поднимать major до v2.0.0")
    if next_version("v1.2.3", [c_footer_break]) != "v2.0.0":
        errors.append("BREAKING CHANGE в теле коммита должен поднимать major до v2.0.0")
    if next_version("v1.0.0", []) != "v1.0.0":
        errors.append("пустой список коммитов не должен менять версию")
    if next_version("v1.0.0", [c_fix], explicit="v1.0.1") != "v1.0.1":
        errors.append("явная версия новее последнего тега должна приниматься")
    if next_version(None, [c_fix], explicit="v1.0.0") != "v1.0.0":
        errors.append("явная первая версия должна приниматься")

    def expect_exit(action):
        try:
            with contextlib.redirect_stderr(io.StringIO()):
                action()
        except SystemExit:
            return True
        return False

    if not expect_exit(lambda: next_version("v1.0.0", [c_fix], explicit="v0.9.0")):
        errors.append("явная версия ниже последнего тега должна отклоняться")
    if not expect_exit(lambda: next_version("v1.0.0", [c_fix], explicit="v1.0.0")):
        errors.append("явная версия, равная последнему тегу, должна отклоняться")
    if c_merge["pr"] != 13 or c_merge["type"] != "ci" or categorize(c_merge) != "infra":
        errors.append(f"неверный разбор merge PR: {c_merge}")
    if categorize(c_feat) != "prompts" or categorize(c_fix) != "fixes" or categorize(c_break) != "breaking":
        errors.append("неверная категоризация коммитов")

    notes = render_notes("v1.1.0", "v1.0.0", [c_feat, c_fix, c_merge])
    for needle in ("### Промпты и правила", "### Исправления и улучшения", "<details>", "compare/v1.0.0...v1.1.0", "SHA256SUMS"):
        if needle not in notes:
            errors.append(f"в заметках релиза нет {needle!r}")
    markdown_commit = parse_commit("6666666", "feat(page_test): literal <pre> | [x](http://e) *stars* & `code` (#15)", "", ["scripts/page/app.js"])
    markdown_notes = render_notes("v1.1.0", "v1.0.0", [markdown_commit], highlights="- **Жирный** [ссылка](http://e)")
    for needle in ("\\<pre\\>", "\\|", "\\[x\\]", "\\*stars\\*", "\\&", "\\`code\\`", "**page\\_test:**", "**Жирный**", "[ссылка](http://e)"):
        if needle not in markdown_notes:
            errors.append(f"в экранированных заметках релиза нет {needle!r}")
    for forbidden in ("<pre>", "[x](http://e)"):
        if forbidden in markdown_notes:
            errors.append(f"в заметках релиза остался сырой фрагмент {forbidden!r}")
    initial_notes = render_notes("v1.0.0", None, [c_feat, c_fix], highlights="- Первый стабильный релиз.")
    for needle in ("### Главное", "История изменений до v1.0.0 (2)", "commits/v1.0.0"):
        if needle not in initial_notes:
            errors.append(f"в стартовых заметках релиза нет {needle!r}")

    # Детерминированность упаковки tar.gz: два прогона дают одинаковый SHA-256.
    with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
        a1, s1, h1 = build_package("v1.0.0", d1)
        _, _, h2 = build_package("v1.0.0", d2)
        if h1 != h2:
            errors.append(f"упаковка недетерминирована: {h1} != {h2}")
        if s1.read_text(encoding="utf-8") != f"{h1}  {a1.name}\n":
            errors.append("неверный формат SHA256SUMS")
        with tarfile.open(a1, "r:gz") as tar:
            names = tar.getnames()
            if not any(n.endswith("prompts/00-setup.md") for n in names) or "agent-playbook-prompts-v1.0.0/LICENSE" not in names:
                errors.append(f"неполный состав архива: {names}")

    # Интеграционные проверки plan/tag/collect/package и экранирования на временном git-репозитории.
    def run_git(root, *args):
        proc = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, encoding="utf-8")
        if proc.returncode != 0:
            errors.append(f"git {' '.join(args)}: {proc.stderr.strip() or proc.returncode}")
        return proc

    def write_file(root, rel, text):
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    with tempfile.TemporaryDirectory() as repo_text, tempfile.TemporaryDirectory() as out1, tempfile.TemporaryDirectory() as out2:
        repo = Path(repo_text)
        run_git(repo, "init", "-q", "-b", "main")
        run_git(repo, "config", "user.name", "Test")
        run_git(repo, "config", "user.email", "test@example.invalid")
        write_file(repo, "prompts/00-setup.md", "setup\n")
        write_file(repo, "prompts/01-audit.md", "audit\n")
        write_file(repo, "README.md", "readme\n")
        write_file(repo, "LICENSE", "license\n")
        run_git(repo, "add", "prompts", "README.md", "LICENSE")
        run_git(repo, "commit", "-q", "-m", "feat(prompts): старт (#1)")
        run_git(repo, "tag", "v1.0.0")
        no_changes = plan_release(root=repo)
        if no_changes != {"version": "v1.0.0", "prev_tag": "v1.0.0", "commit_count": 0, "has_changes": False, "notes": ""}:
            errors.append(f"plan без изменений неверен: {no_changes}")
        if latest_tag(root=repo) != "v1.0.0" or not tag_exists("v1.0.0", root=repo) or tag_exists("v9.9.9", root=repo):
            errors.append("latest_tag/tag_exists на временном репозитории неверны")
        run_git(repo, "commit", "-q", "--allow-empty", "-m", "fix(page): после тега (#2)")
        plan = plan_release(root=repo)
        if plan["version"] != "v1.0.1" or plan["prev_tag"] != "v1.0.0" or plan["commit_count"] != 1 or not plan["has_changes"]:
            errors.append(f"plan fix неверен: {plan}")
        if "- **page:** после тега (#2)" not in plan["notes"]:
            errors.append("plan fix не содержит коммит в заметках")
        if plan_release(root=repo, explicit="v1.5.0")["version"] != "v1.5.0":
            errors.append("plan с явной версией новее тега неверен")
        if not expect_exit(lambda: plan_release(root=repo, explicit="v0.9.0")):
            errors.append("plan с явной версией ниже тега должен отклоняться")
        if not expect_exit(lambda: plan_release(root=repo, explicit="v1.0.0")):
            errors.append("plan с явной версией, равной тегу, должен отклоняться")
        run_git(repo, "commit", "-q", "--allow-empty", "-m", 'Revert "feat(page): x"')
        revert_plan = plan_release(root=repo)
        if revert_plan["version"] != "v1.0.1" or "Откат: feat(page): x" not in revert_plan["notes"]:
            errors.append(f"plan revert неверен: {revert_plan}")
        run_git(repo, "checkout", "-q", "-b", "feature")
        run_git(repo, "commit", "-q", "--allow-empty", "-m", "feat(page): ветка")
        run_git(repo, "checkout", "-q", "main")
        run_git(repo, "merge", "-q", "--no-ff", "-m", "Merge pull request #6 from test/feature", "-m", "feat(page): фича ветки", "feature")
        merge_plan = plan_release(root=repo)
        if merge_plan["version"] != "v1.1.0" or "- **page:** фича ветки (#6)" not in merge_plan["notes"]:
            errors.append(f"plan merge PR неверен: {merge_plan}")
        run_git(repo, "commit", "-q", "--allow-empty", "-m", "feat(page): ломает <pre> | [x](http://e) *stars* & (#7)", "-m", "BREAKING CHANGE: новый формат")
        break_plan = plan_release(root=repo)
        if break_plan["version"] != "v2.0.0" or "### Критические изменения" not in break_plan["notes"]:
            errors.append(f"plan breaking неверен: {break_plan}")
        for needle in ("\\<pre\\>", "\\|", "\\[x\\]", "\\*stars\\*", "\\&", "(#7)"):
            if needle not in break_plan["notes"]:
                errors.append(f"plan breaking не содержит {needle!r}")
        for forbidden in ("<pre>", "[x](http://e)"):
            if forbidden in break_plan["notes"]:
                errors.append(f"plan breaking оставил сырой {forbidden!r}")
        a1, s1, h1 = build_package("v1.2.3", out1, root=repo)
        _, _, h2 = build_package("v1.2.3", out2, root=repo)
        if h1 != h2:
            errors.append(f"упаковка временного репозитория недетерминирована: {h1} != {h2}")
        if s1.read_text(encoding="utf-8") != f"{h1}  {a1.name}\n":
            errors.append("формат SHA256SUMS временного репозитория неверен")
        with tarfile.open(a1, "r:gz") as tar:
            names = set(tar.getnames())
            expected_names = {f"agent-playbook-prompts-v1.2.3/{name}" for name in ("prompts/00-setup.md", "prompts/01-audit.md", "README.md", "LICENSE")}
            if not expected_names.issubset(names):
                errors.append(f"неполный состав архива временного репозитория: {sorted(names)}")

    # Контракт release.yml/ci.yml, синтаксис shell-блоков и поведение verify_check на подменённом gh.
    workflow_dir = ROOT / ".github" / "workflows"
    release_path = workflow_dir / "release.yml"
    ci_path = workflow_dir / "ci.yml"
    release_text = release_path.read_text(encoding="utf-8") if release_path.is_file() else ""
    if not release_text:
        errors.append("не найден .github/workflows/release.yml")
    else:
        for needle in (
            "workflow_run:\n    workflows: [ci]\n    types: [completed]\n    branches: [main]",
            "checks: read",
            "github.event.workflow_run.event == 'push'",
            "github.event.workflow_run.head_branch == 'main'",
            "github.event.workflow_run.head_repository.full_name == github.repository",
            "github.event.workflow_run.conclusion == 'success'",
            "github.event_name == 'workflow_run' && github.event.workflow_run.head_sha || github.sha",
            'if [ "$EVENT_NAME" = "workflow_run" ]; then',
            'if [ "$mode" = "publish" ]; then\n            verify_check',
            "verify_check() {",
            '"completed success")',
            'gh release download "$version" --repo "$GITHUB_REPOSITORY"',
            '(cd "$work/verify" && sha256sum -c SHA256SUMS)',
            'gh release verify "$version" --repo "$GITHUB_REPOSITORY"',
            '[ "$verified" = "true" ]',
        ):
            if needle not in release_text:
                errors.append(f"release.yml не содержит контракт {needle!r}")
        publish_at = release_text.find("-F draft=false")
        download_at = release_text.find('gh release download "$version"')
        verify_at = release_text.find('gh release verify "$version"')
        if not (0 <= publish_at < download_at < verify_at):
            errors.append("release.yml: проверка целостности должна идти после draft=false")
        if 'if [ "$EVENT_NAME" = "push" ]; then' in release_text:
            errors.append("release.yml снова публикует по push без проверки")

    def run_blocks(path):
        lines = path.read_text(encoding="utf-8").splitlines()
        blocks, i = [], 0
        while i < len(lines):
            if re.match(r"^\s+run:\s*\|\s*$", lines[i]):
                base = len(lines[i]) - len(lines[i].lstrip()) + 2
                j = i + 1
                buf = []
                while j < len(lines) and (not lines[j].strip() or len(lines[j]) - len(lines[j].lstrip()) >= base):
                    buf.append(lines[j][base:] if len(lines[j]) >= base else "")
                    j += 1
                blocks.append("\n".join(buf) + "\n")
                i = j
            else:
                i += 1
        return blocks

    bash = shutil.which("bash")
    if bash:
        with tempfile.TemporaryDirectory() as sh_dir:
            for path, label in ((release_path, "release.yml"), (ci_path, "ci.yml")):
                if not path.is_file():
                    errors.append(f"не найден .github/workflows/{label}")
                    continue
                for number, block in enumerate(run_blocks(path), 1):
                    script = Path(sh_dir) / f"{label}.{number}.sh"
                    script.write_text(block, encoding="utf-8")
                    proc = subprocess.run([bash, "-n", str(script)], capture_output=True, text=True, encoding="utf-8")
                    if proc.returncode != 0:
                        errors.append(f"{label}: синтаксис shell-блока {number}: {proc.stderr.strip()}")

    if bash and release_text:
        lines = release_text.splitlines()
        start = next((i for i, line in enumerate(lines) if line.strip().startswith("verify_check() {")), None)
        if start is None:
            errors.append("release.yml: не найдена verify_check()")
        else:
            indent = len(lines[start]) - len(lines[start].lstrip())
            block = []
            for line in lines[start:]:
                block.append(line[indent:] if len(line) >= indent else line)
                if line.strip() == "}" and len(line) - len(line.lstrip()) == indent:
                    break
            with tempfile.TemporaryDirectory() as bin_dir, tempfile.TemporaryDirectory() as work_dir:
                bin_path = Path(bin_dir)
                fake_gh = bin_path / "gh"
                fake_gh.write_text(
                    "#!/usr/bin/env bash\n"
                    f"count={work_dir}/count\n"
                    "n=0; [ -f \"$count\" ] && n=$(cat \"$count\")\n"
                    "n=$((n+1)); echo \"$n\" > \"$count\"\n"
                    "case \"${FAKE_CHECK_STATE:-completed success}\" in\n"
                    "  delayed) if [ \"$n\" -lt 2 ]; then echo \"in_progress none\"; else echo \"completed success\"; fi ;;\n"
                    "  *) echo \"${FAKE_CHECK_STATE}\" ;;\n"
                    "esac\n",
                    encoding="utf-8",
                )
                fake_gh.chmod(0o755)
                fake_sleep = bin_path / "sleep"
                fake_sleep.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                fake_sleep.chmod(0o755)
                harness = Path(work_dir) / "run.sh"
                harness.write_text(
                    "#!/usr/bin/env bash\n"
                    "set -euo pipefail\n"
                    "export GITHUB_REPOSITORY=snaplyze/agent-playbook\n"
                    "target_sha=abc123\n"
                    + "\n".join(block) + "\n"
                    "verify_check\n",
                    encoding="utf-8",
                )
                env = dict(os.environ, PATH=f"{bin_path}:{os.environ.get('PATH', '')}")
                for name, state, expected_rc in (("success", "completed success", 0), ("failure", "completed failure", 1), ("delayed", "delayed", 0)):
                    (Path(work_dir) / "count").unlink(missing_ok=True)
                    proc = subprocess.run([bash, str(harness)], env=dict(env, FAKE_CHECK_STATE=state), capture_output=True, text=True, encoding="utf-8", timeout=5)
                    if proc.returncode != expected_rc:
                        errors.append(f"verify_check {name}: rc={proc.returncode}, ожидался {expected_rc}: {proc.stderr.strip()}")
                (Path(work_dir) / "count").unlink(missing_ok=True)
                try:
                    subprocess.run([bash, str(harness)], env=dict(env, FAKE_CHECK_STATE="in_progress none"), capture_output=True, text=True, encoding="utf-8", timeout=0.3)
                    errors.append("verify_check не ждёт незавершённый check")
                except subprocess.TimeoutExpired:
                    pass

    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--self-test", action="store_true", help="прогнать встроенные самотесты")
    sub = parser.add_subparsers(dest="cmd")

    p_title = sub.add_parser("check-title", help="проверить заголовок PR на Conventional Commits")
    p_title.add_argument("title", help="заголовок PR")

    p_plan = sub.add_parser("plan", help="рассчитать следующую версию и заметки релиза")
    p_plan.add_argument("--version", default="", help="явная версия vX.Y.Z")
    p_plan.add_argument("--highlights", default="", help="текст раздела «Главное»")
    p_plan.add_argument("--milestone", default="", help="название закрытой вехи")
    p_plan.add_argument("--ref", default="HEAD", help="git ref (по умолчанию HEAD)")
    p_plan.add_argument("--json", action="store_true", help="вывести результат в JSON")

    p_pkg = sub.add_parser("package", help="собрать архив prompts + SHA256SUMS")
    p_pkg.add_argument("--version", required=True, help="версия vX.Y.Z")
    p_pkg.add_argument("--out", required=True, help="выходной каталог")

    args = parser.parse_args()
    if args.self_test:
        errors = self_test()
        if errors:
            print("\n".join(["ОШИБКИ release.py:", *errors]), file=sys.stderr)
            sys.exit(1)
        print("release.py: self-test OK")
        return

    if args.cmd == "check-title":
        err = validate_title(args.title)
        if err:
            fail(err)
        print(f"OK: {args.title.strip()}")
        return

    if args.cmd == "plan":
        result = plan_release(
            ref=args.ref,
            explicit=args.version.strip() or None,
            highlights=args.highlights,
            milestone=args.milestone,
        )
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            print(f"version={result['version']} prev={result['prev_tag'] or '-'} commits={result['commit_count']}\n")
            print(result["notes"])
        return

    if args.cmd == "package":
        archive, sums, digest = build_package(args.version.strip(), args.out)
        print(f"{archive}: {archive.stat().st_size} байт, sha256={digest}")
        print(f"{sums}: OK")
        return

    parser.print_help()
    sys.exit(2)


if __name__ == "__main__":
    main()
