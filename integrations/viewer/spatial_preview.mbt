///|
// The closures live in a single query worker. Only numeric block bounds
// survive a successful query, never records or a decoder's mutable state.
extern "js" fn search_output(
  info : String,
  scan : (Int32, Bytes, FixedArray[Double]) -> String,
  needed : (FixedArray[Double]) -> Bool,
  finish : () -> Preview,
) -> Preview =
  #|(info, scan, needed, finish) => ({ info: JSON.parse(info), scan, needed, finish })

///|
fn spatial_source(
  prefix : Bytes,
  size : Double,
) -> @pcd.BinaryFile raise @pcd.PcdError {
  guard size >= prefix.length().to_double() &&
    size <= 9007199254740991.0 &&
    size.to_int64().to_double() == size else {
    raise @pcd.Invalid("文件字节数无效")
  }
  let file = @pcd.binary_file(@pcd.parse_stream_header(prefix), size.to_int64())
  check_xyz(file.meta)
  file
}

///|
fn spatial_capacity(source : @pcd.BinaryFile) -> Int32 {
  (8388608 / source.meta.layout.stride).min(8192).min(source.meta.points)
}

///|
fn scan_bounds(
  file : @pcd.BinaryFile,
  query : @pcd.NearestPoints,
  first : Int32,
  data : Bytes,
  box : FixedArray[Double],
) -> String {
  guard box.length() == 6 else { return "空间索引的区间格式错误" }
  try {
    let count = data.length() / file.meta.layout.stride
    let block = file.range(first, count).validate(data[:])
    match query.add(block) {
      None => "empty"
      Some(bounds) => {
        let (x0, y0, z0) = bounds.min
        let (x1, y1, z1) = bounds.max
        box[0] = x0
        box[1] = y0
        box[2] = z0
        box[3] = x1
        box[4] = y1
        box[5] = z1
        ""
      }
    }
  } catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => "变更后 · \{s}"
  }
}

///|
#export_name("spatial_search")
pub fn spatial_search(
  prefix : Bytes,
  size : Double,
  focus : Int32,
  x : Double,
  y : Double,
  z : Double,
) -> Preview {
  try {
    let source = spatial_source(prefix, size)
    guard focus >= 0 && focus < source.meta.points else {
      raise @pcd.Invalid("定位点超出文件的点号范围")
    }
    let query = @pcd.nearest_points(
      (x, y, z),
      focus,
      spatial_capacity(source),
      keep_records=source.meta.layout,
    )
    let info = preview_info(source.meta, 0)
    info["dataOffset"] = ToJson::to_json(source.data_offset)
    search_output(
      Json::object(info).stringify(),
      (first, data, box) => scan_bounds(source, query, first, data, box),
      box => {
        box.length() != 6 ||
        query.may_match({
          min: (box[0], box[1], box[2]),
          max: (box[3], box[4], box[5]),
        })
      },
      () => {
        let selection : Json = { "indexes": ToJson::to_json(query.indexes()) }
        output(selection.stringify(), query.records()) catch {
          @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
        }
      },
    )
  } catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
  }
}

///|
fn gathered_cloud(
  file : @pcd.BinaryFile,
  indexes : Array[Int32],
  bytes : Bytes,
  side : String,
) -> @pcd.Cloud raise @pcd.PcdError {
  let stride = file.meta.layout.stride
  guard bytes.length() == indexes.length() * stride else {
    raise @pcd.Invalid("\{side} · 邻域记录长度不符")
  }
  // Usually one packed validation suffices. Only replay individual runs
  // on an error, so the diagnostic uses the original source point number.
  let packed = sampled_cloud(file.meta, indexes.length(), bytes) catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => {
      try {
        let mut start = 0
        for i in 1..<=indexes.length() {
          if i == indexes.length() || indexes[i] != indexes[i - 1] + 1 {
            ignore(
              file
              .range(indexes[start], i - start)
              .validate(bytes[start * stride:i * stride]),
            )
            start = i
          }
        }
      } catch {
        @pcd.Invalid(reason) | @pcd.Limit(reason) | @pcd.Unsupported(reason) =>
          raise @pcd.Invalid("\{side} · \{reason}")
      }
      raise @pcd.Invalid("\{side} · \{s}")
    }
  }
  packed
}

///|
#export_name("spatial_preview")
pub fn spatial_preview(
  before_prefix : Bytes,
  before_size : Double,
  after_prefix : Bytes,
  after_size : Double,
  focus : Int32,
  ids : FixedArray[Int32],
  before : Bytes,
  after : Bytes,
) -> Preview {
  try {
    let a = spatial_source(before_prefix, before_size)
    let b = spatial_source(after_prefix, after_size)
    guard a.meta.points == b.meta.points &&
      a.meta.layout.stride == b.meta.layout.stride else {
      raise @pcd.Invalid("两份文件的点数或记录长度不一致")
    }
    guard ids.length() > 0 && ids.length() <= spatial_capacity(b) else {
      raise @pcd.Invalid("空间邻域的记录数无效")
    }
    let indexes = Array::makei(ids.length(), i => ids[i])
    let mut found = false
    let mut previous = -1
    for i in indexes {
      guard i > previous && i < b.meta.points else {
        raise @pcd.Invalid("空间邻域的原始点序无效")
      }
      found = found || i == focus
      previous = i
    }
    guard found else { raise @pcd.Invalid("空间邻域缺少定位点") }
    let info = preview_info(b.meta, ids.length())
    info["indexes"] = ToJson::to_json(indexes)
    compared_preview(
      info,
      gathered_cloud(a, indexes, before, "变更前"),
      gathered_cloud(b, indexes, after, "变更后"),
      before,
      after,
    )
  } catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
  }
}
