"""Black-box checks for the standalone Native neighbors example, with no dependencies."""

import argparse
import json
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter


MIB = 1 << 20
MIXED = struct.Struct("<BhIdff")


def mixed_header(n):
    return (
        "VERSION 0.7\nFIELDS ring z y x echo\nSIZE 1 2 4 8 4\n"
        "TYPE U I U F F\nCOUNT 1 1 1 1 2\n"
        f"WIDTH {n}\nHEIGHT 1\nPOINTS {n}\nDATA binary\n"
    ).encode()


def run(app, path, *args, reject=False, measure=None):
    command = [app, path, *map(str, args)]
    metrics = path.with_suffix(".rss")
    timed = measure is not None and sys.platform == "linux" and Path("/usr/bin/time").exists()
    if timed:
        command = ["/usr/bin/time", "-f", "%M", "-o", metrics, *command]
    start = perf_counter()
    result = subprocess.run(command, capture_output=True,
                            text=True, timeout=180)
    if reject:
        assert result.returncode == 2 and not result.stdout and result.stderr, (args, result)
        return result.stderr
    assert result.returncode == 0, (args, result.stderr)
    if measure is not None:
        measure.append({"seconds": round(perf_counter() - start, 3),
                        "peak_rss_kib": int(metrics.read_text()) if timed else None})
    rows = [json.loads(line) for line in result.stdout.splitlines()]
    assert [r["point"] for r in rows] == list(args[1:]), (args, rows)
    return rows


def check_rows(app, path, k, count, stride, cases, measure=None):
    # Each case gives the requested point, its XYZ, selected source IDs,
    # visited block count and the number of complete records scanned.
    per_block = MIB // stride
    blocks = (count + per_block - 1) // per_block
    prefix = min(path.stat().st_size, 65537)
    rows = run(app, path, k, *(case[0] for case in cases), measure=measure)
    for row, (_, xyz, ids, visited, scanned) in zip(rows, cases):
        assert row["points"] == count and row["blocks"] == blocks, row
        assert row["center"] == list(xyz), row
        assert row["neighbors"] == ids, (row, ids)
        assert row["visited_blocks"] == visited, row
        assert row["read_bytes"] == prefix + stride * (1 + scanned), row
        prefix = 0  # Header is probed once, anchor read separately on every query.
    return rows


def mixed_cases(app, path):
    # Adjacent x values collapse in Float32. The unaligned y exceeds INT_MAX.
    x, y, z = 1700000000.125, 4294967295, -32768
    xyz = [(x + 0.5, y, z), (math.nan, y, z), (x + 2**-18, y, z),
           (x, y, z), (x, y, z), (x, y - 1, z), (x, y, z + 1)]
    n = len(xyz)
    body = b"".join(MIXED.pack(i, c, b, a, 0.25, -1.5) for i, (a, b, c) in enumerate(xyz))
    data = mixed_header(n) + body
    path.write_bytes(data)
    for k in (1, 2, 3, 5, 8192):
        cases = []
        for point in (5, 3, 1, n):
            center = xyz[point - 1]
            ranked = sorted((math.dist(center, p), i != point, i)
                            for i, p in enumerate(xyz, 1) if all(map(math.isfinite, p)))
            cases.append((point, center, sorted(i for _, _, i in ranked[:k]), 1, n))
        check_rows(app, path, k, n, MIXED.size, cases)
    assert path.read_bytes() == data
    # A later NaN anchor keeps previous JSON lines but identifies the failing point.
    partial = subprocess.run([app, path, "1", "1", "2"], text=True, capture_output=True, timeout=10)
    assert partial.returncode == 2 and "point 2:" in partial.stderr, partial
    assert json.loads(partial.stdout)["neighbors"] == [1], partial
    for args in ((0, 1), (8193, 1), (2, 0), (2, n + 1), (2, 2), (2,), (2,) + (1,) * 65):
        run(app, path, *args, reject=True)
    for invalid in (data[:-1], data + b"!", data.replace(b" y x ", b" y t "),
                    data.replace(b"DATA binary", b"DATA ascii")):
        path.write_bytes(invalid)
        run(app, path, 1, 1, reject=True)


