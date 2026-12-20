# MoonPCD

Read, validate and convert PCD 0.7 point clouds in MoonBit. Compute with XYZ
while keeping ring numbers, timestamps and multi-component descriptors.
The current development target is Linux x86-64 Native, including WSL2.

用 MoonBit 读写 PCD 0.7 点云文件。按名称提取坐标用于计算，转存时保留完整字段、组织结构和视点。
核心库只依赖 MoonBit 标准库，运行时无需 PCL、GPU 或传感器。

## Try the library

The [centroid example](examples/centroid/main.mbt) is a separate package that
imports the [public interface](pkg.generated.mbti). It reads a mixed cloud,
computes a centroid from complete XYZ triples, verifies all packed records
after a binary round trip and constructs a new descriptor cloud from typed rows.

```sh
moon run examples/centroid --target native
moon run examples/centroid --target native -- testdata/reordered_ascii.pcd
```

This is the core pattern inside a function that can raise errors, using
`"czm657/moonpcd" @pcd` in its package imports.

```moonbit
let cloud = @pcd.decode(input_bytes)
let ring = cloud.get(1, "ring")
let last = cloud.get(1, "descriptor", component=2)
let output = @pcd.encode(cloud, Binary)
```

On the mixed sample, `ring` is unsigned 7 and `last` is a Float32 with value 6.
Point and component indexes start at zero. Errors in file data use one-based
point numbers. Use `parse_header` for metadata alone and `validate` to check
both header and payload.

## Build, test and run the CLI

Tested with MoonBit v1.0.0-rc2 on Linux. From the module root run

```sh
moon check --target native
moon build --target native
moon test --target native
python3 tools/check_cli.py
moon run cmd/moonpcd --target native -- info testdata/mixed_binary.pcd
moon run cmd/moonpcd --target native -- check testdata/typed_ascii.pcd
moon run cmd/moonpcd --target native -- convert testdata/mixed_ascii.pcd _build/out.pcd --to binary
```

`convert` requires a new destination path and refuses to replace existing files.
Exit codes are 0 for success, 1 for usage or file errors, 2 for invalid data
and 3 for unsupported features or resource limits.

## Independent PCL validation

The optional C++ adapter uses PCLPointCloud2 to retain all fields. It is
only needed for this test. With the PCL 1.14 development headers, pkg-config,
a C++17 compiler and Python 3, build the native CLI as above, then run

```sh
g++ -std=c++17 -O1 tools/pcl_bridge.cpp -o _build/pcl_bridge $(pkg-config --cflags --libs pcl_io)
python3 tools/check_interop.py
```

The offline suite covers four synthetic schemas × two encodings × two
directions. For a fifth case, download the pinned [PCL bun0 fixture](https://github.com/PointCloudLibrary/pcl/blob/pcl-1.14.0/test/bun0.pcd)
separately. The script verifies its SHA-256 before use.

```sh
curl -fsSL https://raw.githubusercontent.com/PointCloudLibrary/pcl/pcl-1.14.0/test/bun0.pcd -o _build/bun0.pcd
python3 tools/check_interop.py --bun _build/bun0.pcd
```

All 20 cases passed locally with PCL 1.14.0 and MoonBit v1.0.0-rc2 on
Ubuntu 24.04 x86-64. Each case sends the writer's file through the other
reader and compares dimensions, viewpoint, schema and individual values
to the [independent fixtures](testdata/expected.json) or the original bun0
rows. PCL writes ASCII with 17 significant digits to preserve timestamps.
NaNs are compared by position. This evidence covers the listed cases only.

## Compatibility

| Area | Supported behavior |
| --- | --- |
| Layout | PCD .7 or 0.7, ordered declarations, LF or CRLF, optional COUNT and VIEWPOINT |
| Fields | Signed and unsigned 8/16/32-bit integers, Float32 and Float64, positive COUNT. Names are case-sensitive printable ASCII tokens without #, up to 128 bytes |
| Data | One point per nonempty ASCII row or tightly packed little-endian binary. Trailing binary bytes are rejected |
| Precision | Finite floating values preserve signed zero. Binary retains NaN payloads. ASCII preserves NaN positions. Headers and decimal spellings may be normalized |
| Limits | 64 KiB header, 256 fields, 4096 components per point, 64 MiB packed records, 128 MiB file input/output, 1 MiB ASCII row, 128-byte ASCII value |

This early version rejects empty clouds, explicit padding fields, infinity,
packed Float32 rgb/rgba, 64-bit integers and compressed payloads. Binary data
must use little-endian byte order. There is no automatic endianness detection.
The CLI handles regular files. An `info` result alone does not validate records.

The design follows the [PCL PCD file format](https://pointclouds.org/documentation/tutorials/pcd_file_format.html).
The library uses MoonBit core and does not require PCL or a GPU.
