"""Run the standalone ID-based PCD acceptance check on synthetic records."""

import argparse
import json
from pathlib import Path
import struct
import subprocess
from tempfile import TemporaryDirectory


ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "examples/record_audit/_build/native/release/build/example/record_audit/record_audit.exe"


def fixture(ids, *, reordered=False, changed=False, width=None, shift=0, drop=False):
    columns = [("id", "I", 1), ("x", "f", 1), ("time", "d", 1), ("feature", "f", 3)]
    if drop:
        columns.pop()
    if reordered:
        columns.reverse()
    width = width or len(ids)
    head = ["VERSION 0.7", "FIELDS " + " ".join(c[0] for c in columns),
            "SIZE " + " ".join(str(struct.calcsize("<" + c[1])) for c in columns),
            "TYPE " + " ".join("U" if c[1] == "I" else "F" for c in columns),
            "COUNT " + " ".join(str(c[2]) for c in columns),
            f"WIDTH {width}", f"HEIGHT {len(ids) // width}", f"VIEWPOINT {shift} 0 0 1 0 0 0",
            f"POINTS {len(ids)}", "DATA binary", ""]
    data = bytearray("\n".join(head).encode())
    for key in ids:
        values = {"id": [key], "x": [-0.0], "time": [1700000000 + (key % 127) / 8],
                  "feature": [key % 101, 5.0 if changed else 4.0, 7.0]}
        for name, fmt, count in columns:
            data.extend(struct.pack("<" + fmt * count, *values[name]))
    return data


def demo():
    ids = [0, 4294967295, 19, 2147483648]
    reordered = fixture(ids[2:] + ids[:2], reordered=True)
    damaged = bytearray(reordered)
    # Input point 2 is now last. Change just feature[1] and one Float64 ULP.
    start = len(damaged) - 28
    struct.pack_into("<f", damaged, start + 4, 9.0)
    damaged[start + 12] ^= 1
    return ids, fixture(ids), reordered, damaged


def main():
    if not __debug__:
        raise SystemExit("run without -O")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, default=EXE)
    parser.add_argument("--demo", type=Path, help="only generate three example files in a new directory")
    args = parser.parse_args()
    ids, original, reordered, damaged = demo()
    if args.demo:
        args.demo.mkdir(parents=True, exist_ok=False)
        for name, data in (("source", original), ("reordered", reordered), ("damaged", damaged)):
            with (args.demo / (name + ".pcd")).open("xb") as out:
                out.write(data)
        return
    with TemporaryDirectory(prefix="moonpcd-audit-") as folder:
        a, b = Path(folder, "a.pcd"), Path(folder, "b.pcd")

        def check(left, right, code, message="", key="id"):
            a.write_bytes(left)
            b.write_bytes(right)
            run = subprocess.run([args.app, key, a, b], text=True, capture_output=True, timeout=20)
            assert run.returncode == code and message in run.stderr, (run.stdout, run.stderr)
            assert a.read_bytes() == left and b.read_bytes() == right
            if code in (0, 4):
                return json.loads(run.stdout)
            assert not run.stdout

        exact = check(original, reordered, 0)
        assert exact == dict(key="id", points=4, moved=4, points_compared=True, differences=0, details=[])
        diff = check(original, damaged, 4)
        assert diff["differences"] == 2 and diff["points_compared"]
        assert [(d["field"], d["component"]) for d in diff["details"]] == [("time", 0), ("feature", 1)]
        for d in diff["details"]:
            assert (d["id"], d["source_point"], d["output_point"]) == (ids[1], 2, 4)
            assert d["expected"] != d["actual"]
        shape = check(original, fixture(ids, width=2), 4)["details"][0]
        assert shape == {"kind": "shape", "expected": [4, 1], "actual": [2, 2]}
        pose = check(original, fixture(ids, shift=1), 4)["details"][0]
        assert pose["kind"] == "viewpoint" and (float(pose["expected"]), float(pose["actual"])) == (0, 1)
        dropped = check(original, fixture(ids, drop=True), 4)
        assert not dropped["points_compared"]
        field = dropped["details"][0]
        assert field["kind"] == "field" and field["actual"] is None
        assert field["expected"] == {"name": "feature", "scalar": "F32", "count": 3}
        zero = bytearray(original)
        struct.pack_into("<f", zero, len(zero) - 28 + 4, 0.0)
        sign = check(original, zero, 4)["details"][0]
        assert sign["expected"] == "-0.0" and not sign["actual"].startswith("-")
        many = check(fixture(range(32)), fixture(range(32), changed=True), 4)
        assert many["differences"] == 32 and len(many["details"]) == 20
        duplicate = fixture([0, 0, 19, 2147483648])
        check(duplicate, original, 2, "duplicate source ID")
        check(original, duplicate, 2, "duplicate output ID")
        check(original, fixture([0, 1, 19, 2147483648]), 2, "unknown output ID")
        check(original, fixture(ids[:2]), 2, "point count changed")
        check(original, original, 2, "unsigned integer", key="time")
        check(original, original, 2, "unsigned integer", key="feature")
        check(original, original, 2, "unsigned integer", key="missing")
        check(original, original[:-1], 2)
        # Repeated ring numbers are common. Only the explicitly selected
        # key needs to be unique, and only within each individual file.
        for width in (1, 2, 4):
            meta = (f"VERSION 0.7\nFIELDS tag ring\nSIZE {width} 2\nTYPE U U\nCOUNT 1 1\n"
                    "WIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA ascii\n").encode()
            first = meta + b"0 7\n255 7\n"
            second = meta + b"255 7\n0 7\n"
            assert check(first, second, 0, key="tag")["moved"] == 2
            check(first, second, 2, "duplicate source ID", key="ring")
    print("Record audit: ID and column permutations, full UInt32, exact components, metadata and rejection passed")


if __name__ == "__main__":
    main()
