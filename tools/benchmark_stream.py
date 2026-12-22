"""Measure release check, stats and diff on bounded-memory binary inputs."""

import argparse
import json
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "_build/native/release/build/cmd/moonpcd/moonpcd.exe"
FIELDS = ("ring", "x", "time", "descriptor", "label")
REORDERED = ("label", "descriptor", "x", "time", "ring")
WIDTHS = {"ring": 2, "x": 4, "time": 8, "descriptor": 12, "label": 1}
STRIDE = sum(WIDTHS.values())
PERIOD = 4096


def header_bytes(points, fields):
    sizes = " ".join(str(4 if field == "descriptor" else WIDTHS[field]) for field in fields)
    types = " ".join("U" if field in ("ring", "label") else "F" for field in fields)
    counts = " ".join("3" if field == "descriptor" else "1" for field in fields)
    return (
        "VERSION 0.7\n"
        f"FIELDS {' '.join(fields)}\nSIZE {sizes}\nTYPE {types}\nCOUNT {counts}\n"
        f"WIDTH {points}\nHEIGHT 1\nPOINTS {points}\nDATA binary\n"
    ).encode("ascii")


def write_cloud(path, points, fields):
    header = header_bytes(points, fields)
    period = bytearray()
    for point in range(PERIOD):
        if point % 16 == 0:
            # Change NaN payload and sign when the declarations are reordered.
            last = 0x7FC00001 if fields == FIELDS else 0xFFC04321
        else:
            last = 0x3F800000
        record = {
            "ring": struct.pack("<H", point % 512),
            "x": struct.pack("<f", -0.0 if point % 128 == 64 else point % 128 / 4 - 16),
            "time": struct.pack("<d", 1700000000 + point / 8),
            "descriptor": struct.pack("<ffI", point % 64 / 2, -(point % 32) / 4, last),
            "label": struct.pack("<B", point % 16),
        }
        period.extend(b"".join(record[field] for field in fields))
    with path.open("xb") as stream:
        stream.write(header)
        groups, remaining = divmod(points, PERIOD)
        for _ in range(groups):
            stream.write(period)
        stream.write(period[:remaining * STRIDE])
    return len(header)


def patch_field(path, header_size, point, field, value, *, component=0):
    offset = 0
    for name in REORDERED:
        if name == field:
            break
        offset += WIDTHS[name]
    with path.open("r+b") as stream:
        stream.seek(header_size + point * STRIDE + offset + component * 4)
        stream.write(value)


def measure(cli, metrics, mib, label, *args, code=0):
    result = subprocess.run(
        ["/usr/bin/time", "-f", "%e %M", "-o", metrics, cli, *args],
        capture_output=True, text=True, timeout=300,
    )
    assert result.returncode == code, (label, result.returncode, result.stdout, result.stderr)
    seconds, rss = metrics.read_text().splitlines()[-1].split()
    print(json.dumps({
        "mib": mib, "case": label, "seconds": float(seconds),
        "peak_rss_kib": int(rss), "exit_code": result.returncode,
    }), flush=True)
    return result.stdout if code in (0, 4) else result.stderr


def benchmark(cli, root, mib):
    points = mib * 1024**2 // STRIDE
    if not 4096 <= points <= 2147483647:
        raise ValueError("size is outside supported point counts for this fixture")
    if shutil.disk_usage(root).free < 2 * (points * STRIDE + 65536):
        raise OSError("temporary filesystem lacks space for both synthetic clouds")
    for side in ("expected", "actual"):
        (root / side).mkdir()
    left, right = (root / side / "frame.pcd" for side in ("expected", "actual"))
    write_cloud(left, points, FIELDS)
    right_header = write_cloud(right, points, REORDERED)
    print(json.dumps({
        "mib": mib, "points": points, "stride": STRIDE,
        "expected_bytes": left.stat().st_size, "actual_bytes": right.stat().st_size,
    }), flush=True)
    metrics = root / "time.txt"

    def run(label, *args, code=0):
        return measure(cli, metrics, mib, label, *args, code=code)

    assert run("check", "check", left).endswith(": OK\n")
    directory = run("check_dir", "check-dir", left.parent, "--jsonl").splitlines()
    assert json.loads(directory[-1])["ok"] == 1
    stats = run("stats", "stats", left, "ring", "x", "descriptor").splitlines()
    assert stats[0] == f"ring U16 finite={points} nan=0 min=0 max=511"
    nan = (points + 15) // 16
    assert stats[-1] == f"descriptor[2] F32 finite={points - nan} nan={nan} min=1 max=1"

    assert run("diff_strict", "diff", left, left).strip() == f"equal: {points} points"
    assert run("diff_named", "diff", left, right, "--by-name").strip() == f"equal: {points} points"
    directories = ("diff-dir", left.parent, right.parent, "--jsonl")
    strict = run("diff_dir_strict", *directories, code=4).splitlines()
    file, summary = map(json.loads, strict)
    assert summary["different"] == 1 and not file["points_compared"]
    named = run("diff_dir_named", *directories, "--by-name").splitlines()
    file, summary = map(json.loads, named)
    assert summary["equal"] == 1 and file["difference_count"] == 0
    last_ring = (points - 1) % 512
    patch_field(right, right_header, points - 1, "ring", struct.pack("<H", last_ring + 1))
    changed = run("diff_last_point", "diff", left, right, "--by-name", code=4).splitlines()
    assert changed == [
        f"point {points} ring: expected {last_ring}, actual {last_ring + 1}",
        "differences: 1 (shown 1)",
    ]
    batch_changed = run("diff_dir_last_point", *directories, "--by-name", code=4).splitlines()
    file, summary = map(json.loads, batch_changed)
    assert summary["different"] == 1 and file["path"] == "frame.pcd"
    assert file["difference_count"] == 1 and file["details"][0]["point"] == points
    detail = file["details"][0]
    assert detail["field"] == "ring" and detail["component"] == 0
    assert (detail["expected"], detail["actual"]) == (str(last_ring), str(last_ring + 1))
    patch_field(right, right_header, points - 1, "descriptor", struct.pack("<f", float("inf")), component=2)
    invalid = run("check_last_point", "check", right, code=2)
    assert invalid.endswith(f"point {points} descriptor[2]: infinity\n")
    print(json.dumps({
        "mib": mib, "last_difference": changed[0],
        "last_error": invalid.strip().rsplit(": ", 2)[-2] + ": infinity",
    }), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, default=CLI)
    parser.add_argument("--mib", type=int, nargs="+", default=[100, 1024])
    args = parser.parse_args()
    for mib in args.mib:
        with tempfile.TemporaryDirectory(prefix="moonpcd-stream-") as tmp:
            benchmark(args.cli.resolve(), Path(tmp), mib)


if __name__ == "__main__":
    main()
