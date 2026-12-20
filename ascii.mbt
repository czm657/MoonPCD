///|
/// Accept decimal tokens only. The core parser checks placement of signs,
/// decimal points and exponent digits, as well as target integer bounds.
fn parse_value(
  token : String,
  f : Field,
  point : Int32,
) -> Value raise PcdError {
  fn bad_number() -> PcdError {
    Invalid(
      "point \{point+1} \{f.name}: invalid or OutOfRange value '\{token}'",
    )
  }
  guard token.length() <= 128 else {
    raise Limit("point \{point+1} \{f.name}: number exceeds 128 bytes")
  }
  let float = f.scalar == F32 || f.scalar == F64
  if float && token.to_lower() == "nan" {
    return if f.scalar == F32 {
      Single(Float::from_double(@double.not_a_number))
    } else {
      Real(@double.not_a_number)
    }
  }
  for c in token {
    if (c >= '0' && c <= '9') || c == '-' || c == '+' {
      continue
    }
    if float && (c == '.' || c == 'e' || c == 'E') {
      continue
    }
    raise bad_number()
  }
  match f.scalar {
    I8 | I16 | I32 => {
      let x = @string.parse_int(token, radix=10) catch {
        _ => raise bad_number()
      }
      Signed(x)
    }
    U8 | U16 | U32 => {
      let x = @string.parse_uint(token, radix=10) catch {
        _ => raise bad_number()
      }
      Unsigned(x)
    }
    F32 | F64 => {
      let x = @string.parse_double(token) catch { _ => raise bad_number() }
      if f.scalar == F32 {
        Single(Float::from_double(x))
      } else {
        Real(x)
      }
    }
  }
}

///|
/// Parse one record at a time. Skip blank lines but never borrow a value
/// from the next non-empty row to complete a short point.
fn decode_ascii(meta : Metadata, bytes : BytesView) -> Cloud raise PcdError {
  let out = @buffer.Buffer()
  let mut start = 0
  let mut p = 0
  for end in 0..<=bytes.length() {
    if end < bytes.length() && bytes[end] != b'\n' {
      continue
    }
    guard end - start <= 1048576 else {
      raise Limit("point \{p+1}: row exceeds 1 MiB")
    }
    let row = words(bytes[start:end], 4096, "RowArity at point \{p+1}")
    start = end + 1
    if row.is_empty() {
      continue
    }
    guard p < meta.points else {
      raise Invalid("PointCountMismatch: unexpected point \{p+1}")
    }
    guard row.length() == meta.layout.components else {
      raise Invalid(
        "RowArity at point \{p+1}: expected \{meta.layout.components}, got \{row.length()}",
      )
    }
    let mut i = 0
    for field in meta.layout.fields() {
      for k in 0..<field.count {
        let v = parse_value(row[i + k], field, p)
        append_value(out, field, v, p)
      }
      i += field.count
    }
    p += 1
  }
  guard p == meta.points else {
    raise Invalid("PointCountMismatch: expected \{meta.points}, got \{p}")
  }
  { meta, data: out.to_bytes()[:], }
}
