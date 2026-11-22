"""Prepare a cover-first article, attempt a WeChat draft, then archive the Markdown.

Production writes only to the configured archive/state paths and the system temp
directory. --dry-run validates and previews the destination without publishing,
archiving, or changing state. Recovery files are retained if archiving fails.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from uuid import uuid4
from datetime import datetime, timedelta, timezone

from check_article import ATX, REFERENCE, check_article, closing, destination, reference_key

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_STATE = ROOT / ".state" / "wechat"
OWNER_FILE = ".taiyun-package.json"
DIAGNOSTIC_GRACE_SECONDS = 5


def redact(value):
    """Same credential filtering as diagnostics.ts, including nested snapshots."""
    if isinstance(value, str):
        value = re.sub(r"((?:cookie|set-cookie|authorization|proxy-authorization)\s*[:=]\s*)[^\r\n]+",
                       r"\1[REDACTED]", value, flags=re.I)
        value = re.sub(r'''((?:access_token|refresh_token|token|secret|password|passwd|credential|session_key)\s*["']?\s*[:=]\s*["']?)[^\s&"',;}]+''',
                       r"\1[REDACTED]", value, flags=re.I)
        return re.sub(r"(https?://|wss?://)[^\s/@]+:[^\s/@]+@", r"\1[REDACTED]@", value, flags=re.I)
    if isinstance(value, dict):
        return {k: "[REDACTED]" if re.fullmatch(
            r"cookie|set-cookie|authorization|proxy-authorization|.*token|password|passwd|secret|credential|session_key", str(k), re.I)
            else redact(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact(v) for v in value]
    return value


def atomic_json(path: Path, value) -> None:
    # Reuse the workspace's exact-path/reparse validation and fsync writer.
    from run_workspace import _atomic_json
    path.parent.mkdir(parents=True, exist_ok=True)
    _atomic_json(path, redact(value))


def pending_confirmation(publication: dict) -> bool:
    return publication.get("save_state") == "pending_confirmation" or publication.get("status") in {
        "uncertain", "pending", "pending_confirmation"}


def publication_receipt(value: dict, *, dry_run=False) -> dict:
    """Transport failure or absent save evidence never proves that save did not run."""
    value = redact(value)
    status = value.get("status")
    if dry_run:
        if status != "dry_run":
            raise ValueError("Dry-run bridge returned a live receipt")
        return {**value, "save_state": "simulation"}
    if status == "not_attempted" and value.get("save_state") == "not_attempted":
        return value
    if status == "saved" and value.get("draft_id") and not value.get("error"):
        return {**value, "save_state": "saved"}
    # Accept definite pre-save failure only when the bridge explicitly attests it.
    error = value.get("error")
    code = error.get("code") if isinstance(error, dict) else None
    if status == "failed" and value.get("save_state") in {"not_saved", "not_attempted"} and code not in {
            "TIMEOUT", "OPERATION_NOT_FOUND", "WORKER_FAILED"}:
        return value
    return {**value, "status": "uncertain", "save_state": "pending_confirmation",
            "next_action": "reconcile", "automatic_retry": False}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def safe_name(text: str, limit: int = 55) -> str:
    text = re.sub(r'[<>:"/\\|?*\x00-\x1f\[\]()%#]', "-", text)
    text = re.sub(r"\s+", "-", text).strip(" .-")[:limit].rstrip(" .-")
    return text or "article"


def cleanup_package(folder: Path) -> None:
    """Only remove a system-temp package made by this module, never a source."""
    for part in [*reversed(folder.absolute().parents), folder.absolute()]:
        info = part.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("Refusing to clean a package through a filesystem link")
    resolved = folder.resolve()
    temporary_root = Path(tempfile.gettempdir()).resolve()
    if folder.is_symlink() or resolved == temporary_root or not resolved.name.startswith("taiyun-delivery-") or not (resolved / OWNER_FILE).is_file():
        raise ValueError("Refusing to remove an unowned temporary directory")
    if resolved.parent != temporary_root:
        from run_workspace import validate_run
        validate_run(resolved.parent)
    from run_workspace import _article_files, _cleanup_boundaries, _tree
    _tree(resolved)
    metadata = json.loads((resolved / OWNER_FILE).read_text(encoding="utf-8"))
    if not re.fullmatch(r"[a-f0-9]{64}", metadata.get("operation_id", "")):
        raise ValueError("Invalid package ownership manifest")
    _cleanup_boundaries(resolved, {"operation_id": metadata["operation_id"]})
    _article_files(resolved, resolved)
    shutil.rmtree(resolved)


def rewrite_links(markdown: str, replacements: dict[str, str], remove_images: set[str]) -> str:
    """Rewrite Markdown destinations, preserving labels, titles and reference use."""
    refs = {}
    for line in markdown.splitlines():
        match = REFERENCE.match(line)
        if match:
            refs[reference_key(match[1])] = destination(match[2])

    def rewrite_inline(line: str) -> str:
        output, index = [], 0
        while index < len(line):
            if line[index] == "`":
                ticks = re.match(r"`+", line[index:])[0]
                finish = line.find(ticks, index + len(ticks))
                if finish >= 0:
                    output.append(line[index:finish + len(ticks)])
                    index = finish + len(ticks)
                    continue
            is_image = line.startswith("![", index)
            start = index + 1 if is_image else index
            if line[start:start + 1] == "[" and (index == 0 or line[index - 1] != "\\"):
                end = closing(line, start, "[", "]")
                if end is not None:
                    label = line[start + 1:end]
                    finish, target, replacement = end, None, None
                    if line[end + 1:end + 2] == "(":
                        finish = closing(line, end + 1, "(", ")")
                        if finish is not None:
                            raw = line[end + 2:finish]
                            target = destination(raw)
                            if target in replacements:
                                if raw.strip().startswith("<"):
                                    suffix = raw.strip()[raw.strip().find(">") + 1:]
                                else:
                                    suffix_match = re.search(r"\s+[\"'(]", raw)
                                    suffix = raw[suffix_match.start():] if suffix_match else ""
                                replacement = ("!" if is_image else "") + "[" + rewrite_inline(label) + "](" + replacements[target] + suffix + ")"
                    elif line[end + 1:end + 2] == "[":
                        finish = closing(line, end + 1, "[", "]")
                        if finish is not None:
                            target = refs.get(reference_key(line[end + 2:finish] or label))
                    else:
                        target = refs.get(reference_key(label))
                    if finish is not None:
                        if is_image and target in remove_images:
                            output.append("")
                        elif replacement is not None:
                            output.append(replacement)
                        else:
                            output.append(("!" if is_image else "") + "[" + rewrite_inline(label) + "]" + line[end + 1:finish + 1])
                        index = finish + 1
                        continue
            output.append(line[index])
            index += 1
        return "".join(output)

    result, fence = [], None
    for line in markdown.splitlines():
        mark = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        if mark:
            if fence is None:
                fence = mark[1][0]
            elif mark[1][0] == fence:
                fence = None
            result.append(line)
            continue
        if fence is not None or line.startswith("    ") or line.startswith("\t"):
            result.append(line)
            continue
        match = REFERENCE.match(line)
        if match:
            target = destination(match[2])
            if target in replacements:
                raw = match[2]
                suffix = raw[raw.find(">") + 1:] if raw.startswith("<") else ""
                if not raw.startswith("<"):
                    found = re.search(r"\s+[\"'(]", raw)
                    suffix = raw[found.start():] if found else ""
                line = line[:line.find("]:") + 2] + " " + replacements[target] + suffix
            result.append(line)
        else:
            result.append(rewrite_inline(line))
    return "\n".join(result).strip() + "\n"


def prepare_package(article: Path, cover: Path, title: str, layout: Path | None = None) -> dict:
    article, cover = article.resolve(), cover.resolve()
    if not title.strip() or "\n" in title or "\r" in title:
        raise ValueError("Title must be one nonempty line")
    report = check_article(article)
    if not report["passed"]:
        raise ValueError(json.dumps(report["errors"], ensure_ascii=False))
    from PIL import Image
    with Image.open(cover) as picture:
        picture.verify()
    with Image.open(cover) as picture:
        picture.load()
        cover_format = picture.format
    expected = {"PNG": ".png", "JPEG": ".jpg", "GIF": ".gif", "WEBP": ".webp"}
    if cover_format not in expected:
        raise ValueError("Cover must be PNG, JPEG, GIF or WebP")
    text = article.read_text(encoding="utf-8-sig")
    # The platform stores the title separately; H1 remains in the source archive.
    source_lines = text.splitlines()
    for index, line in enumerate(source_lines):
        if line.strip():
            heading = ATX.match(line)
            if heading and len(heading[1]) == 1:
                source_lines.pop(index)
            break
    text = "\n".join(source_lines)
    source_assets = [(None, cover, "cover", expected[cover_format])]
    for record in report["images"] + report["links"]:
        path = record.get("resolved_path")
        if path:
            source_assets.append((record["target"], Path(path), "body" if "valid" in record else "file", Path(path).suffix.lower()))
    replacements, remove_images, assets = {}, set(), {}
    cover_hash = sha(cover.read_bytes())
    cover_rel = "attachments/cover-" + cover_hash[:16] + expected[cover_format]
    for target, path, role, extension in source_assets:
        content = path.read_bytes()
        digest = sha(content)
        rel = cover_rel if path.resolve() == cover or digest == cover_hash else f"attachments/{role}-{digest[:16]}{extension}"
        assets[rel] = content
        if target is not None:
            replacements[target] = rel
            if role == "body" and digest == cover_hash:
                remove_images.add(target)
    body = rewrite_links(text, replacements, remove_images).strip()
    markdown = f"# {title.strip()}\n\n![封面]({cover_rel})\n\n{body}\n"
    date_match = re.match(r"\d{4}-\d{2}-\d{2}", article.name)
    date = date_match[0] if date_match else datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
    recovery_manifest = article.parent / OWNER_FILE
    if article.name == "article.md" and recovery_manifest.is_file():
        metadata = json.loads(recovery_manifest.read_text(encoding="utf-8"))
        if isinstance(metadata.get("date"), str):
            date = datetime.strptime(metadata["date"], "%Y-%m-%d").strftime("%Y-%m-%d")
        if layout is None and (article.parent / "layout.json").is_file():
            layout = article.parent / "layout.json"
    layout_data = None
    if layout is not None:
        layout_data = json.loads(layout.read_text(encoding="utf-8-sig"))
        if not isinstance(layout_data, dict):
            raise ValueError("Layout must be a JSON object")
    layout_bytes = json.dumps(layout_data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8") if layout_data is not None else b""
    fingerprint = sha(date.encode() + markdown.encode("utf-8") + b"".join(key.encode("utf-8") + assets[key] for key in sorted(assets)) + layout_bytes)
    name = f"{date}-{safe_name(title)}-{fingerprint[:10]}.md"
    package = {"title": title.strip(), "markdown": markdown, "assets": assets, "operation_id": fingerprint,
               "filename": name, "date": date, "cover": cover_rel, "check": report, "layout": layout_data}
    # Legacy recovery packages may contain an adoption sidecar. It is not part
    # of operation identity and is deliberately not imported into new packages.
    return package


def materialize(package: dict, run_dir: Path | None = None) -> Path:
    if run_dir is not None:
        from run_workspace import validate_run
        validate_run(run_dir)
    folder = Path(tempfile.mkdtemp(prefix="taiyun-delivery-", dir=run_dir))
    try:
        (folder / OWNER_FILE).write_text(json.dumps({"operation_id": package["operation_id"], "date": package["date"],
                                                      "filename": package["filename"]}), encoding="utf-8")
        (folder / "attachments").mkdir()
        for rel, content in package["assets"].items():
            (folder / rel).write_bytes(content)
        (folder / "article.md").write_text(package["markdown"], encoding="utf-8", newline="\n")
        if package.get("layout") is not None:
            (folder / "layout.json").write_text(json.dumps(package["layout"], ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
        verified = check_article(folder / "article.md")
        if not verified["passed"]:
            raise ValueError(json.dumps(verified["errors"], ensure_ascii=False))
        return folder
    except Exception:
        # Incomplete materialization has no complete reference proof: retain it.
        raise


def write_once(path: Path, data: bytes) -> None:
    for part in [*reversed(path.absolute().parents), path.absolute()]:
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("Archive path contains a symlink/reparse point")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".taiyun-", suffix=".tmp", dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        # Linking publishes a complete file without replacing an existing original.
        os.link(temporary, path)
    except FileExistsError:
        if path.read_bytes() != data:
            raise ValueError(f"Existing archive differs; preserved: {path}")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _checkpoint_archive(archive_dir: Path, article_path: Path, prior: bytes) -> str:
    """Commit the archive's current files before replacing an existing article."""
    from run_workspace import _absolute
    archive_dir = _absolute(archive_dir)
    article_path = _absolute(article_path)

    def git(*args, input=None):
        result = subprocess.run(["git", "-C", str(archive_dir), *args], input=input,
                                capture_output=True, timeout=60)
        if result.returncode:
            raise ValueError("Archive Git checkpoint failed: " + redact(result.stderr.decode("utf-8", errors="replace")))
        return result.stdout.strip()

    if not (archive_dir / ".git").exists():
        git("init")
    if Path(os.fsdecode(git("rev-parse", "--show-toplevel"))).resolve() != archive_dir:
        raise ValueError("Archive Git repository must be rooted at archive-dir")
    relative = article_path.relative_to(archive_dir).as_posix()
    # Git attributes may normalize text: compare the filtered blob, while the
    # caller separately rechecks the exact working-file bytes before replacing.
    expected_blob = git("hash-object", "--path", relative, "--stdin", input=prior)
    git("add", "--all", "--", ".")
    if git("diff", "--cached", "--name-only"):
        git("commit", "-m", "chore: preserve archive before article update")
    commit = git("rev-parse", "HEAD").decode("ascii")
    if git("rev-parse", f"HEAD:{relative}") != expected_blob:
        raise ValueError("Archive Git checkpoint does not contain the current article")
    return commit


