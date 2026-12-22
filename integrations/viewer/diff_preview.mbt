///|
extern "js" fn diff_output(
  info : String,
  bytes : Bytes,
  before : Bytes,
  flags : Bytes,
) -> Preview =
  #|(info, bytes, before, flags) => ({ info: JSON.parse(info), bytes, before, flags })

///|
fn decode_side(data : Bytes, side : String) -> @pcd.Cloud raise @pcd.PcdError {
  @pcd.decode(data) catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) =>
      raise @pcd.Invalid("\{side} · \{reason}")
  }
}

///|
fn was_changed(changed : FixedArray[Byte], i : Int32) -> Bool {
  (changed[i / 8].to_int() & (1 << (i % 8))) != 0
}

///|
fn diff_indexes(
  changed : FixedArray[Byte],
  total : Int32,
  changed_count : Int32,
  cap : Int32,
) -> Array[Int32] {
  if total == cap {
    return Array::makei(cap, i => i)
  }
  let unchanged_count = total - changed_count
  // Reserve up to half of the preview for context. Sparse changes all fit.
  let changed_slots = changed_count.min(cap - unchanged_count.min(cap / 2))
  let unchanged_slots = cap - changed_slots
  let indexes = Array(capacity=cap)
  let rank = (i, total, slots) => {
    if i < slots {
      midpoint(i, total, slots)
    } else {
      -1
    }
  }
  let mut previous_changed = 0
  let mut previous_unchanged = 0
  let mut ci = 0
  let mut ui = 0
  let mut next_changed = rank(ci, changed_count, changed_slots)
  let mut next_unchanged = rank(ui, unchanged_count, unchanged_slots)
  for i in 0..<total {
    if was_changed(changed, i) {
      if previous_changed == next_changed {
        indexes.push(i)
        ci += 1
        next_changed = rank(ci, changed_count, changed_slots)
      }
      previous_changed += 1
    } else {
      if previous_unchanged == next_unchanged {
        indexes.push(i)
        ui += 1
        next_unchanged = rank(ui, unchanged_count, unchanged_slots)
      }
      previous_unchanged += 1
    }
  }
  indexes
}

///|
fn sampled_cloud(
  cloud : @pcd.Cloud,
  count : Int32,
  records : Bytes,
) -> @pcd.Cloud raise @pcd.PcdError {
  @pcd.from_records(@pcd.metadata(cloud.meta.layout, count, 1), records[:])
}

///|
fn diff_pair(
  before_data : Bytes,
  after_data : Bytes,
) -> Preview raise @pcd.PcdError {
  let before = decode_side(before_data, "变更前")
  let after = decode_side(after_data, "变更后")
  check_xyz(after.meta)
  let total = after.meta.points
  let count = sample_count(after.meta)
  let info = preview_info(after.meta, count)
  let changed = FixedArray::make((total + 7) / 8, b'\x00')
  let mut last = -1
  let mut changed_count = 0
  let mut components = 0
  let summary = before.compare(after, by_name=true, max_details=0, visit_component=(
    point,
    _,
    _,
  ) => {
    components += 1
    if last != point {
      changed[point / 8] = (changed[point / 8].to_int() | (1 << (point % 8))).to_byte()
      changed_count += 1
      last = point
    }
  })
  info["compared"] = ToJson::to_json(summary.points_compared)
  info["metadataChanges"] = ToJson::to_json(
    summary.difference_count - components,
  )
  if !summary.points_compared {
    let reason = if before.meta.points != total {
      "点数不同（\{before.meta.points} → \{total}）"
    } else {
      "字段名称、类型或分量数不匹配"
    }
    info["diffReason"] = ToJson::to_json(reason)
    let indexes = Array::makei(count, i => midpoint(i, total, count))
    return diff_output(
      Json::object(info).stringify(),
      sample_records(after, indexes),
      b"",
      b"",
    )
  }

  let indexes = diff_indexes(changed, total, changed_count, count)
  let before_records = sample_records(before, indexes)
  let after_records = sample_records(after, indexes)
  let stride = before.meta.layout.stride
  let flags = Array::make(count * stride, b'\x00')
  let before_sample = sampled_cloud(before, count, before_records)
  let after_sample = sampled_cloud(after, count, after_records)
  ignore(
    before_sample.compare(after_sample, by_name=true, max_details=0, visit_component=(
      point,
      field,
      component,
    ) => {
      flags[point * stride + field.offset + component * field.scalar.size()] = b'\x01'
    }),
  )
  info["indexes"] = ToJson::to_json(indexes)
  info["changed"] = ToJson::to_json(indexes.map(i => was_changed(changed, i)))
  info["changedPoints"] = ToJson::to_json(changed_count)
  info["changedComponents"] = ToJson::to_json(components)
  info["beforeFields"] = fields_json(before.meta)
  diff_output(
    Json::object(info).stringify(),
    after_records,
    before_records,
    Bytes::from_array(flags[:]),
  )
}

///|
#export_name("diff_preview")
pub fn diff_preview(before : Bytes, after : Bytes) -> Preview {
  diff_pair(before, after) catch {
    @pcd.Invalid(reason) | @pcd.Unsupported(reason) | @pcd.Limit(reason) => {
      let info : Json = { "error": ToJson::to_json(reason) }
      output(info.stringify(), b"")
    }
  }
}
