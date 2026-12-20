///|
async test "mixed binary starts with a space byte and preserves pose" {
  let raw = @fs.read_binary("testdata/mixed_binary.pcd")
  let h = parse_header(raw)
  assert_eq(h.data_offset, 207)
  assert_eq(raw[h.data_offset], b' ')
  assert_eq(h.meta.layout.stride, 38)
  assert_eq(h.meta.layout.fields()[5].offset, 18)
  assert_eq(h.meta.points, 4)
  assert_eq(h.meta.viewpoint()[1], -2.0)
  assert_eq(parse_header(raw[:207].to_owned()).encoding, Binary)
}

///|
async test "CRLF and optional COUNT" {
  let h = parse_header(@fs.read_binary("testdata/reordered_ascii.pcd"))
  assert_eq(h.meta.layout.stride, 14)
  assert_eq(h.meta.layout.fields()[0].name, "z")
  assert_eq(h.encoding, Ascii)
}

///|
test "minimal .7 header and optional pose" {
  let h = parse_header(
    b"VERSION .7\nFIELDS tag37\nSIZE 2\nTYPE U\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA binary\n",
  )
  assert_eq(h.meta.viewpoint()[3], 1.0)
  assert_eq(h.meta.layout.stride, 2)
}

///|
async test "malformed declarations and header-only compressed input" {
  for file in ["bad_field_arity", "bad_count", "bad_shape"] {
    let bytes = @fs.read_binary("testdata/\{file}.pcd")
    let result = Some(parse_header(bytes)) catch { _ => None }
    assert_true(result is None)
  }
  let compressed = @fs.read_binary("testdata/compressed_header.pcd")
  let header = parse_header(compressed)
  assert_eq(header.encoding, BinaryCompressed)
  assert_eq(header.data_offset, compressed.length())
}

///|
test "bound payload before multiplying and reject bad header order" {
  let spec = layout([("v", F64, 4096)])
  let result = Some(metadata(spec, 2147483647, 2147483647)) catch {
    Limit(_) => None
    e => raise e
  }
  assert_true(result is None)
  for
    bytes in [
      b"VERSION .7\nDATA ascii\n", b"VERSION .7\nFIELDS a\nTYPE F\nSIZE 4\nDATA binary\n",
      b"VERSION .7\nFIELDS x\n",
    ] {
    let header = Some(parse_header(bytes)) catch {
      Invalid(_) => None
      e => raise e
    }
    assert_true(header is None)
  }
}
