"""Exercise the actual CLI boundaries entirely in a temporary workspace."""
from pathlib import Path
import json
import shutil
import subprocess
import sys
import tempfile
import unittest

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
BUN = shutil.which("bun")


@unittest.skipUnless(BUN and (ROOT / "node_modules").is_dir(), "Run bun install first")
class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory(prefix="taiyun-workflow-")
        self.temp = Path(self.workspace.name)

    def tearDown(self):
        self.workspace.cleanup()

    def command(self, arguments, expected=0):
        result = subprocess.run(arguments, cwd=ROOT, capture_output=True, encoding="utf-8", timeout=45)
        self.assertEqual(result.returncode, expected, (result.stdout or "") + (result.stderr or ""))
        return result

    def test_isolated_delivery_and_cleanup_without_learning_or_review_files(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import deliver_article as delivery
        import run_workspace as workspace
        handle = workspace.begin(temp_root=self.temp, ledger_dir=self.temp / "ledger")
        run = Path(handle["run_dir"])
        Image.new("RGB", (90, 38), "orange").save(run / "cover.png")
        article = run / "draft.md"
        article.write_text("# 模拟标题\n\n有依据的具体解释。\n", encoding="utf-8")
        package = delivery.prepare_package(article, run / "cover.png", "模拟标题")
        result = delivery.deliver(package, self.temp / "archive",
                                  lambda *_: {"status": "saved", "draft_id": "offline-fixture"},
                                  run_dir=run, state_dir=self.temp / "state")
        self.assertEqual("saved", result["archive"]["status"])
        folder = Path(result["package_dir"])
        mapping = {str((folder / "article.md").relative_to(run)): result["archive"]["article"]}
        for asset in package["assets"]:
            mapping[str((folder / asset).relative_to(run))] = str(self.temp / "archive" / asset)
        mapping[str((folder / delivery.OWNER_FILE).relative_to(run))] = str(
            Path(result["evidence"]["directory"]) / delivery.OWNER_FILE)
        finished = workspace.finalize(run, result, article_dir=folder, durable_files=mapping)
        self.assertEqual("cleaned", finished["cleanup"]["status"], finished)
        self.assertFalse(run.exists())
        self.assertFalse(list(self.temp.rglob("review*.md")))
        self.assertFalse(list(self.temp.rglob("*learning*")))
        self.assertFalse(list(self.temp.rglob("*adoption*")))
        self.assertTrue(Path(result["archive"]["article"]).is_file())

    def test_real_render_and_delivery_dry_run(self):
        source = self.temp / "中文稿件"
        source.mkdir()
        Image.new("RGB", (90, 38), "orange").save(source / "cover.png")
        Image.new("RGB", (80, 60), "navy").save(source / "body.png")
        article = source / "2026-11-01-模拟.md"
        article.write_text("# 模拟标题\n\n文章的具体问题。\n\n## 观察\n\n有证据的解释。\n\n![解释图](body.png)\n\n关注后的具体价值。\n", encoding="utf-8")
        archive, state = self.temp / "no-archive", self.temp / "no-state"
        result = self.command([sys.executable, "-B", str(ROOT / "scripts/deliver_article.py"),
                               "--article", str(article), "--cover", str(source / "cover.png"),
                               "--title", "模拟标题", "--theme", "warm", "--archive-dir", str(archive),
                               "--state-dir", str(state), "--dry-run"])
        data = json.loads(result.stdout)
        self.assertEqual(data["publication"]["status"], "dry_run")
        self.assertFalse(data["publication"]["live_verified"])
        self.assertEqual(len(data["publication"]["images"]), 2)
        self.assertEqual(data["archive"]["status"], "dry_run")
        self.assertFalse(archive.exists())
        self.assertFalse(state.exists())
        self.assertTrue(article.exists())


if __name__ == "__main__":
    unittest.main()
