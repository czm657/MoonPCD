///|
/// PCD 0.7 storage modes.
#derive(Eq, @debug.Debug)
pub(all) enum Encoding {
  Ascii
  Binary
  BinaryCompressed
}

///|
/// Dimensions and pose shared by the two encodings.
#derive(@debug.Debug)
pub struct Metadata {
  layout : Layout
  width : Int32
  height : Int32
  points : Int32
  priv pose : Array[Double]
}

///|
/// Translation followed by quaternion (tx ty tz qw qx qy qz).
pub fn Metadata::viewpoint(self : Metadata) -> ArrayView[Double] {
  self.pose[:]
}

///|
/// Construct metadata, checking multiplication before any payload allocation.
pub fn metadata(
  layout : Layout,
  width : Int32,
  height : Int32,
  viewpoint~ : Array[Double] = [0, 0, 0, 1, 0, 0, 0],
) -> Metadata raise PcdError {
  checked_metadata(layout, width, height, viewpoint, whole_cloud=true)
}

///|
fn checked_metadata(
  layout : Layout,
  width : Int32,
  height : Int32,
  viewpoint : Array[Double],
  whole_cloud~ : Bool,
) -> Metadata raise PcdError {
  guard width >= 0 && height >= 0 else { raise Invalid("negative dimensions") }
  guard width > 0 && height > 0 else { raise Unsupported("empty cloud") }
  guard !whole_cloud || width <= 67108864 / layout.stride / height else {
    raise Limit("packed payload exceeds 64 MiB")
  }
  guard width <= 2147483647 / height else {
    raise Limit("point count exceeds 2147483647")
  }
  guard viewpoint.length() == 7 else {
    raise Invalid("VIEWPOINT requires 7 numbers")
  }
  for x in viewpoint {
    if x.is_nan() || x.is_inf() {
      raise Invalid("non-finite VIEWPOINT")
    }
  }
  { layout, width, height, points: width * height, pose: viewpoint.copy(), }
}

///|
/// data_offset is the first byte after the DATA line terminator.
#derive(@debug.Debug)
pub struct Header {
  meta : Metadata
  encoding : Encoding
  data_offset : Int32
}

///|
/// Only space, tab and CR separate tokens within a line.
fn words(
  line : BytesView,
  max_tokens : Int32,
  context : String,
) -> Array[String] raise PcdError {
  let tokens = []
  let mut start = 0
  for i in 0..<=line.length() {
    if i == line.length() ||
      line[i] == b' ' ||
      line[i] == b'\t' ||
      line[i] == b'\r' {
      if i > start {
        guard tokens.length() < max_tokens else {
          raise Invalid("\{context}: too many values")
        }
        tokens.push(@utf8.decode_lossy(line[start:i]))
      }
      start = i + 1
    } else if line[i] < b'!' || line[i] > b'~' {
      raise Invalid("\{context}: expected ASCII")
    }
  }
  tokens
}

///|
fn natural(token : String, key : String) -> Int32 raise PcdError {
  for c in token {
    if c < '0' || c > '9' {
      raise Invalid("\{key}: expected unsigned decimal, got \{token}")
    }
  }
  @string.parse_int(token, radix=10) catch {
    _ => raise Invalid("\{key}: invalid integer \{token}")
  }
}

///|
fn scalar_type(t : String, size : Int32) -> Scalar raise PcdError {
  match (t, size) {
    ("I", 1) => I8
    ("I", 2) => I16
    ("I", 4) => I32
    ("U", 1) => U8
    ("U", 2) => U16
    ("U", 4) => U32
    ("F", 4) => F32
    ("F", 8) => F64
    ("I" | "U", 8) => raise Unsupported("64-bit integers")
    _ => raise Invalid("invalid TYPE/SIZE pair \{t}/\{size}")
  }
}

