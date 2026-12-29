"""Build and run a separate MoonBit consumer against the local package ZIP."""

import argparse
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
PACKAGE_DOC = "README.mbt.md"


def check_dependency(location, manifest, version):
    imports = re.findall(r'"czm657/moonpcd@([^"]+)"', manifest)
    if imports != [version]:
        raise ValueError(f"{location}: expected czm657/moonpcd@{version}, found {imports}")


def check_versions(source):
    manifest = (source / "moon.mod").read_text(encoding="utf-8")
    version = re.search(r'^version\s*=\s*"([^"]+)"', manifest, re.MULTILINE)[1]
    # Local moon.work resolution can hide a stale dependency declaration.
    consumers = [source / "examples" / name / "moon.mod" for name in ("neighbors", "record_audit")]
    if (source / "integrations").is_dir():
        consumers.extend(source / "integrations" / name / "moon.mod"
                         for name in ("moonlas", "ros2", "viewer"))
    for path in consumers:
        check_dependency(path, path.read_text(encoding="utf-8"), version)
    return version


def extract_candidate(archive, destination, source):
    required = {
        "moon.mod", "moon.pkg", "LICENSE", "README.md", PACKAGE_DOC,
        "pkg.generated.mbti", "docs/quickstart.zh-CN.md", "testdata/mixed_binary.pcd",
        "cmd/moonpcd/moon.pkg", "examples/centroid/moon.pkg",
        "examples/neighbors/main.mbt", "examples/neighbors/moon.pkg", "examples/neighbors/README.md",
        "examples/neighbors/moon.mod", "examples/neighbors/moon.work",
        "tools/check_neighbors.py", "tools/check_neighbors_pcl.py", "tools/pcl_neighbors.cpp",
        "examples/record_audit/main.mbt", "examples/record_audit/moon.mod",
        "examples/record_audit/moon.pkg", "examples/record_audit/moon.work",
        "tools/check_record_audit.py", "tools/check_readwrite.py", "tools/benchmark_readwrite.py",
        "tools/open3d_bridge.cpp", "tools/pcl_bridge.cpp", "docs/readwrite-comparison.zh-CN.md",
        "binary_file.mbt", "spatial.mbt", "edit_points.mbt", "filter.mbt", "lod.mbt",
    }
    allowed_dir = {"cmd", "docs", "examples", "testdata", "tools"}
    with ZipFile(archive) as z:
        bad_entry = z.testzip()
        if bad_entry:
            raise ValueError(f"Archive CRC mismatch: {bad_entry}")
        names = z.namelist()
        if not names:
            raise ValueError("Empty package. Check parent Git ignore rules, or run "
                             "tools/check_package.py --source-zip path/to/source.zip "
                             "from a trusted full source snapshot.")
        if len(set(names)) != len(names) or required - set(names):
            raise ValueError(f"Package entry mismatch. Missing {sorted(required - set(names))}")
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
            if z.read(name) != (source / name).read_bytes():
                raise ValueError(f"Packaged file differs from its source: {name}")
        z.extractall(destination)
        print(f"Audited {len(names)} files in {archive.name}")
        return (destination / PACKAGE_DOC).read_text(encoding="utf-8")


def check_native_consumer(root, core, name):
    # Relocate only the consumer's own sources. The clean workspace supplies
    # its dependency from the ZIP, with no path back to the original checkout.
    example = core / "examples" / name
    app = root / name
    app.mkdir()
    for filename in ("moon.mod", "moon.pkg", "main.mbt"):
        shutil.copyfile(example / filename, app / filename)
    (root / "moon.work").write_text(f'members = ["moonpcd", "{name}"]\n')
    subprocess.run(["moon", "fmt", "--check", "."], cwd=app, check=True)
    subprocess.run(["moon", "build", ".", "--target", "native", "--release"],
                   cwd=app, check=True)
    executable = root / f"_build/native/release/build/example/{name}/{name}.exe"
    subprocess.run([sys.executable, f"tools/check_{name}.py", "--app", executable],
                   cwd=core, check=True)


