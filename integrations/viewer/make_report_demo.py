"""Create two synthetic binary PCD files for diff-dir and the offline viewer."""

import argparse
import math
from pathlib import Path
from struct import Struct


RECORD = Struct('<4f')
TILE = 256 * 256  # One MiB of records.


def terrain():
    # Spread adjacent point numbers over a tile, including in short previews.
    for i in range(TILE):
        index = (40503 * i + 24713) % TILE
        x, y = index % 256, index // 256
        z = 32 * math.sin(x * math.tau / 256) * math.cos(y * math.tau / 256)
        yield x, y, z, 40 + z


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, help='new directory for before/ and after/')
    parser.add_argument('--mib', type=int, default=1, help='MiB of records per file (1-1024)')
    args = parser.parse_args()
    if not 1 <= args.mib <= 1024:
        parser.error('--mib must be between 1 and 1024')
    count = TILE * args.mib
    header = ('VERSION 0.7\nFIELDS x y z intensity\nSIZE 4 4 4 4\nTYPE F F F F\n'
              f'COUNT 1 1 1 1\nWIDTH {count}\nHEIGHT 1\nPOINTS {count}\nDATA binary\n').encode()
    args.output.mkdir(parents=True)
    before, after = (args.output / side / 'terrain.pcd' for side in ('before', 'after'))
    before.parent.mkdir()
    after.parent.mkdir()
    tile = list(terrain())
    columns = math.isqrt(args.mib)
    with before.open('xb') as a, after.open('xb') as b:
        a.write(header)
        b.write(header)
        block = bytearray(TILE * RECORD.size)
        for t in range(args.mib):
            dx, dy = 256 * (t % columns), 256 * (t // columns)
            for i, (x, y, z, intensity) in enumerate(tile):
                RECORD.pack_into(block, i * RECORD.size, x + dx, y + dy, z, intensity)
            a.write(block)
            b.write(block)
        for point, value in [(0, 10), (count // 2, 20), (count - 1, 30)]:
            offset = len(header) + point * RECORD.size + 12
            for file, delta in [(a, 0.25), (b, 1.5)]:
                file.seek(offset)
                file.write(Struct('<f').pack(value + delta))
            print(f'point {point + 1} intensity: {value + 0.25} -> {value + 1.5}')


if __name__ == '__main__':
    main()
