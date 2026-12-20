///|
test "centroid skips incomplete triples and ignores unrelated fields" {
  let schema = @pcd.layout([
    ("z", F32, 1),
    ("ring", U16, 1),
    ("x", F32, 1),
    ("y", F32, 1),
  ])
  let meta = @pcd.metadata(schema, 3, 1)
  let nan = Float::reinterpret_from_int(0x7fc00000)
  let cloud = @pcd.from_rows(meta, [
    [Single(2.0F), Unsigned(9U), Single(1.0F), Single(0.0F)],
    [Single(nan), Unsigned(1U), Single(999.0F), Single(2.0F)],
    [Single(4.0F), Unsigned(7U), Single(5.0F), Single(6.0F)],
  ])
  assert_eq(centroid(cloud), (3.0, 3.0, 3.0))
  let copy = @pcd.decode(@pcd.encode(cloud, Binary))
  assert_eq(copy.get(1, "ring"), Unsigned(1U))
}

///|
test "create and access a descriptor cloud with no coordinate fields" {
  let c = custom_cloud()
  assert_eq(c.get(0, "vector", component=1), Single(5.0F))
  assert_eq(c.get(0, "ring"), Unsigned(7U))
}
