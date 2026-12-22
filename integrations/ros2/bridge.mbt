///|
/// ROS PointField declaration. Offsets refer to the original point record.
#derive(ToJson, @json.FromJson)
pub(all) struct PointField {
  name : String
  offset : Int32
  datatype : Int32
  count : Int32
}

///|
/// PointCloud2 layout, excluding the ROS Header and the separate byte blob.
#derive(ToJson, @json.FromJson)
pub(all) struct PointLayout {
  height : Int32
  width : Int32
  fields : Array[PointField]
  is_bigendian : Bool
  point_step : Int32
  row_step : Int32
  is_dense : Bool
}

///|
fn scalar(datatype : Int32) -> @pcd.Scalar raise @pcd.PcdError {
  match datatype {
    1 => I8
    2 => U8
    3 => I16
    4 => U16
    5 => I32
    6 => U32
    7 => F32
    8 => F64
    9 | 10 | 11 => raise @pcd.Unsupported("ROS PointField datatype \{datatype}")
    _ => raise @pcd.Invalid("unknown ROS PointField datatype \{datatype}")
  }
}

///|
fn datatype(scalar : @pcd.Scalar) -> Int32 {
  match scalar {
    I8 => 1
    U8 => 2
    I16 => 3
    U16 => 4
    I32 => 5
    U32 => 6
    F32 => 7
    F64 => 8
  }
}

///|
/// Pack recognized fields in declaration order and normalize components to little endian.
pub fn from_pointcloud2(
  msg : PointLayout,
  data : BytesView,
) -> @pcd.Cloud raise @pcd.PcdError {
  guard msg.width >= 0 && msg.height >= 0 else {
    raise @pcd.Invalid("negative ROS cloud dimensions")
  }
  guard msg.width > 0 && msg.height > 0 else {
    raise @pcd.Unsupported("empty ROS cloud")
  }
  guard msg.point_step > 0 && msg.row_step > 0 else {
    raise @pcd.Invalid("point_step and row_step must be positive")
  }
  guard msg.width <= msg.row_step / msg.point_step else {
    raise @pcd.Invalid("row_step is shorter than width * point_step")
  }
  let expected = msg.height.to_int64() * msg.row_step.to_int64()
  guard expected == data.length().to_int64() else {
    raise @pcd.Invalid(
      "ROS payload length: expected \{expected}, got \{data.length()}",
    )
  }
  guard msg.fields.length() <= 256 else {
    raise @pcd.Limit("more than 256 fields")
  }
  let specs = []
  for field in msg.fields {
    let kind = scalar(field.datatype)
    guard field.offset >= 0 &&
      field.offset < msg.point_step &&
      field.count > 0 &&
      field.count <= (msg.point_step - field.offset) / kind.size() else {
      raise @pcd.Invalid(
        "ROS field \{field.name} extends outside point_step or has invalid count",
      )
    }
    specs.push((field.name, kind, field.count))
  }
  let layout = @pcd.layout(specs)
  let meta = @pcd.metadata(layout, msg.width, msg.height)
  let fields = layout.fields()
  if !msg.is_bigendian &&
    msg.point_step == layout.stride &&
    msg.row_step == layout.stride * msg.width &&
    fields
    .iter()
    .zip(msg.fields.iter())
    .all(pair => pair.0.offset == pair.1.offset) {
    return @pcd.from_records(meta, data)
  }
  let out = @buffer.Buffer(capacity=meta.points * layout.stride)
  for row in 0..<msg.height {
    for column in 0..<msg.width {
      let point = row * msg.row_step + column * msg.point_step
      for index, field in fields {
        let start = point + msg.fields[index].offset
        let size = field.scalar.size()
        if msg.is_bigendian && size > 1 {
          for component in 0..<field.count {
            let pos = start + component * size
            for byte in 0..<size {
              out.write_byte(data[pos + size - 1 - byte])
            }
          }
        } else {
          out.write_bytesview(data[start:start + size * field.count])
        }
      }
    }
  }
  @pcd.from_records(meta, out.to_bytes()[:])
}

///|
/// Produce a tight little-endian layout and borrow the original cloud records.
/// Set is_dense only when the caller knows the semantics of invalid points.
pub fn to_pointcloud2(
  cloud : @pcd.Cloud,
  is_dense~ : Bool = false,
) -> (PointLayout, BytesView) {
  let meta = cloud.meta
  let step = meta.layout.stride
  let fields = meta.layout
    .fields()
    .iter()
    .map(field => {
      name: field.name,
      offset: field.offset,
      datatype: datatype(field.scalar),
      count: field.count,
    })
    .collect()
  (
    {
      width: meta.width,
      height: meta.height,
      fields,
      is_bigendian: false,
      point_step: step,
      row_step: step * meta.width,
      is_dense,
    },
    cloud.records(),
  )
}
