///|
test "geometry consumes the short final piece of a split target block" {
  let header = b"VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nWIDTH 131073\nHEIGHT 1\nPOINTS 131073\nDATA binary\n"
  let points = geometry_batch_rows + 1
  let payload = Bytes::makei(points * 12, i => {
    if i < geometry_batch_rows * 12 {
      match i % 12 {
        2 => b'\x80'
        3 => b'\x3f'
        _ => b'\x00'
      }
    } else {
      b'\x00'
    }
  })
  let file = binary_file(
    parse_stream_header(header),
    (header.length() + payload.length()).to_int64(),
  )
  let directory = index_directory(file)
  let whole = file.range(0, points)
  directory.add(whole.validate(payload[:]))
  let tail = file.range(geometry_batch_rows, 1)
  let row = tail.validate(payload[geometry_batch_rows * 12:])
  let query = geometry_query(row, directory)
  let first = query.next().unwrap()
  assert_eq(first.first_point, 0)
  assert_eq(first.points, geometry_batch_rows)
  query.add(geometry_target(first.validate(payload[:geometry_batch_rows * 12])))
  let last = query.next().unwrap()
  assert_eq(last.first_point, geometry_batch_rows)
  assert_eq(last.points, 1)
  query.add(geometry_target(row))
  assert_true(query.next() is None)
  let stats = geometry_summary(0.0)
  let mut found = None
  query.finish(stats, hit => found = Some(hit))
  let hit = found.unwrap()
  assert_eq(hit.neighbor, Some(geometry_batch_rows))
  assert_eq(hit.distance, Some(0.0))
  assert_eq(stats.total, 1)
  assert_eq(stats.above, 0)
}
