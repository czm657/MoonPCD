///|
/// Append a component only if its variant and range agree with the declaration.
fn append_value(
  buf : @buffer.Buffer,
  field : Field,
  v : Value,
  p : Int32,
) -> Unit raise PcdError {
  let s = field.scalar
  match (s, v) {
    (I8, Signed(x)) if x >= -128 && x <= 127 => buf.write_byte(x.to_byte())
    (U8, Unsigned(x)) if x <= 255U => buf.write_byte(x.to_byte())
    (I16, Signed(x)) if x >= -32768 && x <= 32767 => {
      buf.write_byte(x.to_byte())
      buf.write_byte((x >> 8).to_byte())
    }
    (U16, Unsigned(x)) if x <= 65535U => buf.write_uint16_le(x.to_uint16())
    (I32, Signed(x)) => buf.write_int_le(x)
    (U32, Unsigned(x)) => buf.write_uint_le(x)
    (F32, Single(x)) if !x.is_inf() => buf.write_float_le(x)
    (F64, Real(x)) if !x.is_inf() => buf.write_double_le(x)
    _ =>
      raise Invalid("point \{p+1} \{field.name}: type mismatch or OutOfRange")
  }
}

///|
/// A streaming header may describe more bytes than a resident cloud allows.
fn check_cloud_size(meta : Metadata) -> Unit raise PcdError {
  guard meta.points <= 67108864 / meta.layout.stride else {
    raise Limit("packed payload exceeds 64 MiB")
  }
}

///|
/// Build records in field order. Expand multi-component fields within each row.
pub fn from_rows(
  meta : Metadata,
  rows : Array[Array[Value]],
) -> Cloud raise PcdError {
  check_cloud_size(meta)
  guard rows.length() == meta.points else {
    raise Invalid(
      "PointCountMismatch: expected \{meta.points}, got \{rows.length()}",
    )
  }
  from_row_fn(meta, p => rows[p])
}

///|
/// Build a cloud one row at a time without retaining an array of boxed rows.
/// The callback is evaluated in point order, starting at zero, and may reuse
/// its row array. The resulting packed cloud is still subject to the normal
/// in-memory size limit. Errors stop construction before the next callback.
pub fn from_row_fn(
  meta : Metadata,
  row_at : (Int32) -> Array[Value] raise PcdError,
) -> Cloud raise PcdError {
  check_cloud_size(meta)
  let buf = @buffer.Buffer(capacity=meta.points * meta.layout.stride)
  for p in 0..<meta.points {
    let row = row_at(p)
    guard row.length() == meta.layout.components else {
      raise Invalid(
        "RowArity at point \{p+1}: expected \{meta.layout.components}, got \{row.length()}",
      )
    }
    let mut i = 0
    for field in meta.layout.fields() {
      for k in 0..<field.count {
        append_value(buf, field, row[i + k], p)
      }
      i += field.count
    }
  }
  { meta, data: buf.to_bytes()[:], }
}

///|
fn scalar_code(s : Scalar) -> String {
  match s {
    F32 | F64 => "F"
    U8 | U16 | U32 => "U"
    I8 | I16 | I32 => "I"
  }
}

///|
fn write_header(meta : Metadata, encoding : Encoding) -> Bytes raise PcdError {
  let fields = meta.layout.fields()
  let names = fields.iter().map(f => f.name).join(" ")
  let sizes = fields.iter().map(f => f.scalar.size().to_string()).join(" ")
  let types = fields.iter().map(f => scalar_code(f.scalar)).join(" ")
  let counts = fields.iter().map(f => f.count.to_string()).join(" ")
  let pose = meta.viewpoint().iter().map(decimal).join(" ")
  let mode = match encoding {
    Binary => "binary"
    Ascii => "ascii"
    BinaryCompressed => "binary_compressed"
  }
  let text = [
      "VERSION 0.7",
      "FIELDS \{names}",
      "SIZE \{sizes}",
      "TYPE \{types}",
      "COUNT \{counts}",
      "WIDTH \{meta.width}",
      "HEIGHT \{meta.height}",
      "VIEWPOINT \{pose}",
      "POINTS \{meta.points}",
      "DATA \{mode}",
      "",
    ]
    .iter()
    .join("\n")
  let header = @utf8.encode(text)
  if header.length() > 65536 {
    raise Limit("output header exceeds 64 KiB")
  }
  header
}

///|
/// A normalized DATA binary header for this cloud, including its shape and
/// viewpoint. Write it followed by records() to avoid copying the payload.
pub fn Cloud::binary_header(self : Cloud) -> Bytes raise PcdError {
  write_header(self.meta, Binary)
}

///|
/// Encode a complete file. Normalize the header, preserving the source schema and pose.
pub fn encode(cloud : Cloud, mode : Encoding) -> Bytes raise PcdError {
  let header = write_header(cloud.meta, mode)
  match mode {
    Binary => {
      let out = @buffer.Buffer(capacity=header.length() + cloud.data.length())
      out.write_bytesview(header[:])
      out.write_bytesview(cloud.data)
      out.to_bytes()
    }
    Ascii => encode_ascii(cloud, header)
    BinaryCompressed => encode_compressed(cloud, header)
  }
}
