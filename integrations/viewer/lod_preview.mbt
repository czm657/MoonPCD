///|
extern "js" fn lod_session_output(
  info : String,
  scan : (Int32, Bytes) -> String,
  begin : () -> String,
  add : (Int32, Bytes) -> String,
  finish : () -> Preview,
  view : (Int32, (Double, Double, Double, Double, Double, Double) -> Double) -> Preview,
) -> Preview =
  #|(info, scan, begin, add, finish, view) => ({ info: JSON.parse(info), scan, begin, add, finish, view })

///|
fn lod_block(
  file : @pcd.BinaryFile,
  first : Int32,
  data : Bytes,
) -> @pcd.BinaryBlock raise @pcd.PcdError {
  let count = data.length() / file.meta.layout.stride
  file.range(first, count).validate(data[:])
}

///|
#export_name("lod_session")
pub fn lod_session(prefix : Bytes, size : Double) -> Preview {
  try {
    let file = spatial_source(prefix, size)
    let info = preview_info(file.meta, 0)
    info["dataOffset"] = ToJson::to_json(file.data_offset)
    let limit = file.meta.points
      .min(262144)
      .min(33554432 / file.meta.layout.stride)
    info["recordLimitBytes"] = ToJson::to_json(limit * file.meta.layout.stride)
    let mut scanned = 0
    let mut bounds : @pcd.SpatialBounds? = None
    let mut builder : @pcd.LodBuilder? = None
    let mut tree : @pcd.LodTree? = None
    let scan = (first, bytes) => {
      try {
        guard first == scanned else {
          raise @pcd.Invalid("LOD 扫描块顺序错误")
        }
        let block = lod_block(file, first, bytes)
        if block.xyz_bounds() is Some(next) {
          bounds = Some(
            match bounds {
              Some(previous) => previous.union(next)
              None => next
            },
          )
        }
        scanned += block.points
        ""
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => s
      }
    }
    let begin = () => {
      try {
        guard scanned == file.meta.points && bounds is Some(box) else {
          raise @pcd.Invalid(
            "LOD 未完成全文件扫描，或没有有限 XYZ",
          )
        }
        builder = Some(@pcd.lod_builder(file.meta.layout, box, limit))
        ""
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => s
      }
    }
    let add = (first, bytes) => {
      try {
        guard builder is Some(index) else {
          raise @pcd.Invalid("LOD 尚未启动建索引")
        }
        index.add(lod_block(file, first, bytes))
        ""
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => s
      }
    }
    let finish = () => {
      try {
        guard builder is Some(index) else {
          raise @pcd.Invalid("LOD 缺少索引")
        }
        let result = index.finish(file.meta.points)
        tree = Some(result)
        builder = None
        let schema : Json = {
          "samples": ToJson::to_json(result.samples),
          "depth": ToJson::to_json(result.depth),
          "recordBytes": ToJson::to_json(
            result.samples * file.meta.layout.stride,
          ),
        }
        output(schema.stringify(), b"")
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    let view = (limit, score) => {
      try {
        guard tree is Some(index) else {
          raise @pcd.Invalid("LOD 尚未完成索引")
        }
        let detail = index.view(limit, box => {
          let (x, y, z) = box.min
          let (a, b, c) = box.max
          score(x, y, z, a, b, c)
        })
        let meta = preview_info(file.meta, detail.indexes.length())
        meta["indexes"] = ToJson::to_json(detail.indexes)
        output(Json::object(meta).stringify(), detail.records)
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    lod_session_output(
      Json::object(info).stringify(),
      scan,
      begin,
      add,
      finish,
      view,
    )
  } catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
  }
}
