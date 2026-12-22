///|
async fn read(path : String, limit : Int64) -> Bytes {
  guard @fs.kind(path) == Regular else {
    fail("expected regular file: \{path}")
  }
  let file = @fs.open(path, mode=ReadOnly)
  defer file.close()
  let size = file.size()
  guard size <= limit else { fail("\{path}: input exceeds \{limit} bytes") }
  file.read_exactly(size.to_int())
}

///|
async fn save(path : String, bytes : BytesView) -> Unit {
  let file = @fs.open(path, mode=WriteOnly, create_mode=CreateNew)
  errdefer @fs.remove(path, allow_missing=true)
  defer file.close()
  file.write(bytes)
  file.sync()
}

///|
async fn execute() -> Unit {
  match @env.args() {
    [_, "import", layout, data, pcd] => {
      let msg : @bridge.PointLayout = @json.from_json(
        @json.parse(@utf8.decode(read(layout, 262144L)[:])),
      )
      let cloud = @bridge.from_pointcloud2(msg, read(data, 134217728L)[:])
      save(pcd, @pcd.encode(cloud, Binary)[:])
    }
    [_, "export", pcd, data] => {
      let (layout, bytes) = @bridge.to_pointcloud2(
        @pcd.decode(read(pcd, 134217728L)),
      )
      save(data, bytes)
      println(ToJson::to_json(layout).stringify())
    }
    _ =>
      fail(
        "usage: pc2pcd import LAYOUT.json DATA.bin OUTPUT.pcd | pc2pcd export INPUT.pcd OUTPUT.bin",
      )
  }
}

///|
async fn main {
  execute() catch {
    err => {
      let reason = match err {
        @pcd.Invalid(s) | @pcd.Unsupported(s) | @pcd.Limit(s) => s
        _ => "\{err}"
      }
      eprintln("pc2pcd: \{reason}")
      @env.exit(1)
    }
  }
}
