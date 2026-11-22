from pathlib import Path
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from check_article import check_article
from deliver_article import _checkpoint_archive, archive_package, cleanup_package, deliver, materialize, prepare_package, rewrite_links, write_once


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="taiyun-test-")
        self.root = Path(self.temp.name)
        self.source = self.root / "中文 源稿"
        self.source.mkdir()
        self.cover = self.source / "封面.png"
        self.body = self.source / "正文 (一).png"
        Image.new("RGB", (90, 38), "red").save(self.cover)
        Image.new("RGB", (60, 45), "blue").save(self.body)
        self.article = self.source / "2026-11-01-测试.md"
        self.article.write_text('# 原标题\n\n正文第一段。\n\n![证据图](<正文 (一).png> "图标题")\n\n最后的判断。\n', encoding="utf-8")

    def tearDown(self):
        self.temp.cleanup()

    def init_archive_git(self, archive):
        for args in (("init",), ("config", "user.name", "Test"),
                     ("config", "user.email", "test@example.invalid"),
                     ("config", "core.autocrlf", "false"), ("config", "commit.gpgsign", "false")):
            subprocess.run(["git", "-C", str(archive), *args], capture_output=True, check=True)

    def test_no_default_length_image_or_section_quotas(self):
        self.article.write_text("# 一句话\n\n短文也能成立。\n", encoding="utf-8")
        report = check_article(self.article)
        self.assertTrue(report["passed"])
        self.assertEqual([], report["warnings"])
        self.assertFalse(check_article(self.article, min_chars=50)["passed"])

    def test_empty_article_still_fails(self):
        self.article.write_text("# 只有标题\n", encoding="utf-8")
        self.assertFalse(check_article(self.article)["passed"])

    def test_cover_first_and_title_once(self):
        package = prepare_package(self.article, self.cover, "新的标题")
        self.assertTrue(package["markdown"].startswith("# 新的标题\n\n![封面]"))
        self.assertNotIn("原标题", package["markdown"])
        self.assertLess(package["markdown"].index("![封面]"), package["markdown"].index("正文第一段"))
        self.assertLess(package["markdown"].index("正文第一段"), package["markdown"].index("![证据图]"))
        self.assertIn('"图标题"', package["markdown"])

    def test_existing_cover_not_duplicated(self):
        self.article.write_text("# 标题\n\n![旧封面](封面.png)\n\n内容。", encoding="utf-8")
        package = prepare_package(self.article, self.cover, "标题")
        self.assertEqual(package["markdown"].count("!["), 1)

    def test_reference_and_linked_images(self):
        self.article.write_text("# 标题\n\n说明文字。\n\n![参考][img]\n\n[![可点击](<正文 (一).png>)](https://example.com)\n\n[img]: <正文 (一).png> \"来源\"\n", encoding="utf-8")
        package = prepare_package(self.article, self.cover, "标题")
        result = archive_package(package, self.root / "归档")
        self.assertEqual(result["status"], "saved")
        self.assertTrue(check_article(Path(result["article"]))["passed"])
        self.assertNotIn("正文 (一).png", package["markdown"])
        self.assertIn("https://example.com", package["markdown"])

    def test_code_examples_unchanged(self):
        text = '示例 `![图](x.png)`\n\n```md\n![图](x.png)\n```\n\n![实际](x.png)\n'
        changed = rewrite_links(text, {"x.png": "attachments/y.png"}, set())
        self.assertIn('`![图](x.png)`', changed)
        self.assertIn('```md\n![图](x.png)\n```', changed)
        self.assertIn('![实际](attachments/y.png)', changed)

    def test_damaged_body_image_fails_before_publishing(self):
        self.body.write_bytes(b"not an image")
        with self.assertRaises(ValueError):
            prepare_package(self.article, self.cover, "标题")

    def test_missing_cover_fails(self):
        with self.assertRaises(OSError):
            prepare_package(self.article, self.source / "missing.png", "标题")

    def test_all_publication_outcomes_archive_and_cleanup(self):
        package = prepare_package(self.article, self.cover, "标题")
        for status in ("saved", "failed", "uncertain"):
            folders = []
            def publisher(folder, data):
                folders.append(folder)
                return {"status": status, "draft_id": "simulated" if status == "saved" else None,
                        "save_state": "not_attempted" if status == "failed" else "saved" if status == "saved" else "pending_confirmation"}
            result = deliver(package, self.root / status, publisher)
            self.assertEqual(result["publication"]["status"], status)
            self.assertEqual(result["archive"]["status"], "saved")
            self.assertEqual(folders[0].exists(), status == "uncertain")
            if folders[0].exists():
                cleanup_package(folders[0])
            self.assertTrue(check_article(Path(result["archive"]["article"]))["passed"])

    def test_publisher_exception_still_archives(self):
        package = prepare_package(self.article, self.cover, "标题")
        def publisher(folder, data):
            raise TimeoutError("save response timed out")
        result = deliver(package, self.root / "归档", publisher)
        self.assertEqual(result["publication"]["status"], "uncertain")
        self.assertEqual(result["archive"]["status"], "saved")
        cleanup_package(Path(result["recovery_dir"]))

    def test_archive_failure_preserves_recovery(self):
        package = prepare_package(self.article, self.cover, "标题")
        blocked = self.root / "not-a-directory"
        blocked.write_text("keep", encoding="utf-8")
        result = deliver(package, blocked, lambda f, p: {"status": "saved", "draft_id": "simulated"})
        self.assertEqual(result["archive"]["status"], "failed")
        folder = Path(result["recovery_dir"])
        self.assertTrue(check_article(folder / "article.md")["passed"])
        cleanup_package(folder)

    def test_idempotent_archive_and_collision_preservation(self):
        package = prepare_package(self.article, self.cover, "标题")
        archive = self.root / "归档"
        first = archive_package(package, archive)
        second = archive_package(package, archive)
        self.assertEqual(first, second)
        original = Path(first["article"])
        original.write_text("用户后来修改的稿件", encoding="utf-8")
        self.assertEqual(archive_package(package, archive)["status"], "failed")
        self.assertEqual(original.read_text(encoding="utf-8"), "用户后来修改的稿件")

    def test_recovery_retry_keeps_original_operation_date(self):
        older = self.source / "2020-02-02-旧稿.md"
        older.write_text(self.article.read_text(encoding="utf-8"), encoding="utf-8")
        package = prepare_package(older, self.cover, "标题")
        folder = materialize(package)
        try:
            retry = prepare_package(folder / "article.md", folder / package["cover"], "标题")
            self.assertEqual(retry["operation_id"], package["operation_id"])
            self.assertEqual(retry["filename"], package["filename"])
        finally:
            cleanup_package(folder)

    def test_dry_run_has_no_archive_write(self):
        package = prepare_package(self.article, self.cover, "标题")
        archive = self.root / "should-not-exist"
        result = deliver(package, archive, lambda f, p: {"status": "dry_run"}, dry_run=True)
        self.assertEqual(result["archive"]["status"], "dry_run")
        self.assertFalse(archive.exists())

    def test_cleanup_refuses_source_folder(self):
        with self.assertRaises(ValueError):
            cleanup_package(self.source)
        self.assertTrue(self.article.exists())

    def test_layout_is_materialized_and_changes_operation_identity(self):
        layout = self.root / "layout.json"
        layout.write_text('{"version":1,"strong":{"color":"#164f79"}}', encoding="utf-8")
        plain = prepare_package(self.article, self.cover, "标题")
        styled = prepare_package(self.article, self.cover, "标题", layout)
        self.assertNotEqual(plain["operation_id"], styled["operation_id"])
        folder = materialize(styled)
        try:
            self.assertEqual(json.loads((folder / "layout.json").read_text(encoding="utf-8")), styled["layout"])
            self.assertEqual(plain["markdown"], styled["markdown"])
        finally:
            cleanup_package(folder)

    def test_archive_update_commits_prior_content_without_backup_and_rejects_user_changes(self):
        package = prepare_package(self.article, self.cover, "标题")
        archive = self.root / "归档"
        prior_path = Path(archive_package(package, archive)["article"])
        self.init_archive_git(archive)
        prior = prior_path.read_bytes()
        before_hash = hashlib.sha256(prior).hexdigest()
        changed = dict(package, markdown=package["markdown"].replace("正文第一段", "**正文第一段**"))
        updated = archive_package(changed, archive, update_article=prior_path, expected_hash=before_hash)
        self.assertEqual(updated["status"], "saved")
        self.assertEqual(subprocess.run(["git", "-C", str(archive), "show",
                                        updated["git_commit"] + ":" + prior_path.name],
                                       capture_output=True, check=True).stdout,
                         prior)
        self.assertFalse((archive / ".taiyun-revisions").exists())
        self.assertIn("**正文第一段**", prior_path.read_text(encoding="utf-8"))
        prior_path.write_text("用户后来修改", encoding="utf-8")
        conflict = archive_package(package, archive, update_article=prior_path, expected_hash=before_hash)
        self.assertEqual(conflict["status"], "failed")
        self.assertEqual(prior_path.read_text(encoding="utf-8"), "用户后来修改")

    def test_cleanup_failure_preserves_other_results(self):
        package = prepare_package(self.article, self.cover, "标题")
        with patch("deliver_article.cleanup_package", side_effect=PermissionError("in use")):
            result = deliver(package, self.root / "归档", lambda f, p: {"status": "saved", "draft_id": "simulated"})
        self.assertEqual(result["publication"]["status"], "saved")
        self.assertEqual(result["archive"]["status"], "saved")
        self.assertEqual(result["cleanup"]["status"], "failed")
        cleanup_package(Path(result["cleanup"]["path"]))

    def test_owned_run_retains_normalized_package_until_final_proof(self):
        from run_workspace import begin, finalize
        handle = begin(ledger_dir=self.root / "ledger", temp_root=self.root)
        run = Path(handle["run_dir"])
        package = prepare_package(self.article, self.cover, "标题")
        result = deliver(package, self.root / "归档", lambda f, p: {"status": "saved", "draft_id": "simulated"}, run_dir=run)
        folder = Path(result["package_dir"])
        self.assertEqual(result["cleanup"]["status"], "pending_finalize")
        self.assertTrue(folder.is_dir())
        mapping = {str((folder / "article.md").relative_to(run)): result["archive"]["article"]}
        for rel in package["assets"]:
            mapping[str((folder / rel).relative_to(run))] = str(self.root / "归档" / rel)
        manifest_copy = self.root / "ledger" / "package.json"
        manifest_copy.write_bytes((folder / ".taiyun-package.json").read_bytes())
        mapping[str((folder / ".taiyun-package.json").relative_to(run))] = str(manifest_copy)
        completed = finalize(run, result, article_dir=folder, durable_files=mapping)
        self.assertEqual(completed["cleanup"]["status"], "cleaned", completed)
        self.assertFalse(run.exists())

    def test_git_failure_stops_update_before_writing_assets(self):
        package = prepare_package(self.article, self.cover, "标题")
        archive = self.root / "归档"
        original = Path(archive_package(package, archive)["article"])
        prior = original.read_bytes()
        changed = dict(package, markdown=package["markdown"] + "\n新内容\n",
                       assets={**package["assets"], "attachments/new.png": b"new"})
        with patch("deliver_article.subprocess.run", side_effect=FileNotFoundError("git unavailable")):
            result = archive_package(changed, archive, update_article=original,
                                     expected_hash=hashlib.sha256(prior).hexdigest())
        self.assertEqual("failed", result["status"])
        self.assertEqual(prior, original.read_bytes())
        self.assertFalse((archive / "attachments/new.png").exists())

    def test_edit_during_git_checkpoint_is_preserved(self):
        package = prepare_package(self.article, self.cover, "标题")
        archive = self.root / "归档"
        original = Path(archive_package(package, archive)["article"])
        digest = hashlib.sha256(original.read_bytes()).hexdigest()
        changed = dict(package, markdown=package["markdown"] + "\n新内容\n")
        def concurrent_edit(*args):
            original.write_text("user edit", encoding="utf-8")
            return "checkpoint"
        with patch("deliver_article._checkpoint_archive", side_effect=concurrent_edit):
            result = archive_package(changed, archive, update_article=original, expected_hash=digest)
        self.assertEqual("failed", result["status"])
        self.assertEqual("user edit", original.read_text(encoding="utf-8"))

    def test_clean_archive_reuses_commit_and_missing_asset_can_be_restored(self):
        package = prepare_package(self.article, self.cover, "标题")
        archive = self.root / "归档"
        article = Path(archive_package(package, archive)["article"])
        self.init_archive_git(archive)
        prior = article.read_bytes()
        first = _checkpoint_archive(archive, article, prior)
        self.assertEqual(first, _checkpoint_archive(archive, article, prior))
        asset = next(iter(package["assets"]))
        (archive / asset).unlink()
        restored = archive_package(package, archive, update_article=article,
                                   expected_hash=hashlib.sha256(prior).hexdigest())
        self.assertEqual("saved", restored["status"], restored)
        self.assertEqual(package["assets"][asset], (archive / asset).read_bytes())
        self.assertEqual(prior, article.read_bytes())

    def test_git_commit_rejection_does_not_replace_original(self):
        package = prepare_package(self.article, self.cover, "标题")
        archive = self.root / "归档"
        article = Path(archive_package(package, archive)["article"])
        self.init_archive_git(archive)
        prior = article.read_bytes()
        changed = dict(package, markdown=package["markdown"] + "\n新内容\n")
        run = subprocess.run
        def reject_commit(argv, **kwargs):
            if "commit" in argv:
                return subprocess.CompletedProcess(argv, 1, b"", b"commit rejected")
            return run(argv, **kwargs)
        with patch("deliver_article.subprocess.run", side_effect=reject_commit):
            result = archive_package(changed, archive, update_article=article,
                                     expected_hash=hashlib.sha256(prior).hexdigest())
        self.assertEqual("failed", result["status"])
        self.assertIn("commit rejected", result["error"])
        self.assertEqual(prior, article.read_bytes())

    def test_minimum_recovery_preserves_operation_date_across_days(self):
        from run_workspace import begin, finalize
        handle = begin(ledger_dir=self.root / "ledger", temp_root=self.root)
        run = Path(handle["run_dir"])
        self.article.rename(self.source / "2020-02-02-旧稿.md")
        package = prepare_package(self.source / "2020-02-02-旧稿.md", self.cover, "标题")
        folder = materialize(package, run)
        receipt = {"publication": {"status": "saved", "draft_id": "simulated"}, "archive": {"status": "failed"}}
        recovered = finalize(run, receipt, article_dir=folder)
        recovery = Path(recovered["cleanup"]["recovery_dir"])
        retry = prepare_package(recovery / "article.md", recovery / package["cover"], "标题")
        self.assertEqual(package["date"], retry["date"])
        self.assertEqual(package["operation_id"], retry["operation_id"])
        # Local archive recovery calls no publisher and then permits final cleanup.
        restored = archive_package(retry, self.root / "restored")
        self.assertEqual(restored["status"], "saved")
        import shutil
        shutil.rmtree(run)

    def test_fixture_cannot_enable_live_write(self):
        process = subprocess.run([sys.executable, "-B", str(ROOT / "scripts" / "deliver_article.py"),
                                  "--article", str(self.article), "--cover", str(self.cover),
                                  "--title", "测试", "--fixture", str(self.root / "fixture.json")],
                                 capture_output=True, encoding="utf-8")
        self.assertEqual(process.returncode, 2)


if __name__ == "__main__":
    unittest.main()
