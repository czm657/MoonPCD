"""Black-box CLI contract. Run after moon build --target native."""

from pathlib import Path
import json
import os
import struct
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CLI = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else (
    ROOT / "_build/native/debug/build/cmd/moonpcd/moonpcd.exe"
)
DATA = ROOT / "testdata"


def run(*args, code=0):
    result = subprocess.run(
        [CLI, *args], capture_output=True, text=True, timeout=10
    )
    assert result.returncode == code, (args, result.returncode, result.stderr)
    if code in (0, 4):
        assert result.stdout and not result.stderr, result
        return result.stdout
    else:
        assert result.stderr and not result.stdout, result
        return result.stderr


def run_batch(*args, code=0, timeout=10):
    result = subprocess.run(
        [CLI, *args, "--jsonl"], capture_output=True, text=True, encoding="utf-8",
        timeout=timeout,
    )
    assert result.returncode == code and not result.stderr, (args, result)
    *records, summary = map(json.loads, result.stdout.split("\n")[:-1])
    keys = [(record["path"].encode("utf-16-be"), record["type"]) for record in records]
    assert keys == sorted(set(keys)), records
    assert summary["type"] == "summary" and summary["exit_code"] == code, summary
    return {record["path"]: record for record in records}, summary


def check_directory_validation():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        records, summary = run_batch("check-dir", root, code=1)
        assert not records and summary["status"] == "no_matches"
        records, summary = run_batch("check-dir", root / "missing", code=1)
        assert records["."]["status"] == "scan_error" and summary["scan_errors"] == 1
        (root / "nested").mkdir()
        text_path = 'nested/.中文"\\\n.PCD'
        (root / text_path).write_bytes((DATA / "mixed_ascii.pcd").read_bytes())
        binary = (DATA / "mixed_binary.pcd").read_bytes()
        (root / "z.pcd").write_bytes(binary)
        run("convert", DATA / "mixed_binary.pcd", root / "compressed.pcd", "--to", "binary_compressed")
        (root / "ignore.txt").write_bytes(b"invalid")
        (root / "loop").symlink_to(root, target_is_directory=True)
        records, summary = run_batch("check-dir", root)
        assert set(records) == {text_path, "z.pcd", "compressed.pcd"}
        assert summary["files"] == summary["ok"] == 3
        assert "files=3 ok=3" in run("check-dir", root)
        run("check-dir", root, "--jsonl", "--jsonl", code=1)

        (root / "a-truncated.pcd").write_bytes(binary[:-1])
        records, summary = run_batch("check-dir", root, code=2)
        assert summary["invalid"] == 1 and summary["ok"] == 3
        assert "TruncatedPayload" in records["a-truncated.pcd"]["message"]
        (root / "large.pcd").write_bytes((DATA / "mixed_ascii.pcd").read_bytes())
        with (root / "large.pcd").open("r+b") as stream:
            stream.truncate(128 * 1024 * 1024 + 1)
        records, summary = run_batch("check-dir", root, code=3)
        assert summary["unsupported"] == 1 and records["large.pcd"]["status"] == "unsupported"
        (root / "alias.pcd").symlink_to(root / "missing-target")
        os.mkfifo(root / "pipe.pcd")
        blocked = root / "blocked"
        blocked.mkdir()
        (blocked / "hidden.pcd").write_bytes(binary)
        denied = root / "denied.pcd"
        denied.write_bytes(binary)
        blocked.chmod(0)
        denied.chmod(0)
        can_enter = os.access(blocked, os.X_OK)
        can_read = os.access(denied, os.R_OK)
        try:
            records, summary = run_batch("check-dir", root, code=1)
            assert summary["read_errors"] == 2 + (not can_read)
            assert summary["scan_errors"] == (not can_enter)
            assert summary["ok"] == 3 + can_read + can_enter
            assert records["alias.pcd"]["status"] == records["pipe.pcd"]["status"] == "read_error"
            if not can_read:
                assert records["denied.pcd"]["status"] == "read_error"
            if not can_enter:
                assert records["blocked"]["status"] == "scan_error"
        finally:
            blocked.chmod(0o700)
            denied.chmod(0o600)

        encoding_root = root / "encoding"
        encoding_root.mkdir()
        with open(os.fsencode(encoding_root) + b"/bad\xff.pcd", "wb") as stream:
            stream.write(binary)
        (encoding_root / "bad\ufffd.pcd").write_bytes(binary)
        records, summary = run_batch("check-dir", encoding_root, code=1)
        assert "invalid UTF-8" in records["."]["message"] and summary["ok"] == 0


