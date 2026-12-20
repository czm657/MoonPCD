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
    if code:
        assert result.stderr and not result.stdout, result
    return result.stderr if code else result.stdout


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


if __name__ == "__main__":
    check_inspection()
    check_conversion()
    print("CLI inspection, validation and safe conversion passed")
