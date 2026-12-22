"""Exercise a complete LAS -> PCD -> crop -> subset LAS workflow with independent bytes."""

import argparse
from pathlib import Path
import struct
import subprocess
import tempfile


BUILD = Path(__file__).resolve().parent / "_build/native/debug/build/czm657"
BRIDGE = BUILD / "moonpcd_las/cmd/laspcd/laspcd.exe"
PCD = BUILD / "moonpcd/cmd/moonpcd/moonpcd.exe"


def source_bytes():
    # LAS 1.2 format 3, including GeoTIFF keys, two extra bytes and a VLR gap.
    keys = struct.pack("<12H", 1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, 32631)
    vlr = struct.pack("<H16sHH32s", 0, b"LASF_Projection", 34735, len(keys), b"GeoKeyDirectory")
    metadata = vlr + keys + b"\x00\x77"
    records = []
    for i, x in enumerate((1, 40, 3, 60)):
        records.append(struct.pack(
            "<iiiHBBbBHdHHH2s", x, -i, i * 4, 500 + i, 9, 2 | 32, -12, 23, 258,
            1234.75 + i, 1024, 4096, 65535, bytes((i, 255 - i)),
        ))
    header = bytearray(227)
    header[:4] = b"LASF"
    struct.pack_into("<BB", header, 24, 1, 2)
    struct.pack_into("<HII BHI 5I", header, 94, 227, 227 + len(metadata), 1,
                     3, 36, 4, 4, 0, 0, 0, 0)
    struct.pack_into("<12d", header, 131, .001, .25, .125, 650000., 4000., 20.,
                     650000.060, 650000.001, 4000., 3999.25, 21.5, 20.)
    return bytes(header) + metadata + b"".join(records)


def run(*args, reject=False):
    proc = subprocess.run(args, capture_output=True, text=True, timeout=30)
    if (proc.returncode != 0) != reject or proc.returncode < 0:
        raise AssertionError((args, proc.returncode, proc.stdout, proc.stderr))
    return proc.stderr if reject else proc.stdout


def check(directory):
    source = directory / "survey.las"
    raw = source_bytes()
    source.write_bytes(raw)
    offset = struct.unpack_from("<I", raw, 96)[0]
    for mode in ("ascii", "binary", "binary_compressed"):
        cloud = directory / (mode + ".pcd")
        crop = directory / (mode + "-crop.pcd")
        result = directory / (mode + ".las")
        run(BRIDGE, "export", source, cloud, "--to", mode)
        run(PCD, "check", cloud)
        assert ("DATA " + mode + "\n").encode() in cloud.read_bytes()
        run(PCD, "crop", cloud, crop, "--box", "650000", "3999", "19", "650000.01", "4001", "22")
        run(BRIDGE, "subset", source, crop, result)
        out = result.read_bytes()
        assert out[:107] == raw[:107]  # includes point format, record length and offset
        assert struct.unpack_from("<6I", out, 107) == (2, 2, 0, 0, 0, 0)
        assert out[131:179] == raw[131:179]  # scales and offsets
        assert struct.unpack_from("<6d", out, 179) == (650000.003, 650000.001, 4000., 3999.5, 21., 20.)
        assert out[227:offset] == raw[227:offset]  # original VLR and gap
        assert out[offset:] == raw[offset:offset+36] + raw[offset+72:offset+108]
        run(BRIDGE, "subset", source, crop, result, reject=True)
        assert result.read_bytes() == out
        print(f"{mode}: retained LAS records 0 and 2, GeoKeys, gap and extra bytes")

    # The ASCII projection is also a readable independent oracle for LAS bit fields.
    ascii_pcd = (directory / "ascii.pcd").read_text()
    head, rows = ascii_pcd.split("DATA ascii\n")
    names = next(line.split()[1:] for line in head.splitlines() if line.startswith("FIELDS "))
    first = dict(zip(names, map(float, rows.splitlines()[0].split()), strict=True))
    assert first == dict(x=650000.001, y=4000., z=20., las_index=0, intensity=500,
                         classification=2, classification_flags=1, return_number=1,
                         number_of_returns=1, scan_direction=0, edge_of_flight_line=0,
                         scanner_channel=0, scan_angle_raw=-12, user_data=23, point_source_id=258,
                         gps_time=1234.75, red=1024, green=4096, blue=65535)
    modified = directory / "modified.pcd"
    edited = rows.splitlines()
    point = edited[1].split()
    point[names.index("intensity")] = "123"
    edited[1] = " ".join(point)
    modified.write_text(head + "DATA ascii\n" + "\n".join(edited) + "\n")
    rejected = directory / "never.las"
    err = run(BRIDGE, "subset", source, modified, rejected, reject=True)
    assert "point 2 field intensity" in err and not rejected.exists(), err
    run(BRIDGE, "export", source, source, reject=True)
    assert source.read_bytes() == raw
    damaged = directory / "short.las"
    damaged.write_bytes(raw[:-1])
    run(BRIDGE, "export", damaged, rejected, reject=True)
    assert not rejected.exists()
    print("Verified attributes and rejection of edits, overwrites and truncated LAS")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sample", type=Path, help="only write a new four-point LAS sample")
    options = parser.parse_args()
    if options.sample:
        with options.sample.open("xb") as f:
            f.write(source_bytes())
    else:
        if not __debug__:
            raise SystemExit("Run Python without -O to check assertions")
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp))
