///|
// An independent consumer. Some exporters reorder records as well as
// columns. Only an explicit, unique integer key may define a correspondence.
async fn read_cloud(path : String) -> @pcd.Cloud {
  guard @fs.kind(path) == Regular else { fail("expected a regular file") }
  let file = @fs.open(path, mode=ReadOnly)
  defer file.close()
  let size = file.size()
  guard size <= 134217728L else {
    raise @pcd.Limit("record audit accepts files up to 128 MiB")
  }
  let data = file.read_exactly(size.to_int())
  guard @pcd.parse_header(data).meta.points <= 1000000 else {
    raise @pcd.Limit("record audit accepts up to 1000000 points per file")
  }
  @pcd.decode(data)
}

///|
fn key_field(
  cloud : @pcd.Cloud,
  key : String,
) -> @pcd.Field raise @pcd.PcdError {
  guard cloud.meta.layout.field(key) is Some(field) &&
    field.count == 1 &&
    (field.scalar == U8 || field.scalar == U16 || field.scalar == U32) else {
    raise @pcd.Invalid("expected one unsigned integer per point in \{key}")
  }
  field
}

///|
fn key_at(
  cloud : @pcd.Cloud,
  i : Int32,
  key : String,
) -> UInt32 raise @pcd.PcdError {
  guard cloud.get(i, key) is Unsigned(id) else {
    raise @pcd.Invalid("invalid key field \{key}")
  }
  id
}

///|
fn number_text(n : Double) -> String {
  if n == 0.0 && n.reinterpret_as_int64() < 0L {
    return "-0.0"
  }
  n.to_string()
}

///|
fn value_text(value : @pcd.Value) -> String {
  match value {
    Signed(n) => n.to_string()
    Unsigned(n) => n.to_string()
    Single(n) => number_text(n.to_double())
    Real(n) => number_text(n)
  }
}

///|
fn field_json(field : @pcd.Field?) -> Json {
  guard field is Some(f) else { return Json::null() }
  let scalar = match f.scalar {
    I8 => "I8"
    I16 => "I16"
    I32 => "I32"
    U8 => "U8"
    U16 => "U16"
    U32 => "U32"
    F32 => "F32"
    F64 => "F64"
  }
  { "name": f.name, "scalar": scalar, "count": f.count }
}

///|
fn audit(
  before : @pcd.Cloud,
  after : @pcd.Cloud,
  key : String,
) -> (Json, Bool) raise @pcd.PcdError {
  guard key_field(before, key).scalar == key_field(after, key).scalar else {
    raise @pcd.Invalid("key type changed for \{key}")
  }
  let count = before.meta.points
  guard count == after.meta.points else {
    raise @pcd.Invalid(
      "point count changed from \{count} to \{after.meta.points}",
    )
  }
  let source : Map[UInt32, Int32] = Map([])
  for i in 0..<count {
    let id = key_at(before, i, key)
    if source.get(id) is Some(first) {
      raise @pcd.Invalid(
        "duplicate source ID \{id} at points \{first+1} and \{i+1}",
      )
    }
    source[id] = i
  }
  let order = FixedArray::make(count, -1)
  let mut moved = 0
  for j in 0..<count {
    let id = key_at(after, j, key)
    guard source.get(id) is Some(i) else {
      raise @pcd.Invalid("unknown output ID \{id} at point \{j+1}")
    }
    guard order[i] == -1 else {
      raise @pcd.Invalid(
        "duplicate output ID \{id} at points \{order[i]+1} and \{j+1}",
      )
    }
    order[i] = j
    if i != j {
      moved += 1
    }
  }
  // Equal counts and an injective mapping guarantee every source ID was seen.
  // Keep the output schema, viewpoint and shape for the library to check.
  let aligned = if moved == 0 {
    after
  } else {
    let records = after.records()
    let stride = after.meta.layout.stride
    let buffer = @buffer.Buffer(capacity=records.length())
    for j in order {
      buffer.write_bytesview(records[j * stride:(j + 1) * stride])
    }
    @pcd.from_records(after.meta, buffer.to_bytes()[:])
  }
  let diff = before.compare(aligned, by_name=true, max_details=20)
  let details : Array[Json] = []
  for difference in diff.details {
    let detail : Json = match difference {
      Component(i, field, c, x, y) =>
        {
          "kind": "component",
          "id": Json::number(key_at(before, i, key).to_double()),
          "source_point": i + 1,
          "output_point": order[i] + 1,
          "field": field.name,
          "component": c,
          "expected": value_text(x),
          "actual": value_text(y),
        }
      Shape((w, h), (u, v)) =>
        { "kind": "shape", "expected": [w, h], "actual": [u, v] }
      Viewpoint(i, x, y) =>
        {
          "kind": "viewpoint",
          "index": i,
          "expected": number_text(x),
          "actual": number_text(y),
        }
      FieldDeclaration(i, x, y) =>
        {
          "kind": "field",
          "index": i,
          "expected": field_json(x),
          "actual": field_json(y),
        }
    }
    details.push(detail)
  }
  let report : Json = {
    "key": key,
    "points": count,
    "moved": moved,
    "points_compared": diff.points_compared,
    "differences": diff.difference_count,
    "details": Json::array(details),
  }
  (report, diff.points_compared && diff.difference_count == 0)
}

///|
async fn run(args : Array[String]) -> Unit {
  guard args is [_, key, source, output] else {
    fail("usage: record_audit KEY SOURCE.pcd OUTPUT.pcd")
  }
  let (report, ok) = audit(read_cloud(source), read_cloud(output), key)
  println(report.stringify())
  if !ok {
    @env.exit(4)
  }
}

///|
async fn main {
  run(@env.args()) catch {
    @pcd.Invalid(msg) | @pcd.Limit(msg) | @pcd.Unsupported(msg) => {
      eprintln("record_audit: \{msg}")
      @env.exit(2)
    }
    error => {
      eprintln("record_audit: \{error}")
      @env.exit(1)
    }
  }
}
