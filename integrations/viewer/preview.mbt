///|
#external
pub type Preview

///|
extern "js" fn output(info : String, bytes : Bytes) -> Preview =
  #|(info, bytes) => ({ info: JSON.parse(info), bytes })

///|
fn type_code(s : @pcd.Scalar) -> String {
  match s {
    I8 => "I8"
    U8 => "U8"
    I16 => "I16"
    U16 => "U16"
    I32 => "I32"
    U32 => "U32"
    F32 => "F32"
    F64 => "F64"
  }
}

///|
fn prepare(data : Bytes) -> (Json, Bytes) raise @pcd.PcdError {
  let cloud = @pcd.decode(data)
  let meta = cloud.meta
  let stride = meta.layout.stride
  for axis in ["x", "y", "z"] {
    guard meta.layout.field(axis) is Some(f) && f.count == 1 else {
      raise @pcd.Invalid("预览需要单分量坐标字段 \{axis}")
    }
  }
  let cap = (8388608 / stride).min(30000)
  let count = meta.points.min(cap)
  let records = cloud.records()
  let selected = @buffer.Buffer(capacity=count * stride)
  for i in 0..<count {
    // Midpoint of each equal-size interval in original point order.
    let p = ((2 * i + 1).to_int64() *
    meta.points.to_int64() /
    (2 * count).to_int64()).to_int()
    selected.write_bytesview(records[p * stride:(p + 1) * stride])
  }
  let fields : Array[Json] = meta.layout
    .fields()
    .iter()
    .map(f => {
      let field : Json = {
        "name": ToJson::to_json(f.name),
        "type": ToJson::to_json(type_code(f.scalar)),
        "count": ToJson::to_json(f.count),
        "offset": ToJson::to_json(f.offset),
        "size": ToJson::to_json(f.scalar.size()),
      }
      field
    })
    .collect()
  let info : Json = {
    "points": ToJson::to_json(meta.points),
    "count": ToJson::to_json(count),
    "stride": ToJson::to_json(stride),
    "width": ToJson::to_json(meta.width),
    "height": ToJson::to_json(meta.height),
    "fields": ToJson::to_json(fields),
  }
  (info, selected.to_bytes())
}

///|
#export_name("preview")
pub fn preview(data : Bytes) -> Preview {
  try prepare(data) catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) => {
      let message : Json = { "error": ToJson::to_json(reason) }
      output(message.stringify(), b"")
    }
  } noraise {
    (info, bytes) => output(info.stringify(), bytes)
  }
}