def archive_package(package: dict, archive_dir: Path, *, update_article: Path | None = None,
                    expected_hash: str | None = None) -> dict:
    try:
        article_path = archive_dir / package["filename"]
        checkpoint = None
        if update_article is not None:
            if update_article.is_symlink() or getattr(update_article.lstat(), "st_file_attributes", 0) & 0x400:
                raise ValueError("Archive update cannot target a filesystem link")
            article_path = update_article.resolve()
            if article_path.parent != archive_dir.resolve() or article_path.is_symlink():
                raise ValueError("Archive update must target an existing article directly inside archive-dir")
            prior = article_path.read_bytes()
            next_data = package["markdown"].encode("utf-8")
            if expected_hash and sha(prior) != expected_hash:
                raise ValueError("Archive changed since review; update refused")
            missing_assets = any(not (archive_dir / rel).exists() for rel in package["assets"])
            if prior != next_data or missing_assets:
                if not expected_hash or sha(prior) != expected_hash:
                    raise ValueError("Archive changed since review; update refused")
                checkpoint = _checkpoint_archive(archive_dir.resolve(), article_path, prior)
                # Recheck after committing; never overwrite a later user edit.
                if sha(article_path.read_bytes()) != expected_hash:
                    raise ValueError("Archive changed while preparing update")
            for rel, content in package["assets"].items():
                write_once(archive_dir / rel, content)
            if prior != next_data:
                pending = article_path.with_name(".taiyun-update-" + package["operation_id"][:16] + ".tmp")
                try:
                    write_once(pending, next_data)
                    if sha(article_path.read_bytes()) != expected_hash:
                        raise ValueError("Archive changed while preparing update")
                    os.replace(pending, article_path)
                finally:
                    pending.unlink(missing_ok=True)
        else:
            for rel, content in package["assets"].items():
                write_once(archive_dir / rel, content)
            write_once(article_path, package["markdown"].encode("utf-8"))
        report = check_article(article_path)
        if not report["passed"]:
            raise ValueError(json.dumps(report["errors"], ensure_ascii=False))
        return {"status": "saved", "article": str(article_path), "git_commit": checkpoint,
                "images": [str(archive_dir / key) for key in package["assets"]]}
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        return {"status": "failed", "error": str(exc)}


