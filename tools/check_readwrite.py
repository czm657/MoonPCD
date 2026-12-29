"""Exercise the benchmark oracle without installing PCL or Open3D."""

from pathlib import Path
from tempfile import TemporaryDirectory

from benchmark_readwrite import check, generate, inspect


def main():
    if not __debug__:
        raise SystemExit("run without -O")
    with TemporaryDirectory(prefix="moonpcd-oracle-") as tmp:
        source, export = (Path(tmp, name) for name in ("source", "export"))
        generate(source, "organized", 20)
        reference = inspect(source)
        shape, pose, fields, step, data = reference
        assert shape == (2, 10) and step == 38 and pose[1] == -2
        assert fields["descriptor"] == ("F", 4, 3, 26)
        assert not check(reference, source)["failures"]
        head = source.read_bytes()[:-len(data)]

        def verify(header, payload):
            export.write_bytes(header + payload)
            return check(reference, export)

        # Swap X and Y in both the schema and the data, leaving values intact.
        reordered = b"".join(data[i+4:i+8] + data[i:i+4] + data[i+8:i+step]
                             for i in range(0, len(data), step))
        report = verify(head.replace(b"x y z", b"y x z"), reordered)
        assert not report["failures"] and not report["field_order_equal"] and not report["record_bytes_equal"]
        assert verify(head.replace(b"HEIGHT 10", b"HEIGHT 2").replace(b"WIDTH 2", b"WIDTH 10"),
                      data)["failures"] == ["shape (2, 10) -> (10, 2)"]
        assert verify(head.replace(b"1 -2 0.5", b"1 -2 0"), data)["failures"][0].startswith("viewpoint ")
        for offset, field in ((3, "x[0]"), (18, "time[0]"), (34, "descriptor[2]")):
            changed = bytearray(data)
            changed[offset] ^= 128 if offset == 3 else 1
            failures = verify(head, changed)["failures"]
            assert len(failures) == 1 and failures[0].startswith(f"{field} differs at point 1 ")
        try:
            verify(head, data[:-1])
        except ValueError as error:
            assert "length mismatch" in str(error)
        else:
            raise AssertionError("truncation missed")
    print("Read/write oracle: reordering, shape, viewpoint, signed zero, low bits and truncation passed")


if __name__ == "__main__":
    main()