def check_directory_comparison():
    with tempfile.TemporaryDirectory() as tmp:
        expected, actual = (Path(tmp) / side for side in ("expected", "actual"))
        for root in (expected, actual):
            (root / "nested").mkdir(parents=True)
        args = ("diff-dir", expected, actual)
        records, summary = run_batch(*args, code=1)
        assert not records and summary["status"] == "no_matches"

        binary = (DATA / "mixed_binary.pcd").read_bytes()
        ascii_file = (DATA / "mixed_ascii.pcd").read_bytes()
        (expected / "same.pcd").write_bytes(binary)
        (actual / "same.pcd").write_bytes(ascii_file)
        reorder = "nested/重排.PCD"
        (expected / reorder).write_bytes(ascii_file)
        order = ("ring", "x", "y", "z", "intensity", "time", "descriptor")
        selected = Path(tmp) / "selected.pcd"
        run("select", DATA / "mixed_binary.pcd", selected, *order)
        run("convert", selected, actual / reorder, "--to", "binary_compressed")
        records, summary = run_batch(*args, "--limit", "1", code=4)
        assert records[reorder]["details"][0]["kind"] == "field"
        assert records[reorder]["points_compared"] is False and summary["different"] == 1
        records, summary = run_batch(*args, "--by-name")
        assert summary["equal"] == 2 and records[reorder]["points_compared"] is True
        assert "files=2" in run(*args, "--by-name")
        run(*args, "--jsonl", "--jsonl", code=1)
        run("diff", expected / reorder, actual / reorder, "--jsonl", code=1)

        (actual / reorder).unlink()
        run("select", DATA / "changed.pcd", selected.with_suffix(".changed"), *order)
        run("convert", selected.with_suffix(".changed"), actual / reorder, "--to", "binary_compressed")
        records, summary = run_batch(*args, "--by-name", code=4)
        assert records[reorder]["details"] == [{
            "kind": "component", "point": 2, "field": "ring", "component": 0,
            "location": "point 2 ring", "expected": "7", "actual": "6",
        }]
        records, summary = run_batch(*args, "--limit", "0", "--by-name", code=4)
        assert records[reorder]["difference_count"] == 1 and not records[reorder]["details"]
        plain = run(*args, "--by-name", code=4)
        assert reorder in plain and "point 2 ring: expected 7, actual 6" in plain

        (expected / "lost.pcd").write_bytes(binary)
        (actual / "extra.pcd").write_bytes(binary)
        records, summary = run_batch(*args, "--by-name", code=4)
        assert summary["missing"] == summary["extra"] == summary["different"] == 1
        assert records["lost.pcd"]["status"] == "missing"
        assert records["extra.pcd"]["status"] == "extra"
        (actual / "extra.pcd").write_bytes(binary[:-1])
        (expected / "bad.pcd").write_bytes(binary[:-1])
        (actual / "bad.pcd").write_bytes(b"")
        records, summary = run_batch(*args, "--by-name", code=2)
        assert summary["input_errors"] == 3 and summary["error"] == 1
        assert records["extra.pcd"]["status"] == "extra"
        assert records["extra.pcd"]["actual_error"]["status"] == "invalid"
        assert records["bad.pcd"]["expected_error"]["status"] == "invalid"
        assert records["bad.pcd"]["actual_error"]["status"] == "invalid"
        assert records["same.pcd"]["status"] == "equal"

        records, summary = run_batch("diff-dir", expected, actual / "missing", code=1)
        assert records["."]["actual_error"]["status"] == "scan_error"
        assert records["lost.pcd"]["status"] == "unverified" and summary["missing"] == 0
        blocked = actual / "nested"
        blocked.chmod(0)
        try:
            if not os.access(blocked, os.X_OK):
                records, summary = run_batch(*args, "--by-name", code=1)
                assert records["nested"]["actual_error"]["status"] == "scan_error"
                assert records[reorder]["status"] == "unverified"
                assert records["lost.pcd"]["status"] == "missing"
        finally:
            blocked.chmod(0o700)


