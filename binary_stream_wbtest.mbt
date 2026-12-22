///|
async test "stream records agree with whole-cloud decode across blocks" {
  let bytes = @fs.read_binary("testdata/mixed_binary.pcd")
  let header = parse_stream_header(bytes)
  let cloud = decode(bytes)
  let stream = binary_stream(header, block_bytes=114)
  stream.check_size(152L)
  assert_eq(stream.next_size(), 114)
  let first = stream.consume(bytes[207:321])
  assert_eq(first.points, 3)
  assert_eq(first.first_point, 0)
  assert_eq(first.get(1, "time"), cloud.get(1, "time"))
  assert_eq(
    first.get(1, "descriptor", component=2),
    cloud.get(1, "descriptor", component=2),
  )
  assert_eq(first.records(), cloud.records()[:114])
  let last = stream.consume(bytes[321:])
  assert_eq(last.first_point, 3)
  assert_eq(last.points, 1)
  assert_eq(last.get(0, "ring"), cloud.get(3, "ring"))
  assert_eq(stream.next_size(), 0)
  stream.finish(eof=true)
  let trailing = Ok(stream.finish(eof=false)) catch { error => Err(error) }
  assert_true(trailing is Err(Invalid(_)))
}

///|
test "wide payload arithmetic and bounded whole-cloud constructors" {
  let bytes = b"VERSION .7\nFIELDS v\nSIZE 8\nTYPE F\nWIDTH 2147483647\nHEIGHT 1\nPOINTS 2147483647\nDATA binary\n"
  let header = parse_stream_header(bytes)
  let stream = binary_stream(header)
  assert_eq(stream.payload_size, 17179869176L)
  assert_eq(stream.next_size(), 1048576)
  for size in [17179869175L, 17179869177L] {
    let wrong = Ok(stream.check_size(size)) catch { error => Err(error) }
    assert_true(wrong is Err(Invalid(_)))
  }
  let incomplete = Ok(stream.finish(eof=true)) catch { error => Err(error) }
  assert_true(incomplete is Err(Invalid(_)))
  let old_header = Ok(parse_header(bytes)) catch { error => Err(error) }
  assert_true(old_header is Err(Limit(_)))
  let constructed = Ok(from_rows(header.meta, [])) catch { error => Err(error) }
  assert_true(constructed is Err(Limit(_)))
  let overflow = Ok(
    parse_stream_header(
      b"VERSION .7\nFIELDS v\nSIZE 8\nTYPE F\nWIDTH 2147483647\nHEIGHT 2\nPOINTS 2147483647\nDATA binary\n",
    ),
  ) catch {
    error => Err(error)
  }
  assert_true(overflow is Err(Limit(_)))
}

///|
test "truncated and infinite block do not advance the stream" {
  let header = parse_stream_header(
    b"VERSION .7\nFIELDS v\nSIZE 4\nTYPE F\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA binary\n",
  )
  let stream = binary_stream(header, block_bytes=4)
  let first = stream.consume(b"\x00\x00\xc0\x7f"[:])
  assert_true(first.get(0, "v") is Single(x) && x.is_nan())
  let short = Ok(stream.consume(b"\x00\x00"[:])) catch { error => Err(error) }
  assert_true(short is Err(Invalid(_)))
  let infinity = Ok(stream.consume(b"\x00\x00\x80\xff"[:])) catch {
    error => Err(error)
  }
  assert_true(infinity is Err(Invalid("point 2 v[0]: infinity")))
  assert_eq(stream.consume(b"\x00\x00\x00\x00"[:]).first_point, 1)
  stream.finish(eof=true)
}

///|
async test "block statistics agree with whole-cloud field bounds" {
  let bytes = @fs.read_binary("testdata/mixed_binary.pcd")
  let header = parse_stream_header(bytes)
  let stream = binary_stream(header, block_bytes=76)
  let names = ["time", "descriptor", "ring"]
  let stats = binary_statistics(header.meta, names[:])
  let first = stream.consume(bytes[207:283])
  let last = stream.consume(bytes[283:])
  let out_of_order = Ok(stats.add(last)) catch { error => Err(error) }
  assert_true(out_of_order is Err(Invalid(_)))
  stats.add(first)
  let incomplete = Ok(stats.finish()) catch { error => Err(error) }
  assert_true(incomplete is Err(Invalid(_)))
  stats.add(last)
  stream.finish(eof=true)
  let cloud = decode(bytes)
  for i, result in stats.finish() {
    assert_eq(result.field.name, names[i])
    for j, component in cloud.field_stats(names[i]) {
      let actual = result.components[j]
      assert_eq(actual.bounds, component.bounds)
      assert_eq(actual.finite_count, component.finite_count)
      assert_eq(actual.nan_count, component.nan_count)
    }
  }
}

///|
async test "binary comparison reports global points and agrees with Cloud.compare" {
  let expected = @fs.read_binary("testdata/mixed_binary.pcd")
  let actual = @fs.read_binary("testdata/changed.pcd")
  let a_head = parse_stream_header(expected)
  let b_head = parse_stream_header(actual)
  let a = binary_stream(a_head, block_bytes=38)
  let b = binary_stream(b_head, block_bytes=38)
  let comparison = binary_comparison(a.meta, b.meta, by_name=true)
  let incomplete = Ok(comparison.finish()) catch { error => Err(error) }
  assert_true(incomplete is Err(Invalid(_)))
  for p in 0..<4 {
    let start = p * 38
    let x = a_head.data_offset + start
    let y = b_head.data_offset + start
    comparison.add(a.consume(expected[x:x + 38]), b.consume(actual[y:y + 38]))
  }
  a.finish(eof=true)
  b.finish(eof=true)
  let result = comparison.finish()
  assert_eq(
    result.difference_count,
    decode(expected).compare(decode(actual)).difference_count.to_int64(),
  )
  assert_true(result.points_compared)
  assert_true(
    result.details[0] is Component(1, field, 0, Unsigned(7U), Unsigned(6U)) &&
    field.name == "ring",
  )
}
