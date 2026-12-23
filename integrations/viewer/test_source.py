"""Regression tests for the source-only review workflow."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import check_source as review


class SourceTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        for name in review.REQUIRED:
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b"fixture\n")

    def test_requires_exact_review_before_reading(self):
        names = self.root / "files.txt"
        with patch.object(review.subprocess, "check_output",
                          side_effect=[b"moon.mod\0", b"new.mbt\0"] * 3):
            with self.assertRaisesRegex(ValueError, "new.mbt"):
                review.inventory(None)
            names.write_text("new.mbt\nstale.py\n")
            with self.assertRaisesRegex(ValueError, "stale.py"):
                review.inventory(names)
            names.write_text("new.mbt\n")
            self.assertEqual(review.inventory(names), ({"moon.mod"}, {"new.mbt"}))

    def test_omitted_range_plan(self):
        tracked = review.REQUIRED - {"integrations/viewer/range_preview.mbt"}
        with self.assertRaisesRegex(ValueError, "range_preview.mbt"):
            review.snapshot(self.root, self.root / "review", tracked, set())
        self.assertFalse((self.root / "review").exists())

    def test_no_generated_or_external_input(self):
        for name in ["../other.py", ".git/config", "a\\b.mbt", "D:/other.py", "a/../b.js",
                     "spark/node_modules/tool.js", "lib/_build/test.js", "raw.pcd", "cloud.bin"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                review.source_file(self.root, name, True)
        (self.root / "bad.py").write_bytes(b"x\0y")
        with self.assertRaises(ValueError):
            review.source_file(self.root, "bad.py", True)

    def test_symlink(self):
        try:
            (self.root / "link.mbt").symlink_to(self.root / "binary_file.mbt")
        except OSError:
            self.skipTest("symlinks unavailable")
        with self.assertRaises(ValueError):
            review.source_file(self.root, "link.mbt", True)

    def test_stable_archive_uses_working_bytes_and_refuses_overwrite(self):
        (self.root / "new.mbt").write_bytes(b"uncommitted\n")
        (self.root / "_build").mkdir()
        (self.root / "_build/old.js").write_bytes(b"old")
        a, b = self.root / "a", self.root / "b"

        def create(destination):
            with redirect_stdout(StringIO()):
                return review.snapshot(self.root, destination, review.REQUIRED, {"new.mbt"})

        clean = create(a)
        create(b)
        self.assertEqual((a / "source.zip").read_bytes(), (b / "source.zip").read_bytes())
        self.assertEqual((clean / "new.mbt").read_bytes(), b"uncommitted\n")
        with ZipFile(a / "source.zip") as archive:
            self.assertEqual(set(archive.namelist()), review.REQUIRED | {"new.mbt"})
        with self.assertRaises(FileExistsError):
            create(a)

    def test_report_requires_exact_order_values_and_full_comparison(self):
        details = [dict(kind="component", point=i, field="intensity", component=0,
                        expected=f"{v}.25", actual=f"{v + 1}.5")
                   for i, v in [(1, 10), (33554433, 20), (67108864, 30)]]
        row = dict(type="file", path="terrain.pcd", status="different", points_compared=True,
                   difference_count=3, details=details)
        summary = dict(type="summary", status="different", exit_code=4, files=1, different=1,
                       error=0, unverified=0, input_errors=0, scan_errors=0)

        def verify():
            review.check_report(json.dumps(row) + "\n" + json.dumps(summary) + "\n", 1024)

        verify()
        for item, key, value in [(row, "points_compared", False), (row, "details", details[::-1]),
                                 (summary, "unverified", 1), (details[1], "point", 33554432),
                                 (details[2], "actual", "31.50")]:
            with self.subTest(key=key), patch.dict(item, {key: value}), self.assertRaises(ValueError):
                verify()


if __name__ == "__main__":
    unittest.main()