def check_inspection():
    info = run("info", DATA / "mixed_binary.pcd")
    assert "2x2" in info and "stride=38" in info and "header_bytes=207" in info
    assert "time F64 count=1 offset=18" in info
    assert "OK" not in run("info", DATA / "bad_short.pcd")
    assert "expected 152 bytes, got 151" in run("check", DATA / "bad_short.pcd", code=2)
    for path in sorted(DATA.glob("*.pcd")):
        if path.name == "compressed_header.pcd":
            assert "binary_compressed" in run("info", path)
            assert "expected 8 compressed size bytes" in run("check", path, code=2)
        elif path.name.startswith("bad_") or path.name == "padding.pcd":
            run("check", path, code=2)
        else:
            assert "OK" in run("check", path)
    run("check", DATA / "missing.pcd", code=1)
    run("check", code=1)
    assert "usage" in run("--help")


def check_stream_validation():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        path = root / "blocks.pcd"
        # One more record than a 1 MiB block. The float starts at offset one.
        points = 1024 * 1024 // 5 + 1
        header = (
            f"VERSION .7\r\nFIELDS ring x\r\nSIZE 1 4\r\nTYPE U F\r\n"
            f"WIDTH {points}\r\nHEIGHT 1\r\nPOINTS {points}\r\nDATA binary\r\n"
        ).encode("ascii")
        body = struct.pack("<Bf", 32, -0.0) * (points - 1)
        path.write_bytes(header + body + struct.pack("<BI", 3, 0x7fc01234))
        assert "OK" in run("check", path)
        assert run("stats", path, "x", "ring").splitlines() == [
            f"x F32 finite={points - 1} nan=1 min=-0.0 max=-0.0",
            f"ring U8 finite={points} nan=0 min=3 max=32",
        ]
        records, summary = run_batch("check-dir", root)
        assert records["blocks.pcd"]["status"] == "ok" and summary["ok"] == 1
        path.write_bytes(header + body + struct.pack("<Bf", 3, float("inf")))
        assert f"point {points} x[0]: infinity" in run("check", path, code=2)
        assert f"point {points} x[0]: infinity" in run("stats", path, "ring", code=2)
        path.write_bytes(header + body)
        assert "TruncatedPayload" in run("check", path, code=2)
        path.write_bytes(header + body + b"\0" * 6)
        assert "TrailingData" in run("check", path, code=2)


