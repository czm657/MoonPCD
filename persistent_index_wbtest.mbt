///|
let spatial_test_mixed : Bytes = b"VERSION .7\nFIELDS tag z y x wide\nSIZE 1 4 4 8 8\nTYPE U F F F F\nCOUNT 1 1 1 1 5\nWIDTH 2\nHEIGHT 4\nPOINTS 8\nDATA ascii\n12 -2 8 5 1.0000000000000002 -0 nan 3 4\n22 -2 1 0 5 6 7 8 9\n33 -2 1 -0 10 11 12 13 14\n44 -2 1 nan 15 16 17 18 19\n55 6 -3 8 20 21 22 23 24\n66 8 5 -8 25 26 27 28 29\n77 -2 8 5 30 31 32 33 34\n88 -2 nan 0 35 36 37 38 39\n"

///|
let spatial_test_shuffled : Bytes = b"VERSION .7\nFIELDS x extra y z\nSIZE 2 1 4 8\nTYPE I U U F\nCOUNT 1 3 1 1\nWIDTH 7\nHEIGHT 1\nPOINTS 7\nDATA ascii\n-8 20 21 22 5 8\n5 31 32 33 8 -2\n0 10 11 12 1 -2\n8 23 24 25 3 6\n5 1 2 3 8 -2\n1 5 6 7 4 nan\n0 15 16 17 1 -2\n"

///|
priv struct SpatialTest {
  cloud : Cloud
  bytes : Bytes
  file : BinaryFile
  directory : IndexDirectory
  tree : LodTree
  core : Bytes
}

///|
fn spatial_test(ascii : Bytes, counts : Array[Int32]) -> SpatialTest raise {
  let cloud = decode(ascii)
  let bytes = encode(cloud, Binary)
  let file = binary_file(parse_stream_header(bytes), bytes.length().to_int64())
  let directory = index_directory(file)
  let blocks : Array[BinaryBlock] = []
  let mut first = 0
  for count in counts {
    assert_true(directory.bounds() is None)
    let range = file.range(first, count)
    let offset = range.offset.to_int()
    let block = range.validate(bytes[offset:offset + range.byte_count.to_int()])
    directory.add(block)
    blocks.push(block)
    first += count
  }
  let builder = lod_builder(file.meta.layout, directory.bounds().unwrap(), 3)
  for block in blocks {
    builder.add(block)
  }
  let tree = builder.finish(file.meta.points)
  let core = encode_spatial_index(
    file,
    directory,
    tree,
    bytes[:file.data_offset],
    Bytes::make(32, b'\x05')[:],
    Bytes::make(32, b'\xa3')[:],
    1780000000000L,
    b"host version data"[:],
  )
  { cloud, bytes, file, directory, tree, core, }
}

///|
fn spatial_test_open(
  sample : SpatialTest,
  body : BytesView,
) -> SpatialIndex raise PcdError {
  decode_spatial_index(
    sample.file,
    sample.bytes[:sample.file.data_offset],
    body,
  )
}

///|
fn require_spatial_test(
  sample : SpatialTest,
  directory : IndexDirectory,
  box : SpatialBounds,
) -> Array[Int32] raise PcdError {
  let result = []
  for range in directory.ranges(box) {
    let start = range.offset.to_int()
    let end = start + range.byte_count.to_int()
    for id in range.validate(sample.bytes[start:end]).point_indexes_in(box) {
      result.push(id)
    }
  }
  result
}

///|
fn spatial_ref_value(
  cloud : Cloud,
  i : Int32,
  name : String,
) -> Double raise PcdError {
  match cloud.get(i, name) {
    Signed(n) => n.to_double()
    Unsigned(n) => n.to_double()
    Single(n) => n.to_double()
    Real(n) => n
  }
}

///|
// Scan independently with typed field lookups. No directory, LOD samples,
// optimized XYZ reader or query helpers from persistent_index.mbt.
fn spatial_ref_scan(
  cloud : Cloud,
  box : SpatialBounds,
) -> Array[Int32] raise PcdError {
  let expected = []
  let (lo_x, lo_y, lo_z) = box.min
  let (hi_x, hi_y, hi_z) = box.max
  for i in 0..<cloud.meta.points {
    let px = spatial_ref_value(cloud, i, "x")
    let py = spatial_ref_value(cloud, i, "y")
    let pz = spatial_ref_value(cloud, i, "z")
    if px >= lo_x &&
      px <= hi_x &&
      py >= lo_y &&
      py <= hi_y &&
      pz >= lo_z &&
      pz <= hi_z {
      expected.push(i)
    }
  }
  expected
}

///|
test "restored spatial ranges match an independent full scan across two layouts" {
  let mixed = spatial_test(spatial_test_mixed, [3, 1, 2, 1, 1])
  let shuffled = spatial_test(spatial_test_shuffled, [1, 3, 2, 1])
  let point : SpatialBounds = { min: (0.0, 1.0, -2.0), max: (0.0, 1.0, -2.0), }
  let other : SpatialBounds = { min: (5.0, 8.0, -2.0), max: (5.0, 8.0, -2.0), }
  let all : SpatialBounds = { min: (-8.0, -3.0, -2.0), max: (8.0, 8.0, 8.0), }
  let empty : SpatialBounds = { min: (9.0, 9.0, 9.0), max: (10.0, 10.0, 10.0), }
  let before = mixed.directory.ranges(all)
  assert_eq(before.length(), 3) // The two all-NaN blocks cannot match.
  assert_eq(mixed.directory.ranges(point).length(), 1)
  @debug.assert_eq(require_spatial_test(mixed, mixed.directory, point), [1, 2])
  @debug.assert_eq(require_spatial_test(shuffled, shuffled.directory, other), [
    1, 4,
  ])
  for sample in [mixed, shuffled] {
    let restored = spatial_test_open(sample, sample.core[:])
    assert_eq(restored.directory.block_count(), sample.directory.block_count())
    assert_true(restored.directory.ranges(empty).is_empty())
    for box in [point, other, all, empty] {
      let expected = spatial_ref_scan(sample.cloud, box)
      @debug.assert_eq(
        require_spatial_test(sample, restored.directory, box),
        expected,
      )
    }
  }
}

