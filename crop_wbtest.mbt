///|
async test "crop keeps complete noncontiguous records on inclusive boundaries" {
  let source = decode(@fs.read_binary("testdata/mixed_binary.pcd"))
  let cropped = source.crop_box((-1, 1, 2), (0.125, 2, 3))
  assert_eq(
    (cropped.meta.width, cropped.meta.height, cropped.meta.points),
    (2, 1, 2),
  )
  assert_eq(
    cropped.meta.viewpoint().to_owned(),
    source.meta.viewpoint().to_owned(),
  )
  assert_eq(
    cropped.meta.layout.fields().to_owned(),
    source.meta.layout.fields().to_owned(),
  )
  let stride = source.meta.layout.stride
  assert_eq(cropped.records()[:stride], source.records()[stride:2 * stride])
  assert_eq(cropped.records()[stride:], source.records()[3 * stride:])
}

///|
test "crop accepts reordered numeric coordinates and preserves non-coordinate NaNs" {
  let schema = layout([
    ("z", F64, 1),
    ("v", F32, 1),
    ("x", U32, 1),
    ("y", I8, 1),
  ])
  let attribute = Single(Float::reinterpret_from_int(0x7fc01234))
  let cloud = from_rows(metadata(schema, 3, 1), [
    [Real(-0.0), attribute, Unsigned(4294967295U), Signed(-128)],
    [Real(@double.not_a_number), attribute, Unsigned(4294967295U), Signed(-128)],
    [Real(0.0), attribute, Unsigned(4294967294U), Signed(-128)],
  ])
  let cropped = cloud.crop_box((4294967295.0, -128, 0), (4294967295.0, -128, 0))
  assert_eq(cropped.meta.points, 1)
  assert_eq(cropped.records(), cloud.records()[:schema.stride])
}

///|
async test "crop rejects empty results, invalid boxes and missing coordinates" {
  let cloud = decode(@fs.read_binary("testdata/mixed_ascii.pcd"))
  let reversed = try {
    ignore(cloud.crop_box((2, 0, 0), (1, 1, 1)))
    ""
  } catch {
    Invalid(msg) => msg
    err => raise err
  }
  assert_true(reversed.has_prefix("crop: x minimum"))
  let nonfinite = try {
    ignore(cloud.crop_box((0, @double.not_a_number, 0), (1, 1, 1)))
    ""
  } catch {
    Invalid(msg) => msg
    err => raise err
  }
  assert_eq(nonfinite, "crop: y bounds must be finite")
  let empty = try {
    ignore(cloud.crop_box((99, 99, 99), (100, 100, 100)))
    ""
  } catch {
    Unsupported(msg) => msg
    err => raise err
  }
  assert_eq(empty, "crop: no points inside the box")
  let projected = cloud.select_fields(["x", "y", "ring"][:])
  let missing = try {
    ignore(projected.crop_box((0, 0, 0), (1, 1, 1)))
    ""
  } catch {
    Invalid(msg) => msg
    err => raise err
  }
  assert_eq(missing, "crop: missing coordinate field z")
  let vector = from_rows(
    metadata(layout([("x", F32, 2), ("y", F32, 1), ("z", F32, 1)]), 1, 1),
    [[Single(0.0F), Single(0.0F), Single(0.0F), Single(0.0F)]],
  )
  let invalid_count = try {
    ignore(vector.crop_box((0, 0, 0), (1, 1, 1)))
    ""
  } catch {
    Invalid(msg) => msg
    err => raise err
  }
  assert_eq(invalid_count, "crop: coordinate field x must have COUNT 1")
}
