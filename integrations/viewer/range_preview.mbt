///|
priv struct RangePreviewPlan {
  source : @pcd.BinaryFile
  count : Int32
  ranges : Array[@pcd.BinaryRange]
}

///|
fn partition(i : Int32, total : Int32, blocks : Int32) -> Int32 {
  (i.to_int64() * total.to_int64() / blocks.to_int64()).to_int()
}

///|
fn overview_ranges(
  source : @pcd.BinaryFile,
  count : Int32,
) -> Array[@pcd.BinaryRange] raise @pcd.PcdError {
  let total = source.meta.points
  let blocks = count.min(256)
  let ranges = Array(capacity=blocks)
  let mut state = 2654435761U
  for i in 0..<blocks {
    let start = partition(i, total, blocks)
    let end = partition(i + 1, total, blocks)
    let points = partition(i + 1, count, blocks) - partition(i, count, blocks)
    let first = if i == 0 {
      start
    } else if i + 1 == blocks {
      end - points
    } else {
      // Vary the position within each stratum so periodic point order does not
      // systematically select the same part of a repeated pattern.
      state = state ^ (state << 13)
      state = state ^ (state >> 17)
      state = state ^ (state << 5)
      let choices = (end - start - points + 1).reinterpret_as_uint()
      start + (state % choices).reinterpret_as_int()
    }
    ranges.push(source.range(first, points))
  }
  ranges
}

///|
fn prepare_ranges(
  prefix : Bytes,
  file_size : Double,
  focus : Int32,
  dense~ : Bool = false,
) -> RangePreviewPlan? raise @pcd.PcdError {
  guard file_size >= prefix.length().to_double() &&
    file_size <= 9007199254740991.0 &&
    file_size == file_size.to_int64().to_double() else {
    raise @pcd.Invalid("文件字节数无效")
  }
  let header = @pcd.parse_stream_header(prefix) catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      raise @pcd.Invalid(
        "无法解析前 64 KiB 的 PCD 文件头（\{reason}）",
      )
  }
  if header.encoding != Binary {
    guard file_size <= 134217728.0 else {
      raise @pcd.Limit(
        "超过 128 MiB 的文件仅支持 DATA binary 分段预览",
      )
    }
    return None
  }
  let size = file_size.to_int64()
  let source = @pcd.binary_file(header, size) catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      raise @pcd.Invalid(
        "二进制 PCD 的文件长度与头部声明不符（\{reason}）",
      )
  }
  let meta = source.meta
  check_xyz(meta)
  // An explicit focus from a report must include that exact point even
  // when the file would normally go through the whole-file sampler.
  if focus == -1 && size - source.data_offset.to_int64() <= 67108864L {
    return None
  }
  guard focus >= -1 && focus < meta.points else {
    raise @pcd.Invalid("定位点超出文件的点号范围")
  }
  // Keep the same byte ceiling even when more original points are requested.
  let count = if dense {
    (8388608 / meta.layout.stride).min(240000).min(meta.points)
  } else {
    sample_count(meta)
  }
  let ranges = if focus == -1 {
    overview_ranges(source, count)
  } else {
    let first = (focus - count / 2).max(0).min(meta.points - count)
    [source.range(first, count)]
  }
  Some({ source, count, ranges, })
}

///|
fn range_info(plan : RangePreviewPlan) -> Map[String, Json] {
  let info = preview_info(plan.source.meta, plan.count)
  info["dataOffset"] = ToJson::to_json(plan.source.data_offset)
  info["ranges"] = ToJson::to_json(
    plan.ranges.map(range => [range.first_point, range.points]),
  )
  info
}

///|
// Keep IDs in a dedicated transferable buffer. The largest legal
// zero-based point number is 2147483646, including sparse overviews.
extern "js" fn range_ids(count : Int32) -> FixedArray[Int32] =
  #|count => new Int32Array(count)

///|
extern "js" fn with_range_ids(
  result : Preview,
  indexes : FixedArray[Int32],
) -> Preview =
  #|(result, indexes) => { result.info.indexes = indexes; return result; }

///|
fn range_records(
  plan : RangePreviewPlan,
  records : Bytes,
) -> FixedArray[Int32] raise @pcd.PcdError {
  let expected = plan.count * plan.source.meta.layout.stride
  guard records.length() == expected else {
    raise @pcd.Invalid(
      "分段数据长度不符（预期 \{expected} 字节，实际 \{records.length()} 字节）",
    )
  }
  let indexes = range_ids(plan.count)
  let mut index = 0
  let mut pos = 0
  for range in plan.ranges {
    let end = pos + range.byte_count.to_int()
    ignore(range.validate(records[pos:end]))
    for i in 0..<range.points {
      indexes[index] = range.first_point + i
      index += 1
    }
    pos = end
  }
  indexes
}

///|
fn render_ranges(
  prefix : Bytes,
  file_size : Double,
  focus : Int32,
  records : Bytes?,
  dense : Bool,
) -> Preview {
  let mut indexes : FixedArray[Int32] = []
  let result = try {
    match prepare_ranges(prefix, file_size, focus, dense~) {
      None => {
        let info : Json = { "full": ToJson::to_json(true) }
        (info, b"")
      }
      Some(plan) => {
        let info = range_info(plan)
        let bytes = match records {
          None => b""
          Some(bytes) => {
            indexes = range_records(plan, bytes)
            bytes
          }
        }
        (Json::object(info), bytes)
      }
    }
  } catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) => {
      let info : Json = {
        "error": ToJson::to_json("无法预览此文件（\{reason}）"),
      }
      (info, b"")
    }
  }
  let (info, bytes) = result
  let result = output(info.stringify(), bytes)
  if indexes.is_empty() {
    result
  } else {
    with_range_ids(result, indexes)
  }
}

///|
#export_name("range_plan")
pub fn range_plan(
  prefix : Bytes,
  file_size : Double,
  focus : Int32,
  dense : Bool,
) -> Preview {
  render_ranges(prefix, file_size, focus, None, dense)
}

///|
#export_name("range_preview")
pub fn range_preview(
  prefix : Bytes,
  file_size : Double,
  focus : Int32,
  packed : Bytes,
  dense : Bool,
) -> Preview {
  render_ranges(prefix, file_size, focus, Some(packed), dense)
}
