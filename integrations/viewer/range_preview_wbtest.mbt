///|
test "overview covers first and last records with a fixed read budget" {
  let prefix = b"VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nWIDTH 2147483647\nHEIGHT 1\nPOINTS 2147483647\nDATA binary\n"
  let size = prefix.length().to_double() + 25769803764.0
  guard prepare_ranges(prefix, size, -1) is Some(plan) else {
    fail("expected a range plan")
  }
  assert_eq(plan.count, 30000)
  assert_eq(plan.ranges.length(), 256)
  assert_eq(plan.ranges[0].first_point, 0)
  let last = plan.ranges[plan.ranges.length() - 1]
  assert_eq((last.offset + last.byte_count).to_double(), size)
  let records = Bytes::make(12 * plan.count, b'\x00')
  let indexes = range_records(plan, records)
  assert_eq(indexes.length(), plan.count)
  assert_eq(indexes[0], 0)
  assert_eq(indexes[indexes.length() - 1], 2147483646)
  for i in 1..<indexes.length() {
    assert_true(indexes[i] > indexes[i - 1])
  }
}

///|
test "focused plan includes the requested last point at the byte budget" {
  let prefix = b"VERSION .7\nFIELDS x y z vec\nSIZE 8 8 8 8\nTYPE F F F F\nCOUNT 1 1 1 4093\nWIDTH 3000\nHEIGHT 1\nPOINTS 3000\nDATA binary\n"
  let size = prefix.length().to_double() + 98304000.0
  guard prepare_ranges(prefix, size, 2999) is Some(plan) else {
    fail("expected a range plan")
  }
  assert_eq(plan.ranges.length(), 1)
  let range = plan.ranges[0]
  assert_eq(range.first_point, 2744)
  assert_eq(range.points, 256)
  assert_eq(range.byte_count, 8388608L)
  guard prepare_ranges(prefix, size, 2999, dense=true) is Some(dense) else {
    fail("expected a dense plan")
  }
  assert_eq(dense.count, 256)
  let short = Ok(range_records(plan, b"")) catch { error => Err(error) }
  assert_true(short is Err(@pcd.Invalid(_)))
}

///|
test "high detail reads more original samples with the same record budget" {
  let prefix = b"VERSION .7\nFIELDS x y z ring\nSIZE 4 4 4 4\nTYPE F F F U\nWIDTH 67108864\nHEIGHT 1\nPOINTS 67108864\nDATA binary\n"
  let size = prefix.length().to_double() + 1073741824.0
  for focus in [-1, 0, 33554432, 67108863] {
    guard prepare_ranges(prefix, size, focus, dense=true) is Some(plan) else {
      fail("expected a high-detail plan")
    }
    assert_eq(plan.count, 240000)
    let mut total = 0
    let mut end = 0
    for range in plan.ranges {
      assert_true(range.first_point >= end)
      total += range.points
      end = range.first_point + range.points
    }
    assert_eq(total, plan.count)
    if focus < 0 {
      assert_eq(plan.ranges[0].first_point, 0)
      assert_eq(end, 67108864)
    } else {
      assert_eq(plan.ranges.length(), 1)
      assert_true(plan.ranges[0].first_point <= focus && focus < end)
    }
  }
}

///|
test "single-file fallback respects the whole decoder limits" {
  let binary = b"VERSION .7\nFIELDS x y z id\nSIZE 4 4 4 4\nTYPE F F F U\nWIDTH 4194304\nHEIGHT 1\nPOINTS 4194304\nDATA binary\n"
  let exact_size = binary.length().to_double() + 67108864.0
  assert_true(prepare_ranges(binary, exact_size, -1) is None)
  let trailing = Ok(prepare_ranges(binary, exact_size + 1.0, -1)) catch {
    error => Err(error)
  }
  assert_true(trailing is Err(@pcd.Invalid(_)))
  let ascii = b"VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nWIDTH 1\nHEIGHT 1\nPOINTS 1\nDATA ascii\n"
  assert_true(prepare_ranges(ascii, 134217728.0, -1) is None)
  let oversized = Ok(prepare_ranges(ascii, 134217729.0, -1)) catch {
    error => Err(error)
  }
  assert_true(oversized is Err(@pcd.Limit(_)))
  let long_header = Ok(
    prepare_ranges(Bytes::make(65536, b'#'), 134217729.0, -1),
  ) catch {
    error => Err(error)
  }
  assert_true(long_header is Err(@pcd.Invalid(_)))
}

///|
test "explicit focus keeps the source index on a small binary pair" {
  let prefix = b"VERSION .7\nFIELDS x y z id\nSIZE 4 4 4 4\nTYPE F F F U\nWIDTH 65536\nHEIGHT 1\nPOINTS 65536\nDATA binary\n"
  let size = prefix.length().to_double() + 1048576.0
  guard prepare_ranges(prefix, size, 65535) is Some(end) &&
    prepare_ranges(prefix, size, 0) is Some(start) else {
    fail("explicit focus must bypass the whole-file sampler")
  }
  assert_eq(end.ranges[0].first_point, 35536)
  let records = Bytes::make(30000 * 16, b'\x00')
  let shifted = Ok(compare_windows(start, end, records, records)) catch {
    err => Err(err)
  }
  assert_true(shifted is Err(@pcd.Invalid(_)))
  let short = Ok(compare_windows(end, end, records, b"")) catch {
    err => Err(err)
  }
  assert_true(short is Err(@pcd.Invalid(_)))
}

///|
test "local diff flags use before offsets, preserve signed zero and match NaNs" {
  let left = @pcd.metadata(@pcd.layout([("v", F32, 2), ("id", U8, 1)]), 1, 1)
  let right = @pcd.metadata(@pcd.layout([("id", U8, 1), ("v", F32, 2)]), 1, 1)
  let before = b"\x00\x00\xc0\x7f\x00\x00\x00\x80\x09"
  let after = b"\x09\x01\x00\xc0\x7f\x00\x00\x00\x00"
  let (flags, changed, components) = sample_changes(
    sampled_cloud(left, 1, before),
    sampled_cloud(right, 1, after),
  )
  assert_eq(components, 1)
  assert_true(changed[0])
  assert_eq(flags[0], b'\x00')
  assert_eq(flags[4], b'\x01')
  assert_eq(flags[8], b'\x00')
}
