"""Rebuild the offline viewer and a real diff report from a clean source ZIP."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import subprocess
import sys
from zipfile import ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[2]
BLOCKED = {".git", "_build", "target", ".deps", ".mooncakes", "node_modules", "__pycache__"}
SOURCE = {".mbt", ".mbti", ".js", ".cjs", ".mjs", ".py", ".cpp", ".md", ".css", ".html"}
MANIFESTS = {"moon.mod", "moon.pkg", "moon.work"}
REQUIRED = {
    "moon.mod", "LICENSE", "binary_file.mbt", "spatial.mbt", "edit_points.mbt",
    "filter.mbt", "filter_wbtest.mbt", "lod.mbt", "lod_wbtest.mbt",
    "cmd/moonpcd/main.mbt", "examples/neighbors/main.mbt",
    "integrations/viewer/range_preview.mbt", "integrations/viewer/spatial_preview.mbt",
    "integrations/viewer/web/editor.js", "integrations/viewer/web/spatial.js",
    "integrations/viewer/lod_preview.mbt", "integrations/viewer/web/lod.js",
    "integrations/viewer/web/full-edit.js", "integrations/viewer/check_full_edit.cjs",
    "integrations/viewer/check_lod.cjs", "integrations/viewer/check_lod_edges.cjs",
    "integrations/viewer/check_lod_render.cjs", "integrations/viewer/check_lod_disk.cjs",
    "integrations/viewer/web/mesh.js", "integrations/viewer/check_mesh.cjs",
    "integrations/viewer/check_mesh_browser.cjs",
    "integrations/viewer/web/infer.js", "integrations/viewer/check_infer.cjs",
    "integrations/viewer/check_infer_browser.cjs",
    "integrations/viewer/make_report_demo.py", "integrations/viewer/check_spatial.cjs",
    "integrations/viewer/spark/build.cjs", "integrations/viewer/spark/package.json",
    "integrations/viewer/spark/package-lock.json", "integrations/viewer/spark/renderer.js",
    "integrations/viewer/spark/surface-worker.js", "integrations/viewer/spark/surface.js",
    "integrations/viewer/spark/edl.js", "integrations/viewer/spark/check_surface.mjs",
    "integrations/viewer/spark/check_browser.cjs",
}


def inventory(extra_list):
    def files(*args):
        raw = subprocess.check_output(["git", "ls-files", "-z", *args], cwd=ROOT)
        return set(raw.decode("utf-8").split("\0")) - {""}

    tracked = files("--cached")
    new = files("--others", "--exclude-standard")
    reviewed = set()
    if extra_list:
        reviewed = set(extra_list.read_text(encoding="utf-8-sig").splitlines()) - {""}
    if new != reviewed:
        raise ValueError(f"Review new sources before copying. Unreviewed: {sorted(new - reviewed)}. "
                         f"Stale entries: {sorted(reviewed - new)}")
    return tracked, new


def source_file(root, name, new):
    path = PurePosixPath(name)
    if (not path.parts or path.is_absolute() or str(path) != name or "\\" in name or ":" in name
            or any(p.lower() in BLOCKED or p == ".." or p.endswith((" ", ".")) for p in path.parts)):
        raise ValueError(f"Unsafe source name: {name}")
    if new and path.suffix not in SOURCE and path.name not in MANIFESTS:
        raise ValueError(f"Expected source code or documentation: {name}")
    file = root / name
    if (file.resolve(strict=True) != file or not file.is_file()
            or file.stat().st_size > 4 * 1024**2):
        raise ValueError(f"Expected a small regular file without links: {name}")
    data = file.read_bytes()
    if new:
        data.decode("utf-8")
        if b"\0" in data:
            raise ValueError(f"Binary data in new source: {name}")
    return data


def snapshot(root, destination, tracked, new):
    names = tracked | new
    if REQUIRED - names:
        raise ValueError(f"Missing project sources: {sorted(REQUIRED - names)}")
    if len({name.casefold() for name in names}) != len(names):
        raise ValueError("Source paths collide on case-insensitive filesystems")
    # Fixed timestamps, ordering and uncompressed bytes make reruns comparable.
    buffer = BytesIO()
    with ZipFile(buffer, "w") as archive:
        for name in sorted(names):
            data = source_file(root, name, name in new)
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    destination.mkdir(parents=True, exist_ok=False)
    payload = buffer.getvalue()
    with (destination / "source.zip").open("xb") as output:
        output.write(payload)
    clean = destination / "src"
    clean.mkdir()
    with ZipFile(buffer) as archive:
        archive.extractall(clean)
    print(f"{len(names)} files, source.zip SHA-256 {sha256(payload).hexdigest()}", flush=True)
    return clean


def check_report(text, mib):
    row, summary = map(json.loads, text.splitlines())
    points = mib * 65536
    expected = [(i, "intensity", 0, f"{v}.25", f"{v + 1}.5")
                for i, v in zip((1, points // 2 + 1, points), (10, 20, 30))]
    actual = [(d["point"], d["field"], d["component"], d["expected"], d["actual"])
              for d in row["details"] if d["kind"] == "component"]
    if (row["type"] != "file" or row["path"] != "terrain.pcd" or row["status"] != "different"
            or row["points_compared"] is not True or row["difference_count"] != 3
            or len(row["details"]) != 3 or actual != expected
            or summary["type"] != "summary" or summary["status"] != "different"
            or summary["exit_code"] != 4 or summary["files"] != 1 or summary["different"] != 1
            or any(summary[k] != 0 for k in ("error", "unverified", "input_errors", "scan_errors"))):
        raise ValueError(f"Unexpected strict diff report for {points} points: {text}")


def build(clean, mib):
    def run(*command):
        subprocess.run(command, cwd=clean, check=True)

    viewer = "integrations/viewer"
    run("moon", "-C", viewer, "fmt", "--check", ".")
    run("moon", "-C", viewer, "test", ".", "--target", "js")
    run(sys.executable, f"{viewer}/build.py", "--pages")
    run("moon", "build", "cmd/moonpcd", "--target", "native", "--release")
    cli = "_build/native/release/build/cmd/moonpcd/moonpcd.exe"
    run(cli, "convert", "testdata/mixed_binary.pcd", "_build/viewer-check-compressed.pcd",
        "--to", "binary_compressed")
    demo = "_build/report-demo"
    run(sys.executable, f"{viewer}/make_report_demo.py", demo, "--mib", str(mib))
    result = subprocess.run([cli, "diff-dir", f"{demo}/before", f"{demo}/after", "--jsonl"],
                            cwd=clean, stdout=subprocess.PIPE)
    if result.returncode != 4:
        raise ValueError(f"Expected differences (exit 4), got {result.returncode}: {result.stdout[:512]!r}")
    check_report(result.stdout.decode("utf-8"), mib)
    with (clean / demo / "diff.jsonl").open("xb") as report:
        report.write(result.stdout)
    print(f"Verified first, middle and last changes in {mib} MiB per side. Browser checks use {clean}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="new directory, e.g. _build/review")
    parser.add_argument("--extra-list", type=Path, help="reviewed untracked source names, one per line")
    parser.add_argument("--mib", type=int, default=1, help="MiB per synthetic cloud (1-1024)")
    args = parser.parse_args()
    if not 1 <= args.mib <= 1024:
        parser.error("--mib must be between 1 and 1024")
    if not (ROOT / ".git").exists():
        parser.error("run this tool in a MoonPCD Git checkout")
    try:
        build(snapshot(ROOT, args.destination, *inventory(args.extra_list)), args.mib)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
