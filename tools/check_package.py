"""Build and run a separate MoonBit consumer against the local package ZIP."""

from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
PACKAGE_DOC = "README.mbt.md"


def extract_candidate(archive, destination):
    required = {
        "moon.mod", "moon.pkg", "LICENSE", "README.md", PACKAGE_DOC,
        "pkg.generated.mbti", "docs/quickstart.zh-CN.md", "testdata/mixed_binary.pcd",
        "cmd/moonpcd/moon.pkg", "examples/centroid/moon.pkg",
        "examples/neighbors/main.mbt", "examples/neighbors/moon.pkg", "examples/neighbors/README.md",
        "examples/neighbors/moon.mod", "examples/neighbors/moon.work",
        "tools/check_neighbors.py", "tools/check_neighbors_pcl.py", "tools/pcl_neighbors.cpp",
        "binary_file.mbt", "spatial.mbt",
    }
    allowed_dir = {"cmd", "docs", "examples", "testdata", "tools"}
    with ZipFile(archive) as z:
        bad_entry = z.testzip()
        if bad_entry:
            raise ValueError(f"Archive CRC mismatch: {bad_entry}")
        names = z.namelist()
        if len(set(names)) != len(names) or required - set(names):
            raise ValueError(f"Package entry mismatch. Missing {sorted(required - set(names))}")
        if z.read("LICENSE") != (ROOT / "LICENSE").read_bytes():
            raise ValueError("Packaged LICENSE differs from the repository license")
        if z.read("moon.mod") != (ROOT / "moon.mod").read_bytes():
            raise ValueError("Packaged manifest differs from the repository manifest")
        for name in names:
            path = PurePosixPath(name)
            blocked = {".deps", "_build", ".mooncakes", "__pycache__", "node_modules", "target", "integrations"}
            if path.is_absolute() or ".." in path.parts or blocked.intersection(path.parts):
                raise ValueError(f"Unexpected package entry: {name}")
            if path.suffix in {".pyc", ".tmp", ".zip", ".html", ".png", ".exe"}:
                raise ValueError(f"Unexpected build or review file: {name}")
            if len(path.parts) > 1:
                if path.parts[0] not in allowed_dir:
                    raise ValueError(f"Unexpected package directory: {name}")
            elif name not in required and path.suffix not in {".mbt", ".mbti"}:
                raise ValueError(f"Unexpected package root entry: {name}")
        z.extractall(destination)
        print(f"Audited {len(names)} files in {archive.name}")
        return z.read(PACKAGE_DOC).decode("utf-8")


def check_neighbors(root, core):
    # Relocate only the consumer's own sources. The clean workspace supplies
    # its dependency from the ZIP, with no path back to the original checkout.
    example = core / "examples/neighbors"
    app = root / "neighbors"
    app.mkdir()
    for name in ("moon.mod", "moon.pkg", "main.mbt"):
        shutil.copyfile(example / name, app / name)
    (root / "moon.work").write_text('members = ["core", "neighbors"]\n')
    subprocess.run(["moon", "fmt", "--check", "."], cwd=app, check=True)
    subprocess.run(["moon", "build", ".", "--target", "native", "--release"],
                   cwd=app, check=True)
    executable = root / "_build/native/release/build/example/neighbors/neighbors.exe"
    subprocess.run([sys.executable, "tools/check_neighbors.py", "--app", executable],
                   cwd=core, check=True)


def main():
    manifest = (ROOT / "moon.mod").read_text(encoding="utf-8")
    version = re.search(r'^version\s*=\s*"([^"]+)"', manifest, re.MULTILINE)[1]
    subprocess.run(["moon", "package", "--list"], cwd=ROOT, check=True)
    archive = ROOT / "_build/publish" / f"czm657-moonpcd-{version}.zip"
    with TemporaryDirectory(prefix="moonpcd-consumer-") as tmp:
        root = Path(tmp)
        core = root / "core"
        guide = extract_candidate(archive, core)
        (root / "moon.work").write_text('members = ["core", "app"]\n')
        app = root / "app"
        app.mkdir()
        (app / "moon.mod").write_text(
            'name = "example/consumer"\nversion = "0.1.0"\n'
            f'import {{ "czm657/moonpcd@{version}" }}\n'
        )
        (app / "moon.pkg").write_text('import { "czm657/moonpcd" @moonpcd } for "test"\n')
        examples = re.findall(r"^```mbt check\n(.*?)^```$", guide, re.M | re.S)
        if not examples:
            raise ValueError(f"{PACKAGE_DOC} has no checked API example")
        (app / "consumer_test.mbt").write_text("\n".join(examples), encoding="utf-8")
        for target in ("native", "js"):
            subprocess.run(["moon", "test", ".", "--target", target], cwd=app, check=True)
        subprocess.run(["moon", "run", "examples/centroid", "--target", "native"], cwd=core, check=True)
        result = subprocess.run([
            "moon", "run", "cmd/moonpcd", "--target", "native", "--", "diff",
            "testdata/mixed_binary.pcd", "testdata/changed.pcd", "--limit", "1",
        ], cwd=core, text=True, stdout=subprocess.PIPE)
        if result.returncode != 4 or "point 2 ring: expected 7, actual 6" not in result.stdout:
            raise ValueError(f"Packaged diff example failed: {result.returncode}\n{result.stdout}")
        check_neighbors(root, core)
    print(f"Verified {archive.name} with clean Native/JS consumers, neighbors, CLI and centroid examples")


if __name__ == "__main__":
    main()
