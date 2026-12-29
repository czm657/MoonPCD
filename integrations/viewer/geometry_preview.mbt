///|
extern "js" fn geometry_value(
  info : String,
  block : @pcd.BinaryBlock,
) -> Preview =
  #|(info, block) => ({ info: JSON.parse(info), block })

///|
extern "js" fn geometry_tree(
  info : String,
  tree : @pcd.GeometryTarget,
) -> Preview =
  #|(info, tree) => ({ info: JSON.parse(info), tree })

///|
extern "js" fn geometry_range(
  first : Int32,
  count : Int32,
  offset : Double,
  length : Double,
) -> Preview =
  #|(first, count, offset, length) => ({ info: {}, first, count, offset, length })

///|
extern "js" fn geometry_end() -> Preview = "() => ({ info: {}, end: true })"

///|
extern "js" fn geometry_direct(
  query : (@pcd.BinaryBlock) -> Preview,
  stats : () -> Preview,
) -> Preview =
  #|(query, stats) => ({ info: {}, query, stats })

///|
extern "js" fn geometry_query_output(
  next : () -> Preview,
  add : (@pcd.GeometryTarget) -> String,
  finish : ((Int32, Int32, Double, Double, Double, Double, Int32) -> Unit) -> String,
) -> Preview =
  #|(next, add, finish) => ({ info: {}, next, add, finish })

///|
extern "js" fn geometry_source_output(
  info : String,
  scan : (Int32, Bytes) -> String,
  load : (Bytes, Bytes) -> Preview,
  block : (Int32, Bytes) -> Preview,
  tree : (Int32, Bytes) -> Preview,
  direction : (Double) -> Preview,
) -> Preview =
  #|(info, scan, load, block, tree, direction) =>
  #|  ({ info: JSON.parse(info), scan, load, block, tree, direction })

///|
fn geometry_js_query(
  block : @pcd.BinaryBlock,
  directory : @pcd.IndexDirectory,
  summary : @pcd.GeometrySummary,
) -> Preview {
  try {
    let query = @pcd.geometry_query(block, directory)
    let next = () => {
      try {
        match query.next() {
          None => geometry_end()
          Some(range) =>
            geometry_range(
              range.first_point,
              range.points,
              range.offset.to_double(),
              range.byte_count.to_double(),
            )
        }
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    let add = target => {
      try {
        query.add(target)
        ""
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => s
      }
    }
    let finish = visit => {
      try {
        query.finish(summary, row => {
          // Only finite source rows are drawable. Counters still include all
          // rows; preserve absence and overflow separately from distances.
          if row.source_xyz is Some((x, y, z)) {
            let neighbor = row.neighbor.unwrap_or(-1)
            let status = if neighbor < 0 {
              2
            } else if row.overflow {
              3
            } else if row.above {
              1
            } else {
              0
            }
            visit(
              row.source_point,
              neighbor,
              x,
              y,
              z,
              row.distance.unwrap_or(0.0),
              status,
            )
          }
        })
        ""
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => s
      }
    }
    geometry_query_output(next, add, finish)
  } catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
  }
}

///|
fn geometry_stats(summary : @pcd.GeometrySummary) -> Preview {
  let result : Json = {
    "total": ToJson::to_json(summary.total),
    "valid": ToJson::to_json(summary.valid),
    "excludedNan": ToJson::to_json(summary.total - summary.valid),
    "matched": ToJson::to_json(summary.valid - summary.absent),
    "absent": ToJson::to_json(summary.absent),
    "overflow": ToJson::to_json(summary.overflow),
    "above": ToJson::to_json(summary.above),
    "denominator": ToJson::to_json(summary.valid),
    "aboveRatio": if summary.valid == 0 {
      Json::null()
    } else {
      Json::number(summary.above.to_double() / summary.valid.to_double())
    },
    "maxFinite": match summary.max_finite {
      None => Json::null()
      Some(value) => Json::number(value)
    },
  }
  output(result.stringify(), b"")
}

///|
#export_name("geometry_source")
pub fn geometry_source(prefix : Bytes, size : Double) -> Preview {
  try {
    let file = spatial_source(prefix, size)
    let mut directory = @pcd.index_directory(file)
    let info = preview_info(file.meta, 0)
    info["dataOffset"] = ToJson::to_json(file.data_offset)
    info["batchRows"] = ToJson::to_json(@pcd.geometry_batch_rows)
    let scan = (first, bytes) => {
      try {
        directory.add(lod_block(file, first, bytes))
        ""
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => s
      }
    }
    let load : (Bytes, Bytes) -> Preview = (header, body) => {
      try {
        let index = @pcd.decode_spatial_index(file, header[:], body[:])
        directory = index.directory
        output("{}", index.full)
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    let block = (first, data) => {
      geometry_value("{}", lod_block(file, first, data)) catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    let tree = (first, data) => {
      geometry_tree("{}", @pcd.geometry_target(lod_block(file, first, data))) catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    let direction = threshold => {
      try {
        let summary = @pcd.geometry_summary(threshold)
        geometry_direct(block => geometry_js_query(block, directory, summary), () => {
          geometry_stats(summary)
        })
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    geometry_source_output(
      Json::object(info).stringify(),
      scan,
      load,
      block,
      tree,
      direction,
    )
  } catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
  }
}