def _read_object(path: Path) -> dict:
    from run_workspace import _absolute
    _absolute(path)
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError(f"Expected JSON object: {path}")
    return value


def _receipt_dir(state_dir: Path, operation_id: str) -> Path:
    from run_workspace import _absolute
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", operation_id):
        raise ValueError("Unsafe operation_id")
    return _absolute(state_dir / "deliveries" / operation_id)


def _persist_publication(directory: Path, operation_id: str, publication: dict) -> None:
    path = directory / "receipt.json"
    receipt = _read_object(path) if path.exists() else {"operation_id": operation_id, "archive": {"status": "not_attempted"}}
    receipt["publication"] = publication
    atomic_json(path, receipt)


def _worker_processes(supervisor_pid: int) -> list[dict]:
    """Read only direct children. Never enumerate or kill browser descendants."""
    if os.name == "nt":
        # Fixed PowerShell code, only an integer PID is substituted. No taskkill /T.
        query = ("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
                 f"Get-CimInstance Win32_Process -Filter 'ParentProcessId={int(supervisor_pid)}' | "
                 "Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress")
        proc = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", query],
                              capture_output=True, encoding="utf-8", errors="replace", timeout=2,
                              creationflags=subprocess.CREATE_NO_WINDOW)
        if proc.returncode:
            raise OSError("Cannot inspect supervisor worker PIDs")
        rows = json.loads(proc.stdout) if proc.stdout.strip() else []
        return [rows] if isinstance(rows, dict) else rows
    rows = []
    for folder in Path("/proc").iterdir():
        if not folder.name.isdigit():
            continue
        try:
            status = (folder / "status").read_text()
            if re.search(rf"^PPid:\s+{supervisor_pid}$", status, re.M):
                argv = (folder / "cmdline").read_bytes().decode(errors="replace").rstrip("\0").split("\0")
                rows.append({"ProcessId": int(folder.name), "Name": Path(os.readlink(folder / "exe")).name, "Argv": argv})
        except (OSError, ProcessLookupError):
            continue
    return rows