def check_stream_comparison():
    with tempfile.TemporaryDirectory() as tmp:
        expected, actual = (Path(tmp) / side for side in ("expected", "actual"))
        left, right = (root / "nested" / "frame.pcd" for root in (expected, actual))
        for path in (left, right):
            path.parent.mkdir(parents=True)
        relpath = "nested/frame.pcd"
        points = 1024 * 1024 // 13 + 2
        tail = f"WIDTH {points}\nHEIGHT 1\nPOINTS {points}\nDATA binary\n".encode("ascii")
        prefix = b"VERSION .7\n"
        left_header = prefix + b"FIELDS ring descriptor\nSIZE 1 4\nTYPE U F\nCOUNT 1 3\n" + tail
        right_header = prefix + b"FIELDS descriptor ring\nSIZE 4 1\nTYPE F U\nCOUNT 3 1\n" + tail
        left.write_bytes(left_header + struct.pack("<BIII", 7, 0x80000000, 0, 0x7fc00001) * points)
        body = bytearray(struct.pack("<IIIB", 0x80000000, 0, 0x7fc01234, 7) * points)
        right.write_bytes(right_header + body)
        args = ("diff", left, right)
        batch_args = ("diff-dir", expected, actual)
        assert run(*args, "--by-name").strip() == f"equal: {points} points"
        strict = run(*args, code=4)
        assert "point values skipped" in strict and "differences: 2" in strict
        records, summary = run_batch(*batch_args, code=4)
        assert not records[relpath]["points_compared"] and summary["different"] == 1
        records, summary = run_batch(*batch_args, "--by-name")
        assert records[relpath]["points_compared"] and summary["equal"] == 1
        body[12] = 8
        struct.pack_into("<I", body, (points - 1) * 13 + 4, 0x80000000)
        right.write_bytes(right_header + body)
        assert run(*args, "--by-name", code=4).splitlines() == [
            "point 1 ring: expected 7, actual 8",
            f"point {points} descriptor[1]: expected 0, actual -0.0",
            "differences: 2 (shown 2)",
        ]
        assert run(*args, "--by-name", "--limit", "0", code=4).strip() == "differences: 2 (shown 0)"
        records, _ = run_batch(*batch_args, "--by-name", "--limit", "1", code=4)
        assert records[relpath]["difference_count"] == 2
        assert [detail["point"] for detail in records[relpath]["details"]] == [1]
        records, _ = run_batch(*batch_args, "--by-name", code=4)
        assert records[relpath]["details"][-1]["point"] == points
        struct.pack_into("<f", body, (points - 1) * 13 + 8, float("inf"))
        right.write_bytes(right_header + body)
        # A declaration mismatch still validates both payloads through EOF.
        assert f"{right}: point {points} descriptor[2]: infinity" in run(*args, code=2)
        # An early error on the expected side still exposes a later actual error.
        with left.open("r+b") as stream:
            stream.seek(len(left_header) + 1)
            stream.write(struct.pack("<f", float("-inf")))
        (expected / "unpaired.pcd").write_bytes(left_header + b"\0")
        (actual / "extra.pcd").write_bytes((DATA / "mixed_binary.pcd").read_bytes())
        for root in (expected, actual):
            (root / "z.pcd").write_bytes((DATA / "mixed_ascii.pcd").read_bytes())
        records, summary = run_batch(*batch_args, "--by-name", code=2)
        assert (summary["equal"], summary["missing"], summary["extra"], summary["error"]) == (1, 1, 1, 1)
        assert summary["input_errors"] == 3
        assert "point 1 descriptor[0]: infinity" in records[relpath]["expected_error"]["message"]
        assert f"point {points} descriptor[2]: infinity" in records[relpath]["actual_error"]["message"]
        assert "TruncatedPayload" in records["unpaired.pcd"]["expected_error"]["message"]
        assert records["extra.pcd"]["status"] == "extra" and records["z.pcd"]["status"] == "equal"


def check_large_directory_comparison():
    with tempfile.TemporaryDirectory() as tmp:
        expected, actual = (Path(tmp) / side for side in ("expected", "actual"))
        points = 64 * 1024 * 1024 + 1
        header = (
            f"VERSION .7\nFIELDS ring\nSIZE 1\nTYPE U\n"
            f"WIDTH {points}\nHEIGHT 1\nPOINTS {points}\nDATA binary\n"
        ).encode("ascii")
        for root in (expected, actual):
            root.mkdir()
            with (root / "paired.pcd").open("wb") as stream:
                stream.write(header)
                # Sparse zero records keep the CI fixture cheap on disk.
                stream.truncate(len(header) + points)
        args = ("diff-dir", expected, actual, "--by-name")
        records, summary = run_batch(*args)
        assert summary["equal"] == 1 and records["paired.pcd"]["difference_count"] == 0
        (actual / "paired.pcd").rename(actual / "extra.pcd")
        records, summary = run_batch(*args, code=4)
        assert summary["missing"] == summary["extra"] == 1 and summary["input_errors"] == 0
        assert records["paired.pcd"]["status"] == "missing" and records["extra.pcd"]["status"] == "extra"


