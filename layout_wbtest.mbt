///|
test "mixed fields are tightly packed including unaligned doubles" {
  let spec = layout([
    ("x", F32, 1),
    ("y", F32, 1),
    ("z", F32, 1),
    ("intensity", F32, 1),
    ("ring", U16, 1),
    ("time", F64, 1),
    ("descriptor", F32, 3),
  ])
  assert_eq(spec.fields().length(), 7)
  assert_eq(spec.components, 9)
  assert_eq(spec.stride, 38)
  assert_eq(spec.fields()[5].offset, 18)
  assert_eq(spec.field("descriptor"), Some(spec.fields()[6]))
  assert_eq(spec.field("unknown"), None)
}

///|
test "integer sizes and unfamiliar fields without xyz" {
  let spec = layout([
    ("label", U32, 1),
    ("shift", I32, 1),
    ("bias", I16, 1),
    ("quality", U8, 1),
    ("tag37", I8, 1),
  ])
  assert_eq(spec.stride, 12)
  assert_eq(spec.fields()[4].offset, 11)
}

///|
test "refuse invalid layouts before computing a stride" {
  for
    specs in [
      [("x", I8, 1), ("x", F64, 1)],
      [("a b", U32, 1)],
      [("foo", U8, 0)],
      [("v", I16, 2147483647)],
      [("_", U8, 4)],
      [("rgb", F32, 1)],
      [],
    ] {
    let result = Some(layout(specs)) catch { _ => None }
    assert_true(result is None)
  }
}
