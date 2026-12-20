///|
async test "independent ASCII and binary fixtures agree point for point" {
  for name in ["mixed", "xyz", "typed", "reordered"] {
    let a = decode(@fs.read_binary("testdata/\{name}_ascii.pcd"))
    let b = decode(@fs.read_binary("testdata/\{name}_binary.pcd"))
    assert_eq(
      a.meta.layout.fields().to_owned(),
      b.meta.layout.fields().to_owned(),
    )
    for p in 0..<a.meta.points {
      for f in a.meta.layout.fields() {
        for k in 0..<f.count {
          let x = a.get(p, f.name, component=k)
          let y = b.get(p, f.name, component=k)
          match (x, y) {
            (Single(i), Single(j)) if i.is_nan() && j.is_nan() => ()
            _ => assert_eq(x, y)
          }
        }
      }
    }
  }
}

///|
async test "identify malformed numeric data at the failing point" {
  for
    (name, expected) in [
      ("bad_ascii_row", "RowArity at point 2"),
      ("bad_ascii_points", "PointCountMismatch"),
      ("bad_uint16", "point 4 ring"),
    ] {
    let bytes = @fs.read_binary("testdata/\{name}.pcd")
    let reason = try {
      validate(bytes)
      ""
    } catch {
      Invalid(msg) => msg
      e => raise e
    }
    assert_true(reason.has_prefix(expected), msg=reason)
  }
}

///|
test "reject invalid decimal formats and overflow" {
  let meta = metadata(layout([("tag37", U32, 1), ("x", F32, 1)]), 1, 1)
  for
    s in [
      "-1 2", "1e1 9", "0xff 2", "4294967296 2", "1 1e80", "0 +inf", "1 3.0.4", "1 NaNx",
      "1 3\n2 4",
    ] {
    let result = Some(decode_ascii(meta, @utf8.encode(s)[:])) catch {
      Invalid(_) => None
      e => raise e
    }
    assert_true(result is None, msg=s)
  }
  let c = decode_ascii(meta, b"  42\t-1.25e+2"[:])
  assert_eq(c.get(0, "x"), Single(-125.0F))
}
