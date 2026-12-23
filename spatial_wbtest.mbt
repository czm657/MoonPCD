///|
fn xyz_block(
  first : Int32,
  rows : Array[(Double, Double, Double)],
) -> BinaryBlock raise PcdError {
  let axes = layout([("x", F64, 1), ("y", F64, 1), ("z", F64, 1)])
  let cloud = from_row_fn(metadata(axes, rows.length(), 1), i => {
    let (x, y, z) = rows[i]
    [Real(x), Real(y), Real(z)]
  })
  checked_binary_block(axes, cloud.records(), first, rows.length())
}

///|
test "nearest: crossing blocks, ties, coincident anchor and inclusive pruning" {
  let q = nearest_points((0, 0, 0), 40000, 3)
  let later = xyz_block(40000, [(0, 0, 0), (3, 4, 0), (0, 0, 9)])
  let earlier = xyz_block(0, [(0, 5, 0), (8, 0, 0)])
  let distant = xyz_block(12000, [(0, 0, -90), (0, 0, -20)])
  let scan = nearest_points((0, 0, 0), 40000, 3)
  let b1 = scan.add(earlier).unwrap()
  let b2 = scan.add(distant).unwrap()
  ignore(scan.add(later))
  assert_eq(scan.indexes(), [0, 40000, 40001])
  assert_true(q.may_match(b2))
  ignore(q.add(later))
  assert_false(q.may_match(b2))
  assert_true(q.may_match(b1))
  ignore(q.add(earlier))
  assert_eq(q.indexes(), scan.indexes())
  assert_true(q.may_match(b1))
  ignore(q.add(xyz_block(10, [(0, 0, 0), (0, 0, 0), (0, 0, 0)])))
  assert_eq(q.indexes(), [10, 11, 40000])
  let single = nearest_points((0, 0, 0), 40000, 1)
  ignore(single.add(xyz_block(0, [(0, 0, 0)])))
  ignore(single.add(later))
  assert_eq(single.indexes(), [40000])
}

///|
test "nearest: full and pruned scans match brute force in arbitrary block order" {
  let data = Array::makei(8192, i => {
    (
      (i / 128).to_double(),
      (i * 19 % 37).to_double(),
      (i * 137 % 23).to_double(),
    )
  })
  let blocks = Array::makei(64, j => {
    let start = j * 128
    data[start:start + 128].to_owned()
  })
  let initial = nearest_points(data[0], 0, 8192)
  let bounds = []
  for i, rows in blocks {
    bounds.push(initial.add(xyz_block(i * 128, rows)).unwrap())
  }
  assert_eq(initial.indexes().length(), 8192)
  for anchor in [0, 4096, 8191] {
    let (x, y, z) = data[anchor]
    let expected = Array::makei(data.length(), i => {
      let (a, b, c) = data[i]
      let d = (a - x) * (a - x) + (b - y) * (b - y) + (c - z) * (c - z)
      (if i == anchor { -1.0 } else { d }, i)
    })
    expected.sort()
    let ids = Array::makei(31, i => expected[i].1)
    ids.sort()
    let full = nearest_points(data[anchor], anchor, 31)
    let pruned = nearest_points(data[anchor], anchor, 31)
    let mut skipped = 0
    for i in 0..<64 {
      let j = (anchor / 128 + i * 23) % 64
      let block = xyz_block(j * 128, blocks[j])
      ignore(full.add(block))
      if pruned.may_match(bounds[j]) {
        ignore(pruned.add(block))
      } else {
        skipped += 1
      }
    }
    assert_true(skipped > 0)
    assert_eq(full.indexes(), ids)
    assert_eq(pruned.indexes(), ids)
  }
}

///|
test "nearest: far rejections keep full block bounds and exact cutoff ties" {
  let q = nearest_points((0, 0, 0), 80, 2)
  ignore(q.add(xyz_block(80, [(0, 0, 0), (3, 4, 0)])))
  let huge = 0x7fefffffffffffffUL.reinterpret_as_double()
  let block = xyz_block(21, [(-huge, 2, -90), (0, 0, 5), (huge, -2, 30)])
  let bounds = q.add(block).unwrap()
  assert_eq(bounds.min, (-huge, -2, -90))
  assert_eq(bounds.max, (huge, 2, 30))
  assert_eq(q.indexes(), [22, 80])
  let tiny = 1UL.reinterpret_as_double()
  ignore(q.add(xyz_block(40, [(tiny, tiny, 0), (tiny, 0, 0)])))
  assert_eq(q.indexes(), [41, 80])
}

///|
test "nearest: overflow and subnormal distances do not fall back to point order" {
  let tiny = 1UL.reinterpret_as_double()
  let huge = 0x7fefffffffffffffUL.reinterpret_as_double()
  let a = nearest_points((0, 0, 0), 3, 2)
  ignore(
    a.add(xyz_block(0, [(tiny, tiny, 0), (tiny, 0, 0), (1, 1, 1), (0, 0, 0)])),
  )
  assert_eq(a.indexes(), [1, 3])
  let b = nearest_points((huge, 0, 0), 3, 2)
  ignore(
    b.add(
      xyz_block(0, [
        (-huge, 0, 0),
        (-huge / 2, 0, 0),
        (0, huge, 0),
        (huge, 0, 0),
      ]),
    ),
  )
  assert_eq(b.indexes(), [2, 3])
  assert_false(b.may_match({ min: (-huge, 0, 0), max: (-huge, 0, 0), }))
  assert_true(b.may_match({ min: (0, huge, 0), max: (0, huge, 0), }))
}

