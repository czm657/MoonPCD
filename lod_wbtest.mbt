///|
test "LOD collapses spatial cells without replacing real first records" {
  let cloud = decode(
    b"VERSION .7\nFIELDS label x y z feature\nSIZE 4 8 4 4 8\nTYPE U F F F F\nWIDTH 7\nHEIGHT 1\nPOINTS 7\nDATA ascii\n4294967295 -1 -1 0 -0\n1 1 1 0 1.0000000000000002\n2 -0.9 -0.9 0 nan\n3 0.9 0.9 0 0\n4 0.9 -0.9 0 3\n5 -0.9 0.9 0 4\n6 nan 0 0 5\n",
  )
  let bytes = encode(cloud, Binary)
  let file = binary_file(parse_stream_header(bytes), bytes.length().to_int64())
  let stride = file.meta.layout.stride
  let start = file.data_offset
  let first = file.range(0, 3).validate(bytes[start:start + 3 * stride])
  let last = file.range(3, 4).validate(bytes[start + 3 * stride:])
  let bounds = first.xyz_bounds().unwrap().union(last.xyz_bounds().unwrap())
  @debug.assert_eq(bounds.min, (-1.0, -1.0, 0.0))
  let index = lod_builder(file.meta.layout, bounds, 4)
  index.add(first)
  index.add(last)
  let tree = index.finish(7)
  assert_eq(tree.samples, 4)
  assert_true(tree.depth < 10)
  let all = tree.view(4, _ => 1.0)
  @debug.assert_eq(all.indexes, [0, 1, 4, 5])
  for i, p in all.indexes {
    assert_true(
      all.records[i * stride:(i + 1) * stride] ==
      cloud.records()[p * stride:(p + 1) * stride],
    )
  }
  let right = tree.view(2, box => {
    let (x, _, _) = box.max
    if x < 0.0 {
      -1.0
    } else {
      1.0
    }
  })
  @debug.assert_eq(right.indexes, [1, 4])
  @debug.assert_eq(tree.view(1, _ => 1.0).indexes, [0])
  assert_true(tree.view(1, _ => -1.0).indexes.is_empty())
}

///|
test "LOD validates source order and declared extent" {
  let cloud = decode(
    b"VERSION .7\nFIELDS x y z\nSIZE 8 8 8\nTYPE F F F\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA ascii\n-1.7e308 0 0\n1.7e308 0 0\n",
  )
  let bytes = encode(cloud, Binary)
  let file = binary_file(parse_stream_header(bytes), bytes.length().to_int64())
  let start = file.data_offset
  let stride = file.meta.layout.stride
  let last = file.range(1, 1).validate(bytes[start + stride:])
  let all = file.range(0, 2).validate(bytes[start:])
  let index = lod_builder(file.meta.layout, all.xyz_bounds().unwrap(), 2)
  let out_of_order = try {
    index.add(last)
    false
  } catch {
    _ => true
  }
  assert_true(out_of_order)
  index.add(all)
  @debug.assert_eq(index.finish(2).view(2, _ => 1.0).indexes, [0, 1])
  let too_small = lod_builder(file.meta.layout, last.xyz_bounds().unwrap(), 2)
  let outside = try {
    too_small.add(all)
    false
  } catch {
    _ => true
  }
  assert_true(outside)
}

///|
test "LOD cache collisions and a depth change keep first records across blocks" {
  // Before collapse, x=0 and x=8 share a cache slot. After collapse,
  // x=2 has the same key as the earlier x=1 but belongs to a new voxel.
  let cloud = decode(
    b"VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nWIDTH 8\nHEIGHT 1\nPOINTS 8\nDATA ascii\n1 0 0\n0 0 0\n4 0 0\n5 0 0\n8 0 0\n2 0 0\n3 0 0\n8 0 0\n",
  )
  let bytes = encode(cloud, Binary)
  let file = binary_file(parse_stream_header(bytes), bytes.length().to_int64())
  let split = file.data_offset + 5 * file.meta.layout.stride
  let index = lod_builder(
    file.meta.layout,
    { min: (0.0, 0.0, 0.0), max: (1024.0, 0.0, 0.0), },
    4,
  )
  index.add(file.range(0, 5).validate(bytes[file.data_offset:split]))
  index.add(file.range(5, 3).validate(bytes[split:]))
  let tree = index.finish(8)
  assert_eq(tree.depth, 9)
  @debug.assert_eq(tree.view(4, _ => 1.0).indexes, [0, 2, 4, 5])
}
