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
fn check_xyz(meta : @pcd.Metadata) -> Unit raise @pcd.PcdError {
  for axis in ["x", "y", "z"] {
    guard meta.layout.field(axis) is Some(f) && f.count == 1 else {
      raise @pcd.Invalid("预览需要单分量坐标字段 \{axis}")
    }
  }
}

///|
fn sample_count(meta : @pcd.Metadata) -> Int32 {
  (8388608 / meta.layout.stride).min(30000).min(meta.points)
}

///|
fn midpoint(i : Int32, total : Int32, count : Int32) -> Int32 {
  ((2 * i + 1).to_int64() * total.to_int64() / (2 * count).to_int64()).to_int()
}

///|
fn sample_records(cloud : @pcd.Cloud, indexes : Array[Int32]) -> Bytes {
  let stride = cloud.meta.layout.stride
  let records = cloud.records()
  let selected = @buffer.Buffer(capacity=indexes.length() * stride)
  for p in indexes {
    selected.write_bytesview(records[p * stride:(p + 1) * stride])
  }
  selected.to_bytes()
}

///|
fn fields_json(meta : @pcd.Metadata) -> Json {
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
  ToJson::to_json(fields)
}

///|
fn preview_info(meta : @pcd.Metadata, count : Int32) -> Map[String, Json] {
  {
    "points": ToJson::to_json(meta.points),
    "count": ToJson::to_json(count),
    "stride": ToJson::to_json(meta.layout.stride),
    "width": ToJson::to_json(meta.width),
    "height": ToJson::to_json(meta.height),
    "fields": fields_json(meta),
  }
}

///|
fn prepare(data : Bytes, dense : Bool) -> (Json, Bytes) raise @pcd.PcdError {
  let cloud = @pcd.decode(data)
  let meta = cloud.meta
  check_xyz(meta)
  let count = if dense {
    (33554432 / meta.layout.stride).min(600000).min(meta.points)
  } else {
    sample_count(meta)
  }
  let indexes = Array::makei(count, i => midpoint(i, meta.points, count))
  (Json::object(preview_info(meta, count)), sample_records(cloud, indexes))
}

///|
#export_name("preview")
pub fn preview(data : Bytes) -> Preview {
  render_preview(data, false)
}

///|
/// Opt-in preview for the local, high-density rendering edition.
#export_name("preview_dense")
pub fn preview_dense(data : Bytes) -> Preview {
  render_preview(data, true)
}

///|
fn render_preview(data : Bytes, dense : Bool) -> Preview {
  try prepare(data, dense) catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) => {
      let message : Json = { "error": ToJson::to_json(reason) }
      output(message.stringify(), b"")
    }
  } noraise {
    (info, bytes) => output(info.stringify(), bytes)
  }
}
