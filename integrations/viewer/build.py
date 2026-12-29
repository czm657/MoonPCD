"""Build a self-contained, offline viewer under the repository's _build folder."""

import argparse
from base64 import b64encode
from html import escape
import os
from pathlib import Path
import math
import random
import struct
import subprocess


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
DECODER = HERE / '_build/js/release/build/czm657/moonpcd_viewer/moonpcd_viewer.js'
PAGES = ROOT / '_build/pages-preview/MoonPCD'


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
    return pack_points(points), len(points)


def pack_points(points):
    count = len(points)
    header = (f'VERSION 0.7\nFIELDS x y z intensity velocity track_id\n'
              f'SIZE 4 4 4 4 4 2\nTYPE F F F F F U\nCOUNT 1 1 1 1 1 1\n'
              f'WIDTH {count}\nHEIGHT 1\nPOINTS {count}\nDATA binary\n')
    return header.encode() + b''.join(struct.pack('<5fH', *point) for point in points)


def equipment_demo():
    """Sample a pump skid with overlapping solids, flanges and thin rails."""
    rng = random.Random(192)
    points = []

    def add(x, y, z, tint, group):
        points.append((x, y, z, tint, 0, group))

    def box(origin, size, density, tint, group):
        for axis in range(3):
            u, v = (axis + 1) % 3, (axis + 2) % 3
            nu, nv = max(1, round(size[u] * density)), max(1, round(size[v] * density))
            for face in (0, 1):
                for i in range(nu):
                    for j in range(nv):
                        p = list(origin)
                        p[axis] += face * size[axis]
                        p[u] += (i + rng.uniform(.16, .84)) * size[u] / nu
                        p[v] += (j + rng.uniform(.16, .84)) * size[v] / nv
                        add(*p, tint, group)

    def tube(x0, length, y, z, r, tint, group, density=25):
        turns = max(12, round(2 * math.pi * r * density))
        steps = max(3, round(length * density))
        for i in range(steps):
            for j in range(turns):
                angle = (j + rng.uniform(.12, .88)) * 2 * math.pi / turns
                x = x0 + (i + rng.uniform(.12, .88)) * length / steps
                add(x, y + r * math.cos(angle), z + r * math.sin(angle), tint, group)
        for end in (x0, x0 + length):
            for _ in range(round(math.pi * r * r * density ** 2)):
                angle = rng.random() * 2 * math.pi
                rad = r * math.sqrt(rng.random())
                add(end, y + rad * math.cos(angle), z + rad * math.sin(angle), tint, group)

    box((-1.65, -.87, -.12), (3.3, 1.74, .22), 17, .61, 1)
    box((-.55, -.49, .10), (1.57, .98, .25), 20, .64, 2)
    tube(-.99, 1.39, 0, .76, .39, .72, 3)
    tube(.32, .33, 0, .76, .31, .72, 3)
    tube(.60, .56, 0, .76, .16, .72, 3)
    for x in (-.96, -.64, -.28, .05, .31):
        tube(x, .070, 0, .76, .433, .72, 4, density=19)
    box((.94, -.33, .12), (.55, .66, .55), 21, .69, 5)
    box((-1.50, .35, .10), (.50, .42, 1.14), 21, .74, 6)
    box((-.99, .45, .86), (1.50, .24, .21), 21, .74, 7)
    for x in (-1.48, 1.35):
        box((x, -.78, .10), (.075, .075, 1.21), 23, .79, 8)
    box((-1.48, -.78, 1.23), (2.91, .075, .08), 23, .79, 8)
    for _ in range(1300):
        add(rng.uniform(-1.94, 1.94), rng.uniform(-1.14, 1.14), -.125, .57, 0)
    return pack_points(points), len(points)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    edition = parser.add_mutually_exclusive_group()
    edition.add_argument('--pages', action='store_true', help='also build the static Pages candidate')
    edition.add_argument('--spark', action='store_true', help='build the optional, local Spark viewer')
    parser.add_argument('--sample', type=Path, help='embed a local PCD in the Spark edition')
    parser.add_argument('--sample-label', default='彩色实扫样例', help='label displayed for the embedded sample')
    parser.add_argument('--output', type=Path, help='write the offline build to this path')
    args = parser.parse_args()
    if args.sample and not args.spark:
        parser.error('--sample requires --spark')
    subprocess.run(['moon', 'build', '.', '--target', 'js', '--release'], cwd=HERE, check=True)
    demo, count = road_demo()
    equipment, dense_count = equipment_demo()
    demo_after = bytearray(demo)
    start = demo.index(b'DATA binary\n') + len(b'DATA binary\n')
    for offset in range(start, len(demo), 22):
        track, = struct.unpack_from('<H', demo, offset + 20)
        if track == 2:
            struct.pack_into('<2f', demo_after, offset + 12, .25, -3.5)
    web = HERE / 'web'
    core = Path(os.environ.get('MOON_HOME', Path.home() / '.moon')) / 'lib/core'
    licenses = {
        'LICENSE': (ROOT / 'LICENSE').read_text(encoding='utf-8'),
        'MOONBIT-CORE-LICENSE': (core / 'LICENSE').read_text(encoding='utf-8'),
        'MOONBIT-CORE-NOTICE': (core / 'NOTICE').read_text(encoding='utf-8'),
    }
    spark_script = ''
    sample_data = ''
    if args.spark:
        deps = HERE / 'spark/node_modules'
        for name, package in [('SPARK-LICENSE', '@sparkjsdev/spark'), ('THREE-LICENSE', 'three')]:
            licenses[name] = (deps / package / 'LICENSE').read_text(encoding='utf-8')
        bundle = (ROOT / '_build/spark/spark.bundle.js').read_text(encoding='utf-8')
        spark_script = f'<script>{bundle}</script>'
        if args.sample:
            if args.sample.stat().st_size > 128 * 1024 * 1024:
                parser.error('sample exceeds the viewer input ceiling of 128 MiB')
            sample_data = b64encode(args.sample.read_bytes()).decode('ascii')
    parts = {
        'LICENSE': '<!-- MoonPCD\n' + (ROOT / 'LICENSE').read_text(encoding='utf-8') + '-->',
        'STYLES': (web / 'viewer.css').read_text(encoding='utf-8'),
        'DECODER': DECODER.read_text(encoding='utf-8'),
        'DEMO': b64encode(demo).decode('ascii'),
        'DEMO_AFTER': b64encode(demo_after).decode('ascii'),
        'DENSE_DEMO': b64encode(equipment).decode('ascii'),
        'DEPTH': (web / 'depth.js').read_text(encoding='utf-8'),
        'FULL_EDIT': (web / 'full-edit.js').read_text(encoding='utf-8'),
        'LOD': (web / 'lod.js').read_text(encoding='utf-8'),
        'MESH': (web / 'mesh.js').read_text(encoding='utf-8'),
        'INFER': (web / 'infer.js').read_text(encoding='utf-8'),
        'EDITOR': (web / 'editor.js').read_text(encoding='utf-8'),
        'SPATIAL': (web / 'spatial.js').read_text(encoding='utf-8'),
        'GEOMETRY': (web / 'geometry.js').read_text(encoding='utf-8'),
        'APP': (web / 'viewer.js').read_text(encoding='utf-8'),
        'SPARK': spark_script,
        'SAMPLE': sample_data,
        'SAMPLE_LABEL': escape(args.sample_label),
        'WASM_POLICY': " 'wasm-unsafe-eval'" if args.spark else '',
        'LICENSES': '\n\n'.join(f'{name}\n{escape(body)}' for name, body in licenses.items()),
    }
    html = (web / 'index.html').read_text(encoding='utf-8')
    for key, content in parts.items():
        html = html.replace(f'<!-- {key} -->', content)
    dest = args.output or ROOT / ('_build/moonpcd-spark.html' if args.spark else '_build/moonpcd-viewer.html')
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(html.replace('<!-- ENTRY -->', 'sample' if sample_data else 'road'), encoding='utf-8')
    print(f'{dest} ({dest.stat().st_size:,} bytes, {count:,} road points, {dense_count:,} equipment points)')
    if args.pages:
        PAGES.mkdir(parents=True, exist_ok=True)
        (PAGES / 'index.html').write_text(html.replace('<!-- ENTRY -->', 'road-diff'), encoding='utf-8')
        (PAGES / '.nojekyll').write_bytes(b'')
        for name, body in licenses.items():
            (PAGES / name).write_text(body, encoding='utf-8')
        print(f'Pages artifact: {PAGES}')


if __name__ == '__main__':
    main()
