"""Benchmark three PCD encodings on Linux with GNU time."""

import argparse
from pathlib import Path
from statistics import median
import subprocess
import tempfile
from time import perf_counter


ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "testdata/mixed_binary.pcd"
MODES = ("ascii", "binary", "binary_compressed")


def make_source(path, points):
    header, records = FIXTURE.read_bytes().split(b"DATA binary\n", 1)
    stride = 38
    repeats, remainder = divmod(points, 4)
    with path.open("wb") as out:
        out.write(header.replace(
            b"WIDTH 2\nHEIGHT 2\n", f"WIDTH {points}\nHEIGHT 1\n".encode()
        ).replace(b"POINTS 4\n", f"POINTS {points}\n".encode()))
        out.write(b"DATA binary\n")
        out.write(records * repeats)
        out.write(records[:stride * remainder])


def measure(rss_file, cli, *args):
    start = perf_counter()
    subprocess.run(
        ["/usr/bin/time", "-f", "%M", "-o", rss_file, cli, *args],
        check=True, stdout=subprocess.DEVNULL, timeout=120,
    )
    return perf_counter() - start, int(rss_file.read_text())


def summarize(samples):
    return f"{median(seconds for seconds, _ in samples):.3f} | {max(rss for _, rss in samples)}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--points", type=int, default=100_000)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--cli", type=Path, default=(
        ROOT / "_build/native/release/build/cmd/moonpcd/moonpcd.exe"
    ))
    args = parser.parse_args()
    if not (1 <= args.points <= 67108864 // 38) or args.repeats < 1:
        parser.error("point count exceeds the mixed schema limit or repeats is below 1")

    cli = args.cli.resolve()
    print(f"{args.points:,} points, {args.repeats} trials per mode")
    print("| Encoding | File bytes | Check median s | Peak KiB | Convert median s | Peak KiB |")
    print("| --- | ---: | ---: | ---: | ---: | ---: |")
    with tempfile.TemporaryDirectory(prefix="moonpcd-benchmark-") as temp:
        folder = Path(temp)
        source = folder / "source.pcd"
        rss_file = folder / "peak.txt"
        make_source(source, args.points)
        for mode in MODES:
            dest = folder / f"{mode}.pcd"
            writes = []
            for trial in range(args.repeats):
                if trial > 0:
                    dest.unlink()
                writes.append(measure(rss_file, cli, "convert", source, dest, "--to", mode))
            checks = [measure(rss_file, cli, "check", dest) for _ in range(args.repeats)]
            subprocess.run(
                [cli, "diff", source, dest], check=True, stdout=subprocess.DEVNULL, timeout=120,
            )
            print(f"| {mode} | {dest.stat().st_size} | {summarize(checks)} | {summarize(writes)} |")
            dest.unlink()


if __name__ == "__main__":
    main()
