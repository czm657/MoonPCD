///|
// A caller may reuse one view into a much larger read buffer. Overwriting
// that view after a scan must not affect records owned by the query.
extern "js" fn reuse_row_buffer(query : Preview) -> Bytes =
  #|query => {
  #|  const row = new Uint8Array(1048576).subarray(32, 36);
  #|  for (let i = 0; i < 2; ++i) {
  #|    row.set([i, 0, 0, 100 + i]);
  #|    const error = query.scan(i, row, new Float64Array(6));
  #|    if (error) throw Error(error);
  #|  }
  #|  row.fill(255);
  #|  return query.finish().bytes;
  #|}

///|
test "spatial search owns one-row blocks even when the input buffer is reused" {
  let prefix = b"VERSION .7\nFIELDS x y z tag\nSIZE 1 1 1 1\nTYPE U U U U\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA binary\n"
  let query = spatial_search(
    prefix,
    prefix.length().to_double() + 8,
    0,
    0,
    0,
    0,
  )
  assert_eq(reuse_row_buffer(query), b"\x00\x00\x00\x64\x01\x00\x00\x65")
}