///|
test "nearest: mixed unaligned axes and partial NaNs return finite bounds" {
  let schema = layout([
    ("code", I8, 1),
    ("z", F64, 1),
    ("x", U32, 1),
    ("y", I8, 1),
  ])
  let cloud = from_rows(metadata(schema, 3, 1), [
    [Signed(1), Real(@double.not_a_number), Unsigned(0U), Signed(99)],
    [Signed(2), Real(1.0), Unsigned(4294967295U), Signed(-128)],
    [Signed(3), Real(0.0), Unsigned(4294967294U), Signed(-127)],
  ])
  let scan = nearest_points((4294967295.0, -128, 1), 1, 2)
  let bounds = scan
    .add(checked_binary_block(schema, cloud.records(), 0, 3))
    .unwrap()
  assert_eq(bounds.min, (4294967294.0, -128, 0))
  assert_eq(bounds.max, (4294967295.0, -127, 1))
  assert_true(scan.add(xyz_block(3, [(0, @double.not_a_number, 0)])) is None)
  assert_eq(scan.indexes(), [1, 2])
  assert_true(scan.may_match({ min: (9, 2, 9), max: (1, 2, 3), }))
}

///|
test "nearest: retained snapshots follow source order through repeated evictions" {
  let far = xyz_block(
    1000,
    Array::makei(128, i => ((200 - i).to_double(), 0.0, -0.0)),
  )
  let q = nearest_points((0, 0, 0), 2000, 3, keep_records=far.layout)
  assert_eq(q.records(), b"")
  ignore(q.add(far))
  let first = q.records()
  assert_eq(first, far.records()[125 * 24:].to_owned())
  let earlier = xyz_block(10, [(0, 0, 0), (1, 0, 0), (2, 0, 0), (2, 1, 0)])
  ignore(q.add(earlier))
  ignore(q.add(xyz_block(2000, [(0, -0.0, 0), (9, 0, 2)])))
  assert_eq(q.indexes(), [10, 11, 2000])
  let want = xyz_block(0, [(0, 0, 0), (1, 0, 0), (0, -0.0, 0)])
  assert_eq(q.records(), want.records().to_owned())
  assert_eq(first, far.records()[125 * 24:].to_owned())
  let plain = nearest_points((0, 0, 0), 0, 1)
  let absent = Ok(plain.records()) catch { e => Err(e) }
  assert_true(absent is Err(Invalid(_)))
}

///|
test "nearest: retain raw NaNs, unaligned attributes and enforce layout and budget" {
  let shape = layout([("x", I8, 1), ("y", I8, 1), ("z", I8, 1), ("a", F32, 2)])
  let raw = b"\x00\x00\x00\x01\x00\xc0\x7f\x00\x00\x00\x80"
  let q = nearest_points((0, 0, 0), 0, 1, keep_records=shape)
  ignore(q.add(checked_binary_block(shape, raw[:], 0, 1)))
  let other = layout([("x", I8, 1), ("y", I8, 1), ("z", I8, 1), ("b", F32, 2)])
  let wrong = Ok(q.add(checked_binary_block(other, raw[:], 1, 1))) catch {
    e => Err(e)
  }
  assert_true(wrong is Err(Invalid(_)))
  assert_eq(q.records(), raw)
  let big = layout([
    ("x", F32, 1),
    ("y", F32, 1),
    ("z", F32, 1),
    ("v", F32, 254),
  ])
  let oversized = Ok(nearest_points((0, 0, 0), 0, 8192, keep_records=big)) catch {
    e => Err(e)
  }
  assert_true(oversized is Err(Limit(_)))
}

///|
test "nearest: reject invalid centers, sizes, layout and wrong anchor" {
  for
    (x, anchor, limit) in [
      (@double.not_a_number, 0, 1),
      (0.0, -1, 1),
      (0.0, 0, 8193),
      (0.0, 0, 0),
    ] {
    let result = Ok(nearest_points((x, 0, 0), anchor, limit)) catch {
      e => Err(e)
    }
    assert_true(result is Err(Invalid(_)))
  }
  let scan = nearest_points((0, 0, 0), 0, 1)
  let invalid = layout([("x", I8, 2), ("y", I8, 1), ("z", I8, 1)])
  let block = checked_binary_block(invalid, b"0000"[:], 0, 1)
  let wrong = Ok(scan.add(block)) catch { e => Err(e) }
  assert_true(wrong is Err(Invalid(_)))
  let moved = Ok(scan.add(xyz_block(0, [(1, 0, 0)]))) catch { e => Err(e) }
  assert_true(moved is Err(Invalid(_)))
  let late = nearest_points((0, 0, 0), 2, 3)
  let stale = Ok(late.add(xyz_block(0, [(2, 1, 1), (1, 1, 1), (9, 9, 9)]))) catch {
    e => Err(e)
  }
  assert_true(stale is Err(Invalid(_)))
  assert_eq(late.indexes(), [])
}
