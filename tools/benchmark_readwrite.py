"""Linux end-to-end binary PCD benchmark with an independent, bit-exact oracle."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import platform
from statistics import median
import struct
import subprocess
from tempfile import TemporaryDirectory
from time import perf_counter


ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "_build/native/release/build/cmd/moonpcd/moonpcd.exe"
CASES = ("xyz", "scalar", "organized")
XYZ = [("x", "F", 4, 1), ("y", "F", 4, 1), ("z", "F", 4, 1)]
SCALARS = [("id", "U", 4, 1), ("ring", "U", 2, 1), ("time", "F", 8, 1)]


def generate(path, case, n):
    fields = XYZ.copy()
    width, height = n, 1
    pose = "0 0 0 1 0 0 0"
    fmt = "<fff"
    if case != "xyz":
        fields.extend(SCALARS)
        fmt += "IHd"
    if case == "organized":
        fields.append(("descriptor", "F", 4, 3))
        fmt += "fff"
        width, height = n // 10, 10
        pose = "1 -2 0.5 1 0 0 0"
    header = ["VERSION 0.7"]
    for index, label in ((0, "FIELDS"), (2, "SIZE"), (1, "TYPE"), (3, "COUNT")):
        header.append(label + " " + " ".join(str(f[index]) for f in fields))
    header.extend([f"WIDTH {width}", f"HEIGHT {height}", f"VIEWPOINT {pose}",
                   f"POINTS {n}", "DATA binary", ""])
    pack = struct.Struct(fmt).pack
    with path.open("xb") as out:
        out.write("\n".join(header).encode())
        for i in range(n):
            values = (i / 32, -(i % 257) / 16, (i % 89) / 8)
            if case != "xyz":
                values += (4294967295 - i, i % 65536, 1700000000 + i / 1024)
            if case == "organized":
                values += (i % 47, 1.5, -2.25)
            out.write(pack(*values))


def inspect(path):
    """Only the tight binary layout used here. Never consult a tested reader."""
    header, data = path.read_bytes().split(b"DATA binary\n", 1)
    meta = {}
    for line in header.decode("ascii").splitlines():
        if line and not line.startswith("#"):
            name, *tokens = line.split()
            meta[name] = tokens
    if meta["VERSION"] not in ([".7"], ["0.7"]):
        raise ValueError("unexpected PCD version")
    fields, stride = {}, 0
    for name, kind, size, count in zip(*(meta[k] for k in ("FIELDS", "TYPE", "SIZE", "COUNT")), strict=True):
        size, count = int(size), int(count)
        if name in fields or size <= 0 or count <= 0:
            raise ValueError("unexpected field declaration")
        fields[name] = (kind, size, count, stride)
        stride += size * count
    width, height, n = (int(meta[k][0]) for k in ("WIDTH", "HEIGHT", "POINTS"))
    if width * height != n or n * stride != len(data):
        raise ValueError("shape or payload length mismatch")
    return (width, height), list(map(float, meta["VIEWPOINT"])), fields, stride, data


def check(reference, output):
    shape, pose, fields, stride, data = reference
    layout, view, other, step, payload = inspect(output)
    failures = []
    if shape != layout:
        failures.append(f"shape {shape} -> {layout}")
    if pose != view:
        failures.append(f"viewpoint {pose} -> {view}")
    for name in sorted(fields.keys() ^ other.keys()):
        failures.append(("missing " if name in fields else "extra ") + name)
    for name, (kind, size, count, start) in fields.items():
        if name not in other:
            continue
        typ, width, components, offset = other[name]
        if (kind, size, count) != (typ, width, components):
            failures.append(f"{name} {kind}{size}[{count}] -> {typ}{width}[{components}]")
            continue
        # Compare every byte lane independently of column ordering. This
        # catches signed zeros, changed record order and low Float64 bits.
        for lane in range(size * count):
            a = data[start + lane::stride]
            b = payload[offset + lane::step]
            if a != b:
                first = next((i for i, pair in enumerate(zip(a, b)) if pair[0] != pair[1]),
                             min(len(a), len(b)))
                failures.append(f"{name}[{lane // size}] differs at point {first + 1} (byte {lane % size})")
                break
    return {"field_order_equal": list(fields) == list(other), "failures": failures,
            "record_bytes_equal": data == payload, "output_bytes": output.stat().st_size}


def invoke(name, exe, source, dest, rss):
    args = ([exe, "convert", source, dest, "--to", "binary"] if name in ("MoonPCD", "baseline")
            else [exe, source, "binary", dest])
    start = perf_counter()
    run = subprocess.run(["/usr/bin/time", "-q", "-f", "%M", "-o", rss, *args],
                         capture_output=True, timeout=180)
    if dest.is_file():
        # MoonPCD syncs in the CLI. Also issue a final sync for every engine.
        with dest.open("rb") as file:
            os.fsync(file.fileno())
    elapsed = perf_counter() - start
    diagnostic = (run.stderr + run.stdout).decode(errors="replace").replace(str(dest.parent), "<temp>")
    return {"exit": run.returncode, "ms": round(elapsed * 1000, 3),
            "peak_kib": int(rss.read_text().strip().splitlines()[-1]),
            "diagnostic": diagnostic.strip()[:700]}


def compare(folder, engines, case, n, repeats):
    source = folder / f"{case}.pcd"
    generate(source, case, n)
    reference = inspect(source)
    digest = sha256(source.read_bytes()).hexdigest()
    names = list(engines)
    rows = {name: {"trials": []} for name in names}
    for r in range(repeats + 1):
        # Round zero warms up all programs. Rotate the starting order.
        k = r % len(names)
        for name in names[k:] + names[:k]:
            dest = folder / f"{case}-{name}-{r}.pcd"
            trial = invoke(name, engines[name], source, dest, folder / "rss")
            if trial["exit"] != 0 or not dest.is_file():
                raise RuntimeError(f"{name} failed on valid {case} input: {trial}")
            verdict = check(reference, dest)
            if verdict != rows[name].setdefault("check", verdict):
                raise ValueError(f"{name} verification changed between runs")
            if r:
                rows[name]["trials"].append(trial)
            dest.unlink()
    if sha256(source.read_bytes()).hexdigest() != digest:
        raise ValueError("input was modified")
    for name, row in rows.items():
        row["median_ms"] = median(t["ms"] for t in row["trials"])
        row["peak_kib"] = max(t["peak_kib"] for t in row["trials"])
        print(case, name, row["median_ms"], "ms", row["peak_kib"], "KiB", row["check"], flush=True)
    for name in ("MoonPCD", "baseline"):
        if name in rows:
            verdict = rows[name]["check"]
            if verdict["failures"] or not verdict["record_bytes_equal"] or not verdict["field_order_equal"]:
                raise ValueError(f"{name} fidelity regression in {case}")
    return {"sha256": digest, "bytes": source.stat().st_size, "engines": rows}


def error_probes(folder, engines):
    source, short, changed = (folder / f"{name}.pcd" for name in ("original", "short", "changed"))
    generate(source, "scalar", 100)
    data = source.read_bytes()
    short.write_bytes(data[:-1])
    # A valid edit cannot be detected by checking either file in isolation.
    changed.write_bytes(data[:-10] + struct.pack("<H", 42) + data[-8:])
    reference = inspect(source)
    result = {}
    for name, exe in engines.items():
        probe = {}
        for path in (short, changed):
            dest = folder / f"{name}-{path.name}"
            trial = invoke(name, exe, path, dest, folder / "rss")
            probe[path.stem] = {"exit": trial["exit"], "diagnostic": trial["diagnostic"],
                                "created_output": dest.exists()}
            if not trial["exit"]:
                probe[path.stem]["against_original"] = check(reference, dest)
        result[name] = probe
    diff = subprocess.run([engines["MoonPCD"], "diff", source, changed], text=True,
                          capture_output=True, timeout=20)
    if (diff.returncode != 4 or "point 100 ring: expected 99, actual 42" not in diff.stdout
            or result["MoonPCD"]["short"]["exit"] != 2 or result["MoonPCD"]["short"]["created_output"]):
        raise ValueError("unexpected MoonPCD diagnostics")
    result["paired_diff"] = diff.stdout.strip()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, default=CLI)
    parser.add_argument("--baseline", type=Path, help="also run a previous MoonPCD CLI in each round")
    parser.add_argument("--pcl", type=Path, default=ROOT / "_build/pcl_bridge")
    parser.add_argument("--open3d", type=Path, default=ROOT / "_build/open3d_bridge")
    parser.add_argument("--points", type=int, default=1_000_000)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not 10 <= args.points <= 1_000_000 or args.points % 10 or args.repeats < 1:
        parser.error("use 10..1000000 points in multiples of ten and at least one repeat")
    if args.output.exists():
        parser.error("choose a new output path")
    engines = {"MoonPCD": args.cli.resolve(), "PCL": args.pcl.resolve(), "Open3D": args.open3d.resolve()}
    cpu = min(os.sched_getaffinity(0))
    os.sched_setaffinity(0, {cpu})
    os.environ["OMP_NUM_THREADS"] = "1"
    versions = {k: subprocess.check_output([v, "--version"], text=True).strip()
                for k, v in engines.items() if k != "MoonPCD"}
    versions["MoonPCD"] = next(line.split('"')[1] for line in (ROOT / "moon.mod").read_text().splitlines()
                               if line.startswith("version ="))
    if args.baseline:
        engines["baseline"] = args.baseline.resolve()
    report = {"versions": versions, "platform": platform.platform(), "cpu": cpu,
              "processor": next((line.split(":", 1)[1].strip() for line in Path("/proc/cpuinfo").read_text()
                                 .splitlines() if line.startswith("model name")), "unknown"),
              "task": "one binary-to-binary process per run, including start and final fsync",
              "warmups": 1, "order": f"rotate {', '.join(engines)} by one place per round",
              "executables": {k: sha256(v.read_bytes()).hexdigest() for k, v in engines.items()},
              "points": args.points, "repeats": args.repeats}
    with TemporaryDirectory(prefix="moonpcd-readwrite-") as tmp:
        folder = Path(tmp)
        report["cases"] = {case: compare(folder, engines, case, args.points, args.repeats) for case in CASES}
        report["probes"] = error_probes(folder, engines)
    with args.output.open("x", encoding="utf-8") as out:
        json.dump(report, out, indent=2, allow_nan=False)
        out.write("\n")


if __name__ == "__main__":
    main()
