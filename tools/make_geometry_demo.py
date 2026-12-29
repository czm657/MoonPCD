"""Generate a reproducible controlled pair from the authorized Autzen binary PCD."""

import argparse
from hashlib import sha256
import json
from pathlib import Path

import numpy as np


DTYPE = np.dtype([("xyz", "<f4", (3,)), ("rgb", "u1", (3,))])
CROP = (-460, 480, -350, 370)
RAISE = (80, 220, 90, 240)
REMOVE = (-210, -95, -80, 60)
THIN = (230, 370, -270, -115)
UNIT = "US survey foot"
OFFSET = 7.0
SEED = 412


def region(xyz, box):
    x0, x1, y0, y1 = box
    x, y = xyz[:, 0], xyz[:, 1]
    return (x >= x0) & (x < x1) & (y >= y0) & (y < y1)


def digest(path):
    with path.open("rb") as stream:
        return sha256_stream(stream)


def sha256_stream(stream):
    signature = sha256()
    while chunk := stream.read(4 * 1024 ** 2):
        signature.update(chunk)
    return signature.hexdigest()


def write_cloud(path, rows):
    n = len(rows)
    header = (
        "VERSION .7\nFIELDS x y z r g b\nSIZE 4 4 4 1 1 1\nTYPE F F F U U U\n"
        f"COUNT 1 1 1 1 1 1\nWIDTH {n}\nHEIGHT 1\nPOINTS {n}\nDATA binary\n"
    )
    with path.open("xb") as handle:
        handle.write(header.encode("ascii"))
        rows.tofile(handle)
    return {"file": path.name, "points": n, "bytes": path.stat().st_size, "sha256": digest(path)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("autzen", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with args.autzen.open("rb") as stream:
        prefix = stream.read(65536)
    signature = b"DATA binary\n"
    offset = prefix.index(signature) + len(signature)
    assert b"FIELDS x y z r g b\nSIZE 4 4 4 1 1 1\nTYPE F F F U U U\n" in prefix[:offset]
    assert (args.autzen.stat().st_size - offset) % DTYPE.itemsize == 0
    raw = np.memmap(args.autzen, mode="r", offset=offset, dtype=DTYPE)
    before = raw[region(raw["xyz"], CROP)]
    assert np.isfinite(before["xyz"]).all()
    raise_mask = region(before["xyz"], RAISE)
    remove_mask = region(before["xyz"], REMOVE)
    thin_mask = region(before["xyz"], THIN) & (np.arange(len(before)) % 3 != 0)
    assert not np.any(remove_mask & thin_mask) and not np.any(raise_mask & (remove_mask | thin_mask))
    modified = before.copy()
    modified["xyz"][raise_mask, 2] += np.float32(OFFSET)
    after = modified[~(remove_mask | thin_mask)]
    np.random.default_rng(SEED).shuffle(after)
    meta = {
        "description": "One real Autzen survey crop and a controlled edited derivative. No second survey.",
        "source": {"file": args.autzen.name, "points": len(raw), "bytes": args.autzen.stat().st_size,
                   "sha256": digest(args.autzen)},
        "unit": UNIT,
        "roi_xy_min_inclusive_max_exclusive": CROP,
        "raised": {"xy_box": RAISE, "offset_z": OFFSET, "points": int(raise_mask.sum())},
        "removed": {"xy_box": REMOVE, "points": int(remove_mask.sum())},
        "thinned": {"xy_box": THIN, "rule": "Drop crop-row indices not divisible by 3 (zero-based)",
                    "points": int(thin_mask.sum())},
        "after_order": {"algorithm": "numpy PCG64 shuffle", "seed": SEED, "numpy_version": np.__version__},
        "before": write_cloud(args.output / "Autzen-crop.pcd", before),
        "after": write_cloud(args.output / "Autzen-controlled.pcd", after),
    }
    (args.output / "fixture.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