def check_conversion():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        src = folder / "input.pcd"
        orig = (DATA / "mixed_ascii.pcd").read_bytes()
        src.write_bytes(orig)
        binary = folder / "output.pcd"
        text = folder / "back.pcd"
        run("convert", src, binary, "--to", "binary")
        expected = (DATA / "mixed_binary.pcd").read_bytes().split(b"DATA binary\n", 1)[1]
        assert binary.read_bytes().split(b"DATA binary\n", 1)[1] == expected
        run("convert", binary, text, "--to", "ascii")
        assert "1700000000.125" in text.read_text()
        run("check", text)
        link = folder / "alias.pcd"
        link.symlink_to(src)
        original_output = binary.read_bytes()
        for dest in (src, binary, link):
            run("convert", src, dest, "--to", "binary", code=1)
        assert src.read_bytes() == orig and link.is_symlink()
        assert binary.read_bytes() == original_output
        invalid = folder / "invalid.pcd"
        run("convert", src, invalid, "--to", "compressed", code=1)
        run("convert", DATA / "bad_short.pcd", invalid, "--to", "ascii", code=2)
        assert not invalid.exists()


def check_comparison():
    expected = DATA / "mixed_binary.pcd"
    changed = DATA / "changed.pcd"
    assert "OK" in run("check", changed)
    for name in ("xyz", "mixed", "typed", "reordered"):
        binary = DATA / f"{name}_binary.pcd"
        ascii_file = DATA / f"{name}_ascii.pcd"
        assert run("diff", binary, ascii_file).startswith("equal: ")
        assert run("diff", ascii_file, binary).startswith("equal: ")
    assert run("diff", expected, changed, code=4).splitlines() == [
        "point 2 ring: expected 7, actual 6",
        "differences: 1 (shown 1)",
    ]
    assert run("diff", changed, expected, "--limit", "0", code=4).strip() == (
        "differences: 1 (shown 0)"
    )
    assert "point 2 ring: expected 6, actual 7" in run("diff", changed, expected, code=4)

    mismatch = run("diff", DATA / "reordered_ascii.pcd", DATA / "xyz_binary.pcd", code=4)
    assert "field 1: expected z F32 count=1, actual x F32 count=1" in mismatch
    assert "point values skipped" in mismatch and "point 1 " not in mismatch
    for name, code, message in (
        ("bad_short.pcd", 2, "TruncatedPayload"),
        ("bad_ascii_row.pcd", 2, "RowArity"),
        ("compressed_header.pcd", 2, "TruncatedPayload"),
        ("missing.pcd", 1, ""),
    ):
        bad_input = DATA / name
        for first, second in ((bad_input, expected), (expected, bad_input)):
            error = run("diff", first, second, code=code)
            assert error.startswith(f"{bad_input}: ") and message in error
    run("diff", expected, code=1)
    for limit in ("-1", "many", "2147483648"):
        assert "nonnegative integer" in run("diff", expected, changed, "--limit", limit, code=1)

    with tempfile.TemporaryDirectory() as tmp:
        candidate = Path(tmp) / "candidate.pcd"
        original = (DATA / "mixed_ascii.pcd").read_text()
        candidate.write_text(original.replace("4 5 6\n", "4 5 60\n"))
        assert "point 2 descriptor[2]: expected 6" in run("diff", expected, candidate, code=4)
        candidate.write_text(original.replace("VIEWPOINT 1 -2", "VIEWPOINT 3 -2"))
        assert "VIEWPOINT[0]: expected 1" in run("diff", expected, candidate, code=4)
        nan_source = DATA / "reordered_binary.pcd"
        reordered = (DATA / "reordered_ascii.pcd").read_text()
        candidate.write_text(reordered.replace("nan 255", "2 255"))
        assert "point 2 z: expected nan" in run("diff", nan_source, candidate, code=4)

        header = "VERSION 0.7\nFIELDS ring\nSIZE 1\nTYPE U\nWIDTH 24\nHEIGHT 1\nPOINTS 24\nDATA ascii\n"
        reference = Path(tmp) / "reference.pcd"
        reference.write_text(header + "7\n" * 24)
        candidate.write_text(header + "6\n" * 24)
        detail = run("diff", reference, candidate, code=4).splitlines()
        assert len(detail) == 21 and detail[-2].startswith("point 20 ring: ")
        assert detail[-1] == "differences: 24 (shown 20)"


