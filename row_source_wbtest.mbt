///|
test "a stream header cannot bypass the packed cloud limit via a callback" {
  let header = parse_stream_header(
    b"VERSION .7\nFIELDS x\nSIZE 8\nTYPE F\nWIDTH 1073741824\nHEIGHT 1\nPOINTS 1073741824\nDATA binary\n",
  )
  let mut called = false
  let result = Ok(
    from_row_fn(header.meta, _ => {
      called = true
      raise Invalid("row callback should not run")
    }),
  ) catch {
    e => Err(e)
  }
  assert_true(result is Err(Limit(_)))
  assert_false(called)
}

///|
test "row callback snapshots a reusable buffer in organized point order" {
  let meta = metadata(layout([("pair", U16, 2), ("z", F64, 1)]), 2, 2)
  let row : Array[Value] = [Unsigned(1U), Unsigned(0U), Real(-0.0)]
  let visited = []
  let cloud = from_row_fn(meta, i => {
    visited.push(i)
    row[1] = Unsigned(i.reinterpret_as_uint())
    row
  })
  assert_eq(visited, [0, 1, 2, 3])
  row[1] = Unsigned(99U)
  for i in 0..<4 {
    assert_eq(
      cloud.get(i, "pair", component=1),
      Unsigned(i.reinterpret_as_uint()),
    )
  }
  assert_component(cloud.get(3, "z"), Real(-0.0))
  assert_eq((cloud.meta.width, cloud.meta.height), (2, 2))
}

///|
test "row callback reports an error before requesting later rows" {
  let meta = metadata(layout([("id", U8, 1)]), 3, 1)
  for sample in 0..<3 {
    let seen = []
    try {
      ignore(
        from_row_fn(meta, i => {
          seen.push(i)
          if i == 0 {
            return [Unsigned(0U)]
          }
          match sample {
            0 => raise Invalid("no source row")
            1 => []
            _ => [Unsigned(256U)]
          }
        }),
      )
      fail("accepted an invalid row")
    } catch {
      Invalid(msg) => {
        assert_eq(seen, [0, 1])
        if sample == 0 {
          assert_eq(msg, "no source row")
        }
      }
      _ => fail("unexpected error")
    }
  }
}
