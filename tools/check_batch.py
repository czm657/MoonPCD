"""Exercise check-dir and diff-dir on two independently encoded synthetic batches."""

import json
from pathlib import Path
import struct
import tempfile
import time

from check_cli import run_batch

FRAMES = 1000
POINTS = 128
ENCODINGS = ("ascii", "binary", "binary_compressed")
FIELDS = ("x", "ring", "time")
REORDERED = ("ring", "x", "time")
FIELD_FORMAT = {"x": "f", "ring": "H", "time": "d"}
CHANGED = 7
TRUNCATED = 991
MISSING = 997
EXTRA = "extra.pcd"


def relative_path(frame):
    return f"route_{frame // 100:02}/segment_{frame // 20:02}/frame_{frame:04}.pcd"


def frame_bytes(frame, encoding, fields, *, changed=False):
    formats = [FIELD_FORMAT[field] for field in fields]
    field_order = [FIELDS.index(field) for field in fields]
    rows = []
    for point in range(POINTS):
        values = (
            (point - 64) / 4,
            (frame + point) % 128 + (changed and point == 64),
            1700000000 + frame + point / 8,
        )
        rows.append(tuple(values[index] for index in field_order))

    header = (
        "VERSION 0.7\n"
        f"FIELDS {' '.join(fields)}\n"
        f"SIZE {' '.join(str(struct.calcsize('<' + kind)) for kind in formats)}\n"
        f"TYPE {' '.join('U' if kind == 'H' else 'F' for kind in formats)}\n"
        f"WIDTH 32\nHEIGHT 4\nPOINTS {POINTS}\nDATA {encoding}\n"
    ).encode("ascii")
    if encoding == "ascii":
        return header + "".join(" ".join(map(str, row)) + "\n" for row in rows).encode("ascii")
    if encoding == "binary":
        record = struct.Struct("<" + "".join(formats))
        return header + b"".join(record.pack(*row) for row in rows)

    # Independently produce PCD field planes and LZF literal-only blocks.
    planes = b"".join(
        struct.pack("<" + kind, row[column])
        for column, kind in enumerate(formats)
        for row in rows
    )
    blocks = (planes[start:start + 32] for start in range(0, len(planes), 32))
    payload = b"".join(bytes([len(block) - 1]) + block for block in blocks)
    return header + struct.pack("<II", len(payload), len(planes)) + payload


def write_batch(root, *, converted):
    for frame in range(FRAMES):
        path = root / relative_path(frame)
        if frame % 20 == 0:
            path.parent.mkdir(parents=True)
        encoding = ENCODINGS[(frame + converted) % len(ENCODINGS)]
        fields = REORDERED if converted and frame < 10 else FIELDS
        path.write_bytes(frame_bytes(frame, encoding, fields))


def report(label, *args, code=0, **expected_totals):
    start = time.perf_counter()
    records, summary = run_batch(*args, code=code, timeout=60)
    elapsed = time.perf_counter() - start
    assert len(records) == summary["files"], summary
    for name, count in expected_totals.items():
        assert summary[name] == count, (label, summary)
    print(json.dumps({"case": label, "seconds": round(elapsed, 3), **summary}), flush=True)
    return records


def main():
    with tempfile.TemporaryDirectory(prefix="moonpcd-batch-") as tmp:
        expected, actual = (Path(tmp) / side for side in ("expected", "actual"))
        write_batch(expected, converted=False)
        write_batch(actual, converted=True)

        report("validate_source", "check-dir", expected, files=1000, ok=1000)
        report("validate_converted", "check-dir", actual, files=1000, ok=1000)
        args = ("diff-dir", expected, actual)
        strict = report("strict_clean", *args, code=4, files=1000, equal=990, different=10)
        assert {
            path for path, row in strict.items() if row["status"] == "different"
        } == {relative_path(frame) for frame in range(10)}
        report("by_name_clean", *args, "--by-name", files=1000, equal=1000)

        (actual / relative_path(MISSING)).rename(actual / EXTRA)
        truncated = actual / relative_path(TRUNCATED)
        truncated.write_bytes(truncated.read_bytes()[:-1])
        changed = actual / relative_path(CHANGED)
        changed.write_bytes(
            frame_bytes(CHANGED, ENCODINGS[(CHANGED + 1) % 3], REORDERED, changed=True)
        )
        checked = report(
            "validate_faults", "check-dir", actual, code=2, files=1000, ok=999, invalid=1,
            read_errors=0, scan_errors=0, unsupported=0,
        )
        assert checked[relative_path(TRUNCATED)]["status"] == "invalid"
        fault_totals = dict(files=1001, missing=1, extra=1, error=1, input_errors=1,
                            scan_errors=0, unverified=0)
        report(
            "strict_faults", *args, "--limit", "1", code=2, equal=988, different=10,
            **fault_totals,
        )
        named = report(
            "by_name_faults", *args, "--by-name", code=2, equal=997, different=1,
            **fault_totals,
        )
        assert {path: row["status"] for path, row in named.items() if row["status"] != "equal"} == {
            EXTRA: "extra",
            relative_path(CHANGED): "different",
            relative_path(TRUNCATED): "error",
            relative_path(MISSING): "missing",
        }
        assert "TruncatedPayload" in named[relative_path(TRUNCATED)]["actual_error"]["message"]
        value = named[relative_path(CHANGED)]
        assert value["difference_count"] == len(value["details"]) == 1
        assert value["details"][0] == {
            "kind": "component", "point": 65, "field": "ring", "component": 0,
            "location": "point 65 ring", "expected": "71", "actual": "72",
        }
        print(json.dumps({"case": "changed_value", **value}))


if __name__ == "__main__":
    main()
