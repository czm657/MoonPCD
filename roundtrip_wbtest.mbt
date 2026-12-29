///|
fn assert_component(x : Value, y : Value) -> Unit raise {
  match (x, y) {
    (Single(i), Single(j)) if i.is_nan() && j.is_nan() => ()
    (Real(i), Real(j)) if i.is_nan() && j.is_nan() => ()
    (Single(i), Single(j)) =>
      assert_eq(i.reinterpret_as_uint(), j.reinterpret_as_uint())
    (Real(i), Real(j)) =>
      assert_eq(i.reinterpret_as_uint64(), j.reinterpret_as_uint64())
    _ => assert_eq(x, y)
  }
}

///|
async test "four schemas by three input modes by three output modes" {
  for schema in ["xyz", "mixed", "typed", "reordered"] {
    let reference = decode(@fs.read_binary("testdata/\{schema}_binary.pcd"))
    let inputs = [
      @fs.read_binary("testdata/\{schema}_ascii.pcd"),
      @fs.read_binary("testdata/\{schema}_binary.pcd"),
      encode(reference, BinaryCompressed),
    ]
    for input in inputs {
      let src = decode(input)
      for dest in [Binary, Ascii, BinaryCompressed] {
        let encoded = encode(src, dest)
        assert_eq(parse_header(encoded).encoding, dest)
        let r = decode(encoded)
        assert_eq(
          (r.meta.width, r.meta.height),
          (reference.meta.width, reference.meta.height),
        )
        assert_eq(
          r.meta.viewpoint().to_owned(),
          reference.meta.viewpoint().to_owned(),
        )
        assert_eq(
          r.meta.layout.fields().to_owned(),
          reference.meta.layout.fields().to_owned(),
        )
        for p in 0..<r.meta.points {
          for f in r.meta.layout.fields() {
            for k in 0..<f.count {
              assert_component(
                r.get(p, f.name, component=k),
                reference.get(p, f.name, component=k),
              )
            }
          }
        }
      }
    }
  }
}

///|
test "binary header and borrowed records match complete encoding" {
  let meta = metadata(layout([("v", F32, 2)]), 1, 2, viewpoint=[
    1, -2, 0.5, 1, 0, 0, 0,
  ])
  let cloud = from_rows(meta, [
    [Single(-0.0F), Single(Float::reinterpret_from_int(0x7fc00043))],
    [Single(1.0F), Single(0.5F)],
  ])
  let header = cloud.binary_header()
  let full = encode(cloud, Binary)
  assert_eq(full[:header.length()], header[:])
  assert_eq(full[header.length():], cloud.records())
  let restored = parse_header(header)
  assert_eq((restored.meta.width, restored.meta.height), (1, 2))
  assert_eq(restored.meta.viewpoint().to_owned(), meta.viewpoint().to_owned())
}

///|
test "signed zeros, adjacent doubles, tiny numbers and NaN survive text" {
  let meta = metadata(layout([("v", F32, 1), ("t", F64, 1)]), 4, 1)
  let rows : Array[Array[Value]] = [
    [Single(-0.0F), Real(-0.0)],
    [Single(Float::reinterpret_from_int(1)), Real(1UL.reinterpret_as_double())],
    [Single(0.1F), Real(1.0000000000000002)],
    [Single(-1.0F), Real(@double.not_a_number)],
  ]
  let c = decode(encode(from_rows(meta, rows), Ascii))
  for p, row in rows {
    assert_component(c.get(p, "v"), row[0])
    assert_component(c.get(p, "t"), row[1])
  }
}
