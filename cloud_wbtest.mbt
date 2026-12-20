///|
async test "decode mixed ring, unaligned time and descriptor by name" {
  let c = decode(@fs.read_binary("testdata/mixed_binary.pcd"))
  assert_eq(c.records().length(), 152)
  assert_eq(c.get(1, "ring"), Unsigned(7U))
  assert_eq(c.get(1, "time"), Real(1700000000.25))
  assert_eq(c.get(1, "descriptor", component=2), Single(6.0F))
  assert_eq(c.get(3, "ring"), Unsigned(65535U))
  for
    (p, name, i) in [
      (-1, "x", 0),
      (4, "time", 0),
      (0, "missing", 0),
      (1, "descriptor", 3),
      (0, "x", -1),
    ] {
    let v = Some(c.get(p, name, component=i)) catch {
      Invalid(_) => None
      e => raise e
    }
    assert_true(v is None)
  }
}

///|
async test "decode signed, unsigned and reordered binary records" {
  let c = decode(@fs.read_binary("testdata/typed_binary.pcd"))
  assert_eq(c.get(0, "label"), Unsigned(4294967295U))
  assert_eq(c.get(0, "shift"), Signed(-2147483648))
  assert_eq(c.get(0, "bias"), Signed(-32768))
  assert_eq(c.get(0, "quality"), Unsigned(255U))
  assert_eq(c.get(0, "flag"), Signed(-128))
  let reordered = decode(@fs.read_binary("testdata/reordered_binary.pcd"))
  let nan = match reordered.get(1, "z") {
    Single(v) => v.is_nan()
    _ => false
  }
  assert_true(nan)
}

///|
async test "strict binary payload lengths" {
  for
    (name, expected) in [
      ("bad_short", "TruncatedPayload: expected 152 bytes, got 151"),
      ("bad_extra", "TrailingData: expected 152 bytes, got 153"),
      ("padding", "TrailingData: expected 152 bytes, got 156"),
    ] {
    let data = @fs.read_binary("testdata/\{name}.pcd")
    let msg = try {
      validate(data)
      ""
    } catch {
      Invalid(s) => s
      e => raise e
    }
    assert_eq(msg, expected)
  }
}

///|
async test "structural validity does not imply matching values" {
  let a = decode(@fs.read_binary("testdata/mixed_binary.pcd"))
  let b = decode(@fs.read_binary("testdata/changed.pcd"))
  let differences = []
  for p in 0..<a.meta.points {
    for f in a.meta.layout.fields() {
      for k in 0..<f.count {
        if a.get(p, f.name, component=k) != b.get(p, f.name, component=k) {
          differences.push((p, f.name, k))
        }
      }
    }
  }
  assert_eq(differences, [(1, "ring", 0)])
  assert_eq(b.get(1, "ring"), Unsigned(6U))
}
