"""Black-box CLI contract. Run after moon build --target native."""

from pathlib import Path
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


def check_inspection():
    info = run("info", DATA / "mixed_binary.pcd")
    assert "2x2" in info and "stride=38" in info and "header_bytes=207" in info
    assert "time F64 count=1 offset=18" in info
    assert "OK" not in run("info", DATA / "bad_short.pcd")
    assert "expected 152 bytes, got 151" in run("check", DATA / "bad_short.pcd", code=2)
    for path in sorted(DATA.glob("*.pcd")):
        if path.name == "compressed_header.pcd":
            assert "UnsupportedEncoding" in run("check", path, code=3)
        elif path.name.startswith("bad_") or path.name == "padding.pcd":
            run("check", path, code=2)
        else:
            assert "OK" in run("check", path)
    run("check", DATA / "missing.pcd", code=1)
    run("check", code=1)
    assert "usage" in run("--help")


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
        ("compressed_header.pcd", 3, "UnsupportedEncoding"),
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


if __name__ == "__main__":
    check_inspection()
    check_conversion()
    check_comparison()
    print("CLI inspection, validation, safe conversion and comparison passed")
