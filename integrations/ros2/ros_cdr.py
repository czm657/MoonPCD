"""Convert one serialized ROS 2 Humble PointCloud2 message without a ROS graph."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile

import numpy as np
from rosbags.typesys import Stores, get_typestore


HERE = Path(__file__).resolve().parent
BRIDGE = HERE / "_build/native/debug/build/czm657/moonpcd_ros2/cmd/pc2pcd/pc2pcd.exe"
TYPE = "sensor_msgs/msg/PointCloud2"
STORE = get_typestore(Stores.ROS2_HUMBLE)
PointCloud2 = STORE.types[TYPE]
PointField = STORE.types["sensor_msgs/msg/PointField"]
Header = STORE.types["std_msgs/msg/Header"]
Time = STORE.types["builtin_interfaces/msg/Time"]
LAYOUT_KEYS = ("height", "width", "is_bigendian", "point_step", "row_step", "is_dense")


def read_limited(path, limit):
    if not path.is_file():
        raise ValueError(f"expected a regular file: {path}")
    with path.open("rb") as source:
        data = source.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"{path}: input exceeds {limit} bytes")
    return data


def read_message(path):
    return STORE.deserialize_cdr(read_limited(path, 128 * 1024 * 1024), TYPE)


def message_metadata(msg):
    return dict(frame_id=msg.header.frame_id, sec=msg.header.stamp.sec,
                nanosec=msg.header.stamp.nanosec, is_dense=msg.is_dense)


def import_message(msg, output):
    with tempfile.TemporaryDirectory(prefix="moonpcd-ros-") as folder:
        layout, data = (Path(folder) / name for name in ("layout.json", "data.bin"))
        spec = {key: getattr(msg, key) for key in LAYOUT_KEYS}
        spec["fields"] = [dict(name=f.name, offset=f.offset, datatype=f.datatype, count=f.count)
                          for f in msg.fields]
        layout.write_text(json.dumps(spec), encoding="utf-8")
        data.write_bytes(msg.data.tobytes())
        subprocess.run([BRIDGE, "import", layout, data, output], check=True)


def export_message(source, metadata):
    frame_id = metadata.get("frame_id", "")
    sec = metadata.get("sec", 0)
    nanosec = metadata.get("nanosec", 0)
    dense = metadata.get("is_dense", False)
    if not (isinstance(frame_id, str) and "\0" not in frame_id
            and type(sec) is int and -(2**31) <= sec < 2**31
            and type(nanosec) is int and 0 <= nanosec < 10**9
            and type(dense) is bool):
        raise ValueError("invalid frame_id, sec, nanosec or is_dense")
    with tempfile.TemporaryDirectory(prefix="moonpcd-ros-") as folder:
        data = Path(folder) / "data.bin"
        layout = json.loads(subprocess.check_output([BRIDGE, "export", source, data]))
        layout["fields"] = [PointField(**field) for field in layout["fields"]]
        layout["is_dense"] = dense
        return PointCloud2(header=Header(Time(sec, nanosec), frame_id),
                           data=np.frombuffer(data.read_bytes(), dtype=np.uint8), **layout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("to-pcd", "from-pcd", "metadata"):
        sub = commands.add_parser(command)
        sub.add_argument("source", type=Path)
        if command != "metadata":
            sub.add_argument("output", type=Path)
        if command == "from-pcd":
            sub.add_argument("--metadata", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "metadata":
            print(json.dumps(message_metadata(read_message(args.source))))
        elif args.command == "to-pcd":
            import_message(read_message(args.source), args.output)
        else:
            metadata = json.loads(read_limited(args.metadata, 65536)) if args.metadata else {}
            if not isinstance(metadata, dict):
                raise ValueError("metadata must be a JSON object")
            msg = export_message(args.source, metadata)
            data = STORE.serialize_cdr(msg, TYPE)
            with args.output.open("xb") as output:
                try:
                    output.write(data)
                    output.flush()
                except OSError:
                    output.close()
                    args.output.unlink()
                    raise
    except subprocess.CalledProcessError as error:
        parser.exit(1, f"MoonPCD bridge exited with status {error.returncode}\n")
    except Exception as error:
        parser.exit(1, f"{type(error).__name__}: {error}\n")


if __name__ == "__main__":
    main()