def check_selection():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        binary_source = DATA / "mixed_binary.pcd"
        outputs = []
        for mode in ("ascii", "binary"):
            source = DATA / f"mixed_{mode}.pcd"
            dest = folder / f"selected_{mode}.pcd"
            assert "4 points, 3 fields" in run("select", source, dest, "ring", "descriptor", "time")
            info = run("info", dest)
            assert f"PCD 0.7 {mode}  2x2  points=4" in info
            assert "stride=22 components=5" in info and "viewpoint=1 -2 0.5 1 0 0 0" in info
            assert info.splitlines()[-3:] == [
                "ring U16 count=1 offset=0",
                "descriptor F32 count=3 offset=2",
                "time F64 count=1 offset=14",
            ]
            outputs.append(dest)
        assert run("diff", *outputs).strip() == "equal: 4 points"
        binary_dest = outputs[1]
        packed = binary_dest.read_bytes().split(b"DATA binary\n", 1)[1]
        assert list(struct.iter_unpack("<H3fd", packed)) == [
            (3, 1, 2, 3, 1700000000.125),
            (7, 4, 5, 6, 1700000000.25),
            (256, 7, 8, 9, 1700000000.375),
            (65535, 10, 11, 12, 1700000000.5),
        ]
        failed = folder / "failed.pcd"
        assert "unknown field: Ring" in run("select", binary_source, failed, "Ring", code=2)
        assert "duplicate field ring" in run("select", binary_source, failed, "ring", "ring", code=2)
        run("select", DATA / "bad_short.pcd", failed, "ring", code=2)
        run("select", binary_source, failed, code=1)
        assert not failed.exists()
        link = folder / "link.pcd"
        link.symlink_to(binary_dest)
        for dest in (binary_source, binary_dest, link):
            assert run("select", binary_source, dest, "ring", code=1).startswith(f"{dest}: ")
        assert link.is_symlink() and binary_dest.read_bytes().endswith(packed)


def check_stats():
    mixed = DATA / "mixed_binary.pcd"
    assert run("stats", mixed, "ring", "descriptor", "time").splitlines() == [
        "ring U16 finite=4 nan=0 min=3 max=65535",
        "descriptor[0] F32 finite=4 nan=0 min=1 max=10",
        "descriptor[1] F32 finite=4 nan=0 min=2 max=11",
        "descriptor[2] F32 finite=4 nan=0 min=3 max=12",
        "time F64 finite=4 nan=0 min=1700000000.125 max=1700000000.5",
    ]
    assert run("stats", mixed) == run("stats", DATA / "mixed_ascii.pcd")
    assert len(run("stats", mixed).splitlines()) == 9
    assert run("stats", DATA / "reordered_binary.pcd", "z").strip() == (
        "z F32 finite=1 nan=1 min=2 max=2"
    )
    assert run("stats", DATA / "typed_binary.pcd", "label").strip() == (
        "label U32 finite=2 nan=0 min=0 max=4294967295"
    )
    assert "unknown field: Ring" in run("stats", mixed, "ring", "Ring", code=2)
    run("stats", DATA / "bad_short.pcd", code=2)
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "all_nan.pcd"
        path.write_text(
            "VERSION 0.7\nFIELDS v\nSIZE 4\nTYPE F\nWIDTH 2\nHEIGHT 1\n"
            "POINTS 2\nDATA ascii\nnan\nnan\n"
        )
        assert run("stats", path).strip() == "v F32 finite=0 nan=2 min=n/a max=n/a"