///|
test "restored LOD chooses identical original point numbers and packed records" {
  let sample = spatial_test(spatial_test_mixed, [3, 1, 2, 1, 1])
  let out = @buffer.Buffer()
  out.write_bytesview(b"prefix"[:])
  out.write_bytesview(sample.core[:])
  let padded = out.to_bytes()
  let restored = spatial_test_open(sample, padded[6:])
  assert_eq(restored.modified, 1780000000000L)
  assert_eq(restored.quick, Bytes::make(32, b'\x05'))
  assert_eq(restored.full, Bytes::make(32, b'\xa3'))
  assert_true(restored.extra == b"host version data"[:])
  assert_eq(restored.tree.depth, sample.tree.depth)
  assert_eq(restored.tree.samples, sample.tree.samples)
  let positive_x = (bounds : SpatialBounds) => {
    let (x, _, _) = bounds.max
    if x < 0.0 {
      -1.0
    } else {
      x + 1.0
    }
  }
  for score in [_ => 1.0, _ => 0.0, positive_x, _ => -1.0] {
    for limit in [1, 2, 3] {
      let before = sample.tree.view(limit, score)
      let after = restored.tree.view(limit, score)
      @debug.assert_eq(after.indexes, before.indexes)
      assert_eq(after.records, before.records)
      let stride = sample.file.meta.layout.stride
      for i, id in after.indexes {
        let start = sample.file.data_offset + id * stride
        assert_true(
          after.records[i * stride:(i + 1) * stride] ==
          sample.bytes[start:start + stride],
        )
      }
    }
  }
}

///|
fn spatial_mutation(input : Bytes, pos : Int32, data : Bytes) -> Bytes {
  Bytes::makei(input.length(), i => {
    if pos <= i && i < pos + data.length() {
      data[i - pos]
    } else {
      input[i]
    }
  })
}

///|
fn spatial_rejects(sample : SpatialTest, bytes : BytesView) -> Bool {
  try {
    ignore(spatial_test_open(sample, bytes))
    false
  } catch {
    Invalid(_) | Unsupported(_) | Limit(_) => true
  }
}

///|
test "persistent index rejects unsupported versions, sections and numeric corruption" {
  let sample = spatial_test(spatial_test_mixed, [3, 1, 2, 1, 1])
  let core = sample.core
  assert_true(spatial_rejects(sample, core[:7]))
  assert_true(spatial_rejects(sample, core[:core.length() - 1]))
  let blocks_at = index_fixed + sample.file.data_offset + word(core[:], 60)
  let nodes_at = blocks_at + sample.directory.block_count() * index_block_size
  let corruptions = [
    (8, b"\x02"), // Unsupported version.
    (12, b"\xff\xff\xff\x7f"), // Oversized raw header.
    (24, b"\x00\x00\x00\x00\x00\x00\x00\x00"), // Wrong total source size.
    (40, b"\xff\xff\xff\x7f"), // Oversized block directory.
    (44, b"\x00\x00\x00\x80"), // Negative sample count.
    (48, b"\xff\xff\xff\x7f"), // Oversized node count.
    (52, b"\x7f"), // Excessive tree depth.
    (56, b"\xff\xff\xff\x7f"), // Oversized auxiliary section.
    (index_fixed + 1, b"!"), // Mismatch in original source header.
    (blocks_at - 1, b"!"), // Mismatch in normalized field layout.
    (blocks_at, b"\x00\x00\x00\x00"), // Zero-point interval.
    (blocks_at + 4, b"\x02"), // Invalid bound format.
    (blocks_at + 8, b"\x00\x00\x00\x00\x00\x00\xf8\x7f"), // NaN bound.
    (nodes_at, b"\x09"), // Invalid tree fanout.
  ]
  for (pos, data) in corruptions {
    assert_true(spatial_rejects(sample, spatial_mutation(core, pos, data)[:]))
  }
}

///|
test "directory rejects incomplete and invalid queries" {
  let sample = spatial_test(spatial_test_mixed, [3, 1, 2, 1, 1])
  let directory = index_directory(sample.file)
  let ordered : SpatialBounds = { min: (0.0, 0.0, 0.0), max: (1.0, 1.0, 1.0), }
  let reversed : SpatialBounds = { min: ordered.max, max: ordered.min, }
  let incomplete = try {
    ignore(directory.ranges(ordered))
    false
  } catch {
    Invalid(_) => true
    e => raise e
  }
  let invalid = try {
    ignore(sample.directory.ranges(reversed))
    false
  } catch {
    Invalid(_) => true
    e => raise e
  }
  assert_true(incomplete)
  assert_true(invalid)
}