def block_cases(app, path):
    # The anchor is in a short last block. The first block is exactly as
    # close, so a strict cutoff at distance zero would lose the tie winner.
    stride = MIXED.size
    block = MIB // stride
    n = 2 * block + 3
    near = MIXED.pack(0, 0, 0, 0, 0, 0)
    far = MIXED.pack(0, 0, 0, 500, 0, 0)
    data = mixed_header(n) + near * block + far * block + near * 3
    path.write_bytes(data)
    check_rows(app, path, 2, n, stride, [
        (n, (0, 0, 0), [1, n], 3, n),
        (n, (0, 0, 0), [1, n], 2, block + 3),
        (block + 1, (500, 0, 0), [block + 1, block + 2], 1, block),
    ])
    # Invalid non-coordinate component in the final record, away from the anchor.
    path.write_bytes(data[:-4] + struct.pack("<f", math.inf))
    assert f"point {n} echo[1]: infinity" in run(app, path, 1, 1, reject=True)


def large_grid(app, path):
    # 1,024 separated scan lines. On either endpoint the nine nearest
    # points are consecutive, with no other line closer than 65,536 units.
    record = struct.Struct("<fIif")
    width, height = MIB // record.size, 1024
    if shutil.disk_usage(path.parent).free < (1 << 30) + MIB:
        raise OSError("need more than 1 GiB free on the temporary filesystem")
    n = width * height
    header = (
        "VERSION 0.7\nFIELDS x y z value\nSIZE 4 4 4 4\n"
        "TYPE F U I F\nCOUNT 1 1 1 1\n"
        f"WIDTH {width}\nHEIGHT {height}\nPOINTS {n}\nDATA binary\n"
    ).encode()
    line = bytearray(MIB)
    for x in range(width):
        record.pack_into(line, x * record.size, x, 0, -1, 0.5)
    with path.open("xb") as f:
        f.write(header)
        for y in range(height):
            for i, b in enumerate(struct.pack("<I", y * width)):
                line[4 + i::record.size] = bytes([b]) * width
            f.write(line)
    assert path.stat().st_size == len(header) + (1 << 30)
    mid = n // 2 + 1
    targets = [(mid, (0, n // 2, -1), list(range(mid, mid + 9))),
               (1, (0, 0, -1), list(range(1, 10))),
               (n, (width - 1, n - width, -1), list(range(n - 8, n + 1)))]
    cases = [(*targets[0], height, n)] + [(*t, 1, width) for t in targets]
    # Baseline: exactly the same requests in four independent processes.
    separate, shared = [], []
    baseline = [check_rows(app, path, 9, n, record.size, [(*target, height, n)],
                           measure=separate)[0] for target in (targets[0], *targets)]
    rows = check_rows(app, path, 9, n, record.size, cases, measure=shared)
    print(json.dumps({"case": "1GiB", "separate": separate, "shared": shared[0],
                      "separate_bytes": sum(r["read_bytes"] for r in baseline),
                      "shared_bytes": sum(r["read_bytes"] for r in rows), "queries": rows}))
    with path.open("r+b") as f:
        f.truncate(len(header) + (1 << 30) - 1)
    run(app, path, 9, 1, reject=True)


def main():
    if not __debug__:
        raise SystemExit("Run without Python -O so the checks are active")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--large", action="store_true", help="Also write a temporary 1 GiB grid")
    args = parser.parse_args()
    app = args.app.resolve(strict=True)
    with TemporaryDirectory(prefix="moonpcd-neighbors-") as tmp:
        root = Path(tmp)
        mixed_cases(app, root / "mixed.pcd")
        block_cases(app, root / "blocks.pcd")
        if args.large:
            large_grid(app, root / "grid.pcd")
    print("Native neighbors: precision, source order, block pruning and invalid inputs passed")


if __name__ == "__main__":
    main()
