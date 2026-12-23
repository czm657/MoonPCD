///|
test "point selection deduplicates unsorted indices and retains source order" {
  let pose : Array[Double] = [3, 2, 1, 1, 0, 0, 0]
  let meta = metadata(layout([("id", U8, 1)]), 5, 2, viewpoint=pose)
  let source = from_records(meta, b"0123456789"[:])
  let indices = [8, 2, 0, 8, 7, 2]
  let kept = source.filter_points(indices[:], keep=true)
  let removed = source.filter_points(indices[:])
  assert_eq(kept.records(), b"0278"[:])
  assert_eq(removed.records(), b"134569"[:])
  assert_eq((kept.meta.width, kept.meta.height, kept.meta.points), (4, 1, 4))
  assert_eq(removed.meta.viewpoint().to_owned(), pose)
  assert_eq(source.records(), b"0123456789"[:])
  assert_eq(indices, [8, 2, 0, 8, 7, 2])
  let all = [9, 7, 5, 3, 1, 0, 2, 4, 6, 8]
  let empty : Array[Int32] = []
  for
    copy in [
      source.filter_points(empty[:]),
      source.filter_points(all[:], keep=true),
    ] {
    assert_eq(copy.meta.height, 2)
    assert_eq(copy.compare(source).difference_count, 0)
  }
}

///|
test "filter rejects out of bounds indices and empty results" {
  let cloud = from_records(metadata(layout([("id", U8, 1)]), 2, 1), b"ab"[:])
  for i in [-1, 2, 2147483647] {
    let result = Ok(cloud.filter_points([0, i][:])) catch { e => Err(e) }
    assert_true(result is Err(Invalid(_)))
  }
  for (indices, keep) in [([0, 1, 0], false), ([], true)] {
    let result = Ok(cloud.filter_points(indices[:], keep~)) catch {
      e => Err(e)
    }
    assert_true(result is Err(Unsupported(_)))
  }
}

///|
test "append aligns complete fields without changing bits or dropping duplicate points" {
  let schema = layout([("id", U32, 1), ("velocity", F32, 2), ("time", F64, 1)])
  let pose : Array[Double] = [0, 1, 2, 1, 0, 0, 0]
  let first = from_rows(metadata(schema, 1, 2, viewpoint=pose), [
    [Unsigned(1U), Single(-1.0F), Single(2.0F), Real(1700000000.25)],
    [Unsigned(2U), Single(0.0F), Single(0.0F), Real(-0.0)],
  ])
  let second = from_rows(metadata(schema, 2, 1), [
    [
      Unsigned(4294967295U),
      Single(Float::reinterpret_from_int(0x7fc01234)),
      Single(-0.0F),
      Real(1700000000.75),
    ],
    [Unsigned(2U), Single(0.0F), Single(0.0F), Real(-0.0)],
  ])
  let reordered = second.select_fields(["time", "id", "velocity"][:])
  let split = first.records().length()
  for incoming in [second, reordered] {
    let output = first.append_points(incoming)
    assert_eq(
      (output.meta.width, output.meta.height, output.meta.points),
      (4, 1, 4),
    )
    assert_eq(output.meta.viewpoint().to_owned(), pose)
    assert_eq(output.meta.layout.fields(), schema.fields())
    assert_eq(output.records()[:split], first.records())
    assert_eq(output.records()[split:], second.records())
    let tail = output.filter_points([3, 2][:], keep=true)
    assert_eq(tail.records(), second.records())
    for mode in [Binary, BinaryCompressed] {
      assert_eq(decode(encode(output, mode)).records(), output.records())
    }
  }
}

///|
test "append rejects missing, extra, renamed, retyped and resized fields" {
  let schema = layout([("id", U8, 1), ("v", F32, 2)])
  let source = from_records(
    metadata(schema, 1, 1),
    Bytes::make(schema.stride, b'\x00')[:],
  )
  for
    other in [
      layout([("id", U8, 1)]),
      layout([("id", U8, 1), ("v", F32, 2), ("z", F32, 1)]),
      layout([("ID", U8, 1), ("v", F32, 2)]),
      layout([("id", I8, 1), ("v", F32, 2)]),
      layout([("id", U8, 1), ("v", F32, 1)]),
    ] {
    let incoming = from_records(
      metadata(other, 1, 1),
      Bytes::make(other.stride, b'\x00')[:],
    )
    let result = Ok(source.append_points(incoming)) catch { e => Err(e) }
    assert_true(result is Err(Invalid(_)))
  }
}

///|
test "point edits check packed size before allocating the output" {
  let source = metadata(layout([("v", F64, 4096)]), 1, 1)
  assert_eq(edited_metadata(source, 2048).points, 2048)
  let overflow = Ok(edited_metadata(source, 2049)) catch { e => Err(e) }
  assert_true(overflow is Err(Limit(_)))
}

///|
test "binary edit headers support streamed payloads and retain the pose" {
  let input = parse_stream_header(
    b"VERSION .7\nFIELDS id\nSIZE 4\nTYPE U\nWIDTH 2\nHEIGHT 2\nVIEWPOINT 1 2 3 1 0 0 0\nPOINTS 4\nDATA binary\n",
  )
  let source = binary_file(input, input.data_offset.to_int64() + 16L)
  let head = parse_stream_header(source.header_for_points(268435456))
  assert_eq(head.meta.points, 268435456)
  assert_eq(head.meta.height, 1)
  assert_eq(head.meta.viewpoint()[1], 2.0)
  assert_eq(head.meta.layout.stride, 4)
  let invalid = Ok(source.header_for_points(0)) catch { error => Err(error) }
  assert_true(invalid is Err(Unsupported(_)))
}
