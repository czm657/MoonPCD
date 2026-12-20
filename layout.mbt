///|
/// PCD scalar types. Widths are in bits.
#derive(Eq, @debug.Debug)
pub(all) enum Scalar {
  I8
  I16
  I32
  U8
  U16
  U32
  F32
  F64
}

///|
/// Errors include the field or position when known.
#derive(@debug.Debug)
pub(all) suberror PcdError {
  Invalid(String)
  Unsupported(String)
  Limit(String)
}

///|
/// Return the packed byte width of one component.
pub fn Scalar::size(self : Scalar) -> Int32 {
  match self {
    I8 | U8 => 1
    I16 | U16 => 2
    I32 | U32 | F32 => 4
    F64 => 8
  }
}

///|
/// A field starts at a byte offset from the start of each point.
#derive(Eq, @debug.Debug)
pub struct Field {
  name : String
  scalar : Scalar
  count : Int32
  offset : Int32
}

///|
/// Computed offsets never include alignment padding.
#derive(@debug.Debug)
pub struct Layout {
  priv columns : Array[Field]
  stride : Int32
  components : Int32
}

///|
/// Read fields in file order without exposing mutable storage.
pub fn Layout::fields(self : Layout) -> ArrayView[Field] {
  self.columns[:]
}

///|
/// Field names are case-sensitive.
pub fn Layout::field(self : Layout, name : String) -> Field? {
  for field in self.columns {
    if field.name == name {
      return Some(field)
    }
  }
  None
}

///|
/// Build a validated layout from (name, scalar, component count) tuples.
pub fn layout(specs : Array[(String, Scalar, Int32)]) -> Layout raise PcdError {
  guard !specs.is_empty() else { raise Invalid("FIELDS is empty") }
  guard specs.length() <= 256 else { raise Limit("more than 256 fields") }
  let columns : Array[Field] = []
  let seen : Map[String, Bool] = Map([])
  let mut components = 0
  let mut stride = 0
  for (name, scalar, count) in specs {
    guard name.length() > 0 && name.length() <= 128 else {
      raise Invalid("field name length outside 1..128")
    }
    for c in name {
      guard c > ' ' && c <= '~' && c != '#' else {
        raise Invalid("expected a printable ASCII field name without #")
      }
    }
    guard !seen.contains(name) else { raise Invalid("duplicate field \{name}") }
    seen[name] = true
    if name == "_" || ((name == "rgb" || name == "rgba") && scalar == F32) {
      raise Unsupported("padding or packed float color field \{name}")
    }
    guard count > 0 else { raise Invalid("InvalidCount for \{name}: \{count}") }
    guard count <= 4096 - components else {
      raise Limit("more than 4096 components per point")
    }
    columns.push({ name, scalar, count, offset: stride, })
    components += count
    stride += count * scalar.size()
  }
  { columns, stride, components, }
}
