///|
/// Use the core round-trip decimal representation. Widen Float32 exactly
/// before formatting, since the ASCII reader parses via Double.
fn decimal(x : Double) -> String {
  if x.is_nan() {
    return "nan"
  }
  if x == 0.0 && x.reinterpret_as_int64() < 0L {
    return "-0.0"
  }
  x.to_string()
}

///|
fn encode_ascii(c : Cloud, header : Bytes) -> Bytes raise PcdError {
  let out = @buffer.Buffer()
  out.write_bytesview(header[:])
  for point in 0..<c.meta.points {
    let base = point * c.meta.layout.stride
    for field in c.meta.layout.fields() {
      for k in 0..<field.count {
        let offset = field.offset + k * field.scalar.size()
        let token = match load_value(c.data, base + offset, field.scalar) {
          Signed(x) => x.to_string()
          Unsigned(x) => x.to_string()
          Single(x) => decimal(x.to_double())
          Real(x) => decimal(x)
        }
        // Account for this token's separator or the final newline.
        guard out.length() <=
          134217728 - token.length() - (if offset == 0 { 1 } else { 2 }) else {
          raise Limit("ASCII output exceeds 128 MiB")
        }
        if offset != 0 {
          out.write_byte(b' ')
        }
        out.write_string_utf8(token)
      }
    }
    out.write_byte(b'\n')
  }
  out.to_bytes()
}
