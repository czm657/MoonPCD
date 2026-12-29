"""Independent all-pairs oracle for the Native geometry entry point."""

import argparse
import json
import math
from pathlib import Path
import random
import struct
import subprocess
import tempfile


def pack(path, points, layout):
    if layout == "xyz":
        names, sizes, types, counts = "x y z", "8 8 8", "F F F", "1 1 1"
        def row(i, xyz):
            return struct.pack("<3d", *xyz)
    else:
        width = 4092 if layout == "wide" else 17
        names, sizes, types = "z tag x padding y", "4 4 8 1 4", "F U F U F"
        counts = f"1 1 1 {width} 1"
        padding = bytes(range(251)) * (width // 251 + 1)
        def row(i, xyz):
            x, y, z = xyz
            return struct.pack("<fId", z, i, x) + padding[:width] + struct.pack("<f", y)
    header = (
        f"VERSION .7\nFIELDS {names}\nSIZE {sizes}\nTYPE {types}\nCOUNT {counts}\n"
        f"WIDTH {len(points)}\nHEIGHT 1\nPOINTS {len(points)}\nDATA binary\n"
    ).encode()
    with path.open("wb") as f:
        f.write(header)
        for i, point in enumerate(points):
            f.write(row(i, point))


def valid(point):
    return all(map(math.isfinite, point))


def oracle(a, b, threshold):
    target = [(i, p) for i, p in enumerate(b, 1) if valid(p)]
    for i, p in enumerate(a, 1):
        finite = valid(p)
        if not finite or not target:
            yield i, None, None, finite, False, False
            continue
        distance, neighbor = min((math.dist(p, q), j) for j, q in target)
        yield i, neighbor, distance if math.isfinite(distance) else None, finite, math.isinf(distance), distance > threshold


def run(cli, a, b, threshold, *options, expect_failure=False):
    command = [cli, "geometry", a, b, "--threshold", str(threshold), "--unit", "fixture_units", *options]
    result = subprocess.run(command, capture_output=True, text=True, check=False, timeout=120)
    if expect_failure:
        assert result.returncode and not result.stdout, result
        return result.stderr
    assert result.returncode == 0 and not result.stderr, result
    return [json.loads(line) for line in result.stdout.splitlines()]


def verify(cli, folder, name, a, b, threshold, layout="mixed"):
    x, y = folder / (name + "-a.pcd"), folder / (name + "-b.pcd")
    pack(x, a, "xyz")
    pack(y, b, layout)
    results = run(cli, x, y, threshold, "--all")
    assert results[-1]["mode"] == "exact"
    assert results[-1]["index_read_bytes"] == 0
    for direction, left, right in [("before_to_after", a, b), ("after_to_before", b, a)]:
        expected = list(oracle(left, right, threshold))
        actual = [row for row in results if row.get("direction") == direction and row["type"] == "match"]
        assert len(actual) == len(expected)
        for row, (point, peer, distance, finite, overflow, above) in zip(actual, expected):
            assert row["source_point"] == point and row["neighbor_point"] == peer, (name, row, peer)
            if distance is None:
                assert row["distance"] is None
            else:
                assert math.isclose(row["distance"], distance, rel_tol=4e-15), (name, row, distance)
            assert (row["valid_xyz"], row["distance_overflow"], row["above"]) == (finite, overflow, above), (name, row)
        totals, = [row for row in results if row.get("direction") == direction and row["type"] == "direction"]
        denominator = sum(row[3] for row in expected)
        assert totals["valid_xyz"] == totals["denominator"] == denominator
        assert totals["source_points"] == len(left)
        assert totals["excluded_nan"] == len(left) - denominator
        assert totals["no_neighbor"] == sum(row[3] and row[1] is None for row in expected)
        assert totals["matched"] + totals["no_neighbor"] == denominator
        assert totals["above"] == sum(row[-1] for row in expected)
        assert totals["above_ratio"] == (totals["above"] / denominator if denominator else None)
        assert totals["threshold"] == threshold and totals["unit"] == "fixture_units"
    print(f"{name}: independently checked {len(a)} + {len(b)} directed rows")
    return x, y


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path)
    args = parser.parse_args()
    cli = args.cli.resolve()
    rng = random.Random(8902)
    nan = float("nan")
    with tempfile.TemporaryDirectory(prefix="moonpcd-geometry-") as directory:
        folder = Path(directory)
        original = [(i * 0.5, j * 0.25, 0.0) for i in range(32) for j in range(3)]
        shuffled = original + [(0.0, 0.0, 0.0)] * 27 + [(0.0, 0.0, nan)]
        rng.shuffle(shuffled)
        verify(cli, folder, "self", original, original, 0.0)
        verify(cli, folder, "shuffled", original, shuffled, 0.0)
        x, y = verify(cli, folder, "reversed", original, list(reversed(original)), 0.0, "xyz")
        old = subprocess.run([cli, "diff", x, y, "--limit", "1"], capture_output=True,
                             text=True, check=False, timeout=30)
        assert old.returncode == 4 and old.stdout and not old.stderr, old
        print("same coordinates in reverse order: geometry distances zero, field diff exit 4")
        verify(cli, folder, "boundary", [(0.0, 0.0, 0.0), (20.0, 30.0, 0.0), (nan, 0.0, 0.0)],
               [(0.0, -0.5, 0.0), (0.0, 0.5, 0.0), (20.0, 31.0, 0.0), (100.0, 100.0, 0.0)], 0.5)
        verify(cli, folder, "local_edits",
               original + [(20.0, 0.0, 0.0), (20.0, 0.25, 0.0)],
               [(x, y, 0.75 if 3.0 <= x <= 5.0 else z) for x, y, z in shuffled if 7.0 > x or x > 9.0]
               + [(-2.0, 0.0, 0.0), (-2.0, 0.25, 0.0)], 0.5)
        verify(cli, folder, "no_finite", [(nan, 0.0, 0.0), (0.0, nan, 0.0)],
               [(0.0, 0.0, 0.0), (0.0, 2.0, 0.0)], 0.0)
        verify(cli, folder, "both_empty", [(nan, 0.0, 0.0)], [(0.0, nan, 0.0)], 0.0)
        a = [(float(i), float(i % 17), float(i % 19)) for i in range(100)]
        b = [(float(i - 300), float(i % 7), float(i % 13)) for i in range(1200)]
        b[1050] = b[801]
        rng.shuffle(b)
        x, y = verify(cli, folder, "wide_multiblock", a, b, 3.0, "wide")
        # The second directory block has the smaller box lower bound. Its
        # equal-distance point must lose to the earlier ID in the first block.
        width = 4092 + 4 + 4 + 8 + 4
        verify(cli, folder, "late_block_tie", [(0.0, 0.0, 0.0)],
               [(2.0, 0.0, 0.0)] * (4194304 // width) +
               [(-2.0, 0.0, 0.0), (-3.0, -10.0, 0.0), (3.0, -10.0, 0.0)], 2.0, "wide")
        corrupt = folder / "bad.mpcidx"
        corrupt.write_bytes(bytes(64))
        assert "checksum mismatch" in run(cli, x, y, 3, "--before-index", corrupt, expect_failure=True)
        verify(cli, folder, "extremes", [(-1e308, 0.0, 0.0), (0.0, 0.0, 0.0)],
               [(1e308, 0.0, 0.0), (1e-300, 0.0, 0.0)], 1e-301, "xyz")
        verify(cli, folder, "overflow", [(-1.7e308, 0.0, 0.0)],
               [(1.7e308, 0.0, 0.0), (1.7e308, 0.0, 0.0)], 1e308, "xyz")


if __name__ == "__main__":
    main()
