# MoonPCD API

`czm657/moonpcd` reads, writes and compares PCD 0.7 in MoonBit. The public library works on bytes and typed point records. File I/O belongs to the caller. The verified consumers use the Linux x86-64 Native backend and the JavaScript backend. The CLI examples target Linux Native, including WSL2.

**Local candidate `0.2.0`.** The published [Mooncakes package](https://mooncakes.io/docs/czm657/moonpcd)
is `0.1.0`. Use the local sources for the filtering and level-of-detail examples below.

## Add to a MoonBit project

Extract the candidate library ZIP into `moonpcd/` beside your application
directory `app/`. You can also put the full source tree there. Each module
has its own `moon.mod` and `moon.pkg`. In their parent directory put the
following in `moon.work` to resolve the dependency locally.

`moon.work`

```text
members = ["moonpcd", "app"]
```

Add the dependency to `app/moon.mod` and the package import to `app/moon.pkg`.
Keep `for "test"` for an example copied into `app/consumer_test.mbt`. For
ordinary package source, omit that suffix.

`app/moon.mod`

```text
name = "example/consumer"
version = "0.1.0"
import {
  "czm657/moonpcd@0.2.0",
}
```

`app/moon.pkg`

```text
import {
  "czm657/moonpcd" @moonpcd,
} for "test"
```

Run the tests from `app/` with the MoonBit toolchain and Node.js installed.

```sh
moon test . --target native
moon test . --target js
```

## Create records, round-trip all encodings and find a change

Copy this test into `consumer_test.mbt` and run `moon test --target native`. It creates two points with a multi-component field, round-trips all three encodings, then locates a change in the second record even with reordered declarations.

```mbt check
///|
test "PCD round trip and named diff" {
  let layout = @moonpcd.layout([
    ("x", F64, 1),
    ("ring", U16, 1),
    ("descriptor", F32, 2),
  ])
  let meta = @moonpcd.metadata(layout, 2, 1)
  let source = @moonpcd.from_row_fn(meta, i => {
    [Real(i.to_double()), Unsigned(7U), Single(0.25), Single(0.5)]
  })
  let encodings : Array[@moonpcd.Encoding] = [Ascii, Binary, BinaryCompressed]
  for encoding in encodings {
    let restored = @moonpcd.decode(@moonpcd.encode(source, encoding))
    assert_eq(restored.records(), source.records())
    assert_eq(restored.get(1, "descriptor", component=1), Single(0.5))
  }
  let reordered = @moonpcd.layout([
    ("ring", U16, 1),
    ("x", F64, 1),
    ("descriptor", F32, 2),
  ])
  let actual = @moonpcd.from_row_fn(@moonpcd.metadata(reordered, 2, 1), i => {
    [
      Unsigned(if i == 1 { 6U } else { 7U }),
      Real(i.to_double()),
      Single(0.25),
      Single(0.5),
    ]
  })
  let result = source.compare(actual, by_name=true, max_details=1)
  assert_true(result.points_compared)
  assert_eq(result.difference_count, 1)
  match result.details[0] {
    Component(point, field, component, Unsigned(before), Unsigned(after)) =>
      assert_eq(
        (point, field.name, component, before, after),
        (1, "ring", 0, 7U, 6U),
      )
    _ => fail("expected the ring change at the second point")
  }
}
```

## Public entry points

| Task | API |
| --- | --- |
| Read metadata or validate all rows | `parse_header`, `validate`, `decode` |
| Build and write point clouds | `layout`, `metadata`, `from_rows`, `from_row_fn`, `from_records`, `encode` |
| Inspect typed values | `Cloud::get`, `Cloud::records`, `Cloud::field_stats` |
| Keep fields or crop a region | `Cloud::select_fields`, `Cloud::crop_box` |
| Edit complete records | `Cloud::filter_points`, `Cloud::append_points` |
| Filter records | `Cloud::filter_range`, `Cloud::voxel_downsample`, `Cloud::radius_filter`, `Cloud::statistical_filter` |
| Compare metadata and typed values | `Cloud::compare`, with `by_name=true` for reordered declarations and `visit_component` for every changed component |
| Stream uncompressed little-endian binary | `parse_stream_header`, `binary_stream`, `binary_statistics`, `binary_comparison` |
| Read ranges or search for neighbors | `binary_file`, `BinaryFile::range`, `BinaryRange::validate`, `nearest_points` |
| Index a binary stream | `BinaryBlock::xyz_bounds`, `lod_builder`, `LodBuilder::finish`, `LodTree::view` |

The API uses zero-based indexes. `Cloud::compare` matches points by record order. It compares finite floating values bitwise, including signed zero, and matches NaNs at the same component. Binary encodings preserve NaN payloads. ASCII preserves NaN positions. A lossless round trip preserves fields, components, point order, organization and viewpoint under these encoding rules.

Whole-cloud calls accept up to 64 MiB of packed records and 128 MiB of file input or output. Streaming requires uncompressed little-endian binary. The CLI reads up to 1 MiB per block and has been tested with synthetic 1 GiB inputs. For limits, CLI examples, and the independent PCL, ROS 2 and LAS test boundaries, see the [project documentation](https://github.com/czm657/MoonPCD#readme) and [中文快速上手](https://github.com/czm657/MoonPCD/blob/main/docs/quickstart.zh-CN.md).

## Point filters

`cloud.filter_range("intensity", 0.0, 1.0)` keeps values inside an inclusive
interval. Set `component=1` for the second component of a vector field.
`BinaryBlock::range_matches` applies the same predicate to a validated block
and returns one flag byte per record. Bounds must be finite and NaNs do not
match. Supported integers and Float32 values widen exactly to Float64.

`cloud.voxel_downsample(0.2)` keeps the first original record in each
origin-aligned, half-open XYZ cell. Cell coordinates use floor, including for
negative positions. It uses space proportional to the input and occupied cells,
accepts up to one million rows, and rejects coordinate-to-size ratios outside
±2^52. No centroid or synthesized attributes are emitted.

`cloud.radius_filter(0.25, 4)` keeps rows with four or more other rows at
distance ≤ 0.25. `cloud.statistical_filter(8, 1.0)` keeps rows whose mean
distance to eight other rows is at most the global mean plus one sample
standard deviation. Its neighbor count is 1–64. Both use a balanced 3D tree
and exact searches under their floating-point arithmetic. Tree construction
uses O(n log² n) sorting and O(n) working space. Both reject inputs above
200,000 rows or queries exceeding 20 million total tree-node visits.
Coincident rows count as distinct neighbors. XYZ rows containing NaN are
skipped by all three spatial filters.

All filters preserve the original record order, component bits and viewpoint.
A count change flattens the output to HEIGHT 1. An empty result is rejected.
Clouds use the existing 64 MiB resident record limit. In a large binary
workflow combine `BinaryFile::range`, `BinaryRange::validate` and
`BinaryBlock::range_matches` to filter in blocks.

The first three points below lie in the same unit voxel and within 0.25
of one another. The last point is isolated. The tests compare entire
records, including a signed zero in a custom Float64 field.

```mbt check
///|
test "filter a cluster without rounding its attributes" {
  let layout = @moonpcd.layout([
    ("x", F32, 1),
    ("y", F32, 1),
    ("z", F32, 1),
    ("time", F64, 1),
  ])
  let source = @moonpcd.from_rows(@moonpcd.metadata(layout, 4, 1), [
    [Single(-1), Single(0), Single(0), Real(-0.0)],
    [Single(-0.875), Single(0), Single(0), Real(1.0000000000000002)],
    [Single(-0.75), Single(0), Single(0), Real(2)],
    [Single(4), Single(0), Single(0), Real(3)],
  ])
  let cluster = source.records()[:3 * layout.stride]
  assert_eq(source.filter_range("time", 0, 2).records(), cluster)
  assert_eq(source.radius_filter(0.25, 2).records(), cluster)
  assert_eq(source.statistical_filter(2, 1).records(), cluster)
  let cells = source.voxel_downsample(1)
  assert_eq(cells.meta.points, 2)
  assert_eq(cells.get(0, "x"), Single(-1))
  assert_eq(cells.get(1, "x"), Single(4))
}
```

## Spatial levels of detail

Use `BinaryBlock::xyz_bounds` and `SpatialBounds::union` to find the full XYZ
extent of a binary stream. Create a `LodBuilder` with `lod_builder`, feed a
second pass of validated blocks in source point order, and call
`LodBuilder::finish` with the expected point count. NaNs in coordinates are
skipped. The octree keeps the first complete original record per occupied
voxel. The builder coarsens the voxel size if it hits its sample budget.

`LodTree::view` takes a point budget and a callback that scores each node's
`SpatialBounds`. Return a negative value to cull its subtree, zero to draw
its representative, or a positive value to refine in descending priority.
The result carries strictly increasing original indexes and unchanged packed
records. Queries do not revisit the source. Build storage is capped at
262,144 records and 32 MiB of record bytes plus O(samples) index metadata.
Each view can return up to 8 MiB of records. Use the original stream for
exact full-file edits and statistics.

This tiny input keeps two validated blocks in memory. A file-backed caller
can reread the blocks in order after computing the bounds. Here the view
skips nodes entirely to the left of the origin. The two selected points
belong to different blocks and retain their original zero-based indexes.

```mbt check
///|
test "select original records from a two-block spatial index" {
  let layout = @moonpcd.layout([
    ("x", F32, 1),
    ("y", F32, 1),
    ("z", F32, 1),
    ("tag", U32, 1),
  ])
  let source = @moonpcd.from_rows(@moonpcd.metadata(layout, 4, 1), [
    [Single(-2), Single(0), Single(0), Unsigned(7U)],
    [Single(2), Single(0), Single(0), Unsigned(4294967295U)],
    [Single(-1), Single(0), Single(0), Unsigned(8U)],
    [Single(1), Single(0), Single(0), Unsigned(9U)],
  ])
  let bytes = @moonpcd.encode(source, Binary)
  let header = @moonpcd.parse_stream_header(bytes)
  let file = @moonpcd.binary_file(header, bytes.length().to_int64())
  let start = file.data_offset
  let split = start + 2 * layout.stride
  let a = file.range(0, 2).validate(bytes[start:split])
  let b = file.range(2, 2).validate(bytes[split:])
  let bounds = a.xyz_bounds().unwrap().union(b.xyz_bounds().unwrap())
  let builder = @moonpcd.lod_builder(layout, bounds, 4)
  builder.add(a)
  builder.add(b)
  let tree = builder.finish(file.meta.points)
  let view = tree.view(4, box => {
    let (x, _, _) = box.max
    if x < 0 {
      -1.0
    } else {
      1.0
    }
  })
  assert_eq(view.indexes.length(), 2)
  assert_eq((view.indexes[0], view.indexes[1]), (1, 3))
  let expected = source.filter_points([1, 3][:], keep=true)
  assert_eq(view.records[:], expected.records())
}
```