def check_crop():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        box = ("--box", "-1", "1", "2", "0.125", "2", "3")
        binary_source = DATA / "mixed_binary.pcd"
        outputs = []
        for mode in ("ascii", "binary"):
            source = DATA / f"mixed_{mode}.pcd"
            dest = folder / f"cropped_{mode}.pcd"
            assert "kept 2 of 4 points" in run("crop", source, dest, *box)
            info = run("info", dest)
            assert f"PCD 0.7 {mode}  2x1  points=2" in info
            assert "stride=38 components=9" in info and "viewpoint=1 -2 0.5 1 0 0 0" in info
            outputs.append(dest)
        assert run("diff", *outputs).strip() == "equal: 2 points"
        payload_delimiter = b"DATA binary\n"
        source_records = binary_source.read_bytes().split(payload_delimiter, 1)[1]
        original_output = outputs[1].read_bytes()
        output_records = original_output.split(payload_delimiter, 1)[1]
        assert output_records == source_records[38:76] + source_records[114:152]

        nan_dest = folder / "one_point.pcd"
        assert "kept 1 of 2 points" in run(
            "crop", DATA / "reordered_binary.pcd", nan_dest, "--box",
            "-10", "-10", "-10", "10", "10", "10",
        )
        failed = folder / "failed.pcd"
        assert "no points inside the box" in run(
            "crop", binary_source, failed, "--box", "99", "99", "99", "100", "100", "100", code=3
        )
        assert "minimum" in run(
            "crop", binary_source, failed, "--box", "1", "1", "2", "0.125", "2", "3", code=2
        )
        assert "invalid box coordinate" in run(
            "crop", binary_source, failed, "--box", "bad", *box[2:], code=2
        )
        assert "missing coordinate field x" in run("crop", DATA / "typed_binary.pcd", failed, *box, code=2)
        run("crop", DATA / "bad_short.pcd", failed, *box, code=2)
        run("crop", binary_source, failed, *box[:-1], code=1)
        assert not failed.exists()
        link = folder / "link.pcd"
        link.symlink_to(outputs[1])
        for dest in (binary_source, outputs[1], link):
            assert run("crop", binary_source, dest, *box, code=1).startswith(f"{dest}: ")
        assert link.is_symlink() and outputs[1].read_bytes() == original_output


def check_compressed_input():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        packed = (DATA / "mixed_binary.pcd").read_bytes().split(b"DATA binary\n", 1)[1]
        # Independent field-major layout for the documented mixed fixture.
        planes = b"".join(
            packed[point * 38 + offset:point * 38 + offset + width]
            for offset, width in ((0, 4), (4, 4), (8, 4), (12, 4), (16, 2), (18, 8), (26, 12))
            for point in range(4)
        )
        blocks = [planes[start:start + 32] for start in range(0, len(planes), 32)]
        stream = b"".join(bytes([len(block) - 1]) + block for block in blocks)
        source = folder / "literal_blocks.pcd"
        header = (DATA / "compressed_header.pcd").read_bytes()
        source.write_bytes(header + struct.pack("<II", len(stream), len(planes)) + stream)
        assert "OK" in run("check", source)
        assert run("diff", DATA / "mixed_binary.pcd", source).strip() == "equal: 4 points"
        dest = folder / "decoded.pcd"
        run("convert", source, dest, "--to", "binary")
        assert dest.read_bytes().split(b"DATA binary\n", 1)[1] == packed
        duplicate = folder / "second.pcd"
        run("convert", dest, duplicate, "--to", "binary")
        assert duplicate.read_bytes() == dest.read_bytes()
        bad = folder / "corrupt.pcd"
        skipped = folder / "must-not-exist.pcd"
        for body, message in (
            (struct.pack("<II", 2, len(planes)) + b"\x20\x00", "LZF byte 0"),
            (struct.pack("<II", len(stream), len(planes) - 1) + stream, "uncompressed size"),
            (struct.pack("<II", 0xffffffff, len(planes)) + stream, "TruncatedPayload"),
            (struct.pack("<II", len(stream), len(planes)) + stream + b"\0", "TrailingData"),
        ):
            bad.write_bytes(header + body)
            assert "binary_compressed" in run("info", bad)
            assert message in run("check", bad, code=2)
            run("convert", bad, skipped, "--to", "binary", code=2)
            assert not skipped.exists()


