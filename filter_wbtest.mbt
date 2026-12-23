///|
fn filter_fixture() -> Cloud raise PcdError {
  decode(
    b"VERSION .7\nFIELDS tag x y z v\nSIZE 4 8 4 4 8\nTYPE U F F F F\nCOUNT 1 1 1 1 2\nWIDTH 4\nHEIGHT 2\nVIEWPOINT 2 -3 4 1 0 0 0\nPOINTS 8\nDATA ascii\n4294967295 -0.25 0 0 -0 3\n4294967294 -0 0 0 0 5\n2 0 0 0 nan 5\n3 0.25 0 0 3 6\n4 1 0 0 2 7\n5 1.25 0 0 1 9\n6 20 0 0 2 9\n7 nan 0 0 3 9\n",
  )
}

///|
fn assert_filter_rows(
  cloud : Cloud,
  filtered : Cloud,
  indexes : ArrayView[Int32],
) -> Unit raise {
  @debug.assert_eq(filtered.meta.points, indexes.length())
  @debug.assert_eq(filtered.meta.viewpoint(), cloud.meta.viewpoint())
  @debug.assert_eq(filtered.meta.layout.fields(), cloud.meta.layout.fields())
  @debug.assert_eq(filtered.meta.height, 1)
  let stride = cloud.meta.layout.stride
  for i, source in indexes {
    assert_true(
      filtered.records()[i * stride:(i + 1) * stride] ==
      cloud.records()[source * stride:(source + 1) * stride],
    )
  }
}

///|
test "field filters preserve exact rows, unsigned values, and components" {
  let cloud = filter_fixture()
  assert_filter_rows(
    cloud,
    cloud.filter_range("v", 5, 5, component=1),
    [1, 2][:],
  )
  assert_filter_rows(
    cloud,
    cloud.filter_range("tag", 4294967294, 4294967295),
    [0, 1][:],
  )
  assert_filter_rows(cloud, cloud.filter_range("v", 0, 0), [0, 1][:])
  assert_eq(cloud.filter_range("tag", 0, 4294967295).meta.height, 2)
  let binary = encode(cloud, Binary)
  let file = binary_file(
    parse_stream_header(binary),
    binary.length().to_int64(),
  )
  let stride = cloud.meta.layout.stride
  let start = file.data_offset + stride
  let block = file.range(1, 4).validate(binary[start:start + 4 * stride])
  assert_eq(block.range_matches("v", 5, 5, component=1), b"\x01\x01\x00\x00")
}

///|
test "voxel boundaries and neighbor filtering preserve original representative records" {
  let cloud = filter_fixture()
  assert_filter_rows(cloud, cloud.voxel_downsample(1), [0, 1, 4, 6][:])
  assert_filter_rows(cloud, cloud.radius_filter(0.25, 2), [0, 1, 2, 3][:])
  assert_filter_rows(cloud, cloud.radius_filter(0.25, 1), [0, 1, 2, 3, 4, 5][:])
  assert_filter_rows(
    cloud,
    cloud.statistical_filter(2, 1),
    [0, 1, 2, 3, 4, 5][:],
  )
}

///|
test "invalid parameters, absent components and empty filtered results fail" {
  let cloud = filter_fixture()
  let invalid : Array[() -> Cloud raise PcdError] = [
    () => cloud.filter_range("v", 0, 1, component=2),
    () => cloud.filter_range("v", 2, 1),
    () => cloud.filter_range("v", 10, 11),
    () => cloud.voxel_downsample(0),
    () => cloud.voxel_downsample(1.0e-40),
    () => cloud.radius_filter(0.001, 6),
    () => cloud.statistical_filter(8, 1),
    () => cloud.statistical_filter(1, -1),
  ]
  for run in invalid {
    let result = Some(run()) catch { _ => None }
    assert_true(result is None)
  }
}
