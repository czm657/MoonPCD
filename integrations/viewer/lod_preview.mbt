///|
extern "js" fn lod_session_output(
  info : String,
  scan : (Int32, Bytes) -> String,
  begin : () -> String,
  add : (Int32, Bytes) -> String,
  finish : () -> Preview,
  view : (Int32, (Double, Double, Double, Double, Double, Double) -> Double) -> Preview,
  save : (Bytes, Bytes, Bytes, Double, Bytes) -> Preview,
  load : (Bytes, Bytes) -> Preview,
) -> Preview =
  #|(info, scan, begin, add, finish, view, save, load) => ({ info: JSON.parse(info), scan, begin, add, finish, view, save, load })

///|
extern "js" fn lod_loaded(
  info : String,
  quick : Bytes,
  full : Bytes,
  modified : Double,
  extra : Bytes,
  start : Int32,
  length : Int32,
) -> Preview =
  #|(info, quick, full, modified, extra, start, length) => ({
  #|  info: JSON.parse(info), quick, full, modified, extra: extra.subarray(start, start + length)
  #|})

///|
fn lod_stats(tree : @pcd.LodTree, stride : Int32, blocks : Int32) -> String {
  let schema : Json = {
    "samples": ToJson::to_json(tree.samples),
    "depth": ToJson::to_json(tree.depth),
    "recordBytes": ToJson::to_json(tree.samples * stride),
    "blocks": ToJson::to_json(blocks),
  }
  schema.stringify()
}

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
    let mut directory = @pcd.index_directory(file)
    let mut builder : @pcd.LodBuilder? = None
    let mut tree : @pcd.LodTree? = None
    let scan = (first, bytes) => {
      try {
        directory.add(lod_block(file, first, bytes))
        ""
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => s
      }
    }
    let begin = () => {
      try {
        guard directory.bounds() is Some(box) else {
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
        output(
          lod_stats(result, file.meta.layout.stride, directory.block_count()),
          b"",
        )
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
    let save : (Bytes, Bytes, Bytes, Double, Bytes) -> Preview = (
      header,
      quick,
      full,
      modified,
      extra,
    ) => {
      try {
        guard tree is Some(value) else {
          raise @pcd.Invalid("LOD 尚未完成索引")
        }
        let bytes = @pcd.encode_spatial_index(
          file,
          directory,
          value,
          header[:],
          quick[:],
          full[:],
          modified.to_int64(),
          extra[:],
        )
        output("{}", bytes)
      } catch {
        @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
      }
    }
    let load : (Bytes, Bytes) -> Preview = (header, bytes) => {
      try {
        let restored = @pcd.decode_spatial_index(file, header[:], bytes[:])
        directory = restored.directory
        tree = Some(restored.tree)
        lod_loaded(
          lod_stats(
            restored.tree,
            file.meta.layout.stride,
            directory.block_count(),
          ),
          restored.quick,
          restored.full,
          restored.modified.to_double(),
          restored.extra.data(),
          restored.extra.start_offset(),
          restored.extra.length(),
        )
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
      save,
      load,
    )
  } catch {
    @pcd.Invalid(s) | @pcd.Limit(s) | @pcd.Unsupported(s) => edit_error(s)
  }
}
