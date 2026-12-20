///|
async test "compare ASCII and binary across four schemas" {
  for name in ["xyz", "mixed", "typed", "reordered"] {
    let expected = decode(@fs.read_binary("testdata/\{name}_ascii.pcd"))
    let actual = decode(@fs.read_binary("testdata/\{name}_binary.pcd"))
    let result = expected.compare(actual)
    assert_true(result.points_compared)
    assert_eq(result.difference_count, 0)
    assert_true(result.details.is_empty())
  }
}

///|
test "compare multiple components with signed zero and NaN payloads" {
  let meta = metadata(layout([("v", F32, 3), ("t", F64, 2)]), 1, 1)
  let expected = from_rows(meta, [
    [
      Single(-0.0F),
      Single(Float::reinterpret_from_int(0x7fc00001)),
      Single(3.0F),
      Real(0x7ff8000000000001UL.reinterpret_as_double()),
      Real(1.0000000000000002),
    ],
  ])
  let actual = from_rows(meta, [
    [
      Single(0.0F),
      Single(Float::reinterpret_from_int(0x7fc00002)),
      Single(4.0F),
      Real(0xfff8000000000002UL.reinterpret_as_double()),
      Real(1.0),
    ],
  ])
  assert_eq(
    expected.compare(decode(encode(expected, Ascii))).difference_count,
    0,
  )
  let result = expected.compare(actual, max_details=2)
  assert_eq(result.difference_count, 3)
  assert_eq(result.details.length(), 2)
  guard result.details[0] is Component(0, _, 0, Single(x), Single(y)) else {
    fail("expected the signed zero change first")
  }
  assert_eq(x.reinterpret_as_uint(), 0x80000000U)
  assert_eq(y.reinterpret_as_uint(), 0U)
  guard result.details[1] is Component(0, field, 2, Single(3.0F), Single(4.0F)) else {
    fail("expected the descriptor change second")
  }
  assert_eq(field.name, "v")
  let summary = expected.compare(actual, max_details=0)
  assert_eq(summary.difference_count, 3)
  assert_true(summary.details.is_empty())
}

///|
test "metadata changes do not hide comparable point changes" {
  let schema = layout([("ring", U8, 1)])
  let expected = from_rows(metadata(schema, 2, 1), [
    [Unsigned(7U)],
    [Unsigned(8U)],
  ])
  let actual_meta = metadata(schema, 1, 2, viewpoint=[1, 0, 0, 1, 0, 0, 0])
  let actual = from_rows(actual_meta, [[Unsigned(7U)], [Unsigned(9U)]])
  let result = expected.compare(actual)
  assert_true(result.points_compared)
  assert_eq(result.difference_count, 3)
  assert_true(result.details[0] is Shape((2, 1), (1, 2)))
  assert_true(result.details[1] is Viewpoint(0, 0.0, 1.0))
  assert_true(
    result.details[2] is Component(1, _, 0, Unsigned(8U), Unsigned(9U)),
  )
  let short = from_rows(metadata(schema, 1, 1), [[Unsigned(0U)]])
  let result = expected.compare(short)
  assert_false(result.points_compared)
  assert_eq(result.difference_count, 1)
}

///|
test "ordered declarations report changed and missing fields without point comparisons" {
  let a = layout([("id", U8, 1), ("v", I8, 2), ("flag", I8, 1)])
  let b = layout([("v", U8, 2), ("id", I8, 1)])
  let expected = from_rows(metadata(a, 1, 1), [
    [Unsigned(1U), Signed(2), Signed(3), Signed(4)],
  ])
  let actual = from_rows(metadata(b, 1, 1), [
    [Unsigned(3U), Unsigned(2U), Signed(1)],
  ])
  let result = expected.compare(actual)
  assert_false(result.points_compared)
  assert_eq(result.difference_count, 3)
  guard result.details[0] is FieldDeclaration(0, Some(x), Some(y)) else {
    fail("expected differing declarations")
  }
  assert_eq((x.name, x.scalar, x.count), ("id", U8, 1))
  assert_eq((y.name, y.scalar, y.count), ("v", U8, 2))
  assert_true(result.details[1] is FieldDeclaration(1, Some(_), Some(_)))
  assert_true(result.details[2] is FieldDeclaration(2, Some(_), None))
}

///|
test "both encodings preserve signed zero in the viewpoint" {
  let schema = layout([("ring", U8, 1)])
  let meta = metadata(schema, 1, 1, viewpoint=[-0.0, 0, 0, 1, 0, 0, 0])
  let expected = from_rows(meta, [[Unsigned(7U)]])
  for mode in [Ascii, Binary] {
    let actual = decode(encode(expected, mode))
    assert_eq(
      actual.meta.viewpoint()[0].reinterpret_as_uint64(),
      0x8000000000000000UL,
    )
    assert_eq(expected.compare(actual).difference_count, 0)
  }
}

///|
test "named comparison must use offsets even when the raw bytes are equal" {
  let expected = from_rows(
    metadata(layout([("a", U8, 1), ("b", U8, 1)]), 1, 1),
    [[Unsigned(7U), Unsigned(6U)]],
  )
  let actual = from_rows(metadata(layout([("b", U8, 1), ("a", U8, 1)]), 1, 1), [
    [Unsigned(7U), Unsigned(6U)],
  ])
  assert_eq(expected.records(), actual.records())
  assert_false(expected.compare(actual).points_compared)
  let result = expected.compare(actual, by_name=true)
  assert_true(result.points_compared)
  assert_eq(result.difference_count, 2)
  guard result.details[0] is Component(0, field, 0, Unsigned(7U), Unsigned(6U)) else {
    fail("expected a to differ")
  }
  assert_eq(field.name, "a")
  let reordered = expected.select_fields(["b", "a"][:])
  assert_eq(expected.compare(reordered, by_name=true).difference_count, 0)
}

///|
test "named comparison still reports missing, extra, type and COUNT differences" {
  let expected = from_rows(
    metadata(layout([("tag", U8, 1), ("ring", U8, 1), ("v", U8, 2)]), 1, 1),
    [[Unsigned(1U), Unsigned(2U), Unsigned(3U), Unsigned(4U)]],
  )
  let actual = from_rows(
    metadata(layout([("v", U8, 1), ("tag", I8, 1), ("extra", U8, 1)]), 1, 1),
    [[Unsigned(3U), Signed(1), Unsigned(2U)]],
  )
  let result = expected.compare(actual, by_name=true)
  assert_false(result.points_compared)
  assert_eq(result.difference_count, 4)
  guard result.details[0] is FieldDeclaration(0, Some(tag1), Some(tag2)) else {
    fail("expected a type mismatch")
  }
  assert_eq(
    (tag1.name, tag1.scalar, tag2.name, tag2.scalar),
    ("tag", U8, "tag", I8),
  )
  assert_true(result.details[1] is FieldDeclaration(1, Some(_), None))
  guard result.details[2] is FieldDeclaration(2, Some(v1), Some(v2)) else {
    fail("expected a COUNT mismatch")
  }
  assert_eq((v1.name, v1.count, v2.name, v2.count), ("v", 2, "v", 1))
  assert_true(result.details[3] is FieldDeclaration(2, None, Some(_)))
  assert_eq(
    expected.compare(actual, by_name=true, max_details=0).difference_count,
    4,
  )
}
