///|
test "random binary reads use wide absolute offsets and include the last point" {
  let header = parse_stream_header(
    b"VERSION .7\nFIELDS v\nSIZE 4\nTYPE F\nWIDTH 2147483647\nHEIGHT 1\nPOINTS 2147483647\nDATA binary\n",
  )
  let start = header.data_offset.to_int64()
  let size = start + 8589934588L
  let source = binary_file(header, size)
  let last = source.range(2147483646, 1)
  assert_eq(last.offset, start + 8589934584L)
  assert_eq(last.offset + last.byte_count, size)
  let block = last.validate(b"\x00\x00\xc0\x7f"[:])
  assert_eq(block.first_point, 2147483646)
  assert_true(block.get(0, "v") is Single(x) && x.is_nan())
  let cloud = block.as_cloud()
  assert_eq(cloud.meta.width, 1)
  assert_eq(cloud.meta.height, 1)
  assert_true(cloud.get(0, "v") is Single(x) && x.is_nan())
  let illegal = Ok(last.validate(b"\x00\x00\x80\x7f"[:])) catch {
    error => Err(error)
  }
  assert_true(illegal is Err(Invalid("point 2147483647 v[0]: infinity")))
  let first = source.range(0, 1)
  assert_eq(first.offset, start)
  assert_eq(first.validate(b"\x00\x00\x80\x3f"[:]).get(0, "v"), Single(1.0))
}

///|
test "local block comparison keeps exact values at nonzero source offsets" {
  let header = parse_stream_header(
    b"VERSION .7\nFIELDS id\nSIZE 4\nTYPE U\nWIDTH 10\nHEIGHT 2\nPOINTS 20\nDATA binary\n",
  )
  let file = binary_file(header, header.data_offset.to_int64() + 80L)
  let window = file.range(18, 2)
  let a = window.validate(b"\x00\x00\x00\x00\xff\xff\xff\xff"[:])
  let b = window.validate(b"\x00\x00\x00\x00\xfe\xff\xff\xff"[:])
  let cloud = a.as_cloud()
  assert_eq(cloud.meta.width, 2)
  assert_eq(cloud.meta.height, 1)
  let diff = cloud.compare(b.as_cloud())
  assert_eq(diff.difference_count, 1)
  assert_true(
    diff.details[0]
    is Component(i, _, 0, Unsigned(4294967295U), Unsigned(4294967294U)) &&
    a.first_point + i + 1 == 20,
  )
}

///|
test "random binary reads reject mismatched file and range lengths" {
  let header = parse_stream_header(
    b"VERSION .7\nFIELDS v\nSIZE 4\nTYPE F\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA binary\n",
  )
  let expected = header.data_offset.to_int64() + 8L
  for size in [expected - 1L, expected + 1L] {
    let actual = Ok(binary_file(header, size)) catch { error => Err(error) }
    assert_true(actual is Err(Invalid(_)))
  }
  let source = binary_file(header, expected)
  for (start, count) in [(-1, 1), (2, 1), (0, 0), (1, 2), (1, 2147483647)] {
    let actual = Ok(source.range(start, count)) catch { error => Err(error) }
    assert_true(actual is Err(Invalid(_)))
  }
  let last = source.range(1, 1)
  let short = Ok(last.validate(b"\x00\x00\x00"[:])) catch {
    error => Err(error)
  }
  assert_true(
    short
    is Err(
      Invalid(
        "binary range at point 2: TruncatedPayload: expected 4 bytes, got 3",
      ),
    ),
  )
  let long = Ok(last.validate(b"\x00\x00\x00\x00\x00"[:])) catch {
    error => Err(error)
  }
  assert_true(
    long
    is Err(
      Invalid("binary range at point 2: TrailingData: expected 4 bytes, got 5"),
    ),
  )
}

///|
test "unaligned raw floats reject only infinities, including both signs" {
  let head = parse_stream_header(
    b"VERSION .7\nFIELDS i x v\nSIZE 1 4 8\nTYPE I F F\nCOUNT 1 1 2\nWIDTH 3\nHEIGHT 1\nPOINTS 3\nDATA binary\n",
  )
  let part = binary_file(head, head.data_offset.to_int64() + 63L).range(2, 1)
  let records = (x : Int32, hi : Int32, lo : Int32) => {
    let data = @buffer.Buffer()
    data.write_byte(b'\x00')
    data.write_int_le(x)
    data.write_int_le(1)
    data.write_int_le(0x7ff00000)
    data.write_int_le(lo)
    data.write_int_le(hi)
    data.to_bytes()
  }
  for sign in [0, -2147483648] {
    let f = 0x7f800000 | sign
    let d = 0x7ff00000 | sign
    ignore(part.validate(records(f + 1, d, 1)[:]))
    ignore(part.validate(records(f - 1, d - 1, -1)[:]))
    let bad_x = Ok(part.validate(records(f, d, 1)[:])) catch { e => Err(e) }
    let bad_v = Ok(part.validate(records(f + 1, d, 0)[:])) catch { e => Err(e) }
    assert_true(bad_x is Err(Invalid("point 3 x[0]: infinity")))
    assert_true(bad_v is Err(Invalid("point 3 v[1]: infinity")))
  }
}
