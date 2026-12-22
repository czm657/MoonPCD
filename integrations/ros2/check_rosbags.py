"""Check both bridge directions with independent ROS 2 Humble CDR serialization."""

from dataclasses import replace
from pathlib import Path
import struct
import subprocess
import sys
import tempfile

import numpy as np

from ros_cdr import HERE, STORE, TYPE, Header, PointCloud2, PointField, Time


FIELDS = [
    # Declaration order intentionally differs from offset order.
    ('time', 24, 8, 1, 'Q'), ('x', 1, 7, 1, 'I'), ('ring', 6, 4, 1, 'H'),
    ('descriptor', 32, 7, 2, '2I'), ('doppler', 12, 5, 1, 'i'),
    ('code', 40, 6, 1, 'I'), ('flags', 0, 2, 1, 'B'), ('beam', 9, 1, 1, 'b'),
    ('quality', 16, 3, 1, 'h'),
]
ROWS = [
    (0x8000000000000000, 0x7FC12345, 65535, 0x3F800000, 0x80000000, -2147483648, 4294967295, 255, -128, -32768),
    (0x7FF812345678ABCD, 0x80000000, 0, 0xFFCA1234, 0x40200000, 123, 0, 1, 127, 32767),
    (0x3FF0000000000000, 0x3FA00000, 256, 0xC0400000, 0x00000001, -5, 25, 42, -7, 3),
    (0x0000000000000001, 0x40000000, 17, 0x00000000, 0x3F000000, 0, 50, 0, 8, 9),
]
FORMAT = ''.join(field[4] for field in FIELDS)


def fixture(big, packed=False):
    stride = struct.calcsize('<' + FORMAT) if packed else 46
    row_step = 2 * stride + (0 if packed else 5)
    data = bytearray([0xA5] * (2 * row_step))
    offsets = []
    pos = 0
    for _, offset, _, _, fmt in FIELDS:
        offsets.append(pos if packed else offset)
        pos += struct.calcsize('<' + fmt)
    for i, row in enumerate(ROWS):
        start = (i // 2) * row_step + (i % 2) * stride
        value = 0
        for offset, (_, _, _, count, fmt) in zip(offsets, FIELDS, strict=True):
            struct.pack_into(('>' if big else '<') + fmt, data, start + offset,
                             *row[value:value + count])
            value += count
    fields = [PointField(name, offset, kind, count) for offset, (name, _, kind, count, _)
              in zip(offsets, FIELDS, strict=True)]
    return PointCloud2(Header(Time(-123, 457), '合成/radar'), 2, 2, fields, big, stride,
                       row_step, np.frombuffer(data, dtype=np.uint8), False)


def command(*args, error=None):
    result = subprocess.run([sys.executable, HERE / 'ros_cdr.py', *args],
                            capture_output=True, text=True, timeout=30)
    if error is None:
        assert result.returncode == 0, result.stderr
    else:
        assert result.returncode == 1 and error in result.stderr, result.stderr
    return result.stdout


def run(folder):
    packed = b''.join(struct.pack('<' + FORMAT, *row) for row in ROWS)
    source = folder / 'source.cdr'
    for i, (big, cdr_little, tight) in enumerate([(False, False, False), (True, True, False),
                                                 (False, True, True)]):
        message = fixture(big, tight)
        source.write_bytes(STORE.serialize_cdr(message, TYPE, little_endian=cdr_little))
        pcd, meta, output = (folder / f'{i}.{ext}' for ext in ('pcd', 'json', 'cdr'))
        command('to-pcd', source, pcd)
        meta.write_text(command('metadata', source), encoding='utf-8')
        header, actual = pcd.read_bytes().split(b'DATA binary\n', 1)
        assert b'WIDTH 2\nHEIGHT 2\n' in header and actual == packed
        command('from-pcd', pcd, output, '--metadata', meta)
        result = STORE.deserialize_cdr(output.read_bytes(), TYPE)
        assert result.header == message.header and result.is_dense is False
        assert (result.width, result.height) == (2, 2)
        assert result.fields == fixture(False, True).fields
        assert result.point_step == len(packed) // 4 and result.row_step == len(packed) // 2
        assert not result.is_bigendian and result.data.tobytes() == packed
        command('to-pcd', source, pcd, error='pc2pcd:')
        command('from-pcd', pcd, output, error='FileExistsError')
        assert pcd.read_bytes().endswith(packed)
    print('3 CDR round trips: organized 2×2, 8 datatypes, payload/CDR endian, NaN payloads and -0')

    msg = fixture(False)
    f = msg.fields[0]
    def bad_fields(field):
        return replace(msg, fields=[field, *msg.fields[1:]])
    infinite = msg.data.copy()
    infinite[1:5] = np.frombuffer(struct.pack('<I', 0x7F800000), dtype=np.uint8)
    malformed = [
        (replace(msg, row_step=91), 'row_step is shorter'),
        (replace(msg, data=msg.data[:-1]), 'payload length'),
        (replace(msg, data=np.append(msg.data, np.uint8(0))), 'payload length'),
        (bad_fields(replace(f, offset=45)), 'outside point_step'),
        (bad_fields(replace(f, count=0)), 'invalid count'),
        (bad_fields(replace(f, count=2**31)), 'pc2pcd:'),
        (bad_fields(replace(f, datatype=9)), 'datatype 9'),
        (bad_fields(replace(f, datatype=123)), 'unknown ROS PointField'),
        (bad_fields(replace(f, name='x')), 'duplicate field'),
        (bad_fields(replace(f, name='bad name')), 'printable ASCII'),
        (replace(msg, height=0), 'empty ROS cloud'),
        (replace(msg, data=infinite), 'infinity'),
    ]
    invalid = folder / 'invalid.pcd'
    for message, error in malformed:
        source.write_bytes(STORE.serialize_cdr(message, TYPE))
        command('to-pcd', source, invalid, error=error)
        assert not invalid.exists()
    source.write_bytes(b'\x00\x01')
    command('to-pcd', source, invalid, error='requires a buffer')
    assert not invalid.exists()
    print(f'{len(malformed) + 1} malformed or unsupported inputs rejected without output')

    output = folder / 'ascii.cdr'
    command('from-pcd', HERE / '../../testdata/typed_ascii.pcd', output)
    result = STORE.deserialize_cdr(output.read_bytes(), TYPE)
    assert result.width * result.height > 0
    assert result.header == Header(Time(0, 0), '') and result.is_dense is False
    print('Independent PCD ASCII to CDR with default ROS metadata')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='moonpcd-ros-check-') as path:
        run(Path(path))
