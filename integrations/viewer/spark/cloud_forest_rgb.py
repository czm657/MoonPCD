"""Convert the Cloud Forest binary PCD layout to explicit U8 RGB for MoonPCD."""

import argparse
from hashlib import sha256
from pathlib import Path


def convert(source):
    header, marker, points = source.partition(b'\nDATA binary\n')
    tags = dict(line.split(maxsplit=1) for line in header.splitlines()
                if line and not line.startswith(b'#'))
    expected = {
        b'FIELDS': b'rgb x y z _', b'SIZE': b'4 4 4 4 1',
        b'TYPE': b'F F F F U', b'COUNT': b'1 1 1 1 4',
    }
    if not marker or any(tags.get(key) != value for key, value in expected.items()):
        raise ValueError('Expected the original Cloud Forest packed RGB binary layout')
    count = int(tags[b'POINTS'])
    if len(points) != count * 20 or int(tags[b'WIDTH']) * int(tags[b'HEIGHT']) != count:
        raise ValueError('Point record length or dimensions disagree with the header')

    records = bytearray()
    for i in range(0, len(points), 20):
        records.extend(points[i+4:i+16])  # XYZ float32 bits, copied exactly
        records.extend(points[i:i+3][::-1])  # low 24 bits in the PCD word, BGR -> RGB
    for i in range(count):
        old, new = i * 20, i * 15
        if records[new:new+12] != points[old+4:old+16] or any(
            records[new+12+j] != points[old+2-j] for j in range(3)
        ):
            raise ValueError(f'XYZ or RGB mismatch at record {i}')

    layout = b'FIELDS x y z r g b\nSIZE 4 4 4 1 1 1\nTYPE F F F U U U\nCOUNT 1 1 1 1 1 1\n'
    metadata = b'\n'.join(key + b' ' + tags[key] for key in (b'WIDTH', b'HEIGHT', b'VIEWPOINT', b'POINTS'))
    return b'VERSION 0.7\n' + layout + metadata + marker + records, count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    if args.source.resolve() == args.destination.resolve():
        parser.error('Use a separate destination file')
    source = args.source.read_bytes()
    result, count = convert(source)
    args.destination.write_bytes(result)
    print(f'{count:,} XYZ/RGB records verified')
    print(f'source SHA-256: {sha256(source).hexdigest()}')
    print(f'output SHA-256: {sha256(result).hexdigest()}')


if __name__ == '__main__':
    main()
