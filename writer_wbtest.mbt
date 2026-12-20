///|
test "create a new multi-component cloud and isolate pose from caller mutation" {
  let spec = layout([("tag37", U16, 2), ("time", F64, 1), ("v", I16, 1)])
  let pose = [1.0, 2.0, 3.0, 1.0, 0.0, 0.0, 0.0]
  let m = metadata(spec, 1, 1, viewpoint=pose)
  pose[0] = 90.0
  let c = from_rows(m, [
    [Unsigned(255U), Unsigned(256U), Real(1700000000.125), Signed(-32768)],
  ])
  let r = decode(encode(c, Binary))
  assert_eq(r.meta.viewpoint()[0], 1.0)
  assert_eq(r.get(0, "tag37", component=1), Unsigned(256U))
  assert_eq(r.get(0, "time"), Real(1700000000.125))
  assert_eq(r.get(0, "v"), Signed(-32768))
  assert_eq(r.records()[:4].to_owned(), b"\xff\x00\x00\x01")
}

///|
test "from_rows rejects wrong shape, range and type" {
  let m = metadata(layout([("ring", U16, 1)]), 1, 1)
  for rows in [[], [[]], [[Unsigned(65536U)]], [[Signed(1)]], [[Single(2.0F)]]] {
    let r = Some(from_rows(m, rows)) catch {
      Invalid(_) => None
      e => raise e
    }
    assert_true(r is None)
  }
}

///|
async test "binary round trips preserve every packed byte" {
  for stem in ["xyz", "typed", "reordered", "mixed"] {
    let a = decode(@fs.read_binary("testdata/\{stem}_binary.pcd"))
    let b = decode(encode(a, Binary))
    assert_eq(b.records().to_owned(), a.records().to_owned())
    assert_eq(
      b.meta.layout.fields().to_owned(),
      a.meta.layout.fields().to_owned(),
    )
    assert_eq(b.meta.viewpoint().to_owned(), a.meta.viewpoint().to_owned())
    assert_eq((a.meta.width, a.meta.height), (b.meta.width, b.meta.height))
  }
}
