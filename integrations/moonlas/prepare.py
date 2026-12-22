"""Install the pinned MoonLAS source in this optional workspace only."""

import argparse
import hashlib
import io
from pathlib import Path
import tempfile
import time
import urllib.error
import urllib.request
import zipfile


URL = "https://download.mooncakes.io/user/wrMamba/moonlas/0.2.2.zip"
# Published by https://mooncakes.io/api/v0/manifest/wrMamba/moonlas
SHA256 = "b8d030f4966c1a39c990b4f7ce8ae9d4d1ae7786ed0252927d94f9b752cdb160"
DEPS = Path(__file__).resolve().parent / ".deps"


def download():
    for attempt in range(3):
        try:
            with urllib.request.urlopen(URL, timeout=45) as res:
                return res.read(2**20)
        except (urllib.error.URLError, TimeoutError):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="local Mooncakes ZIP for offline use")
    args = parser.parse_args()
    dest = DEPS / "moonlas"
    cache = DEPS / "moonlas-0.2.2.zip"
    archive_path = args.archive or (cache if cache.is_file() else None)
    raw = archive_path.read_bytes() if archive_path else download()
    if hashlib.sha256(raw).hexdigest() != SHA256:
        raise SystemExit("MoonLAS archive checksum mismatch")
    DEPS.mkdir(exist_ok=True)
    if not cache.exists():
        with cache.open("xb") as f:
            f.write(raw)
    with tempfile.TemporaryDirectory(dir=DEPS) as tmp:
        root = Path(tmp) / "moonlas"
        root.mkdir()
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            for name in archive.namelist():
                # Only the library itself. No other modules, examples or scripts.
                if Path(name).name != name or name.endswith(("_test.mbt", "_wbtest.mbt")):
                    continue
                if name.endswith(".mbt") or name in ("moon.mod", "moon.pkg", "LICENSE", "README.md"):
                    (root / name).write_bytes(archive.read(name))
        if dest.exists():
            expected = {p.name for p in root.iterdir()}
            installed = {p.name for p in dest.iterdir() if p.suffix == ".mbt" or p.name in expected}
            if installed != expected or any((dest / n).read_bytes() != (root / n).read_bytes()
                                             for n in expected):
                raise SystemExit("Refusing to replace a different .deps/moonlas")
        else:
            root.rename(dest)
    print("Verified MoonLAS 0.2.2 (MIT)")


if __name__ == "__main__":
    main()
