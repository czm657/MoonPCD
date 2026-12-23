///|
fn edit_error(reason : String) -> Preview {
  let info : Json = { "error": ToJson::to_json(reason) }
  output(info.stringify(), b"")
}

///|
// Return a complete binary PCD, never a sample from the drawing buffer.
fn edit_output(edit : () -> @pcd.Cloud raise @pcd.PcdError) -> Preview {
  output("{}", @pcd.encode(edit(), Binary)) catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      edit_error(reason)
  }
}

///|
#export_name("edit_filter")
pub fn edit_filter(
  data : Bytes,
  indexes : FixedArray[Int32],
  keep : Bool,
) -> Preview {
  edit_output(() => {
    let selected = Array::makei(indexes.length(), i => indexes[i])
    @pcd.decode(data).filter_points(selected[:], keep~)
  })
}

///|
#export_name("edit_append")
pub fn edit_append(data : Bytes, incoming : Bytes) -> Preview {
  edit_output(() => @pcd.decode(data).append_points(@pcd.decode(incoming)))
}

///|
// Larger files stay as immutable File slices. Check their byte length and
// provide new metadata without decoding the unselected records.
#export_name("edit_header")
pub fn edit_header(
  prefix : Bytes,
  file_size : Double,
  points : Int32,
) -> Preview {
  try {
    guard file_size >= prefix.length().to_double() &&
      file_size <= 9007199254740991.0 &&
      file_size == file_size.to_int64().to_double() else {
      raise @pcd.Invalid("文件字节数无效")
    }
    let source = @pcd.binary_file(
      @pcd.parse_stream_header(prefix),
      file_size.to_int64(),
    )
    let info = preview_info(source.meta, 0)
    info["dataOffset"] = ToJson::to_json(source.data_offset)
    let header = if points == -1 {
      b""
    } else {
      source.header_for_points(points)
    }
    output(Json::object(info).stringify(), header)
  } catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      edit_error(reason)
  }
}

///|
// parse_header enforces the per-file 64 MiB limit for all three encodings.
// Only the prefix is needed to budget an entire batch before decompression.
#export_name("edit_size")
pub fn edit_size(prefix : Bytes) -> Preview {
  try {
    let meta = @pcd.parse_header(prefix).meta
    let size = meta.points * meta.layout.stride
    let info : Json = {
      "recordBytes": ToJson::to_json(size),
      "points": ToJson::to_json(meta.points),
    }
    output(info.stringify(), b"")
  } catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      edit_error(reason)
  }
}

///|
// A resident supplement to a large file can be ASCII or compressed. Reorder
// complete fields while preserving their original component bits.
#export_name("edit_records")
pub fn edit_records(prefix : Bytes, incoming : Bytes) -> Preview {
  try {
    let target = @pcd.parse_stream_header(prefix).meta.layout.fields()
    let cloud = @pcd.decode(incoming)
    let layout = cloud.meta.layout
    guard layout.fields().length() == target.length() else {
      raise @pcd.Invalid("追加文件的字段数量不一致")
    }
    let names = []
    for field in target {
      guard layout.field(field.name) is Some(f) &&
        f.scalar == field.scalar &&
        f.count == field.count else {
        raise @pcd.Invalid("追加文件的字段不匹配（\{field.name}）")
      }
      names.push(field.name)
    }
    let reordered = cloud.select_fields(names[:])
    let info : Json = { "points": ToJson::to_json(cloud.meta.points) }
    output(info.stringify(), reordered.records().to_owned())
  } catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      edit_error(reason)
  }
}

///|
// ASCII and LZF inputs first pass through the normal, bounded decoder.
#export_name("edit_binary")
pub fn edit_binary(data : Bytes) -> Preview {
  edit_output(() => @pcd.decode(data))
}

///|
#export_name("edit_scan_block")
pub fn edit_scan_block(
  prefix : Bytes,
  size : Double,
  first : Int32,
  records : Bytes,
  field : String,
  component : Int32,
  lower : Double,
  upper : Double,
) -> Preview {
  try {
    // The worker has already checked the exact file size with edit_header.
    let source = @pcd.binary_file(
      @pcd.parse_stream_header(prefix),
      size.to_int64(),
    )
    let n = records.length() / source.meta.layout.stride
    let block = source.range(first, n).validate(records[:])
    let mask = if field.is_empty() {
      b""
    } else {
      block.range_matches(field, lower, upper, component~)
    }
    output("{}", mask)
  } catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      edit_error(reason)
  }
}

///|
#export_name("edit_spatial_filter")
pub fn edit_spatial_filter(
  data : Bytes,
  algorithm : String,
  size : Double,
  neighbors : Int32,
) -> Preview {
  try {
    let source = @pcd.decode(data)
    let filtered = match algorithm {
      "voxel" => source.voxel_downsample(size)
      "radius" => source.radius_filter(size, neighbors)
      "statistical" => source.statistical_filter(neighbors, size)
      _ => raise @pcd.Invalid("未知滤波方法")
    }
    let info : Json = { "points": ToJson::to_json(filtered.meta.points) }
    output(info.stringify(), @pcd.encode(filtered, Binary))
  } catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      edit_error(reason)
  }
}
