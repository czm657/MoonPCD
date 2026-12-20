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
  guard point >= 0 && point < self.meta.points else {
    raise Invalid("point index \{point} out of range")
  }
  guard self.meta.layout.field(name) is Some(field) else {
    raise Invalid("unknown field: \{name}")
  }
  guard component >= 0 && component < field.count else {
    raise Invalid("component \{component} out of range for \{name}")
  }
  let offset = point * self.meta.layout.stride +
    field.offset +
    component * field.scalar.size()
  load_value(self.data, offset, field.scalar)
}

///|
fn decode_binary(meta : Metadata, bytes : BytesView) -> Cloud raise PcdError {
  let expected = meta.points * meta.layout.stride
  if bytes.length() != expected {
    let why = if bytes.length() < expected {
      "TruncatedPayload"
    } else {
      "TrailingData"
    }
    raise Invalid("\{why}: expected \{expected} bytes, got \{bytes.length()}")
  }
  // Check floating fields once. Keep the original NaN payloads for binary output.
  for f in meta.layout.fields() {
    if f.scalar != F32 && f.scalar != F64 {
      continue
    }
    for p in 0..<meta.points {
      for k in 0..<f.count {
        let pos = p * meta.layout.stride + f.offset + k * f.scalar.size()
        let infinite = match load_value(bytes, pos, f.scalar) {
          Single(x) => x.is_inf()
          Real(x) => x.is_inf()
          _ => false
        }
        if infinite {
          raise Invalid("point \{p+1} \{f.name}[\{k}]: infinity")
        }
      }
    }
  }
  { meta, data: bytes, }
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