def write_consumer(root, guide, version):
    # Use the documented files verbatim, so typos in the public quickstart fail CI.
    configs = dict(re.findall(r"^`([^`\n]+)`\n\n```text\n(.*?)^```$", guide, re.M | re.S))
    examples = re.findall(r"^```mbt check\n(.*?)^```$", guide, re.M | re.S)
    code = "\n".join(examples)
    required = ("moon.work", "app/moon.mod", "app/moon.pkg")
    for name in required:
        if name not in configs:
            raise ValueError(f"{PACKAGE_DOC} is missing {name}")
    check_dependency(PACKAGE_DOC, configs["app/moon.mod"], version)
    for api in ("@moonpcd.encode(", ".filter_range(", ".voxel_downsample(",
                ".radius_filter(", ".statistical_filter(", "@moonpcd.lod_builder(", ".view("):
        if api not in code:
            raise ValueError(f"{PACKAGE_DOC} has no checked example for {api}")
    app = root / "app"
    app.mkdir()
    for name in required:
        (root / name).write_text(configs[name], encoding="utf-8")
    (app / "consumer_test.mbt").write_text(code, encoding="utf-8")
    return app


def verify(source):
    version = check_versions(source)
    subprocess.run(["moon", "package", "--list"], cwd=source, check=True)
    archive = source / "_build/publish" / f"czm657-moonpcd-{version}.zip"
    with TemporaryDirectory(prefix="moonpcd-consumer-") as tmp:
        root = Path(tmp)
        core = root / "moonpcd"
        guide = extract_candidate(archive, core, source)
        subprocess.run([sys.executable, "tools/check_readwrite.py"], cwd=core, check=True)
        app = write_consumer(root, guide, version)
        for target in ("native", "js"):
            subprocess.run(["moon", "test", ".", "--target", target], cwd=app, check=True)
        subprocess.run(["moon", "run", "examples/centroid", "--target", "native"], cwd=core, check=True)
        result = subprocess.run([
            "moon", "run", "cmd/moonpcd", "--target", "native", "--", "diff",
            "testdata/mixed_binary.pcd", "testdata/changed.pcd", "--limit", "1",
        ], cwd=core, text=True, stdout=subprocess.PIPE)
        if result.returncode != 4 or "point 2 ring: expected 7, actual 6" not in result.stdout:
            raise ValueError(f"Packaged diff example failed: {result.returncode}\n{result.stdout}")
        for name in ("neighbors", "record_audit"):
            check_native_consumer(root, core, name)
    print(f"Verified {archive.name} with clean Native/JS consumers including filters and LOD, "
          "neighbors, record audit, CLI and centroid examples")
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-zip", type=Path,
                        help="build a trusted full source ZIP from check_source.py outside the checkout")
    parser.add_argument("--save-package", type=Path,
                        help="keep the verified library ZIP from --source-zip at a new path")
    args = parser.parse_args()
    if args.source_zip is None:
        if args.save_package:
            parser.error("--save-package requires --source-zip")
        verify(ROOT)
        return
    # Build the exact snapshot outside the parent's ignored _build/ directory.
    with TemporaryDirectory(prefix="moonpcd-source-") as tmp, ZipFile(args.source_zip) as archive:
        names = archive.namelist()
        if "integrations/viewer/moon.mod" not in names:
            parser.error("Expected a full source ZIP, not a library package")
        if len(names) != len({name.casefold() for name in names}):
            parser.error("Duplicate or case-colliding source paths")
        blocked = {"_build", ".git", "node_modules", ".mooncakes", ".deps", "__pycache__", "target"}
        for entry in archive.infolist():
            path = PurePosixPath(entry.filename)
            if (path.is_absolute() or str(path) != entry.orig_filename or "\\" in entry.filename
                    or ":" in entry.filename or entry.file_size > 4 * 1024**2
                    or any(p.lower() in blocked or p.endswith((" ", ".")) for p in path.parts)):
                parser.error(f"Unexpected source entry: {entry.filename}")
        archive.extractall(tmp)
        package = verify(Path(tmp))
        if args.save_package:
            with args.save_package.open("xb") as output:
                output.write(package.read_bytes())
            print(f"Saved verified library ZIP to {args.save_package}")


if __name__ == "__main__":
    main()
