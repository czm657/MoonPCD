# MoonPCD

Read, validate, convert and compare PCD 0.7 in MoonBit. ASCII, binary and LZF
`binary_compressed` share a typed data model. Check what changed after a
conversion, or extract fields such as ring numbers, timestamps and descriptors.

用 MoonBit 读写和比较 PCD 0.7 点云文件。按名称提取坐标用于计算，转存时保留完整字段、组织结构和视点。
核心库只依赖 MoonBit 标准库，运行时无需 PCL、GPU 或传感器。

**Local candidate `0.2.0`.** Use the [local workspace instructions](README.mbt.md#add-to-a-moonbit-project)
for binary ranges, point edits, filters, nearest neighbors and spatial levels
of detail. [Mooncakes](https://mooncakes.io/docs/czm657/moonpcd) carries
the earlier `0.1.0` release. The CLI targets Linux x86-64 Native, including
WSL2. The library examples also run in a JavaScript consumer.

本地候选版为 `0.2.0`。新接口请通过本地工作区接入。Mooncakes 上的 `0.1.0`
和当前在线演示仍对应较早的版本。

[中文快速上手](docs/quickstart.zh-CN.md) · [Library API and install guide](README.mbt.md) · [CLI](#build-test-and-run-the-cli)

- [大文件空间索引](docs/persistent-index.zh-CN.md)说明如何保存 `.mpcidx` 并在重新打开点云后复用。
- [已对齐点云的几何比较](docs/geometry-comparison.zh-CN.md)演示如何比较点数、点序不同的两份点云，查看双向距离和原始点号。

## Start with a synthetic file

With MoonBit installed, run these commands from the repository or an extracted
candidate ZIP. `diff` reports `point 2 ring: expected 7, actual 6` and returns 4.

```sh
moon run cmd/moonpcd --target native -- info testdata/mixed_binary.pcd
moon run cmd/moonpcd --target native -- diff testdata/mixed_binary.pcd testdata/changed.pcd
```

The library and viewer use the same comparison rules. The checked API
example round-trips all three encodings and locates a changed component
after the fields were reordered. [API example](README.mbt.md#create-records-round-trip-all-encodings-and-find-a-change)

## ROS 2 PointCloud2

The [optional ROS 2 bridge](https://github.com/czm657/MoonPCD/tree/main/integrations/ros2) converts PointCloud2
records to and from MoonPCD. The offline example uses rosbags to read and
write Humble CDR with a separate JSON file for ROS header metadata.

## Offline 3D viewer

From the Git repository, run `python3 integrations/viewer/build.py` and open
`_build/moonpcd-viewer.html` in your browser. The viewer embeds MoonPCD's
JavaScript decoder, a synthetic road scene and an equipment scene. Open a local PCD, color points
by a field and inspect the original records by clicking on the cloud. Open a
before/after pair to highlight changed points and inspect both values using
MoonPCD's field-name-aware comparison. WebGL2 provides depth-tested points,
adjustable depth-edge shading and visible-point picking, with a Canvas fallback.
For a single little-endian binary file with more than 64 MiB of records,
the local viewer reads a sampled overview. Enter a one-based point number
to inspect a contiguous window of records, including the selected point.
Only the header, file length and previewed records are checked. Use the CLI
for full validation or comparison of large files.
Enable **随视图加载空间细节** for a single cloud to build an in-memory spatial
index in a separate worker. Turning or zooming refines the visible part of the
view from stored original records. The initial scan, memory budgets, and
editing behavior are described in the [LOD viewer guide](integrations/viewer/README.md#空间细节-lod).
To review a `diff-dir --jsonl` report, choose **比较 PCD** in the locally
built viewer and supply both binary files and the report. Selecting a
component verifies both values at the original point number. The viewer
compares only the loaded window. **聚焦定位点** searches that window without
reading more data. To find neighbors outside the window, choose
**查找全文件近邻**. This scans the after-file in blocks the first time,
retains the winning records and fetches their counterparts from the before-file. The viewer
compares only those records. Subsequent searches on the same open file
can skip distant blocks using in-memory bounds.
The [online demo](https://czm657.github.io/MoonPCD/) shows the earlier
synthetic road diff. Build this candidate locally for report navigation,
point editing, filtering and spatial detail. The viewer is included in the
full source tree and excluded from the library ZIP.

## Batch point edits

Open a single cloud in the locally built viewer. Click or box-select points,
use Shift to add to the selection or Alt to subtract, then remove or keep
the selection. Import compatible PCD files or paste complete rows to append
points. Undo and redo are available before exporting a new binary PCD.
The local viewer offers preview selection and **框选全部原始点**. The latter
freezes the camera and viewport at the start of the drag, scans all source
records, and reports preview and full counts before confirmation. It includes
occluded records projected inside the rectangle. **滤波** offers component
ranges, voxel downsampling, and radius and statistical outlier removal.
See the [viewer editing and filtering guide](integrations/viewer/README.md#框选和滤波)
for limits and validation.

For library users, `cloud.filter_points([2, 0, 2][:])` drops original
zero-based points 0 and 2 once each. Add `keep=true` to retain those points
in original order. `cloud.append_points(other)` aligns fields by name,
requires identical types and counts, and appends complete records without
registration or deduplication. Changes in point count flatten the cloud
to one row and retain the first viewpoint. Resident clouds are limited
to 64 MiB of records. For larger binary sources, `file.header_for_points(n)`
builds a new flat header for use with unchanged record slices. The caller
must supply and check the matching payload.

## LAS point clouds

The optional [MoonLAS integration](https://github.com/czm657/MoonPCD/tree/main/integrations/moonlas) is a separate
MoonBit consumer of the public API. Export a LAS survey to PCD, crop the cloud,
then recover the selected original LAS records with their projection metadata
and extra bytes. The core module has no MoonLAS dependency.

用 [LAS 裁剪示例](https://github.com/czm657/MoonPCD/tree/main/integrations/moonlas) 可从四个合成点中选出两个，
核对导出前后的原始点记录、投影信息和附加属性。

## Try the library

Run `python3 tools/check_package.py` with MoonBit, Python and Node.js installed
to audit the local library ZIP and run the API examples in a clean Native and
JS consumer. The [filter](README.mbt.md#point-filters) and
[spatial index](README.mbt.md#spatial-levels-of-detail) tests check the
selected records against the original bytes.
The script also runs the CLI and centroid examples, then copies the standalone
neighbors application out of the extracted package and tests it as a sibling module.
This works offline with the tools installed. For a trusted full source ZIP
produced by the viewer's `check_source.py`, use
`python3 tools/check_package.py --source-zip path/to/source.zip`. This builds
the library in a temporary workspace outside the checkout, avoiding parent
Git ignore rules when the snapshot is stored under `_build/`. Add
`--save-package _build/czm657-moonpcd-0.2.0.zip` to keep the verified
library ZIP. The destination directory must exist and the file must be new.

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

When importing from an indexed source, `@pcd.from_row_fn(meta, i => ...)`
packs each row before requesting the next zero-based index. A producer may
reuse one row array. The packed cloud still occupies memory and has the same
size limit as `from_rows`.

On the mixed sample, `ring` is unsigned 7 and `last` is a Float32 with value 6.
Point and component indexes start at zero. Errors in file data use one-based
point numbers. Use `parse_header` for metadata alone and `validate` to check
both header and payload.

Compare two decoded clouds with `Cloud::compare`. This works with clouds
created by `from_rows` and with all three file encodings.

```moonbit
let expected = @pcd.decode(source_bytes)
let actual = @pcd.decode(converted_bytes)
let result = expected.compare(actual, max_details=5)
let equal = result.difference_count == 0
```

`Comparison.details` contains structured `Difference` entries with zero-based
indexes and the expected value before the actual value. The default is 20
details. Set `max_details=0` to get counts without retaining any entries.
Set `visit_component` to receive the point index, expected field and component
index for every changed component regardless of the retained detail limit.
`points_compared` indicates whether the point counts and field declarations
allowed a point-by-point comparison. Set `by_name=true` to align fields by
name even when their declarations are reordered.

Use `Cloud::select_fields` to create a cloud with complete fields in the
requested order. The returned cloud keeps the source dimensions, viewpoint,
point order and component bits.

```moonbit
let cloud = @pcd.decode(input_bytes)
let sensor_fields = cloud.select_fields(["time", "ring", "descriptor"][:])
let output = @pcd.encode(sensor_fields, Binary)
```

Use `cloud.field_stats("descriptor")` to get one `ComponentStats` entry
per descriptor component. It reports finite and NaN counts and optional
minimum and maximum bounds.

Use `cloud.crop_box((-1.0, 1.0, 2.0), (0.125, 2.0, 3.0))` to keep
points in an inclusive XYZ box. The two tuples specify the minimum and
maximum coordinates respectively.

## Build, test and run the CLI

The CI toolchain is pinned to MoonBit v1.0.0-rc3 on Linux. From the module root run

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
Its output modes are `ascii`, `binary` and `binary_compressed`.

```sh
moon run cmd/moonpcd --target native -- convert testdata/mixed_binary.pcd _build/mixed-compressed.pcd --to binary_compressed
moon run cmd/moonpcd --target native -- diff testdata/mixed_binary.pcd _build/mixed-compressed.pcd
```

### Verify a conversion with `diff`

```sh
_build/native/debug/build/cmd/moonpcd/moonpcd.exe diff testdata/mixed_binary.pcd testdata/mixed_ascii.pcd
_build/native/debug/build/cmd/moonpcd/moonpcd.exe diff testdata/mixed_binary.pcd testdata/changed.pcd --limit 5
```

The first comparison prints `equal: 4 points` and exits with 0. The second
prints the changed ring number and exits with 4.

```text
point 2 ring: expected 7, actual 6
differences: 1 (shown 1)
```

`diff` validates both inputs and compares dimensions, the seven viewpoint
values, field names, types, counts and order, and each point component in
record order. It ignores encoding, header spelling and whitespace. Finite
floating values are compared bit for bit, including signed zero. NaNs at the
same component compare equal, regardless of sign or payload. If point counts
or ordered field declarations differ, the comparison reports metadata and
declaration differences and skips point values.

Use `--by-name` when another tool has reordered fields. The comparison aligns
case-sensitive names and requires matching types and component counts. It
reports missing, additional and incompatible declarations. If any declaration
is incompatible, point values are skipped. Dimensions, viewpoint and point
order are compared as usual.

```sh
moon run cmd/moonpcd --target native -- select testdata/changed.pcd _build/changed-reordered.pcd ring x y z intensity time descriptor
moon run cmd/moonpcd --target native -- convert _build/changed-reordered.pcd _build/changed-compressed.pcd --to binary_compressed
_build/native/debug/build/cmd/moonpcd/moonpcd.exe diff testdata/mixed_binary.pcd _build/changed-compressed.pcd --by-name --limit 5
```

This isolates the same ring change at point 2 after reordering and compression.

The command prints up to 20 differences by default. Use `--limit N` to change
the limit or `--limit 0` for a summary. The total always counts every
comparable difference. Point numbers and field declaration positions start
at one. Component and viewpoint indexes start at zero. Results go to stdout,
and input errors go to stderr with the failing path.

| Exit code | Meaning |
| --- | --- |
| 0 | Success, or equal clouds for `diff` |
| 1 | Usage or file error |
| 2 | Invalid PCD data, field request or box bounds |
| 3 | Unsupported feature or resource limit |
| 4 | Both inputs are valid and `diff` found differences |

### Validate a directory with `check-dir`

`check-dir DIR` recursively validates `.pcd` files (case-insensitive extension)
in relative path order and continues after individual failures. It reports
failed entries and a summary. Add `--jsonl` for one record per candidate or
directory error, followed by a summary with counts and `exit_code`. Directory
symlinks inside the root are not traversed. A symlink or special file with a
PCD extension is reported as a read error.

See the [batch validation examples and exit codes](docs/quickstart.zh-CN.md#目录批量校验).

### Compare two directories with `diff-dir`

`diff-dir EXPECTED_DIR ACTUAL_DIR` pairs files by case-sensitive relative
paths. It reports missing and extra files, input failures, and schema or value
differences. Strict comparison is the default. Use `--by-name` to align
reordered fields and `--limit N` to control the number of details per pair.
Add `--jsonl` for file records and a final summary. The CLI indexes paths
and processes one pair at a time. Two binary inputs are streamed, and an
unpaired binary file is validated by block.

See the [batch comparison example and output fields](docs/quickstart.zh-CN.md#目录批量比对).

### Export selected fields

```sh
moon run cmd/moonpcd --target native -- select testdata/mixed_binary.pcd _build/sensors.pcd time ring descriptor
```

This produces a four-point, organized cloud without XYZ. The file keeps
`descriptor` as a three-component field. The command keeps the input encoding
and requires a new destination path. Names are case-sensitive. Missing and
duplicate names are errors. Binary output
preserves NaN payloads, and ASCII output preserves NaN positions.

### Inspect value ranges and missing values

```sh
moon run cmd/moonpcd --target native -- stats testdata/reordered_binary.pcd z ring
```

```text
z F32 finite=1 nan=1 min=2 max=2
ring U16 finite=2 nan=0 min=0 max=255
```

Omit field names to summarize every field in file order. Multi-component
fields get one line per component with zero-based indexes. An all-NaN
component reports `min=n/a max=n/a`. The command validates the full input
before computing statistics and works with both encodings.

### Crop to an XYZ region

```sh
moon run cmd/moonpcd --target native -- crop testdata/mixed_binary.pcd _build/region.pcd --box -1 1 2 0.125 2 3
```

This keeps two of the four sample points. Supply bounds in the order
`XMIN YMIN ZMIN XMAX YMAX ZMAX`. The box includes its boundary and uses the
stored coordinates. Each of the `x`, `y` and `z` fields must have a single
component. Points with any NaN coordinate are skipped.

The output keeps the input encoding, viewpoint, all fields and the retained
points' relative order. Its height is 1 and its width is the retained point
count. The destination must be new. A box that selects no points exits
with code 3 and leaves no output file.

## Independent PCL validation

The optional C++ adapter uses PCLPointCloud2 to retain all fields. It is
only needed for this test. With the PCL 1.14 development headers, pkg-config,
a C++17 compiler and Python 3, build the native CLI as above, then run

```sh
g++ -std=c++17 -O1 tools/pcl_bridge.cpp -o _build/pcl_bridge $(pkg-config --cflags --libs pcl_io)
python3 tools/check_interop.py
```

The offline suite covers four synthetic schemas × three encodings × two
directions. For a fifth case, download the pinned [PCL bun0 fixture](https://github.com/PointCloudLibrary/pcl/blob/pcl-1.14.0/test/bun0.pcd)
separately. The script verifies its SHA-256 before use.

```sh
curl -fsSL https://raw.githubusercontent.com/PointCloudLibrary/pcl/pcl-1.14.0/test/bun0.pcd -o _build/bun0.pcd
python3 tools/check_interop.py --bun _build/bun0.pcd
```

All 30 cases passed locally with PCL 1.14.0 and MoonBit v1.0.0-rc2 on
Ubuntu 24.04 x86-64. Each case sends the writer's file through the other
reader and compares dimensions, viewpoint, schema and individual values
to the [independent fixtures](testdata/expected.json) or the original bun0
rows. PCL writes ASCII with 17 significant digits to preserve timestamps.
NaNs are compared by position. This evidence covers the listed cases only.

In a separate boundary probe with one UInt8 field and one, two or three
distinct records, PCL 1.14.0 read MoonPCD's compressed output but failed
to write compressed output itself. It wrote the four-, eight- and
32-record variants and read MoonPCD's corresponding outputs.

## Benchmark

See the [reproducible benchmark](docs/benchmark.md) for all three encodings
at 100,000 and 1,000,000 points, and the [large binary streaming benchmark](docs/stream-benchmark.zh-CN.md)
for 100 MiB and 1 GiB files.

## Stream uncompressed binary files

`info`, `check`, `check-dir` and `stats` accept large little-endian `DATA binary`
files. Validation runs in record-aligned blocks of at most 1 MiB. It checks
the exact payload length and rejects infinity, with the original point
number in the error. `diff` and `diff-dir` stream when both inputs are binary, with strict
and `--by-name` comparison and up to 10,000 retained details for large files.
Mixed-encoding comparisons, `convert`, `crop` and `select`
retain the whole-cloud limits.

Library callers can parse a prefix of up to 65,537 bytes with
`parse_stream_header`, then call `binary_stream(header)`. Starting at
`header.data_offset`, read `stream.next_size()` bytes and pass the view to
`stream.consume`. A returned block exposes records and typed fields. Drop
blocks after use. When `next_size()` returns zero, probe for EOF and call
`stream.finish(eof=...)`. File I/O remains the caller's responsibility.
Point counts fit signed 32-bit integers. Payload lengths use signed 64-bit
integers. The whole-cloud parser and constructors retain their limits.
For selected field statistics, create `binary_statistics(header.meta, names)`,
call `add` on each validated block, then use `finish` after verifying EOF.
For comparisons, `binary_comparison` checks the declarations and accepts
aligned block pairs when their points are comparable. Its result reports a
64-bit difference count. Drain and verify both streams even if the declarations
prevent point-by-point comparison.

## Read a range of binary records

Parse the header with `parse_stream_header`, then call
`binary_file(header, file_size)` with the total byte length including the
header. For `file.range(first_point, points)`, use a zero-based first point
and a positive record count. Read `range.byte_count` bytes at the absolute
`range.offset` (both Int64) and pass the resulting byte view to
`range.validate`. The returned `BinaryBlock` exposes the original first
point and block-local field access. For up to 64 MiB of records,
`block.as_cloud()` borrows the validated bytes as a one-row cloud with
the default viewpoint. A local comparison at index `i` corresponds to CLI
point number `block.first_point + i + 1`. Split large reads on record boundaries.
Checking one range leaves the rest of the payload unverified.

## Find neighbors across binary blocks

The [Native neighbors example](examples/neighbors/README.md) is a separate
MoonBit module. It reads file ranges with the standard library and passes
them to MoonPCD's public API. Its `moon.work` resolves the `0.2.0`
dependency to the current local sources.

```sh
moon -C examples/neighbors build . --target native --release
app=examples/neighbors/_build/native/release/build/example/neighbors/neighbors.exe
"$app" testdata/mixed_binary.pcd 2 2 4
python3 tools/check_neighbors.py --app "$app"
```

Here `2` is the requested neighbor count, followed by source points 2 and 4.
Both JSON lines include `"neighbors":[2,4]`. The example uses one-based
point numbers, like a CLI report. The first query scans every record and
builds block bounds. Later queries in the same process reuse those bounds.
Keep the input unchanged during the run. Check the exit status even if an
earlier query already returned a result.

Create `nearest_points((x, y, z), anchor, limit)` with the finite coordinates
of a zero-based source point and a limit of 1–8,192 including that point.
Pass disjoint, validated blocks of the same cloud to `query.add(block)`.
For a full search cover all records. The query keeps a bounded heap and
returns the selected point numbers in source order via `query.indexes()`.
Distances use the stored XYZ coordinates. The anchor wins ties, then the
lower source index. Rows with a NaN coordinate are skipped.

`add` returns optional XYZ bounds for each block. Store them with the exact
source and range if you plan to query it again. In a fresh query, skip
blocks with no finite XYZ or where `query.may_match(bounds)` returns false.
Equal-distance blocks remain eligible. Rebuild bounds after changing the
file or its point order. The caller is responsible for block coverage and
cache validity.

When seeking individual records is expensive, pass
`keep_records=source.meta.layout` to `nearest_points`. After the scan,
`query.records()` returns a snapshot of the selected records in the same
order as `query.indexes()`, with their original binary fields intact.
This mode requires the same field layout in every block and caps
`limit × stride` at 8 MiB. Omitting the option keeps only point numbers
and distances. Calling `records()` in that mode raises an error.

## Compatibility

| Area | Supported behavior |
| --- | --- |
| Layout | PCD .7 or 0.7, ordered declarations, LF or CRLF, optional COUNT and VIEWPOINT |
| Fields | Signed and unsigned 8/16/32-bit integers, Float32 and Float64, positive COUNT. Names are case-sensitive printable ASCII tokens without #, up to 128 bytes |
| Data | ASCII, tightly packed little-endian binary, and PCL-compatible LZF `binary_compressed` read/write. Trailing binary bytes are rejected |
| Precision | Finite floating values preserve signed zero. Binary retains NaN payloads. ASCII preserves NaN positions. Headers and decimal spellings may be normalized |
| Limits | 64 KiB header, 256 fields, 4096 components per point, 64 MiB packed records and 128 MiB input/output for whole-cloud operations, 1 MiB ASCII row, 128-byte ASCII value |

This early version rejects empty clouds, explicit padding fields, infinity,
packed Float32 rgb/rgba and 64-bit integers. Binary data
must use little-endian byte order. There is no automatic endianness detection.
The CLI handles regular files. An `info` result alone does not validate records.

The design follows the [PCL PCD file format](https://pointclouds.org/documentation/tutorials/pcd_file_format.html).
Compressed I/O uses an independent MoonBit implementation of the
[raw LZF block format](https://docs.racket-lang.org/lzf/index.html).
The reader validates the size words before allocating the decompression buffer.
The writer groups components by field as required by PCD and emits literal
blocks and backward matches. Incompressible inputs may grow slightly.
The library uses MoonBit core and does not require PCL or a GPU.

## License

MoonPCD is licensed under the [MIT License](LICENSE). This covers the core
library, CLI, examples, and the MoonPCD code in `integrations/`.
Third-party dependencies retain their own licenses.

MoonPCD 的核心库、命令行工具、示例和集成代码均采用 [MIT 许可证](LICENSE)。
第三方依赖沿用各自的许可证。分发含 MoonLAS 的程序时，请同时保留
[MoonLAS 的版权和许可声明](https://github.com/czm657/MoonPCD/tree/main/integrations/moonlas)。
