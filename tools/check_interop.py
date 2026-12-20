"""Exercise two independent writers and readers with a third value oracle."""

import argparse
import hashlib
import json
import math
from pathlib import Path
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "testdata"
FORMATS = {"F4": "f", "F8": "d", "U1": "B", "U2": "H", "U4": "I",
           "I1": "b", "I2": "h", "I4": "i"}
BUN_HASH = "d714de14c068adad5577db8129dbfd9455b0bda78ad4c03d68d988e693a2c04d"


def bun_reference(path):
    """Only for the pinned PCL test/bun0.pcd fixture. Do not ship that data."""
    raw = path.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == BUN_HASH, "unexpected bun0 version"
    body = raw.split(b"DATA ascii\n", 1)[1]
    rows = [list(map(float, row.split())) for row in body.splitlines() if row.strip()]
    names = "x y z normal_x normal_y normal_z curvature".split()
    assert len(rows) == 397 and all(len(row) == 7 for row in rows)
    return dict(width=397, height=1, viewpoint=[0, 0, 0, 1, 0, 0, 0],
                fields=[dict(name=n, type="F", size=4, count=1, offset=4*i)
                        for i, n in enumerate(names)],
                bytes_per_point=28, rows_flat=rows)


def verify_records(path, ref):
    # Both test writers normalize the header. Compare binary output against
    # the original values, independently of either implementation's reader.
    header, payload = path.read_bytes().split(b"DATA binary\n", 1)
    meta = {}
    for line in header.decode("ascii").splitlines():
        if line.strip() and not line.startswith("#"):
            key, *tokens = line.split()
            meta[key] = tokens
    assert meta["VERSION"] in (["0.7"], [".7"])
    for key in ("width", "height"):
        assert int(meta[key.upper()][0]) == ref[key], key
    assert int(meta["POINTS"][0]) == len(ref["rows_flat"])
    assert list(map(float, meta["VIEWPOINT"])) == ref["viewpoint"]
    for key, prop in [("FIELDS", "name"), ("SIZE", "size"), ("TYPE", "type"), ("COUNT", "count")]:
        assert meta[key] == [str(f[prop]) for f in ref["fields"]], key
    stride = ref["bytes_per_point"]
    assert len(payload) == stride * len(ref["rows_flat"])
    for i, row in enumerate(ref["rows_flat"]):
        k = 0
        for f in ref["fields"]:
            fmt = "<" + FORMATS[f["type"] + str(f["size"])]
            for c in range(f["count"]):
                start = i*stride + f["offset"] + c*f["size"]
                actual = payload[start:start+f["size"]]
                expected = row[k]
                if expected == "nan":
                    ok = math.isnan(struct.unpack(fmt, actual)[0])
                else:
                    ok = actual == struct.pack(fmt, expected)
                assert ok, (path.name, i+1, f["name"], c, expected, actual.hex())
                k += 1
        assert k == len(row)


def main():
    if not __debug__:
        raise SystemExit("run without Python -O so the checks are active")
    parser = argparse.ArgumentParser()
    parser.add_argument("--cli", type=Path, default=ROOT / "_build/native/debug/build/cmd/moonpcd/moonpcd.exe")
    parser.add_argument("--pcl", type=Path, default=ROOT / "_build/pcl_bridge")
    parser.add_argument("--bun", type=Path, help="optional PCL 1.14.0 test/bun0.pcd")
    args = parser.parse_args()
    refs = json.loads((DATA / "expected.json").read_text())["valid_pairs"]
    if args.bun:
        refs["bun0"] = bun_reference(args.bun)
    print("PCL", subprocess.check_output([args.pcl, "--version"], text=True).strip())

    def moon(src, mode, dst):
        subprocess.run([args.cli, "convert", src, dst, "--to", mode],
                       stdout=subprocess.DEVNULL, check=True, timeout=30)

    def pcl(src, mode, dst):
        subprocess.run([args.pcl, src, mode, dst], check=True, timeout=30)

    modes = ("ascii", "binary", "binary_compressed")
    count = 0
    with tempfile.TemporaryDirectory() as temp:
        for name, ref in refs.items():
            source = args.bun if name == "bun0" else DATA / ref["binary"]
            for writer, reader in [(moon, pcl), (pcl, moon)]:
                for mode in modes:
                    stem = f"{name}-{writer.__name__}-{reader.__name__}-{mode}"
                    intermediate = Path(temp, stem + ".pcd")
                    result = Path(temp, stem + "-read.pcd")
                    writer(source, mode, intermediate)
                    header, body = intermediate.read_bytes().split(f"DATA {mode}\n".encode(), 1)
                    assert b"\nFIELDS " in header
                    if mode == "binary_compressed":
                        packed_size, raw_size = struct.unpack_from("<II", body)
                        assert packed_size == len(body) - 8
                        assert raw_size == len(ref["rows_flat"]) * ref["bytes_per_point"]
                    reader(intermediate, "binary", result)
                    verify_records(result, ref)
                    count += 1
            print(name, "OK in both directions and all three encodings")
    print(count, "interoperability cases passed")


if __name__ == "__main__":
    main()
