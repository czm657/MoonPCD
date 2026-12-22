"""Optional external reader/writer check. Requires laspy and numpy only for tests."""

from pathlib import Path
import tempfile

import laspy
import numpy as np

from check_workflow import BRIDGE, PCD, run


def write_survey(path, fmt):
    version = "1.2" if fmt <= 3 else "1.3" if fmt <= 5 else "1.4"
    header = laspy.LasHeader(version=version, point_format=fmt)
    header.scales = np.array([0.001, 0.01, 0.1])
    header.offsets = np.array([650000.0, 4300000.0, 20.0])
    header.add_extra_dim(laspy.ExtraBytesParams(name="sensor_id", type=np.uint32))
    data = laspy.LasData(header)
    ids = np.arange(8, dtype=np.int32)
    # Millimetre differences at large coordinates would collapse in Float32.
    data.X = np.array([0, 2000, 1, 2000, -1, -2000, 9, 11], dtype=np.int32)
    data.Y = -ids
    data.Z = ids * 3
    data.return_number = ids % 2 + 1
    data.number_of_returns = np.full(8, 2, dtype=np.uint8)
    data.classification = ids + (20 if fmt < 6 else 160)
    data.intensity = 65535 - ids
    data.sensor_id = ids.astype(np.uint32) + 4_000_000_000
    data.point_source_id = ids + 300
    dims = set(data.point_format.dimension_names)
    if "gps_time" in dims:
        data.gps_time = 1700000000.0 + ids / 4
    if "red" in dims:
        data.red, data.green, data.blue = ids + 30000, ids + 40000, ids + 50000
    if "nir" in dims:
        data.nir = 60000 + ids
    data.write(path)


def verify(root):
    cases = 0
    for fmt in range(11):
        source = root / f"input-{fmt}.las"
        write_survey(source, fmt)
        original = laspy.read(source)
        keep = [0, 2, 4, 6]
        for mode in ("ascii", "binary", "binary_compressed"):
            prefix = f"{fmt}-{mode}"
            pcd = root / (prefix + ".pcd")
            cropped = root / (prefix + "-selected.pcd")
            result = root / (prefix + ".las")
            run(BRIDGE, "export", source, pcd, "--to", mode)
            run(PCD, "crop", pcd, cropped, "--box",
                "649999.995", "4299999", "19", "650000.010", "4300001", "23")
            run(BRIDGE, "subset", source, cropped, result)
            actual = laspy.read(result)
            assert actual.header.point_format == original.header.point_format
            assert actual.header.version == original.header.version
            np.testing.assert_array_equal(actual.header.scales, original.header.scales)
            np.testing.assert_array_equal(actual.header.offsets, original.header.offsets)
            np.testing.assert_array_equal(actual.header.number_of_points_by_return[:2], [4, 0])
            np.testing.assert_array_equal(actual.header.mins, original.xyz[keep].min(axis=0))
            np.testing.assert_array_equal(actual.header.maxs, original.xyz[keep].max(axis=0))
            assert actual.points.array.tobytes() == original.points.array[keep].tobytes(), prefix
            np.testing.assert_array_equal(actual.sensor_id, original.sensor_id[keep])
            cases += 1
    print(f"laspy {laspy.__version__}: {cases} LAS/PCD combinations verified")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run Python without -O to check assertions")
    with tempfile.TemporaryDirectory() as tmp:
        verify(Path(tmp))
