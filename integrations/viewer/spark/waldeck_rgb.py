"""Copy a contiguous block of Waldeck laser-scan PLY vertices to binary PCD."""

import argparse
from hashlib import sha256
import math
from pathlib import Path
import struct


def read_vertices(source, first, count):
    with source.open('rb') as stream:
        header = []
        for _ in range(64):
            line = stream.readline(1024)
            if line.strip() == b'end_header':
                break
            header.append(line.strip())
        else:
            raise ValueError('Missing PLY header terminator')
        fields = [line for line in header if line.startswith(b'property ')][:6]
        expected = [b'property float x', b'property float y', b'property float z',
                    b'property uchar red', b'property uchar green', b'property uchar blue']
        if header[:2] != [b'ply', b'format binary_little_endian 1.0'] or fields != expected:
            raise ValueError('Expected the Waldeck little-endian float32 XYZ and U8 RGB layout')
        total = int(next(line for line in header if line.startswith(b'element vertex ')).split()[-1])
        if first < 0 or count <= 0 or first + count > total:
            raise ValueError('Requested vertex window is outside the source header range')
        header_length = stream.tell()
        stream.seek(header_length + first * 15)
        records = stream.read(count * 15)
        if len(records) != count * 15:
            raise ValueError('The downloaded byte range does not contain the complete vertex window')
    return records, total, header_length


def crop_vertices(records, y_max, z_max):
    bounds = [[math.inf, -math.inf] for _ in range(3)]
    palette = set()
    selected = bytearray()
    for index, (x, y, z, r, g, b) in enumerate(struct.iter_unpack('<fffBBB', records)):
        if (y_max is not None and y > y_max) or (z_max is not None and z > z_max):
            continue
        for axis, value in enumerate((x, y, z)):
            if not math.isfinite(value):
                raise ValueError('Non-finite source coordinate')
            bounds[axis][0] = min(bounds[axis][0], value)
            bounds[axis][1] = max(bounds[axis][1], value)
        palette.add((r, g, b))
        start = index * 15
        selected.extend(records[start:start+15])
    if not selected:
        raise ValueError('No vertices in the spatial crop')
    return selected, bounds, len(palette)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    parser.add_argument('--first', type=int, default=0, help='zero-based first source vertex')
    parser.add_argument('--count', type=int, default=500_000)
    parser.add_argument('--y-max', type=float, help='retain only vertices at or below this source Y')
    parser.add_argument('--z-max', type=float, help='retain only vertices at or below this source Z')
    args = parser.parse_args()
    if args.source.resolve() == args.destination.resolve():
        parser.error('Use a separate destination')
    records, total, header_length = read_vertices(args.source, args.first, args.count)
    selected, bounds, colors = crop_vertices(records, args.y_max, args.z_max)
    count = len(selected) // 15
    pcd = (b'VERSION 0.7\nFIELDS x y z r g b\nSIZE 4 4 4 1 1 1\nTYPE F F F U U U\nCOUNT 1 1 1 1 1 1\n' +
           f'WIDTH {count}\nHEIGHT 1\nPOINTS {count}\nDATA binary\n'.encode())
    args.destination.write_bytes(pcd + selected)
    if args.destination.read_bytes()[len(pcd):] != selected:
        raise ValueError('Output XYZ/RGB bytes disagree with the input vertex block')
    start = header_length + args.first * 15
    print(f'PLY vertices {total:,}, read {args.count:,}, retained {count:,}, start vertex {args.first:,}, unique RGB {colors:,}')
    print(f'Source byte range {start}-{start + len(records) - 1}, bounds XYZ {bounds}')
    print(f'Source vertex bytes SHA-256 {sha256(records).hexdigest()}')
    print(f'Selected vertex bytes SHA-256 {sha256(selected).hexdigest()}')
    print(f'PCD SHA-256 {sha256(pcd + selected).hexdigest()}')


if __name__ == '__main__':
    main()