def check_compressed_output():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        source = DATA / "mixed_binary.pcd"
        compressed = folder / "packed.pcd"
        run("convert", source, compressed, "--to", "binary_compressed")
        assert "PCD 0.7 binary_compressed" in run("info", compressed)
        assert run("diff", source, compressed).strip() == "equal: 4 points"
        assert run("stats", source) == run("stats", compressed)
        before = compressed.read_bytes()
        run("convert", source, compressed, "--to", "binary_compressed", code=1)
        assert compressed.read_bytes() == before
        selected = folder / "selected.pcd"
        run("select", compressed, selected, "ring", "descriptor")
        assert "PCD 0.7 binary_compressed" in run("info", selected)
        assert "ring U16 finite=4 nan=0 min=3 max=65535" in run("stats", selected, "ring")
        cropped = folder / "cropped.pcd"
        run("crop", compressed, cropped, "--box", "-1", "1", "2", "0.125", "2", "3")
        assert "PCD 0.7 binary_compressed  2x1" in run("info", cropped)
        assert "ring U16 finite=2 nan=0 min=7 max=65535" in run("stats", cropped, "ring")


def check_named_comparison():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        expected = folder / "expected.pcd"
        source = DATA / "mixed_binary.pcd"
        run("convert", source, expected, "--to", "binary_compressed")
        order = ("ring", "x", "y", "z", "intensity", "time", "descriptor")
        reordered = folder / "reordered.pcd"
        run("select", expected, reordered, *order)
        assert "point values skipped" in run("diff", expected, reordered, code=4)
        assert run("diff", expected, reordered, "--by-name").strip() == "equal: 4 points"

        changed = folder / "changed.pcd"
        shifted = folder / "shifted.pcd"
        run("convert", DATA / "changed.pcd", changed, "--to", "binary_compressed")
        run("select", changed, shifted, *order)
        assert "point values skipped" in run("diff", expected, shifted, code=4)
        assert run("diff", expected, shifted, "--by-name", "--limit", "1", code=4).splitlines() == [
            "point 2 ring: expected 7, actual 6",
            "differences: 1 (shown 1)",
        ]
        assert run("diff", expected, shifted, "--limit", "0", "--by-name", code=4).strip() == (
            "differences: 1 (shown 0)"
        )
        run("diff", expected, shifted, "--by-name", "--by-name", code=1)

        missing = folder / "missing-field.pcd"
        run("select", expected, missing, *order[:-1])
        report = run("diff", expected, missing, "--by-name", code=4)
        assert "expected descriptor F32 count=3, actual <absent>" in report
        assert "point values skipped" in report
        reverse = run("diff", missing, expected, "--by-name", code=4)
        assert "expected <absent>, actual descriptor F32 count=3" in reverse


if __name__ == "__main__":
    check_inspection()
    check_conversion()
    check_comparison()
    check_selection()
    check_stats()
    check_crop()
    check_compressed_input()
    check_compressed_output()
    check_named_comparison()
    check_directory_validation()
    check_directory_comparison()
    check_stream_validation()
    check_stream_comparison()
    check_large_directory_comparison()
    print("CLI single-file and directory checks passed")
