"""Build a self-contained, offline viewer under the repository's _build folder."""

from base64 import b64encode
from pathlib import Path
import random
import struct
import subprocess


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
DECODER = HERE / '_build/js/release/build/czm657/moonpcd_viewer/moonpcd_viewer.js'


def road_demo():
    rng = random.Random(657)
    points = []

    def add(x, y, z, intensity, velocity, track=0):
        points.append((x, y, z, intensity, velocity, track))

    for _ in range(1900):
        add(rng.uniform(1, 58), rng.uniform(-9, 9), rng.uniform(-.09, .08),
            rng.uniform(0.07, .34), rng.gauss(0, .17))
    for y in (-8.2, -2.4, 2.4, 8.2):
        for i in range(290):
            x = 1 + i * .2
            if abs(y) < 3 and x % 7 > 3.8:
                continue
            add(x, y + rng.gauss(0, .08), rng.uniform(0, .11), rng.uniform(.4, .75), 0)
    for track, (px, py, length, height, speed) in enumerate([
        (13, -4.8, 4.8, 1.55, -8.4), (24, 4.8, 7.6, 2.9, 11.2),
        (38, -4.8, 4.6, 1.68, -4.6), (49, 4.9, 4.3, 1.55, 6.3),
    ], start=1):
        for _ in range(430):
            x, y, z = rng.uniform(-.5, .5), rng.uniform(-.5, .5), rng.uniform(0, 1)
            face = rng.randrange(5)
            if face < 2:
                x = -.5 if face == 0 else .5
            elif face < 4:
                y = -.5 if face == 2 else .5
            else:
                z = 1
            # Taller return in the roof area, with a lower front and rear.
            roof = 1 if height > 2 or abs(x) < .27 else .66
            add(px + x * length, py + y * 2, .26 + z * height * roof,
                rng.uniform(.49, 1), speed + rng.gauss(0, .25), track)
    for x in range(5, 59, 7):
        for side in (-1, 1):
            for _ in range(28):
                add(x + rng.gauss(0, .06), side * 9.4 + rng.gauss(0, .08),
                    rng.uniform(0, 3.8), rng.uniform(.29, .84), 0)
    count = len(points)
    header = (f'VERSION 0.7\nFIELDS x y z intensity velocity track_id\n'
              f'SIZE 4 4 4 4 4 2\nTYPE F F F F F U\nCOUNT 1 1 1 1 1 1\n'
              f'WIDTH {count}\nHEIGHT 1\nPOINTS {count}\nDATA binary\n')
    return header.encode() + b''.join(struct.pack('<5fH', *point) for point in points), count


def main():
    subprocess.run(['moon', 'build', '.', '--target', 'js', '--release'], cwd=HERE, check=True)
    demo, count = road_demo()
    demo_after = bytearray(demo)
    start = demo.index(b'DATA binary\n') + len(b'DATA binary\n')
    for offset in range(start, len(demo), 22):
        track, = struct.unpack_from('<H', demo, offset + 20)
        if track == 2:
            struct.pack_into('<2f', demo_after, offset + 12, .25, -3.5)
    web = HERE / 'web'
    parts = {
        'STYLES': (web / 'viewer.css').read_text(encoding='utf-8'),
        'DECODER': DECODER.read_text(encoding='utf-8'),
        'DEMO': b64encode(demo).decode('ascii'),
        'DEMO_AFTER': b64encode(demo_after).decode('ascii'),
        'APP': (web / 'viewer.js').read_text(encoding='utf-8'),
    }
    html = (web / 'index.html').read_text(encoding='utf-8')
    for key, content in parts.items():
        html = html.replace(f'<!-- {key} -->', content)
    dest = ROOT / '_build/moonpcd-viewer.html'
    dest.parent.mkdir(exist_ok=True)
    dest.write_text(html, encoding='utf-8')
    print(f'{dest} ({dest.stat().st_size:,} bytes, {count:,} synthetic points)')


if __name__ == '__main__':
    main()
