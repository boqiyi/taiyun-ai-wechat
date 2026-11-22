"""Offline timeout/config/recovery acceptance. Never accesses an account."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import deliver_article as delivery
import run_workspace as workspace


class DeliveryRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="taiyun-runtime-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.state = self.root / "state"
        self.config = self.root / "persistent-connection.json"
        self.config.write_text('{"mode":"fixture"}', encoding="utf-8")
        self.article = self.root / "2026-11-02-source.md"
        self.article.write_text("# 标题\n\n本地模拟正文。\n", encoding="utf-8")
        self.cover = self.root / "cover.png"
        Image.new("RGB", (90, 38), "red").save(self.cover)
        self.package = delivery.prepare_package(self.article, self.cover, "标题")
        self.folder = delivery.materialize(self.package)
        self.addCleanup(lambda: delivery.cleanup_package(self.folder) if self.folder.exists() else None)

    def bridge(self, **kwargs):
        return delivery.run_bridge(self.folder, self.package, self.state, "warm", **kwargs)

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_config_deadline_and_receipt_precede_publish_update_then_reconcile(self, _):
        for draft in (None, "offline-draft"):
            state = self.root / ("update-state" if draft else "publish-state")
            commands = []
            deadline = int(time.time() * 1000) + 5000

            def execute(command, progress, end):
                commands.append(command)
                directory = state / "deliveries" / self.package["operation_id"]
                receipt = json.loads((directory / "receipt.json").read_text(encoding="utf-8"))
                self.assertEqual("pending_confirmation", receipt["publication"]["save_state"])
                attempt = json.loads((directory / "attempt.json").read_text(encoding="utf-8"))
                nonce = command[command.index("--attempt-id") + 1]
                self.assertRegex(nonce, r"^[a-f0-9]{32}$")
                self.assertEqual(nonce, attempt["attempt_id"])
                self.assertEqual(nonce, receipt["publication"]["attempt_id"])
                self.assertEqual(end, attempt["deadline_ms"])
                self.assertEqual(command[2], attempt["command"])
                self.assertEqual(str(self.config), command[command.index("--connection-config") + 1])
                self.assertEqual("测试公众号", command[command.index("--account-name") + 1])
                self.assertEqual(deadline, end)
                self.assertEqual(str(end), command[command.index("--deadline-ms") + 1])
                self.assertEqual("12000", command[command.index("--timeout-ms") + 1])
                self.assertEqual(str(progress), command[command.index("--progress-file") + 1])
                return {"status": "failed", "error": {"code": "TIMEOUT"}}

            options = {"draft_id": draft, "expected_content_hash": "a" * 64 if draft else None,
                       "connection_config": self.config, "deadline_ms": deadline, "timeout_ms": 12000,
                       "account_name": "测试公众号"}
            with patch.object(delivery, "_execute_bridge", side_effect=execute):
                first = delivery.run_bridge(self.folder, self.package, state, "warm", **options)
                with self.assertRaisesRegex(ValueError, "Operation account differs"):
                    delivery.reconcile_bridge(self.package["operation_id"], state, account_name="另一公众号")
                second = delivery.run_bridge(self.folder, self.package, state, "warm", **{**options, "connection_config": None})
            self.assertEqual(["update" if draft else "publish", "reconcile"], [c[2] for c in commands])
            self.assertNotIn("--markdown", commands[1])
            self.assertEqual("pending_confirmation", first["save_state"])
            self.assertFalse(second["automatic_retry"])

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_content_update_mode_is_explicit_persisted_and_cannot_be_switched_on_retry(self, _):
        commands = []
        def execute(command, progress, end):
            commands.append(command)
            return {"status": "uncertain", "error": {"code": "TIMEOUT"}}
        with patch.object(delivery, "_execute_bridge", side_effect=execute):
            self.bridge(draft_id="existing", expected_content_hash="a" * 64, update_mode="content")
            with self.assertRaisesRegex(ValueError, "request differs"):
                self.bridge(draft_id="existing", expected_content_hash="a" * 64)
            self.bridge(draft_id="existing", expected_content_hash="a" * 64, update_mode="content")
        self.assertEqual(["update", "reconcile"], [command[2] for command in commands])
        self.assertEqual("content", commands[0][commands[0].index("--update-mode") + 1])
        self.assertNotIn("--markdown", commands[1])
        request = json.loads((self.state / "deliveries" / self.package["operation_id"] / "request.json").read_text(encoding="utf-8"))
        self.assertEqual("content", request["update_mode"])
        self.assertEqual("a" * 64, request["expected_content_hash"])

    def test_content_update_cannot_target_an_implicit_or_new_draft(self):
        with patch.object(delivery, "_execute_bridge") as execute:
            with self.assertRaisesRegex(ValueError, "explicit --draft-id"):
                self.bridge(update_mode="content")
        execute.assert_not_called()
        self.assertFalse(self.state.exists())

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_explicit_before_save_recovery_is_forwarded_without_becoming_an_automatic_retry(self, _):
        commands = []
        def execute(command, progress, end):
            commands.append(command)
            return {"status": "uncertain"}
        with patch.object(delivery, "_execute_bridge", side_effect=execute):
            self.bridge(draft_id="existing", expected_content_hash="a" * 64, update_mode="content")
            self.bridge(draft_id="existing", expected_content_hash="a" * 64, update_mode="content")
            self.bridge(draft_id="existing", expected_content_hash="a" * 64, update_mode="content", resume_before_save=True)
        self.assertEqual(["update", "reconcile", "update"], [c[2] for c in commands])
        self.assertNotIn("--resume-before-save", commands[0])
        self.assertIn("--resume-before-save", commands[2])

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_config_switch_is_rejected_and_reconcile_inherits_original(self, _):
        with patch.object(delivery, "_execute_bridge", return_value={"status": "uncertain"}) as execute:
            self.bridge(connection_config=self.config)
            with self.assertRaisesRegex(ValueError, "connection-config differs"):
                delivery.reconcile_bridge(self.package["operation_id"], self.state, connection_config=self.root / "other.json")
            delivery.reconcile_bridge(self.package["operation_id"], self.state)
        self.assertEqual(2, execute.call_count)
        command = execute.call_args.args[0]
        self.assertEqual("reconcile", command[2])
        self.assertIn(str(self.config), command)

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_historical_missing_operation_is_reconcile_only_and_pending(self, _):
        package = {"operation_id": "synthetic-history", "title": "fixture"}
        with patch.object(delivery, "_execute_bridge", return_value={"status": "failed", "save_state": "not_attempted",
                          "error": {"code": "OPERATION_NOT_FOUND"}}) as execute:
            result = delivery.run_bridge(self.folder, package, self.state, "warm", reconcile=True)
        self.assertEqual("reconcile", execute.call_args.args[0][2])
        self.assertEqual("pending_confirmation", result["save_state"])
        self.assertEqual("uncertain", result["status"])

    def test_insufficient_or_contradictory_receipts_are_pending(self):
        for receipt in ({"status": "failed"}, {"status": "saved"}, {"status": "saved", "draft_id": "offline", "error": "verification failed"},
                        {"status": "failed", "save_state": "not_saved", "error": {"code": "TIMEOUT"}}):
            self.assertEqual("pending_confirmation", delivery.publication_receipt(receipt)["save_state"])
        self.assertEqual("not_attempted", delivery.publication_receipt({"status": "failed", "save_state": "not_attempted",
                         "error": {"code": "INVALID_INPUT"}})["save_state"])

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_persistence_failure_prevents_bridge_launch(self, _):
        with patch.object(delivery, "atomic_json", side_effect=OSError("disk full")), patch.object(delivery, "_execute_bridge") as execute:
            with self.assertRaises(OSError):
                self.bridge()
        execute.assert_not_called()

    def test_deliver_persistence_failure_still_archives_and_retains_recovery(self):
        with patch.object(delivery, "atomic_json", side_effect=OSError("disk full")):
            publisher = Mock()
            result = delivery.deliver(self.package, self.root / "archive", publisher, state_dir=self.state)
        publisher.assert_not_called()
        self.assertEqual("saved", result["archive"]["status"])
        self.assertEqual("failed", result["evidence"]["status"])
        self.assertTrue(Path(result["recovery_dir"]).is_dir())
        delivery.cleanup_package(Path(result["recovery_dir"]))

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_post_save_receipt_write_failure_keeps_observed_save_evidence(self, _):
        persist = delivery._persist_publication
        calls = []

        def fail_second(*args):
            calls.append(args)
            if len(calls) == 2:
                raise OSError("disk full after save")
            return persist(*args)

        with patch.object(delivery, "_persist_publication", side_effect=fail_second), patch.object(delivery, "_execute_bridge",
                          return_value={"status": "saved", "draft_id": "offline", "current_stage": "verified"}):
            result = self.bridge()
        self.assertEqual("saved", result["status"])
        self.assertEqual("verified", result["current_stage"])
        self.assertEqual("failed", result["receipt_persistence"]["status"])
        path = self.state / "deliveries" / self.package["operation_id"] / "receipt.json"
        self.assertEqual("pending_confirmation", json.loads(path.read_text(encoding="utf-8"))["publication"]["save_state"])

    def test_durable_receipt_precedes_cleanup(self):
        original = delivery.cleanup_package

        def cleanup(folder):
            receipt = json.loads((self.state / "deliveries" / self.package["operation_id"] / "receipt.json").read_text(encoding="utf-8"))
            self.assertEqual("saved", receipt["publication"]["status"])
            self.assertEqual("saved", receipt["archive"]["status"])
            original(folder)

        with patch.object(delivery, "cleanup_package", side_effect=cleanup):
            result = delivery.deliver(self.package, self.root / "archive", lambda *_: {"status": "saved", "draft_id": "offline"}, state_dir=self.state)
        self.assertEqual("cleaned", result["cleanup"]["status"])

    def test_redaction_nested_progress_errors_and_urls(self):
        secret = {"Cookie": "session=SECRET1", "refresh_token": "SECRET2", "password": "SECRET3",
                  "events": [{"error": 'token=SECRET4 https://user:SECRET5@localhost/a?access_token=SECRET6',
                              "authorization": "SECRET7", "credential": "SECRET8"}]}
        output = json.dumps(delivery.redact(secret))
        for number in range(1, 9):
            self.assertNotIn("SECRET" + str(number), output)

    def test_outer_watchdog_reads_progress_and_leaves_diagnostic_grace(self):
        progress = self.root / "progress.json"
        progress.write_text(json.dumps({"current_stage": "verify_save", "last_completed_stage": "save",
                             "error": {"message": "token=secret-value"}, "events": [{"Cookie": "secret-cookie"}]}), encoding="utf-8")
        process = Mock(pid=991, returncode=-1)
        process.wait.side_effect = subprocess.TimeoutExpired("offline-worker", 1)
        command = ["bun", "offline", "--operation-id", "unit", "--progress-file", str(progress)]
        with patch.object(delivery.subprocess, "Popen", return_value=process), patch.object(delivery, "_stop_workers", return_value={"status": "stopped", "pids": [991]}):
            deadline = int(time.time() * 1000) + 500
            result = delivery._execute_bridge(command, progress, deadline)
        self.assertGreaterEqual(process.wait.call_args.kwargs["timeout"], 5)
        self.assertEqual("verify_save", result["current_stage"])
        self.assertEqual("save", result["last_completed_stage"])
        self.assertEqual("TIMEOUT", result["error"]["code"])
        self.assertNotIn("secret-value", json.dumps(result))
        self.assertNotIn("secret-cookie", json.dumps(result))

    def test_only_exact_bun_worker_pid_and_supervisor_are_stopped(self):
        process = Mock(pid=990)
        process.poll.return_value = None
        bridge = str(delivery.ROOT / "scripts" / "wechat_bridge.ts")
        progress = str(self.root / "progress.json")
        command = ["bun", bridge, "--operation-id", "unit", "--progress-file", progress]
        line = subprocess.list2cmdline(command)
        rows = [{"ProcessId": 991, "Name": "bun.exe", "CommandLine": line},
                {"ProcessId": 992, "Name": "msedge.exe", "CommandLine": line},
                {"ProcessId": 993, "Name": "bun.exe", "CommandLine": "another worker"},
                {"ProcessId": 994, "Name": "bun.exe", "CommandLine": line.replace("unit", "different-unit")}]
        with patch.object(delivery, "_worker_processes", return_value=rows), patch.object(delivery.os, "kill") as kill:
            result = delivery._stop_workers(process, command)
        self.assertEqual(1, kill.call_count)
        self.assertEqual(991, kill.call_args.args[0])
        process.kill.assert_called_once()
        self.assertEqual([991, 990], result["pids"])

    @patch("deliver_article.shutil.which", return_value="bun")
    def test_dry_run_has_no_durable_writes(self, _):
        with patch.object(delivery, "_execute_bridge", return_value={"status": "dry_run", "simulated": True}):
            result = self.bridge(dry_run=True, connection_config=self.config)
        self.assertEqual("dry_run", result["status"])
        self.assertFalse(self.state.exists())

    def test_config_state_progress_inside_run_are_refused(self):
        handle = workspace.begin(temp_root=self.root, ledger_dir=self.root / "ledger")
        run = Path(handle["run_dir"])
        for kwargs in ({"connection_config": run / "connection.json"}, {"progress_file": run / "progress.json"}):
            with patch("deliver_article.shutil.which", return_value="bun"), self.assertRaisesRegex(ValueError, "outside"):
                self.bridge(run_dir=run, **kwargs)
        with self.assertRaisesRegex(ValueError, "outside"):
            delivery.run_bridge(self.folder, self.package, run / "state", "warm", run_dir=run)
        self.config.write_text(json.dumps({"mode": "dedicated", "profile": str(run / "custom-user-data")}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "profile must be outside"):
            self.bridge(run_dir=run, connection_config=self.config)

    def test_legacy_adoption_is_ignored_and_recovery_keeps_layout_identity(self):
        package = dict(self.package, adoption={"run_id": "offline", "choices": [{"source": "fixture", "used": True}]},
                       layout={"version": 1, "strong": {"color": "#ad4825"}})
        result = delivery.archive_package(package, self.root / "archive")
        self.assertEqual("saved", result["status"])
        self.assertNotIn("adoption_record", result)
        self.assertFalse((self.root / "archive" / ".taiyun-adoptions").exists())
        text = Path(result["article"]).read_text(encoding="utf-8")
        self.assertEqual(self.package["markdown"], text)
        layout_path = self.root / "layout.json"
        layout_path.write_text(json.dumps(package["layout"]), encoding="utf-8")
        normalized = delivery.prepare_package(self.article, self.cover, "标题", layout_path)
        normalized["adoption"] = package["adoption"]
        folder = delivery.materialize(normalized)
        try:
            self.assertFalse((folder / ".taiyun-adoption.json").exists())
            (folder / ".taiyun-adoption.json").write_text(json.dumps(package["adoption"]), encoding="utf-8")
            recovered = delivery.prepare_package(folder / "article.md", folder / normalized["cover"], "标题")
            self.assertEqual(normalized["operation_id"], recovered["operation_id"])
            self.assertNotIn("adoption", recovered)
        finally:
            delivery.cleanup_package(folder)

    @unittest.skipUnless(shutil.which("bun"), "Offline Bun CLI integration requires Bun")
    def test_real_cli_dry_run_renders_without_durable_state_or_archive(self):
        proc = subprocess.run([sys.executable, "-B", "-X", "utf8", str(delivery.ROOT / "scripts" / "deliver_article.py"),
                               "--article", str(self.article), "--cover", str(self.cover), "--title", "本地模拟",
                               "--dry-run", "--connection-config", str(self.config), "--state-dir", str(self.state),
                               "--archive-dir", str(self.root / "archive"), "--timeout-ms", "15000"],
                              capture_output=True, encoding="utf-8", timeout=25)
        self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
        result = json.loads(proc.stdout)
        self.assertEqual("dry_run", result["publication"]["status"])
        self.assertEqual("cleaned", result["cleanup"]["status"])
        self.assertFalse(self.state.exists())
        self.assertFalse((self.root / "archive").exists())

    def test_real_hanging_local_supervisor_preserves_progress(self):
        progress = self.root / "hang-progress.json"
        code = ("import json,pathlib,sys,time; "
                "pathlib.Path(sys.argv[-1]).write_text(json.dumps({'current_stage':'verify_save',"
                "'last_completed_stage':'save','error':None,'events':[]}),encoding='utf-8');time.sleep(30)")
        command = [sys.executable, "-c", code, "--operation-id", "offline", "--progress-file", str(progress)]
        with patch.object(delivery, "DIAGNOSTIC_GRACE_SECONDS", 0.05):
            result = delivery._execute_bridge(command, progress, int(time.time() * 1000) + 500)
        self.assertEqual("TIMEOUT", result["error"]["code"])
        self.assertEqual("verify_save", result["current_stage"])
        self.assertEqual("save", result["last_completed_stage"])
        self.assertEqual("stopped", result["worker_cleanup"]["status"])

    def test_default_cli_archives_without_account_and_keeps_live_history_separate(self):
        archive = self.root / "公众号 原稿"
        proc = subprocess.run([sys.executable, "-B", "-X", "utf8", str(delivery.ROOT / "scripts" / "deliver_article.py"),
                               "--article", str(self.article), "--cover", str(self.cover), "--title", "标题",
                               "--state-dir", str(self.state), "--archive-dir", str(archive)],
                              capture_output=True, encoding="utf-8", timeout=10)
        self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
        result = json.loads(proc.stdout)
        self.assertEqual("not_attempted", result["publication"]["status"])
        self.assertEqual("saved", result["archive"]["status"])
        self.assertEqual("cleaned", result["cleanup"]["status"])
        self.assertTrue(any(archive.glob("*.md")))
        self.assertFalse((self.state / "deliveries").exists())
        self.assertTrue((self.state / "local" / "deliveries" / result["operation_id"] / "receipt.json").is_file())

    def test_archive_only_cli_calls_no_bridge_and_preserves_pending_receipt(self):
        receipt_dir = self.state / "deliveries" / self.package["operation_id"]
        receipt_dir.mkdir(parents=True)
        receipt = {"operation_id": self.package["operation_id"], "publication": {"status": "uncertain", "save_state": "pending_confirmation"}}
        (receipt_dir / "receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
        proc = subprocess.run([sys.executable, "-B", "-X", "utf8", str(delivery.ROOT / "scripts" / "deliver_article.py"),
                               "--article", str(self.article), "--cover", str(self.cover), "--title", "标题", "--archive-only",
                               "--state-dir", str(self.state), "--archive-dir", str(self.root / "archive")],
                              capture_output=True, encoding="utf-8", timeout=10)
        self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
        self.assertEqual("saved", json.loads(proc.stdout)["archive"]["status"])
        self.assertEqual(receipt, json.loads((receipt_dir / "receipt.json").read_text(encoding="utf-8")))


if __name__ == "__main__":
    unittest.main()
