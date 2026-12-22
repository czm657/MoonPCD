"""Build and run a separate MoonBit consumer against the local package ZIP."""

from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]


def main():
    manifest = (ROOT / "moon.mod").read_text(encoding="utf-8")
    version = re.search(r'^version\s*=\s*"([^"]+)"', manifest, re.MULTILINE)[1]
    subprocess.run(["moon", "package"], cwd=ROOT, check=True)
    archive = ROOT / "_build/publish" / f"czm657-moonpcd-{version}.zip"
    with TemporaryDirectory(prefix="moonpcd-consumer-") as tmp:
        root = Path(tmp)
        with ZipFile(archive) as z:
            if z.read("LICENSE") != (ROOT / "LICENSE").read_bytes():
                raise ValueError("Packaged LICENSE differs from the repository license")
            for name in z.namelist():
                if {"integrations", ".deps", "_build", ".mooncakes"}.intersection(Path(name).parts):
                    raise ValueError(f"Unexpected package entry: {name}")
            z.extractall(root / "core")
        (root / "moon.work").write_text('members = ["core", "app"]\n')
        app = root / "app"
        app.mkdir()
        (app / "moon.mod").write_text(
            'name = "example/consumer"\nversion = "0.1.0"\n'
            f'import {{ "czm657/moonpcd@{version}" }}\n'
        )
        (app / "moon.pkg").write_text('import { "czm657/moonpcd" @pcd } for "test"\n')
        (app / "consumer_test.mbt").write_text("""
///|
test "use only the packaged API" {
  let layout = @pcd.layout([("x", F64, 1), ("ring", U16, 1)])
  let meta = @pcd.metadata(layout, 2, 1)
  let src = @pcd.from_row_fn(meta, i => [Real(i.to_double()), Unsigned(7U)])
  let dst = @pcd.decode(@pcd.encode(src, BinaryCompressed))
  assert_eq(dst.get(1, "ring"), Unsigned(7U))
  assert_eq(dst.records(), src.records())
}
""")
        subprocess.run(["moon", "test", ".", "--target", "native"], cwd=app, check=True)
    print(f"Verified {archive.name} from a clean consumer workspace")


if __name__ == "__main__":
    main()