def _worker_arguments(row: dict) -> list[str]:
    if "Argv" in row:
        return row["Argv"]
    if os.name != "nt":
        import shlex
        return shlex.split(row.get("CommandLine") or "")
    import ctypes
    from ctypes import wintypes
    shell = ctypes.WinDLL("shell32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    parse = shell.CommandLineToArgvW
    parse.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_int)]
    parse.restype = ctypes.POINTER(wintypes.LPWSTR)
    kernel.LocalFree.argtypes = [wintypes.HLOCAL]
    count = ctypes.c_int()
    pointer = parse(row.get("CommandLine") or "", ctypes.byref(count))
    if not pointer:
        raise OSError("Cannot parse worker command line")
    try:
        return [pointer[i] for i in range(count.value)]
    finally:
        kernel.LocalFree(pointer)


def _stop_workers(process, command: list[str]) -> dict:
    """Only this Popen supervisor and its Bun bridge worker are authorized targets."""
    result = {"status": "stopped", "pids": [], "errors": []}
    try:
        rows = _worker_processes(process.pid)
        for row in rows:
            # The WECHAT_BRIDGE_WORKER child inherits this exact invocation.
            # Chrome/Edge and unrelated Bun children can never satisfy this test.
            if (str(row.get("Name", "")).lower() in {"bun", "bun.exe"}
                    and _worker_arguments(row)[1:] == command[1:]):
                pid = int(row["ProcessId"])
                if pid <= 0 or pid in {process.pid, os.getpid()}:
                    raise ValueError("Invalid worker PID")
                try:
                    import signal
                    os.kill(pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)
                    result["pids"].append(pid)
                except ProcessLookupError:
                    pass
                except OSError as exc:
                    result["errors"].append(str(exc))
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        result["errors"].append(str(exc))
    try:
        if process.poll() is None:
            process.kill()
            result["pids"].append(process.pid)
            process.wait(timeout=1)
    except (OSError, subprocess.TimeoutExpired) as exc:
        result["errors"].append(str(exc))
    if result["errors"]:
        result["status"] = "failed"
    return redact(result)


