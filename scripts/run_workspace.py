"""Owned, system-temp workspaces. No browser or process control.

begin() returns a JSON-compatible handle with run_dir, run_id, owner_file and
ledger_file. The owner marker alone never authorizes cleanup: a matching durable
ledger and unchanged directory identity are also required.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
from uuid import uuid4

DEFAULT_LEDGER = Path(__file__).resolve().parents[1] / ".state" / "wechat" / "runs"
OWNER_FILE = ".taiyun-run-owner.json"
PREFIX = "taiyun-run-"
PROTECTED_DIRS = {".state", "runtime-profile", "profile", "browser-profile", "refactor-baselines"}


def _absolute(value) -> Path:
    path = Path(value)
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError(f"An exact absolute path without '..' is required: {path}")
    # Check before resolve: resolving first would hide junctions and symlinks.
    for part in [*reversed(path.parents), path]:
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError(f"Symlink/reparse point refused: {part}")
    return path.resolve()


def _inside(path: Path, parent: Path) -> bool:
    return path == parent or parent in path.parents


def _temp_root(value=None) -> Path:
    system_temp = _absolute(Path(tempfile.gettempdir()))
    root = _absolute(value if value is not None else system_temp)
    if not _inside(root, system_temp) or not root.is_dir():
        raise ValueError("temp_root must be an existing directory within system temp")
    return root


def _json_bytes(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def _write_new(path: Path, value) -> None:
    _absolute(path)
    with path.open("xb") as stream:
        stream.write(_json_bytes(value))
        stream.flush()
        os.fsync(stream.fileno())


def _handle(owner: dict, ledger: Path, status: str) -> dict:
    return {"status": status, "run_id": owner["run_id"], "run_dir": owner["run_dir"],
            "owner_file": str(Path(owner["run_dir"]) / OWNER_FILE),
            "ledger_dir": str(ledger), "ledger_file": str(ledger / (owner["run_id"] + ".json"))}


def begin(*, ledger_dir=DEFAULT_LEDGER, temp_root=None, dry_run=False) -> dict:
    """Create a private run, or only describe it when dry_run=True.

    temp_root is injectable for tests but must itself be inside system temp.
    ledger_dir must be absolute; no symlink/reparse ancestors are accepted.
    """
    root, ledger = _temp_root(temp_root), _absolute(ledger_dir)
    run_id = uuid4().hex
    folder = root / (PREFIX + run_id)
    if _inside(ledger, folder):
        raise ValueError("The durable ledger cannot be inside the run")
    owner = {"version": 1, "run_id": run_id, "run_dir": str(folder), "ledger_dir": str(ledger),
             "temp_root": str(root), "token": uuid4().hex,
             "created_at": datetime.now(timezone.utc).isoformat()}
    if dry_run:
        return _handle(owner, ledger, "dry_run")
    ledger.mkdir(parents=True, exist_ok=True)
    _absolute(ledger)
    folder.mkdir(mode=0o700)
    info = folder.stat()
    owner["identity"] = [info.st_dev, info.st_ino]
    _write_new(folder / OWNER_FILE, owner)
    # If persistence fails, leave the directory intact for explicit diagnosis.
    _write_new(ledger / (run_id + ".json"), {"owner": owner, "status": "active"})
    return _handle(owner, ledger, "ready")


def _read_json(path: Path) -> dict:
    _absolute(path)
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"Expected a JSON object: {path}")
    return value


def _load_run(run_dir, ledger_dir=None) -> tuple[Path, dict, Path, dict]:
    folder = _absolute(run_dir)
    if not folder.name.startswith(PREFIX) or folder.name == PREFIX or not folder.is_dir():
        raise ValueError("Not an existing taiyun-run- directory")
    owner = _read_json(folder / OWNER_FILE)
    run_id = owner.get("run_id", "")
    if (owner.get("version") != 1 or not isinstance(run_id, str) or len(run_id) != 32
            or any(c not in "0123456789abcdef" for c in run_id)
            or not isinstance(owner.get("token"), str) or len(owner["token"]) != 32):
        raise ValueError("Invalid run owner")
    if not isinstance(owner.get("temp_root"), str) or not isinstance(owner.get("ledger_dir"), str):
        raise ValueError("Owner must record absolute temp_root and ledger_dir")
    root = _temp_root(owner["temp_root"])
    ledger = _absolute(owner["ledger_dir"])
    if folder.parent != root or owner.get("run_dir") != str(folder) or _inside(ledger, folder):
        raise ValueError("Run is outside its ownership boundary")
    if ledger_dir is not None and ledger != _absolute(ledger_dir):
        raise ValueError("Owner ledger does not match the requested ledger")
    path = ledger / (run_id + ".json")
    record = _read_json(path)
    if record.get("owner") != owner or record.get("status") not in {"active", "recovery"}:
        raise ValueError("No matching active durable owner ledger")
    info = folder.stat()
    if owner.get("identity") != [info.st_dev, info.st_ino]:
        raise ValueError("Run directory identity changed")
    return folder, owner, path, record


def _tree(folder: Path) -> list[Path]:
    """Preflight the entire owned tree before any deletion (never follow links)."""
    _absolute(folder)
    found = []
    for path in folder.iterdir():
        _absolute(path)
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            if path.name.lower() in PROTECTED_DIRS:
                raise ValueError("Persistent profile/state/baseline directory inside run; refusing traversal or cleanup")
            found.extend(_tree(path))
        elif not stat.S_ISREG(info.st_mode):
            raise ValueError(f"Special file refused: {path}")
        found.append(path)
    return found


def validate_run(run_dir, *, ledger_dir=None) -> Path:
    """Return the validated root; default ledger comes from its matched owner.

    Compatible with validate_run(run_dir) in deliver_article. A test workspace
    therefore never falls back to the production DEFAULT_LEDGER.
    """
    folder, _, _, _ = _load_run(run_dir, ledger_dir)
    _tree(folder)
    return folder


def _atomic_json(path: Path, value) -> None:
    _absolute(path)
    temporary = path.with_name(path.name + "." + uuid4().hex + ".tmp")
    try:
        _write_new(temporary, value)
        _absolute(path)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def _lock(ledger_file: Path):
    path = ledger_file.with_suffix(".lock")
    _write_new(path, {"pid": os.getpid()})
    try:
        yield
    finally:
        path.unlink()


def _relative(folder: Path, value) -> Path:
    rel = Path(value)
    if (rel.is_absolute() or rel.drive or not rel.parts or ".." in rel.parts
            or any(":" in part for part in rel.parts)):
        raise ValueError(f"Expected a run-relative file path: {value}")
    path = _absolute(folder / rel)
    if path == folder or not _inside(path, folder):
        raise ValueError("File escapes the run")
    return path


def _digest(path: Path) -> str:
    _absolute(path)
    if not path.is_file():
        raise ValueError(f"Not a regular file: {path}")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _copies(folder: Path, mapping) -> list[dict]:
    if not isinstance(mapping, dict) or not mapping:
        raise ValueError("A nonempty source-relative -> durable-absolute file mapping is required")
    verified = []
    for source, destination in mapping.items():
        src, dst = _relative(folder, source), _absolute(destination)
        if _inside(dst, folder):
            raise ValueError("A durable file cannot be inside the run")
        digest = _digest(src)
        if digest != _digest(dst):
            raise ValueError(f"Durable content differs from source: {destination}")
        verified.append({"source": str(src.relative_to(folder)), "destination": str(dst), "sha256": digest})
    return verified


def _article_files(folder: Path, article_dir=None, record=None) -> tuple[Path, list[Path]]:
    if article_dir is not None:
        article = _absolute(article_dir)
        if not _inside(article, folder):
            raise ValueError("article_dir must be inside the owned run")
    else:
        candidates = ([_absolute(record["recovery_dir"])] if record and record.get("recovery_dir")
                      else [folder] if (folder / "article.md").is_file() else [])
        if not candidates:
            candidates = [p for p in folder.iterdir() if p.is_dir()
                          and p.name.startswith("taiyun-delivery-") and (p / "article.md").is_file()]
        if len(candidates) != 1 or not _inside(candidates[0], folder):
            raise ValueError("Specify article_dir: expected exactly one article package inside run")
        article = candidates[0]
    source = article / "article.md"
    if not source.is_file():
        raise ValueError("Recovery/cleanup requires a complete article.md")
    files = [source]
    for name in (".taiyun-package.json",):
        package_manifest = article / name
        if package_manifest.exists():
            if not package_manifest.is_file():
                raise ValueError("Package sidecar must be a regular file")
            files.append(package_manifest)
    files.extend(_references(source, article))
    assets = article / "attachments"
    if assets.exists():
        if not assets.is_dir():
            raise ValueError("attachments must be a directory")
        files.extend(p for p in _tree(assets) if p.is_file())
    for layout in {article / "layout.json", folder / "layout.json"}:
        if layout.exists():
            if not layout.is_file():
                raise ValueError("layout.json must be a regular file")
            files.append(layout)
    # Two different layouts cannot both be restored as layout.json.
    layouts = [p for p in files if p.name == "layout.json" and p.parent in {article, folder}]
    if len(layouts) == 2 and _digest(layouts[0]) != _digest(layouts[1]):
        raise ValueError("Conflicting root/package layout.json files")
    return article, list(dict.fromkeys(files))


def _references(source: Path, boundary: Path) -> list[Path]:
    """Check relative Markdown references without requiring decodable test images."""
    from check_article import check_target, parse
    _, _, usages, unsupported = parse(source.read_text(encoding="utf-8-sig"))
    if unsupported:
        raise ValueError("Unsupported article media references")
    files = []
    for usage in usages:
        path, _, error = check_target(usage.get("target"), source.parent, usage["type"] == "image")
        if error:
            raise ValueError(f"Unresolved article reference: {error}")
        if path is not None:
            path = _absolute(path)
            if not _inside(path, boundary):
                raise ValueError("Article reference escapes its persistent/recovery package")
            files.append(path)
    return files


def _cleanup_boundaries(folder: Path, receipt: dict) -> None:
    for path in _tree(folder):
        if path.name == OWNER_FILE and path.parent != folder:
            raise ValueError("Nested workspace belongs to another task")
        if path.name.lower() in {"runtime-profile", "profile", "browser-profile", "connection-config.json", "connection.json"}:
            raise ValueError("Persistent browser profile/config inside run; preserve it outside run before cleanup")
        if path.name == ".taiyun-package.json" and receipt.get("operation_id"):
            operation = _read_json(path).get("operation_id")
            if operation != receipt["operation_id"]:
                raise ValueError("Delivery package belongs to another operation")
    def inspect(value):
        if isinstance(value, dict):
            for key, item in value.items():
                if key in {"connection_config", "profile", "profile_dir", "profile_path", "state_dir", "user_data_dir"} and item:
                    if _inside(_absolute(item), folder):
                        raise ValueError("Receipt references persistent profile/config inside temporary run")
                inspect(item)
        elif isinstance(value, list):
            for item in value:
                inspect(item)
    inspect(receipt)


def _pending(receipt: dict) -> bool:
    publication = receipt.get("publication", {})
    return (publication.get("save_state") == "pending_confirmation" or
            publication.get("status") in {"uncertain", "pending", "pending_confirmation"})


def _proof(folder, durable_files, evidence_files, article_dir=None, record=None):
    article, core = _article_files(folder, article_dir, record)
    durable = _copies(folder, durable_files)
    covered = {_relative(folder, item["source"]) for item in durable}
    if not set(core).issubset(covered):
        missing = [str(p.relative_to(folder)) for p in core if p not in covered]
        raise ValueError(f"Archive proof omits article/assets/layout: {missing}")
    evidence = [] if evidence_files is None or evidence_files == {} else _copies(folder, evidence_files)
    _verify_persistent_references(folder, {"artifacts": durable, "evidence": evidence})
    return article, core, {"artifacts": durable, "evidence": evidence}


def _verify_persistent_references(folder: Path, proof: dict) -> None:
    # Verify paths after copying, too: byte equality alone does not prove relative
    # links still resolve at the destination or survive temporary cleanup.
    artifacts = proof["artifacts"]
    destinations = {_absolute(item["destination"]) for item in artifacts}
    for item in artifacts:
        if Path(item["source"]).name == "article.md":
            source = _absolute(item["destination"])
            refs = _references(source, source.parent)
            if any(_inside(path, folder) or path not in destinations for path in refs):
                raise ValueError("Persistent article reference missing from durable proof")


def _archive_proof(folder, durable_files, evidence_files, article_dir, record, receipt):
    # A locked preview may have interrupted removal AFTER some sources were
    # deleted. Only a prior verified ledger proof for this same receipt permits
    # a retry using the persistent files instead of now-missing temp sources.
    if not record.get("cleanup_pending") or record.get("receipt") != receipt:
        return _proof(folder, durable_files, evidence_files, article_dir, record)[2]
    proof = record["proof"]
    for name, mapping in (("artifacts", durable_files), ("evidence", evidence_files)):
        if name == "evidence" and (mapping is None or mapping == {}) and not proof[name]:
            continue
        if not isinstance(mapping, dict) or not mapping:
            raise ValueError("Cleanup retry requires the original durable/evidence mappings")
        proposed = {str(_relative(folder, src).relative_to(folder)): str(_absolute(dst))
                    for src, dst in mapping.items()}
        if proposed != {item["source"]: item["destination"] for item in proof[name]}:
            raise ValueError("Cleanup retry mappings differ from the verified ledger")
        for item in proof[name]:
            dst = _absolute(item["destination"])
            src = _relative(folder, item["source"])
            if _inside(dst, folder) or _digest(dst) != item["sha256"]:
                raise ValueError("Previously verified durable file changed")
            if src.exists() and _digest(src) != item["sha256"]:
                raise ValueError("Remaining source changed since cleanup began")
    _verify_persistent_references(folder, proof)
    return proof


def _delete(path: Path) -> None:
    """Recheck each entry; do not terminate a process or follow a reparse point."""
    _absolute(path)
    info = path.lstat()
    if stat.S_ISDIR(info.st_mode):
        for child in path.iterdir():
            _delete(child)
        _absolute(path)
        path.rmdir()
    elif stat.S_ISREG(info.st_mode):
        path.unlink()
    else:
        raise ValueError(f"Special file refused: {path}")


def _trim(folder: Path, keep: set[Path]) -> None:
    _tree(folder)  # Any unsafe entry rejects the whole operation before deletion.
    for path in folder.iterdir():
        if path not in keep:
            _delete(path)


def finalize(run_dir, receipt: dict, *, durable_files=None, evidence_files=None,
             article_dir=None, ledger_dir=None, dry_run=False) -> dict:
    """Return the original receipt plus cleanup; never conceal a publication result.

    For archive.status == 'saved', supplied mappings must prove byte-identical
    files. Keys are paths relative to run_dir; values are absolute durable files.
    All article.md, attachment files and existing layout.json must be covered;
    evidence_files is optional; supplied entries must identify persisted files.

    On archive failure/uncertainty, retain only article.md, attachments, optional
    layout.json and receipt.json, plus the owner marker. article_dir defaults to
    the root or its sole taiyun-delivery-* package. No processes are terminated.
    A partially completed cleanup is retryable with its original mappings.
    """
    if not isinstance(receipt, dict):
        raise TypeError("receipt must be a JSON-compatible dict")
    result = deepcopy(receipt)
    cleanup = {"status": "failed", "run_dir": str(run_dir), "dry_run": bool(dry_run)}
    result["cleanup"] = cleanup
    try:
        _json_bytes(receipt)
        folder, owner, ledger_file, record = _load_run(run_dir, ledger_dir)
        _cleanup_boundaries(folder, receipt)
        archive = receipt.get("archive")
        archive_status = archive.get("status") if isinstance(archive, dict) else None
        if archive_status not in {"saved", "failed", "uncertain"}:
            raise ValueError("receipt.archive.status must be saved, failed or uncertain")
        if archive_status == "saved" and not _pending(receipt):
            proof = _archive_proof(folder, durable_files, evidence_files, article_dir, record, receipt)
            action = "remove_run"
        else:
            article, core = _article_files(folder, article_dir, record)
            proof, action = {}, "retain_recovery"
        cleanup["action"] = action
        if dry_run:
            cleanup["status"] = "dry_run"
            return result
        with _lock(ledger_file):
            # Validate again after acquiring the per-run lock.
            folder, owner, ledger_file, record = _load_run(folder, ledger_dir)
            _cleanup_boundaries(folder, receipt)
            if action == "remove_run":
                proof = _archive_proof(folder, durable_files, evidence_files, article_dir, record, receipt)
            else:
                article, core = _article_files(folder, article_dir, record)
            record.update(receipt=deepcopy(receipt), proof=proof)
            if action == "remove_run":
                record["cleanup_pending"] = True
            # A durable full receipt must exist BEFORE removing any temporary file.
            _atomic_json(ledger_file, record)
            if action == "remove_run":
                _archive_proof(folder, durable_files, evidence_files, article_dir, record, receipt)
                _load_run(folder, ledger_dir)
                _cleanup_boundaries(folder, receipt)
                _trim(folder, {folder / OWNER_FILE})
                (folder / OWNER_FILE).unlink()
                try:
                    folder.rmdir()
                except OSError:
                    _write_new(folder / OWNER_FILE, owner)
                    raise
                cleanup["status"] = "cleaned"
                record["status"] = "cleaned"
                record["cleanup_pending"] = False
            else:
                # Stage and verify a COMPLETE recovery package before pruning.
                stage = folder / (".taiyun-recovery-" + uuid4().hex)
                stage.mkdir(mode=0o700)
                for src in core:
                    relative = (Path("layout.json") if src.name == "layout.json"
                                and src.parent in {article, folder} else src.relative_to(article))
                    dst = stage / relative
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(src, dst)
                    if _digest(src) != _digest(dst):
                        raise ValueError("Recovery copy verification failed")
                _write_new(stage / "receipt.json", receipt)
                _article_files(folder, stage)
                # Ownership and links must still match immediately before prune.
                _load_run(folder, ledger_dir)
                _cleanup_boundaries(folder, receipt)
                record.update(status="recovery", recovery_dir=str(stage))
                _atomic_json(ledger_file, record)
                _trim(folder, {folder / OWNER_FILE, stage})
                _article_files(folder, stage)
                cleanup.update(status="recovery_retained", recovery_dir=str(stage))
            record["cleanup"] = deepcopy(cleanup)
            _atomic_json(ledger_file, record)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        cleanup.update(status="failed", error=str(exc), error_type=type(exc).__name__)
    return result


def adopt(run_dir, *, durable_files, evidence_files, ledger_dir=DEFAULT_LEDGER,
          temp_root=None, article_dir=None, dry_run=False) -> dict:
    """Explicitly adopt ONE legacy directory after checking durable artifacts.

    No temp-directory search and no deletion. The exact absolute run_dir must be a
    direct taiyun-run-* child of temp_root. Existing owners cannot be overwritten.
    Uses the same byte proofs as successful finalize().
    """
    root, folder, ledger = _temp_root(temp_root), _absolute(run_dir), _absolute(ledger_dir)
    if (folder.parent != root or not folder.name.startswith(PREFIX)
            or folder.name == PREFIX or not folder.is_dir() or _inside(ledger, folder)):
        raise ValueError("Adoption requires an exact taiyun-run- child of temp_root")
    _tree(folder)
    if (folder / OWNER_FILE).exists():
        raise ValueError("Existing owner cannot be adopted/overwritten")
    _, _, proof = _proof(folder, durable_files, evidence_files, article_dir)
    info = folder.stat()
    owner = {"version": 1, "run_id": uuid4().hex, "run_dir": str(folder), "temp_root": str(root),
             "ledger_dir": str(ledger), "token": uuid4().hex, "identity": [info.st_dev, info.st_ino],
             "created_at": datetime.now(timezone.utc).isoformat(), "adopted": True}
    if dry_run:
        return _handle(owner, ledger, "dry_run")
    ledger.mkdir(parents=True, exist_ok=True)
    _absolute(ledger)
    _write_new(folder / OWNER_FILE, owner)
    _write_new(ledger / (owner["run_id"] + ".json"), {"owner": owner, "status": "active", "adoption_proof": proof})
    return _handle(owner, ledger, "ready")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("begin", "finalize", "adopt"):
        command = commands.add_parser(name)
        command.add_argument("--ledger-dir", type=Path, default=DEFAULT_LEDGER if name != "finalize" else None)
        command.add_argument("--dry-run", action="store_true")
        if name != "finalize":
            command.add_argument("--temp-root", type=Path)
        if name != "begin":
            command.add_argument("--run-dir", required=True, type=Path)
            command.add_argument("--article-dir", type=Path)
            command.add_argument("--durable-files", type=Path, help="JSON source-relative -> durable-absolute mapping")
            command.add_argument("--evidence-files", type=Path, help="JSON source-relative -> durable-absolute mapping")
        if name == "finalize":
            command.add_argument("--receipt", required=True, type=Path)
    args = parser.parse_args(argv)
    receipt = None
    try:
        if args.command == "begin":
            result = begin(ledger_dir=args.ledger_dir, temp_root=args.temp_root, dry_run=args.dry_run)
        else:
            # Read the original receipt first so malformed proof input cannot
            # turn a real publication outcome into a generic CLI error.
            if args.command == "finalize":
                receipt = _read_json(args.receipt)
            options = {"ledger_dir": args.ledger_dir, "article_dir": args.article_dir,
                       "durable_files": _read_json(args.durable_files) if args.durable_files else None,
                       "evidence_files": _read_json(args.evidence_files) if args.evidence_files else None,
                       "dry_run": args.dry_run}
            if args.command == "finalize":
                result = finalize(args.run_dir, receipt, **options)
            else:
                result = adopt(args.run_dir, temp_root=args.temp_root, **options)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1 if result.get("cleanup", result).get("status") == "failed" else 0
    except (OSError, ValueError, KeyError, TypeError) as exc:
        result = {"status": "failed", "error": str(exc)}
        if receipt is not None:
            result = {**receipt, "cleanup": {"status": "failed", "run_dir": str(args.run_dir),
                      "dry_run": args.dry_run, "error": str(exc), "error_type": type(exc).__name__}}
        print(json.dumps(result, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
