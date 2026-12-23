"""Compare the native neighbors example with PCL Octree on small F32 clouds."""

import argparse
import json
from pathlib import Path
import struct
import subprocess
import tempfile

from check_interop import bun_reference


def write_binary(path, rows):
    """Preserve bun0's seven fields and use exactly the stored XYZ for both tests."""
    header = ("VERSION 0.7\nFIELDS x y z normal_x normal_y normal_z curvature\n"
              "SIZE 4 4 4 4 4 4 4\nTYPE F F F F F F F\nCOUNT 1 1 1 1 1 1 1\n"
              f"WIDTH {len(rows)}\nHEIGHT 1\nPOINTS {len(rows)}\nDATA binary\n")
    payload = b"".join(struct.pack("<7f", *row) for row in rows)
    path.write_bytes(header.encode("ascii") + payload)
    return [row[:3] for row in struct.iter_unpack("<7f", payload)]


def queries(exe, path, k, points):
    cmd = [exe, path, str(k), *map(str, points)]
    lines = subprocess.check_output(cmd, text=True, timeout=30).splitlines()
    assert len(lines) == len(points), (exe, len(lines), len(points))
    return lines


def check(app, pcl, path, xyz, limits):
    # PCL PointXYZ computes distances in float32. MoonPCD widens coordinates
    # to double. Do not hide near-tie reversals behind a distance tolerance.
    exact = ties = different = 0
    for k in limits:
        for start in range(1, len(xyz) + 1, 64):
            points = range(start, min(start + 64, len(xyz) + 1))
            refs = queries(pcl, path, k, points)
            answers = queries(app, path, k, points)
            for point, ref, answer in zip(points, refs, answers):
                label = path.name, k, point
                anchor, *ids = map(int, ref.split())
                assert anchor == point and len(set(ids)) == len(ids), (label, ref)
                assert all(1 <= i <= len(xyz) for i in ids), (label, ref)
                center = xyz[point - 1]
                x, y, z = center
                d2 = {i: (a-x)**2 + (b-y)**2 + (c-z)**2
                      for i, (a, b, c) in enumerate(xyz, 1)}
                ranked = sorted(d2, key=lambda i: (d2[i], i != point, i))
                # PCL can choose a different subset only at an exact boundary
                # tie. Every distance rank and the number returned must match.
                assert sorted(d2[i] for i in ids) == [d2[i] for i in ranked[:k]], (label, ref)
                expected = sorted(ranked[:k])
                result = json.loads(answer)
                assert result["point"] == point and result["center"] == list(center), (label, result)
                assert result["neighbors"] == expected, (label, result, expected)
                tied = k < len(ranked) and d2[ranked[k - 1]] == d2[ranked[k]]
                ties += int(tied)
                if sorted(ids) == expected:
                    exact += 1
                else:
                    assert tied, (label, ref, result)
                    different += 1
    print(f"{path.stem}: {exact + different} queries, {exact} identical ID sets, "
          f"{ties} cutoff ties including {different} different valid PCL selections")


def main():
    if not __debug__:
        raise SystemExit("Run without Python -O so the checks are active")
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", required=True, type=Path)
    parser.add_argument("--pcl", required=True, type=Path)
    parser.add_argument("--bun", required=True, type=Path, help="PCL 1.14.0 test/bun0.pcd")
    args = parser.parse_args()
    print("PCL Octree", subprocess.check_output([args.pcl, "--version"], text=True, timeout=10).strip())
    rows = bun_reference(args.bun)["rows_flat"]  # checks SHA-256 and shape
    ties = [(0, 0, 0), (1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0),
            (0, 0, 1), (0, 0, -1), (0, 0, 0), (0, 0, 0)]
    with tempfile.TemporaryDirectory() as tmp:
        sample = Path(tmp, "bun0.pcd")
        check(args.app, args.pcl, sample, write_binary(sample, rows), [1, 8, 32, 128])
        sample = Path(tmp, "coincident.pcd")
        rows = [p + (0, 0, 1, 0) for p in ties]
        check(args.app, args.pcl, sample, write_binary(sample, rows), [1, 2, 4, 7, 12])


if __name__ == "__main__":
    main()