def _execute_bridge(command: list[str], progress_file: Path, deadline_ms: int) -> dict:
    env = os.environ.copy()
    env.pop("WECHAT_BRIDGE_WORKER", None)  # Always start the supervised CLI.
    env["WECHAT_BRIDGE_PROGRESS_FILE"] = str(progress_file)
    cleanup = {"status": "not_needed"}
    # File handles avoid inherited browser pipe handles blocking communicate().
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        try:
            process = subprocess.Popen(command, stdout=stdout, stderr=stderr, cwd=ROOT, env=env,
                                       **({"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}))
        except OSError as exc:
            return {"status": "failed", "save_state": "not_attempted", "error": {"code": "SPAWN_FAILED", "message": str(exc)}}
        expired = False
        try:
            process.wait(timeout=max(0.001, deadline_ms / 1000 - time.time()) + DIAGNOSTIC_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            expired = True
            cleanup = _stop_workers(process, command)
        stdout.seek(0)
        stderr.seek(0, os.SEEK_END)
        size = stderr.tell()
        stderr.seek(max(0, size - 65536))
        diagnostic = redact(stderr.read().decode("utf-8", errors="replace"))[-1500:]
        try:
            result = json.loads(stdout.read(4 * 1024 * 1024).decode("utf-8"))
            if not isinstance(result, dict) or result.get("status") not in {"saved", "failed", "uncertain", "pending_confirmation", "dry_run"}:
                raise ValueError("Invalid bridge receipt")
        except (ValueError, UnicodeError):
            if not expired:
                cleanup = _stop_workers(process, command)
            result = {"status": "uncertain", "error": {"code": "TIMEOUT" if expired else "WORKER_FAILED",
                       "message": "Bridge response incomplete; reconcile original operation"}}
        progress = {}
        try:
            if progress_file.exists():
                progress = redact(_read_object(progress_file))
        except (OSError, ValueError) as exc:
            progress = {"error": redact(str(exc))}
        if progress:
            result.update(diagnostics=progress, current_stage=progress.get("current_stage"),
                          last_completed_stage=progress.get("last_completed_stage"))
        if expired:
            result["outer_timeout"] = True
        result.update(worker_cleanup=cleanup, diagnostic=diagnostic, exit_code=process.returncode,
                      diagnostics_file=str(progress_file), deadline_ms=deadline_ms)
        return redact(result)


def run_bridge(package_dir: Path | None, package: dict, state_dir: Path, theme: str,
               dry_run: bool = False, fixture: Path | None = None, timeout: int = 240,
               draft_id: str | None = None, expected_content_hash: str | None = None,
               run_dir: Path | None = None, connection_config: Path | None = None,
               deadline_ms: int | None = None, timeout_ms: int | None = None,
               progress_file: Path | None = None, reconcile: bool = False,
               update_mode: str = "formatting", resume_before_save: bool = False,
               account_name: str | None = None) -> dict:
    if fixture and not dry_run:
        raise ValueError("--fixture requires --dry-run")
    if update_mode not in {"formatting", "content"}:
        raise ValueError("--update-mode must be formatting or content")
    if update_mode == "content" and not draft_id and not reconcile:
        raise ValueError("Content update requires an explicit --draft-id")
    if resume_before_save and (not draft_id or reconcile):
        raise ValueError("Pre-save recovery requires the original draft update")
    budget = timeout_ms if timeout_ms is not None else int(timeout * 1000)
    if not 100 <= budget <= 600000:
        raise ValueError("--timeout-ms must be from 100 to 600000")
    deadline = min(deadline_ms if deadline_ms is not None else 2**53 - 1, int(time.time() * 1000) + budget)
    operation_id = package["operation_id"]
    directory = _receipt_dir(state_dir, operation_id)
    from run_workspace import _absolute, _inside, _lock
    if run_dir and _inside(_absolute(state_dir), _absolute(run_dir)):
        raise ValueError("Persistent state/profile must be outside the temporary run")
    if connection_config is not None:
        connection_config = _absolute(connection_config)
        if run_dir and _inside(connection_config, _absolute(run_dir)):
            raise ValueError("Persistent connection config must be outside the temporary run")
    if not dry_run:
        directory.mkdir(parents=True, exist_ok=True)
    # The lock is deliberately per operation; an old lock is never removed.
    from contextlib import nullcontext
    context = nullcontext() if dry_run else _lock(directory / "operation.json")
    with context:
        request_path = directory / "request.json"
        prior = _read_object(request_path) if not dry_run and request_path.exists() else None
        mode = "update" if draft_id else "publish"
        if prior:
            if prior.get("account_name") and prior["account_name"] != account_name:
                raise ValueError("Operation account differs; use the original --account-name")
            recorded_config = prior.get("connection_config")
            if connection_config is not None and str(connection_config) != recorded_config:
                raise ValueError("Operation connection-config differs; keep the original configuration")
            connection_config = Path(recorded_config) if recorded_config else None
            if not reconcile and (prior.get("mode") != mode or prior.get("draft_id") != draft_id
                                  or prior.get("theme") != theme
                                  or prior.get("update_mode", "formatting") != update_mode):
                raise ValueError("Operation request differs; reconcile original operation")
        if connection_config is not None:
            connection_config = _absolute(connection_config)
        effective_config = connection_config or state_dir / "connection.json"
        if not dry_run and effective_config.exists():
            connection = _read_object(effective_config)
            if run_dir and connection.get("profile") and _inside(_absolute(connection["profile"]), _absolute(run_dir)):
                raise ValueError("Persistent browser profile must be outside the temporary run")
        receipt_path = directory / "receipt.json"
        attempted = not dry_run and (prior is not None or (directory / "attempt.json").exists() or
            (receipt_path.exists() and _read_object(receipt_path).get("publication", {}).get("save_state") != "prepared"))
        legacy_op = state_dir / "operations" / (sha(operation_id.encode()) + ".json")
        mode = "reconcile" if reconcile or (not resume_before_save and (attempted or (not dry_run and legacy_op.exists()))) else mode
        if deadline <= int(time.time() * 1000):
            return publication_receipt({"status": "dry_run" if dry_run else "uncertain", "error": {"code": "TIMEOUT", "message": "Deadline already expired"}}, dry_run=dry_run)
        bun = shutil.which("bun")
        if not bun:
            return {"status": "dry_run" if dry_run else "failed", "save_state": "simulation" if dry_run else "not_attempted", "error": {"code": "BUN_UNAVAILABLE", "message": "Bun unavailable"}}
        if progress_file is None:
            progress_file = Path(os.environ["WECHAT_BRIDGE_PROGRESS_FILE"]) if os.environ.get("WECHAT_BRIDGE_PROGRESS_FILE") else (
                (package_dir if dry_run and package_dir else Path(tempfile.gettempdir())) / ("progress-" + uuid4().hex + ".json")
                if dry_run else directory / ("progress-" + uuid4().hex + ".json"))
        progress_file = _absolute(progress_file)
        if not dry_run and run_dir and _inside(progress_file, _absolute(run_dir)):
            raise ValueError("Durable progress-file must be outside the temporary run")
        if progress_file.exists():
            raise ValueError("Progress file must be new for this invocation")
        command = [bun, str(ROOT / "scripts" / "wechat_bridge.ts"), mode,
                   "--operation-id", operation_id, "--state-dir", str(state_dir), "--timeout-ms", str(budget),
                   "--deadline-ms", str(deadline), "--progress-file", str(progress_file)]
        if account_name:
            command.extend(["--account-name", account_name])
        if connection_config:
            command.extend(["--connection-config", str(connection_config)])
        if mode != "reconcile":
            if package_dir is None:
                raise ValueError("publish/update requires a materialized package")
            command.extend(["--markdown", str(package_dir / "article.md"), "--title", package["title"], "--theme", theme])
            if draft_id:
                command.extend(["--draft-id", draft_id, "--expected-content-hash", expected_content_hash or "",
                                "--update-mode", update_mode])
                if resume_before_save:
                    command.append("--resume-before-save")
            if package.get("layout") is not None:
                command.extend(["--layout", str(package_dir / "layout.json")])
            if run_dir:
                command.extend(["--run-dir", str(run_dir)])
        if dry_run:
            command.append("--dry-run")
        if fixture:
            command.extend(["--fixture", str(fixture)])
        if not dry_run:
            attempt_id = uuid4().hex
            command.extend(["--attempt-id", attempt_id])
            request = prior or {"operation_id": operation_id, "mode": mode, "theme": theme, "draft_id": draft_id,
                                "update_mode": update_mode, "expected_content_hash": expected_content_hash,
                                "account_name": account_name,
                                "connection_config": str(connection_config) if connection_config else None}
            atomic_json(request_path, request)
            _persist_publication(directory, operation_id, {"status": "uncertain", "save_state": "pending_confirmation",
                                 "operation_id": operation_id, "command": mode, "attempt_id": attempt_id, "diagnostics_file": str(progress_file)})
            # A crash after this fsynced marker forces reconciliation, including when
            # the bridge operation store was never written or is now absent.
            atomic_json(directory / "attempt.json", {"operation_id": operation_id, "command": mode, "deadline_ms": deadline, "attempt_id": attempt_id})
        raw = _execute_bridge(command, progress_file, deadline)
        if dry_run and raw.get("status") != "dry_run":
            raw = {**raw, "status": "dry_run", "simulated": True, "simulated_status": raw.get("status"), "draft_id": None}
        result = publication_receipt(raw, dry_run=dry_run)
        result.update(operation_id=operation_id, command=mode)
        if connection_config:
            result["connection_config"] = str(connection_config)
        if not dry_run:
            try:
                _persist_publication(directory, operation_id, result)
            except (OSError, ValueError) as exc:
                # Preserve observed save/progress evidence even when the final
                # disk write fails; the pre-operation receipt remains pending.
                result["receipt_persistence"] = {"status": "failed", "error": redact(str(exc))}
        return result


def reconcile_bridge(operation_id: str, state_dir: Path, **options) -> dict:
    return run_bridge(None, {"operation_id": operation_id}, state_dir, "warm", reconcile=True, **options)


def deliver(package: dict, archive_dir: Path, publisher, *, dry_run: bool = False,
            run_dir: Path | None = None, update_article: Path | None = None,
            expected_archive_hash: str | None = None, state_dir: Path | None = None) -> dict:
    folder = materialize(package, run_dir)
    result = {"operation_id": package["operation_id"], "publication": {}, "archive": {}}
    directory = _receipt_dir(state_dir, package["operation_id"]) if state_dir and not dry_run else None
    try:
        persistence_error = None
        try:
            if directory:
                directory.mkdir(parents=True, exist_ok=True)
                write_once(directory / OWNER_FILE, (folder / OWNER_FILE).read_bytes())
                if package.get("layout") is not None:
                    write_once(directory / "layout.json", (folder / "layout.json").read_bytes())
                if not (directory / "receipt.json").exists():
                    atomic_json(directory / "receipt.json", {**result, "publication": {"status": "pending", "save_state": "prepared"},
                                "recovery_dir": str(folder)})
        except (OSError, ValueError) as exc:
            persistence_error = redact(str(exc))
        try:
            result["publication"] = ({"status": "failed", "save_state": "not_attempted", "error": persistence_error}
                                     if persistence_error else publication_receipt(publisher(folder, package), dry_run=dry_run))
        except Exception as exc:
            result["publication"] = publication_receipt({"status": "dry_run" if dry_run else "uncertain", "error": str(exc)}, dry_run=dry_run)
        if dry_run:
            result["archive"] = {"status": "dry_run", "destination": str(archive_dir / package["filename"])}
        else:
            result["archive"] = archive_package(package, archive_dir, update_article=update_article,
                                                expected_hash=expected_archive_hash)
        # Persist both outcomes before any temporary file can be removed.
        if directory:
            try:
                if persistence_error:
                    raise ValueError(persistence_error)
                result["evidence"] = {"status": "saved", "directory": str(directory)}
                atomic_json(directory / "receipt.json", {**result, "recovery_dir": str(folder)})
            except (OSError, ValueError) as exc:
                result["evidence"] = {"status": "failed", "error": redact(str(exc))}
        if (result["archive"]["status"] == "failed" or result.get("evidence", {}).get("status") == "failed"
                or (not dry_run and pending_confirmation(result["publication"]))):
            result["recovery_dir"] = str(folder)
            result["cleanup"] = {"status": "retained_recovery", "path": str(folder)}
            try:
                atomic_json(folder / "receipt.json", result)
            except (OSError, ValueError) as exc:
                result["cleanup"]["error"] = redact(str(exc))
        else:
            if run_dir is not None and not dry_run:
                # Finalize needs this exact normalized Markdown and layout to prove
                # all durable copies after the caller has saved review evidence.
                result["package_dir"] = str(folder)
                result["cleanup"] = {"status": "pending_finalize", "path": str(folder), "scope": "whole_run"}
            else:
                try:
                    cleanup_package(folder)
                    result["cleanup"] = {"status": "cleaned", "path": str(folder), "scope": "delivery_package"}
                except (OSError, ValueError) as exc:
                    result["cleanup"] = {"status": "failed", "path": str(folder), "error": str(exc)}
        if directory and result.get("evidence", {}).get("status") != "failed":
            try:
                result["evidence"] = {"status": "saved", "directory": str(directory)}
                atomic_json(directory / "receipt.json", result)
            except (OSError, ValueError) as exc:
                result["evidence"] = {"status": "failed", "error": redact(str(exc))}
        return redact(result)
    except Exception:
        # Preserve a materialized original if an unexpected error interrupts delivery.
        result["recovery_dir"] = str(folder)
        raise


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--article", type=Path)
    parser.add_argument("--cover", type=Path)
    parser.add_argument("--title")
    parser.add_argument("--reconcile", action="store_true")
    parser.add_argument("--operation-id", help="Required only for --reconcile")
    parser.add_argument("--archive-only", action="store_true", help="Restore local archive without calling the bridge")
    parser.add_argument("--connection-config", type=Path)
    parser.add_argument("--account-name", type=str.strip, help="Exact nickname of the target WeChat account")
    parser.add_argument("--timeout-ms", type=int, default=240000)
    parser.add_argument("--deadline-ms", type=int)
    parser.add_argument("--progress-file", type=Path)
    parser.add_argument("--theme", choices=("warm", "cool"), default="warm")
    parser.add_argument("--layout", type=Path)
    parser.add_argument("--run-dir", type=Path)
    parser.add_argument("--draft-id")
    parser.add_argument("--expected-content-hash")
    parser.add_argument("--update-mode", choices=("formatting", "content"), default="formatting")
    parser.add_argument("--resume-before-save", action="store_true")
    parser.add_argument("--update-archive", type=Path)
    parser.add_argument("--expected-archive-hash")
    parser.add_argument("--archive-dir", type=Path)
    parser.add_argument("--state-dir", type=Path, default=DEFAULT_STATE)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--fixture", type=Path)
    args = parser.parse_args()
    if not args.reconcile and not args.dry_run and not args.archive_dir:
        parser.error("--archive-dir is required for local archiving")
    if args.archive_dir and not args.archive_dir.is_absolute():
        parser.error("--archive-dir must be an absolute path")
    if not args.dry_run and (args.reconcile or args.draft_id) and not args.account_name:
        parser.error("--account-name is required for real draft updates and reconciliation")
    if args.account_name == "":
        parser.error("--account-name cannot be blank")
    if args.fixture and not args.dry_run:
        parser.error("--fixture requires --dry-run")
    if args.reconcile:
        if not args.operation_id or args.article or args.cover or args.draft_id or args.archive_only:
            parser.error("--reconcile requires --operation-id and no article/cover/draft-id/archive-only")
    elif not args.article or not args.cover or not args.title:
        parser.error("--article, --cover and --title are required for delivery")
    elif not args.article.is_absolute() or not args.cover.is_absolute():
        parser.error("--article and --cover must be absolute paths")
    if not args.reconcile and args.operation_id:
        parser.error("Operation identity is derived from the package; --operation-id requires --reconcile")
    if bool(args.draft_id) != bool(args.expected_content_hash):
        parser.error("--draft-id and --expected-content-hash must be used together")
    if args.update_mode != "formatting" and (not args.draft_id or args.reconcile or args.archive_only):
        parser.error("--update-mode content requires a draft update")
    if args.resume_before_save and (not args.draft_id or args.reconcile or args.archive_only):
        parser.error("--resume-before-save requires the original draft update")
    if bool(args.update_archive) != bool(args.expected_archive_hash):
        parser.error("--update-archive and --expected-archive-hash must be used together")
    try:
        bridge_options = {"connection_config": args.connection_config, "timeout_ms": args.timeout_ms,
                          "deadline_ms": args.deadline_ms, "progress_file": args.progress_file,
                          "account_name": args.account_name}
        if args.reconcile:
            result = reconcile_bridge(args.operation_id, args.state_dir, dry_run=args.dry_run, fixture=args.fixture, **bridge_options)
            print(json.dumps(redact(result), ensure_ascii=False, indent=2))
            return 0 if (result.get("status") in {"saved", "dry_run"} and not result.get("error")
                         and result.get("receipt_persistence", {}).get("status") != "failed") else 1
        package = prepare_package(args.article, args.cover, args.title, args.layout)
        if args.archive_only:
            result = {"operation_id": package["operation_id"], "publication": {"status": "not_attempted"},
                      "archive": {"status": "dry_run"} if args.dry_run else archive_package(package, args.archive_dir,
                          update_article=args.update_archive, expected_hash=args.expected_archive_hash)}
            print(json.dumps(redact(result), ensure_ascii=False, indent=2))
            return 0 if result["archive"]["status"] in {"saved", "dry_run"} else 1
        if args.dry_run or args.account_name:
            publisher = lambda folder, data: run_bridge(folder, data, args.state_dir, args.theme, args.dry_run, args.fixture,
                                                        draft_id=args.draft_id, expected_content_hash=args.expected_content_hash,
                                                        update_mode=args.update_mode,
                                                        resume_before_save=args.resume_before_save,
                                                        run_dir=args.run_dir, **bridge_options)
        else:
            publisher = lambda _folder, _data: {"status": "not_attempted", "save_state": "not_attempted"}
        delivery_state = args.state_dir if args.account_name or args.dry_run else args.state_dir / "local"
        result = deliver(package, args.archive_dir or Path(tempfile.gettempdir()), publisher,
                         dry_run=args.dry_run, run_dir=args.run_dir, update_article=args.update_archive,
                         expected_archive_hash=args.expected_archive_hash, state_dir=delivery_state)
        print(json.dumps(redact(result), ensure_ascii=False, indent=2))
        acceptable = result["publication"].get("status") in {"saved", "dry_run", "not_attempted"} and result["archive"]["status"] in {"saved", "dry_run"}
        return 0 if acceptable and not result["publication"].get("error") and result.get("evidence", {}).get("status") != "failed" and result.get("cleanup", {}).get("status") != "failed" else 1
    except (OSError, ValueError) as exc:
        print(json.dumps({"status": "failed", "error": redact(str(exc))}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
