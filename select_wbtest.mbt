///|
async test "select reorders complete fields and keeps organized point metadata" {
  let source = decode(@fs.read_binary("testdata/mixed_binary.pcd"))
  let selected = source.select_fields(["time", "descriptor", "ring"][:])
  assert_eq(
    (selected.meta.width, selected.meta.height, selected.meta.points),
    (2, 2, 4),
  )
  assert_eq(
    selected.meta.viewpoint().to_owned(),
    source.meta.viewpoint().to_owned(),
  )
  let fields = selected.meta.layout.fields()
  assert_eq(
    fields.iter().map(f => (f.name, f.scalar, f.count, f.offset)).collect(),
    [("time", F64, 1, 0), ("descriptor", F32, 3, 8), ("ring", U16, 1, 20)],
  )
  assert_eq(selected.meta.layout.stride, 22)
  for mode in [Ascii, Binary] {
    let output = decode(encode(selected, mode))
    for point in 0..<source.meta.points {
      assert_eq(output.get(point, "time"), source.get(point, "time"))
      assert_eq(output.get(point, "ring"), source.get(point, "ring"))
      for component in 0..<3 {
        assert_eq(
          output.get(point, "descriptor", component~),
          source.get(point, "descriptor", component~),
        )
      }
    }
  }
}

///|
test "select copies NaN payloads and signed zeros exactly" {
  let schema = layout([("ring", U8, 1), ("v", F32, 2)])
  let vals = [
    Unsigned(7U),
    Single(Float::reinterpret_from_int(0x7fc01234)),
    Single(-0.0F),
  ]
  let source = from_rows(metadata(schema, 1, 1), [vals])
  let selected = source.select_fields(["v"][:])
  assert_eq(selected.records(), source.records()[1:])
  let copy = decode(encode(selected, Binary))
  assert_eq(copy.records(), source.records()[1:])
  assert_eq(
    source.compare(source.select_fields(["ring", "v"][:])).difference_count,
    0,
  )
}

///|
test "select refuses empty, unknown and duplicate field requests" {
  let source = from_rows(metadata(layout([("ring", U8, 1)]), 1, 1), [
    [Unsigned(7U)],
  ])
  for
    (names, expected) in [
      ([], "FIELDS is empty"),
      (["Ring"], "unknown field: Ring"),
      (["ring", "ring"], "duplicate field ring"),
    ] {
    let message = try {
      ignore(source.select_fields(names[:]))
      ""
    } catch {
      Invalid(msg) => msg
      err => raise err
    }
    assert_eq(message, expected)
  }
}
