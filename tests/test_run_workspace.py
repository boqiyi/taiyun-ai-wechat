"""Workspace lifecycle acceptance. Every live write/delete is in a test temp tree."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "run_workspace.py"
sys.path.insert(0, str(SCRIPT.parent))
SPEC = importlib.util.spec_from_file_location("run_workspace", SCRIPT)
workspace = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(workspace)


class RunWorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="taiyun-workspace-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.temp = self.root / "temp"
        self.temp.mkdir()
        self.ledger = self.root / "ledger"
        self.archive = self.root / "持久成果"
        self.archive.mkdir()
        self.receipt = {"publication": {"status": "saved", "draft_id": "42073"},
                        "archive": {"status": "saved"}, "operation_id": "opaque-id"}

    def begin(self):
        handle = workspace.begin(temp_root=self.temp, ledger_dir=self.ledger)
        return Path(handle["run_dir"]), Path(handle["ledger_file"])

    def write(self, folder, rel, data=b"content"):
        path = folder / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def package(self, run, nested=False):
        folder = run / "taiyun-delivery-unit" if nested else run
        self.write(folder, "article.md", "# 标题\n\n**重点**。\n\n![图](attachments/图.png)\n".encode())
        self.write(folder, "attachments/图.png", b"illustration bytes")
        self.write(folder, "layout.json", b'{"accent":"#ad4825"}')
        self.write(run, "review.md", "独立审稿证据".encode())
        self.write(run, "preview/cache/no-longer-needed", b"preview")
        return folder

    def proofs(self, run, article):
        artifacts = {}
        for path in article.rglob("*"):
            if path.is_file() and (path.name in {"article.md", "layout.json"}
                                  or article / "attachments" in path.parents):
                dest = self.archive / path.relative_to(article)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, dest)
                artifacts[str(path.relative_to(run))] = str(dest)
        review = run / "review.md"
        shutil.copyfile(review, self.archive / "review.md")
        return {"durable_files": artifacts, "evidence_files": {"review.md": str(self.archive / "review.md")}}

    def snapshot(self):
        return {str(p.relative_to(self.root)): p.read_bytes() if p.is_file() else None
                for p in self.root.rglob("*")}

    def test_begin_persists_matching_owners_and_injected_ledger(self):
        run, ledger_file = self.begin()
        owner = json.loads((run / workspace.OWNER_FILE).read_text(encoding="utf-8"))
        self.assertEqual(owner, json.loads(ledger_file.read_text(encoding="utf-8"))["owner"])
        self.assertEqual(owner["ledger_dir"], str(self.ledger))
        with patch.object(workspace, "DEFAULT_LEDGER", self.root / "wrong-ledger"):
            self.assertEqual(run, workspace.validate_run(run))
        self.assertFalse((self.root / "wrong-ledger").exists())

    def test_begin_dry_run_writes_nothing(self):
        before = self.snapshot()
        result = workspace.begin(temp_root=self.temp, ledger_dir=self.ledger, dry_run=True)
        self.assertEqual(result["status"], "dry_run")
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(Path(result["run_dir"]).exists())

    def test_archive_success_cleans_for_every_publication_outcome(self):
        for outcome in ("saved", "failed"):
            with self.subTest(publication=outcome):
                run, ledger = self.begin()
                article = self.package(run, nested=True)
                proof = self.proofs(run, article)
                receipt = copy.deepcopy(self.receipt)
                receipt["publication"]["status"] = outcome
                original = copy.deepcopy(receipt)
                result = workspace.finalize(run, receipt, **proof)
                self.assertEqual("cleaned", result["cleanup"]["status"])
                self.assertEqual(result["publication"], original["publication"])
                self.assertEqual(receipt, original)
                self.assertFalse(run.exists())
                persisted = json.loads(ledger.read_text(encoding="utf-8"))
                self.assertEqual(persisted["receipt"], receipt)
                self.assertEqual(persisted["status"], "cleaned")
                self.assertTrue((self.archive / "article.md").is_file())

    def test_unowned_directory_marker_and_mismatched_ledgers_refused(self):
        run, ledger = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        ledger.unlink()
        result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual(result["cleanup"]["status"], "failed")
        self.assertTrue((run / "preview").exists())
        with self.assertRaises((OSError, ValueError)):
            workspace.validate_run(run)

    def test_tampered_owner_cannot_redirect_to_another_ledger(self):
        run, ledger = self.begin()
        owner_file = run / workspace.OWNER_FILE
        owner = json.loads(owner_file.read_text(encoding="utf-8"))
        owner["token"] = "f" * 32
        owner_file.write_text(json.dumps(owner))
        with self.assertRaisesRegex(ValueError, "ledger"):
            workspace.validate_run(run)
        self.assertEqual(json.loads(ledger.read_text(encoding="utf-8"))["status"], "active")

    def test_explicit_wrong_ledger_refused(self):
        run, _ = self.begin()
        with self.assertRaisesRegex(ValueError, "ledger"):
            workspace.validate_run(run, ledger_dir=self.root / "other")

    def test_changed_directory_identity_refused(self):
        run, ledger = self.begin()
        owner = json.loads((run / workspace.OWNER_FILE).read_text(encoding="utf-8"))
        replacement = run.with_name("taiyun-run-replacement")
        replacement.mkdir()
        run.rename(self.temp / "retained-original")
        replacement.rename(run)
        (run / workspace.OWNER_FILE).write_text(json.dumps(owner))
        with self.assertRaisesRegex(ValueError, "identity"):
            workspace.validate_run(run)
        self.assertTrue(ledger.exists())

    def test_reject_relative_traversal_out_of_bounds_and_plain_directories(self):
        with self.assertRaises(ValueError):
            workspace.begin(ledger_dir=Path("relative"), temp_root=self.temp)
        with self.assertRaises(ValueError):
            workspace.validate_run(self.temp / ".." / "temp" / "taiyun-run-bad")
        with self.assertRaises(ValueError):
            workspace.validate_run(self.archive)
        with self.assertRaises(ValueError):
            workspace.begin(temp_root=Path(self.temp.anchor), ledger_dir=self.ledger)

    def test_durable_proof_must_match_every_article_asset_and_layout(self):
        for defect in ("missing_image", "missing_layout", "mismatch", "invalid_evidence", "inside_run", "traversal"):
            with self.subTest(defect=defect):
                run, _ = self.begin()
                self.package(run)
                proof = self.proofs(run, run)
                if defect == "missing_image":
                    del proof["durable_files"]["attachments/图.png".replace("/", os.sep)]
                elif defect == "missing_layout":
                    del proof["durable_files"]["layout.json"]
                elif defect == "mismatch":
                    (self.archive / "article.md").write_bytes(b"different")
                elif defect == "invalid_evidence":
                    proof["evidence_files"] = []
                elif defect == "inside_run":
                    proof["durable_files"]["article.md"] = str(run / "article.md")
                else:
                    proof["durable_files"]["../foreign.md"] = str(self.archive / "article.md")
                before = self.snapshot()
                result = workspace.finalize(run, self.receipt, **proof)
                self.assertEqual("failed", result["cleanup"]["status"])
                self.assertEqual(result["publication"], self.receipt["publication"])
                self.assertEqual(self.snapshot(), before)

    def test_dry_run_finalize_changes_neither_files_nor_state(self):
        run, _ = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        before = self.snapshot()
        result = workspace.finalize(run, self.receipt, dry_run=True, **proof)
        self.assertEqual("dry_run", result["cleanup"]["status"])
        self.assertEqual(before, self.snapshot())
        failed = copy.deepcopy(self.receipt)
        failed["archive"]["status"] = "failed"
        result = workspace.finalize(run, failed, dry_run=True)
        self.assertEqual(result["cleanup"]["action"], "retain_recovery")
        self.assertEqual(before, self.snapshot())

    def test_required_evidence_must_match_and_article_dir_cannot_escape(self):
        run, _ = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        (self.archive / "review.md").write_bytes(b"outdated review")
        result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertTrue((run / "article.md").exists())
        receipt = copy.deepcopy(self.receipt)
        receipt["archive"]["status"] = "failed"
        before = self.snapshot()
        result = workspace.finalize(run, receipt, article_dir=self.archive)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertEqual(before, self.snapshot())

    def test_conflicting_layouts_cannot_be_discarded(self):
        run, _ = self.begin()
        self.package(run, nested=True)
        self.write(run, "layout.json", b'{"different":"layout"}')
        receipt = copy.deepcopy(self.receipt)
        receipt["archive"]["status"] = "failed"
        result = workspace.finalize(run, receipt)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertTrue((run / "preview").exists())

    def test_bad_receipt_does_not_trigger_cleanup(self):
        run, _ = self.begin()
        self.package(run)
        for receipt in ({"publication": self.receipt["publication"]},
                        {"archive": {"status": "dry_run"}}, {"archive": None}):
            before = self.snapshot()
            result = workspace.finalize(run, receipt)
            self.assertEqual("failed", result["cleanup"]["status"])
            self.assertEqual(before, self.snapshot())

    def test_archive_failure_retains_only_recoverable_package_and_owner(self):
        for nested in (False, True):
            with self.subTest(nested=nested):
                run, ledger = self.begin()
                article = self.package(run, nested=nested)
                article_bytes = (article / "article.md").read_bytes()
                receipt = copy.deepcopy(self.receipt)
                receipt["archive"] = {"status": "failed", "error": "Obsidian unavailable"}
                result = workspace.finalize(run, receipt)
                self.assertEqual("recovery_retained", result["cleanup"]["status"])
                recovery = Path(result["cleanup"]["recovery_dir"])
                self.assertEqual({workspace.OWNER_FILE, recovery.name}, {p.name for p in run.iterdir()})
                self.assertEqual({"article.md", "attachments", "layout.json", "receipt.json"},
                                 {p.name for p in recovery.iterdir()})
                self.assertEqual((recovery / "article.md").read_bytes(), article_bytes)
                self.assertEqual(json.loads((recovery / "receipt.json").read_text(encoding="utf-8")), receipt)
                self.assertEqual(json.loads(ledger.read_text(encoding="utf-8"))["receipt"], receipt)
                self.assertEqual(run, workspace.validate_run(run))
                # Repeated failure retains a single complete minimal package.
                again = workspace.finalize(run, receipt)
                self.assertEqual("recovery_retained", again["cleanup"]["status"])
                self.assertEqual(len(list(run.iterdir())), 2)

    def test_recovered_archive_success_removes_retained_package(self):
        run, _ = self.begin()
        self.package(run)
        receipt = copy.deepcopy(self.receipt)
        receipt["archive"]["status"] = "failed"
        first = workspace.finalize(run, receipt)
        recovery = Path(first["cleanup"]["recovery_dir"])
        self.write(run, "review.md", b"recovered evidence")
        proof = self.proofs(run, recovery)
        result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual(result["cleanup"]["status"], "cleaned")
        self.assertFalse(run.exists())

    def test_recovery_copy_error_preserves_originals_and_receipt(self):
        run, ledger = self.begin()
        self.package(run)
        receipt = copy.deepcopy(self.receipt)
        receipt["archive"]["status"] = "failed"
        with patch.object(workspace.shutil, "copyfile", side_effect=OSError("disk full")):
            result = workspace.finalize(run, receipt)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertTrue((run / "article.md").exists())
        self.assertTrue((run / "preview").exists())
        self.assertEqual(json.loads(ledger.read_text(encoding="utf-8"))["receipt"], receipt)

    def test_ledger_write_error_prevents_any_cleanup(self):
        run, _ = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        before = self.snapshot()
        with patch.object(workspace, "_atomic_json", side_effect=PermissionError("ledger read only")):
            result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertEqual(before, self.snapshot())

    def test_locked_preview_returns_failure_without_terminating_processes_and_can_retry(self):
        run, ledger = self.begin()
        article = self.package(run, nested=True)
        proof = self.proofs(run, article)
        delete = workspace._delete

        def locked(path):
            if path.name == "preview":
                raise PermissionError("preview file in use")
            return delete(path)

        with patch.object(workspace, "_delete", side_effect=locked):
            result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertIn("in use", result["cleanup"]["error"])
        self.assertTrue((run / workspace.OWNER_FILE).exists())
        self.assertTrue(json.loads(ledger.read_text(encoding="utf-8"))["cleanup_pending"])
        retry = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual("cleaned", retry["cleanup"]["status"])
        self.assertFalse(run.exists())

    def test_changed_durable_file_blocks_partial_cleanup_retry(self):
        run, _ = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        with patch.object(workspace, "_trim", side_effect=PermissionError("busy")):
            workspace.finalize(run, self.receipt, **proof)
        (self.archive / "article.md").write_bytes(b"external change")
        before = self.snapshot()
        result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertEqual(before, self.snapshot())

    @unittest.skipUnless(os.name == "nt", "Windows real file-sharing lock test")
    def test_actual_windows_preview_file_lock_is_reported(self):
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        create = kernel.CreateFileW
        create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                           wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        create.restype = wintypes.HANDLE
        close = kernel.CloseHandle
        close.argtypes = [wintypes.HANDLE]
        close.restype = wintypes.BOOL
        run, _ = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        locked = self.write(run, "preview/browser.lock", b"locked by a preview")
        handle = create(str(locked), 0x80000000, 1, None, 3, 0x80, None)
        self.assertNotEqual(handle, ctypes.c_void_p(-1).value)
        try:
            result = workspace.finalize(run, self.receipt, **proof)
            self.assertEqual(result["cleanup"]["status"], "failed")
            self.assertTrue(locked.exists())
            self.assertEqual(result["publication"], self.receipt["publication"])
        finally:
            self.assertTrue(close(handle))
        self.assertEqual(workspace.finalize(run, self.receipt, **proof)["cleanup"]["status"], "cleaned")

    def test_missing_article_or_ambiguous_delivery_does_not_discard_recovery(self):
        run, _ = self.begin()
        receipt = copy.deepcopy(self.receipt)
        receipt["archive"]["status"] = "failed"
        self.assertEqual("failed", workspace.finalize(run, receipt)["cleanup"]["status"])
        self.package(run, nested=True)
        self.write(run / "taiyun-delivery-another", "article.md")
        result = workspace.finalize(run, receipt)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertTrue((run / "taiyun-delivery-another/article.md").exists())

    def test_existing_lock_is_not_removed(self):
        run, ledger = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        lock = ledger.with_suffix(".lock")
        lock.write_bytes(b"another worker owns this")
        result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual(result["cleanup"]["status"], "failed")
        self.assertEqual(lock.read_bytes(), b"another worker owns this")
        self.assertTrue((run / "article.md").exists())

    def test_adopt_is_exact_validated_and_non_destructive(self):
        legacy = self.temp / "taiyun-run-legacy"
        legacy.mkdir()
        self.package(legacy)
        proof = self.proofs(legacy, legacy)
        unrelated = self.temp / "taiyun-run-do-not-scan"
        unrelated.mkdir()
        self.write(unrelated, "keep.txt")
        before = self.snapshot()
        result = workspace.adopt(legacy, ledger_dir=self.ledger, temp_root=self.temp, dry_run=True, **proof)
        self.assertEqual(result["status"], "dry_run")
        self.assertEqual(before, self.snapshot())
        live = workspace.adopt(legacy, ledger_dir=self.ledger, temp_root=self.temp, **proof)
        self.assertEqual(live["status"], "ready")
        self.assertEqual(legacy, workspace.validate_run(legacy))
        self.assertTrue((legacy / "preview").exists())
        self.assertFalse((unrelated / workspace.OWNER_FILE).exists())
        with self.assertRaisesRegex(ValueError, "owner"):
            workspace.adopt(legacy, ledger_dir=self.ledger, temp_root=self.temp, **proof)

    def test_adopt_rejects_missing_or_mismatched_durable_proof_before_owner_write(self):
        legacy = self.temp / "taiyun-run-legacy"
        legacy.mkdir()
        self.package(legacy)
        proof = self.proofs(legacy, legacy)
        (self.archive / "article.md").write_bytes(b"not archived")
        before = self.snapshot()
        with self.assertRaises(ValueError):
            workspace.adopt(legacy, ledger_dir=self.ledger, temp_root=self.temp, **proof)
        self.assertEqual(before, self.snapshot())

    def test_symlink_refused_before_cleanup(self):
        run, _ = self.begin()
        self.package(run)
        proof = self.proofs(run, run)
        link = run / "external-link"
        try:
            link.symlink_to(self.archive, target_is_directory=True)
        except OSError as error:
            self.skipTest(f"Symlink privilege unavailable: {error}")
        self.addCleanup(lambda: link.unlink(missing_ok=True))
        result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertIn("reparse", result["cleanup"]["error"])
        self.assertTrue((run / "article.md").exists())
        self.assertTrue((self.archive / "article.md").exists())

    @unittest.skipUnless(os.name == "nt", "Windows reparse-point test")
    def test_windows_junction_in_tree_root_and_ledger_refused(self):
        run, _ = self.begin()
        self.package(run)
        proof = self.proofs(run, run)

        def junction(link):
            env = os.environ.copy()
            env["TAIYUN_TEST_LINK"] = str(link)
            env["TAIYUN_TEST_TARGET"] = str(self.archive)
            proc = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:TAIYUN_TEST_LINK -Target $env:TAIYUN_TEST_TARGET | Out-Null"],
                env=env, capture_output=True)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return link

        for link in (run / "junction", self.temp / "taiyun-run-junction", self.root / "junction-ledger"):
            junction(link)
            try:
                if link.parent == run:
                    result = workspace.finalize(run, self.receipt, **proof)
                    self.assertEqual("failed", result["cleanup"]["status"])
                elif link.parent == self.temp:
                    with self.assertRaises(ValueError):
                        workspace.validate_run(link)
                else:
                    with self.assertRaises(ValueError):
                        workspace.begin(temp_root=self.temp, ledger_dir=link)
                self.assertTrue((run / "article.md").exists())
                self.assertTrue((self.archive / "article.md").exists())
            finally:
                link.rmdir()  # Remove only the junction, never its target.

    def test_cli_begin_finalize_and_adopt_dry_runs_are_read_only(self):
        def cli(*args):
            proc = subprocess.run([sys.executable, "-B", "-X", "utf8", str(SCRIPT), *map(str, args)],
                                  capture_output=True, encoding="utf-8")
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            return json.loads(proc.stdout)

        before = self.snapshot()
        cli("begin", "--temp-root", self.temp, "--ledger-dir", self.ledger, "--dry-run")
        self.assertEqual(before, self.snapshot())

        handle = cli("begin", "--temp-root", self.temp, "--ledger-dir", self.ledger)
        run = Path(handle["run_dir"])
        self.package(run)
        proof = self.proofs(run, run)
        receipt_file = self.write(self.root, "receipt.json", json.dumps(self.receipt).encode())
        artifacts = self.write(self.root, "artifacts.json", json.dumps(proof["durable_files"]).encode())
        evidence = self.write(self.root, "evidence.json", json.dumps(proof["evidence_files"]).encode())
        before = self.snapshot()
        result = cli("finalize", "--run-dir", run, "--receipt", receipt_file, "--durable-files", artifacts,
                     "--evidence-files", evidence, "--dry-run")
        self.assertEqual(result["cleanup"]["status"], "dry_run")
        self.assertEqual(before, self.snapshot())
        legacy = self.temp / "taiyun-run-cli-legacy"
        legacy.mkdir()
        self.package(legacy)
        before = self.snapshot()
        cli("adopt", "--run-dir", legacy, "--temp-root", self.temp, "--ledger-dir", self.ledger,
            "--durable-files", artifacts, "--evidence-files", evidence, "--dry-run")
        self.assertEqual(before, self.snapshot())

    def test_pending_save_retains_recovery_even_after_archive_success(self):
        run, ledger = self.begin()
        self.package(run, nested=True)
        receipt = copy.deepcopy(self.receipt)
        receipt["publication"] = {"status": "uncertain", "save_state": "pending_confirmation"}
        result = workspace.finalize(run, receipt)
        self.assertEqual("recovery_retained", result["cleanup"]["status"])
        recovery = Path(result["cleanup"]["recovery_dir"])
        self.assertTrue((recovery / "article.md").is_file())
        self.assertEqual(receipt, json.loads((recovery / "receipt.json").read_text(encoding="utf-8")))
        self.assertEqual("recovery", json.loads(ledger.read_text(encoding="utf-8"))["status"])

    def test_recovery_discards_legacy_adoption_but_preserves_local_nonimage_links(self):
        run, _ = self.begin()
        article = self.package(run, nested=True)
        self.write(article, ".taiyun-adoption.json", b'{"run_id":"offline"}')
        self.write(article, "sources/source.txt", b"local evidence")
        with (article / "article.md").open("a", encoding="utf-8") as stream:
            stream.write("\n[来源](sources/source.txt)\n")
        receipt = copy.deepcopy(self.receipt)
        receipt["archive"]["status"] = "failed"
        result = workspace.finalize(run, receipt)
        self.assertEqual("recovery_retained", result["cleanup"]["status"], result)
        recovery = Path(result["cleanup"]["recovery_dir"])
        self.assertFalse((recovery / ".taiyun-adoption.json").exists())
        self.assertEqual(b"local evidence", (recovery / "sources/source.txt").read_bytes())

    def test_cleanup_and_retry_accept_omitted_or_empty_evidence(self):
        for evidence in (None, {}):
            with self.subTest(evidence=evidence):
                run, _ = self.begin()
                article = self.package(run, nested=True)
                proof = self.proofs(run, article)
                proof["evidence_files"] = evidence
                with patch.object(workspace, "_trim", side_effect=PermissionError("busy")):
                    first = workspace.finalize(run, self.receipt, **proof)
                self.assertEqual("failed", first["cleanup"]["status"])
                retry = workspace.finalize(run, self.receipt, **proof)
                self.assertEqual("cleaned", retry["cleanup"]["status"], retry)
                self.assertFalse(run.exists())

    def test_broken_references_block_pruning(self):
        for link in ("attachments/missing.png", "../other-task.md"):
            run, _ = self.begin()
            article = self.package(run, nested=True)
            self.write(run, "other-task.md", b"must remain")
            with (article / "article.md").open("a", encoding="utf-8") as stream:
                stream.write(f"\n[来源]({link})\n")
            receipt = copy.deepcopy(self.receipt)
            receipt["archive"]["status"] = "failed"
            before = self.snapshot()
            result = workspace.finalize(run, receipt)
            self.assertEqual("failed", result["cleanup"]["status"])
            self.assertEqual(before, self.snapshot())

    def test_persistent_copy_link_location_is_checked_before_cleanup(self):
        run, _ = self.begin()
        article = self.package(run, nested=True)
        proof = self.proofs(run, article)
        image = self.archive / "attachments" / "图.png"
        moved = self.archive / "different-location.png"
        image.rename(moved)
        key = str((article / "attachments" / "图.png").relative_to(run))
        proof["durable_files"][key] = str(moved)
        before = self.snapshot()
        result = workspace.finalize(run, self.receipt, **proof)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertEqual(before, self.snapshot())

    def test_profiles_configs_and_nested_task_are_preserved(self):
        for name in ("runtime-profile/Default/cache", "connection-config.json", "another-task/" + workspace.OWNER_FILE):
            run, _ = self.begin()
            self.package(run)
            self.write(run, name, b"keep exact content")
            receipt = copy.deepcopy(self.receipt)
            receipt["archive"]["status"] = "failed"
            before = self.snapshot()
            result = workspace.finalize(run, receipt)
            self.assertEqual("failed", result["cleanup"]["status"])
            self.assertEqual(before, self.snapshot())

    def test_receipt_named_config_inside_run_is_preserved(self):
        run, _ = self.begin()
        self.package(run)
        config = self.write(run, "custom-persistent.json", b"keep")
        receipt = copy.deepcopy(self.receipt)
        receipt["archive"]["status"] = "failed"
        receipt["connection_config"] = str(config)
        before = self.snapshot()
        result = workspace.finalize(run, receipt)
        self.assertEqual("failed", result["cleanup"]["status"])
        self.assertEqual(before, self.snapshot())

    def test_cli_invalid_proof_input_preserves_original_receipt(self):
        run, _ = self.begin()
        self.package(run)
        receipt_file = self.write(self.root, "receipt.json", json.dumps(self.receipt).encode())
        bad_proof = self.write(self.root, "broken-proof.json", b"not JSON")
        before = self.snapshot()
        proc = subprocess.run([sys.executable, "-B", "-X", "utf8", str(SCRIPT), "finalize",
                               "--run-dir", str(run), "--receipt", str(receipt_file),
                               "--durable-files", str(bad_proof)],
                              capture_output=True, encoding="utf-8")
        self.assertEqual(proc.returncode, 1)
        result = json.loads(proc.stdout)
        self.assertEqual(result["cleanup"]["status"], "failed")
        self.assertEqual(result["publication"], self.receipt["publication"])
        self.assertEqual(result["archive"], self.receipt["archive"])
        self.assertEqual(before, self.snapshot())


if __name__ == "__main__":
    unittest.main()
