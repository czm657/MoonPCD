///|
/// A typed field component. Integer widths are given by the field's Scalar.
#derive(Eq, @debug.Debug)
pub(all) enum Value {
  Signed(Int32)
  Unsigned(UInt32)
  Single(Float)
  Real(Double)
}

///|
/// Packed little-endian records with immutable metadata.
pub struct Cloud {
  meta : Metadata
  priv data : BytesView
}

///|
/// Expose tightly packed records without copying or decoding the other fields.
pub fn Cloud::records(self : Cloud) -> BytesView {
  self.data
}

///|
fn word(data : BytesView, pos : Int32) -> Int32 {
  data[pos].to_int() |
  (data[pos + 1].to_int() << 8) |
  (data[pos + 2].to_int() << 16) |
  (data[pos + 3].to_int() << 24)
}

///|
/// Offsets here are safe only after validating the full buffer and indexes.
fn load_value(data : BytesView, pos : Int32, scalar : Scalar) -> Value {
  match scalar {
    I8 => Signed(data[pos].to_int() << 24 >> 24)
    U8 => Unsigned(data[pos].to_int().reinterpret_as_uint())
    I16 | U16 => {
      let raw = data[pos].to_int() | (data[pos + 1].to_int() << 8)
      if scalar == I16 {
        Signed(raw << 16 >> 16)
      } else {
        Unsigned(raw.reinterpret_as_uint())
      }
    }
    I32 => Signed(word(data, pos))
    U32 => Unsigned(word(data, pos).reinterpret_as_uint())
    F32 => Single(Float::reinterpret_from_int(word(data, pos)))
    F64 => {
      let low = word(data, pos).reinterpret_as_uint().to_uint64()
      let high = word(data, pos + 4).reinterpret_as_uint().to_uint64()
      Real(((high << 32) | low).reinterpret_as_double())
    }
  }
}

///|
/// Widen a component exactly for numeric operations across scalar types.
fn load_numeric(data : BytesView, pos : Int32, scalar : Scalar) -> Double {
  // The common XYZ path does not need an intermediate boxed Value.
  if scalar == F32 {
    return Float::reinterpret_from_int(word(data, pos)).to_double()
  }
  match load_value(data, pos, scalar) {
    Signed(x) => x.to_double()
    Unsigned(x) => x.to_double()
    Single(x) => x.to_double()
    Real(x) => x
  }
}

///|
/// Look up a zero-based point and component, leaving the full cloud intact.
pub fn Cloud::get(
  self : Cloud,
  point : Int32,
  name : String,
  component~ : Int32 = 0,
) -> Value raise PcdError {
  record_value(
    self.data,
    self.meta.layout,
    self.meta.points,
    point,
    name,
    component,
  )
}

///|
fn record_value(
  data : BytesView,
  layout : Layout,
  points : Int32,
  point : Int32,
  name : String,
  component : Int32,
) -> Value raise PcdError {
  guard point >= 0 && point < points else {
    raise Invalid("point index \{point} out of range")
  }
  guard layout.field(name) is Some(field) else {
    raise Invalid("unknown field: \{name}")
  }
  guard component >= 0 && component < field.count else {
    raise Invalid("component \{component} out of range for \{name}")
  }
  let offset = point * layout.stride +
    field.offset +
    component * field.scalar.size()
  load_value(data, offset, field.scalar)
}

///|
fn validate_binary_size(
  expected : Int64,
  actual : Int64,
) -> Unit raise PcdError {
  if actual != expected {
    let why = if actual < expected {
      "TruncatedPayload"
    } else {
      "TrailingData"
    }
    raise Invalid("\{why}: expected \{expected} bytes, got \{actual}")
  }
}

///|
// Check the high byte first for both IEEE formats. Test raw words to
// distinguish infinities from NaNs without rewriting their payloads.
fn binary_infinite(bytes : BytesView, pos : Int32, width : Int32) -> Bool {
  if (bytes[pos + width - 1].to_int() & 0x7f) != 0x7f {
    false
  } else if width == 4 {
    (word(bytes, pos) & 0x7fffffff) == 0x7f800000
  } else {
    (word(bytes, pos + 4) & 0x7fffffff) == 0x7ff00000 && word(bytes, pos) == 0
  }
}

///|
fn validate_binary_values(
  layout : Layout,
  bytes : BytesView,
  points : Int32,
  first_point : Int32,
) -> Unit raise PcdError {
  // Check floating fields once. Keep the original NaN payloads for binary output.
  for f in layout.fields() {
    if f.scalar != F32 && f.scalar != F64 {
      continue
    }
    let width = f.scalar.size()
    // Scalar fields (including XYZ) need just one strided pass.
    if f.count == 1 {
      for p in 0..<points {
        if binary_infinite(bytes, p * layout.stride + f.offset, width) {
          raise Invalid("point \{first_point+p+1} \{f.name}[0]: infinity")
        }
      }
      continue
    }
    for p in 0..<points {
      for k in 0..<f.count {
        let pos = p * layout.stride + f.offset + k * width
        if binary_infinite(bytes, pos, width) {
          raise Invalid("point \{first_point+p+1} \{f.name}[\{k}]: infinity")
        }
      }
    }
  }
}

///|
fn decode_binary(meta : Metadata, bytes : BytesView) -> Cloud raise PcdError {
  validate_binary_size(
    meta.points.to_int64() * meta.layout.stride.to_int64(),
    bytes.length().to_int64(),
  )
  validate_binary_values(meta.layout, bytes, meta.points, 0)
  { meta, data: bytes, }
}

///|
/// Validate and borrow tightly packed little-endian records without a PCD header.
pub fn from_records(
  meta : Metadata,
  records : BytesView,
) -> Cloud raise PcdError {
  check_cloud_size(meta)
  decode_binary(meta, records)
}

///|
/// Read and validate a complete PCD file.
pub fn decode(data : Bytes) -> Cloud raise PcdError {
  guard data.length() <= 134217728 else { raise Limit("input exceeds 128 MiB") }
  let h = parse_header(data)
  match h.encoding {
    Binary => decode_binary(h.meta, data[h.data_offset:])
    Ascii => decode_ascii(h.meta, data[h.data_offset:])
    BinaryCompressed => decode_compressed(h.meta, data[h.data_offset:])
  }
}

///|
/// Validate both header and payload using the same checks as decode.
pub fn validate(data : Bytes) -> Unit raise PcdError {
  ignore(decode(data))
}
