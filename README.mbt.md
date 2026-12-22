# MoonPCD API

`czm657/moonpcd` reads, writes and compares PCD 0.7 in MoonBit. The public library works on bytes and typed point records. File I/O belongs to the caller. The verified consumers use the Linux x86-64 Native backend and the JavaScript backend. The CLI examples target Linux Native, including WSL2.

**Version.** This guide targets `0.1.0`. Use `moon view czm657/moonpcd@0.1.0` to check registry availability. The local ZIP works independently of the registry.

## Add to a MoonBit project

After publication, declare the version in `moon.mod` and the package import in `moon.pkg`. For an example copied into `consumer_test.mbt`, keep `for "test"` on the import. For ordinary package source, omit that suffix.

```text
# moon.mod
import {
  "czm657/moonpcd@0.1.0",
}

# moon.pkg
import {
  "czm657/moonpcd" @moonpcd,
} for "test"
```

For local use, extract the candidate ZIP under `moonpcd/` beside your module and include both paths in a workspace. Keep the same manifest entries.

```text
# moon.work
members = ["moonpcd", "app"]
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
| Compare metadata and typed values | `Cloud::compare`, with `by_name=true` for reordered declarations and `visit_component` for every changed component |
| Stream uncompressed little-endian binary | `parse_stream_header`, `binary_stream`, `binary_statistics`, `binary_comparison` |

The API uses zero-based indexes. `Cloud::compare` matches points by record order. It compares finite floating values bitwise, including signed zero, and matches NaNs at the same component. Binary encodings preserve NaN payloads. ASCII preserves NaN positions. A lossless round trip preserves fields, components, point order, organization and viewpoint under these encoding rules.

Whole-cloud calls accept up to 64 MiB of packed records and 128 MiB of file input or output. Streaming requires uncompressed little-endian binary. The CLI reads up to 1 MiB per block and has been tested with synthetic 1 GiB inputs. For limits, CLI examples, and the independent PCL, ROS 2 and LAS test boundaries, see the [project documentation](https://github.com/czm657/MoonPCD#readme) and [中文快速上手](https://github.com/czm657/MoonPCD/blob/main/docs/quickstart.zh-CN.md).