///|
fn parse_lines(
  rows : Array[Array[String]],
  offset : Int32,
  stream_binary : Bool,
) -> Header raise PcdError {
  let mut index = 0
  fn take(key : String, size : Int32) -> Array[String] raise PcdError {
    guard index < rows.length() && rows[index][0] == key else {
      raise Invalid("expected \{key} at declaration \{index+1}")
    }
    let row = rows[index]
    index += 1
    if row.length() < 2 || (size >= 0 && row.length() != size + 1) {
      raise Invalid(
        "FieldArity \{key}: expected \{size}, got \{row.length()-1}",
      )
    }
    row
  }
  let version = take("VERSION", 1)[1]
  guard version == ".7" || version == "0.7" else {
    raise Unsupported("VERSION \{version}")
  }
  let names = take("FIELDS", -1)
  let n = names.length() - 1
  let sizes = take("SIZE", n)
  let types = take("TYPE", n)
  let counts = if index < rows.length() && rows[index][0] == "COUNT" {
    Some(take("COUNT", n))
  } else {
    None
  }
  let specs = []
  for i in 1..<=n {
    let count = match counts {
      Some(v) => natural(v[i], "COUNT")
      None => 1
    }
    specs.push(
      (names[i], scalar_type(types[i], natural(sizes[i], "SIZE")), count),
    )
  }
  let schema = layout(specs)
  let width = natural(take("WIDTH", 1)[1], "WIDTH")
  let height = natural(take("HEIGHT", 1)[1], "HEIGHT")
  let viewpoint = if index < rows.length() && rows[index][0] == "VIEWPOINT" {
    let row = take("VIEWPOINT", 7)
    let pose = []
    for i in 1..<=7 {
      let x = @string.parse_double(row[i]) catch {
        _ => raise Invalid("VIEWPOINT: invalid number \{row[i]}")
      }
      pose.push(x)
    }
    pose
  } else {
    [0, 0, 0, 1, 0, 0, 0]
  }
  let points = natural(take("POINTS", 1)[1], "POINTS")
  let encoding = match take("DATA", 1)[1] {
    "binary" => Binary
    "ascii" => Ascii
    "binary_compressed" => BinaryCompressed
    other => raise Unsupported("UnsupportedEncoding: \{other}")
  }
  let meta = checked_metadata(
    schema,
    width,
    height,
    viewpoint,
    whole_cloud=!(stream_binary && encoding == Binary),
  )
  guard points == meta.points else {
    raise Invalid(
      "ShapeMismatch: WIDTH * HEIGHT = \{meta.points}, POINTS = \{points}",
    )
  }
  { meta, encoding, data_offset: offset, }
}

///|
/// Parse only the PCD header. Never scan the first payload byte as whitespace.
pub fn parse_header(data : Bytes) -> Header raise PcdError {
  parse_header_impl(data, false)
}

///|
/// Parse a bounded prefix for streaming. Only binary bypasses the whole-cloud
/// payload limit. Dimensions and point indexes still fit Int32.
pub fn parse_stream_header(data : Bytes) -> Header raise PcdError {
  parse_header_impl(data, true)
}

///|
fn parse_header_impl(
  data : Bytes,
  stream_binary : Bool,
) -> Header raise PcdError {
  let rows = []
  let mut start = 0
  for i in 0..<data.length() {
    if i >= 65536 {
      raise Limit("header exceeds 64 KiB")
    }
    if data[i] != b'\n' {
      continue
    }
    let line = data[start:i]
    start = i + 1
    let mut k = 0
    while k < line.length() &&
          (line[k] == b' ' || line[k] == b'\t' || line[k] == b'\r') {
      k += 1
    }
    if k == line.length() || line[k] == b'#' {
      continue
    }
    let row = words(line, 257, "header at byte \{i-line.length()}")
    rows.push(row)
    if row[0] == "DATA" {
      return parse_lines(rows, start, stream_binary)
    }
    if rows.length() >= 10 {
      raise Invalid("missing or out-of-order DATA")
    }
  }
  raise Invalid("incomplete header: missing DATA line or newline")
}
