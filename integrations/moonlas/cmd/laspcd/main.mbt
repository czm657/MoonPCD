///|
priv suberror CliError {
  InputError(String)
}

///|
fn usage() -> String {
  "usage: laspcd export SOURCE.las OUTPUT.pcd [--to ascii|binary|binary_compressed]\n       laspcd subset SOURCE.las SELECTION.pcd OUTPUT.las"
}

///|
async fn read_file(path : String, limit : Int64) -> Bytes {
  guard @fs.kind(path) == Regular else {
    raise InputError("expected regular file: \{path}")
  }
  let f = @fs.open(path, mode=ReadOnly)
  defer f.close()
  let n = f.size()
  guard n >= 0L && n <= limit else {
    raise InputError("\{path}: input exceeds \{limit} bytes")
  }
  f.read_exactly(n.to_int())
}

///|
async fn save_new(path : String, bytes : Bytes) -> Unit {
  let f = @fs.open(path, mode=WriteOnly, create_mode=CreateNew)
  errdefer @fs.remove(path, allow_missing=true)
  defer f.close()
  f.write(bytes[:])
  f.sync()
}

///|
async fn execute(args : Array[String]) -> Unit {
  match args {
    [_, "export", input, output, .. rest] => {
      let mode : @pcd.Encoding = match rest {
        [] | ["--to", "binary"] => Binary
        ["--to", "binary_compressed"] => BinaryCompressed
        ["--to", "ascii"] => Ascii
        _ => raise InputError(usage())
      }
      let source = @las.decode(read_file(input, 67108864L))
      let cloud = @bridge.export_cloud(source)
      save_new(output, @pcd.encode(cloud, mode))
      println(
        "exported \{cloud.meta.points} points with \{cloud.meta.layout.fields().length()} fields",
      )
      println(
        "Keep the source LAS for metadata, extra bytes and waveform data.",
      )
    }
    [_, "subset", input, selection, output] => {
      let source = @las.decode(read_file(input, 67108864L))
      let selected = @pcd.decode(read_file(selection, 134217728L))
      let subset = @bridge.select_original(source, selected)
      save_new(output, @las.encode(subset))
      println(
        "kept \{subset.points.length()} of \{source.points.length()} original LAS records",
      )
    }
    [_, "--help"] | [_, "-h"] => println(usage())
    _ => raise InputError(usage())
  }
}

///|
async fn main {
  execute(@env.args()) catch {
    err => {
      let message = match err {
        InputError(s) => s
        @pcd.Invalid(s) | @pcd.Unsupported(s) | @pcd.Limit(s) => "PCD: \{s}"
        @las.Invalid(s) | @las.Unsupported(s) | @las.Limit(s) => "LAS: \{s}"
        @las.Truncated(offset) => "LAS: truncated at byte \{offset}"
        _ => "\{err}"
      }
      eprintln("laspcd: \{message}")
      @env.exit(1)
    }
  }
}
