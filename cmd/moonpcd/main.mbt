///|
fn usage() -> String {
  "usage: moonpcd info FILE\n       moonpcd check FILE\n       moonpcd check-dir DIR [--jsonl]\n       moonpcd convert INPUT OUTPUT --to ascii|binary|binary_compressed\n       moonpcd diff EXPECTED ACTUAL [--by-name] [--limit N]\n       moonpcd diff-dir EXPECTED_DIR ACTUAL_DIR [--by-name] [--limit N] [--jsonl]\n       moonpcd select INPUT OUTPUT FIELD [FIELD ...]\n       moonpcd stats FILE [FIELD ...]\n       moonpcd crop INPUT OUTPUT --box XMIN YMIN ZMIN XMAX YMAX ZMAX"
}

///|
fn type_label(t : @pcd.Scalar) -> String {
  match t {
    I8 => "I8"
    I16 => "I16"
    I32 => "I32"
    U8 => "U8"
    U16 => "U16"
    U32 => "U32"
    F32 => "F32"
    F64 => "F64"
  }
}

///|
fn float_label(value : Double) -> String {
  if value.is_nan() {
    return "nan"
  }
  if value == 0.0 && value.reinterpret_as_int64() < 0L {
    return "-0.0"
  }
  value.to_string()
}

///|
fn describe(h : @pcd.Header) -> Unit {
  let m = h.meta
  let mode = match h.encoding {
    Ascii => "ascii"
    Binary => "binary"
    BinaryCompressed => "binary_compressed"
  }
  println("PCD 0.7 \{mode}  \{m.width}x\{m.height}  points=\{m.points}")
  println(
    "header_bytes=\{h.data_offset} stride=\{m.layout.stride} components=\{m.layout.components}",
  )
  let pose = m.viewpoint().iter().map(v => v.to_string()).join(" ")
  println("viewpoint=\{pose}")
  for f in m.layout.fields() {
    println(
      "\{f.name} \{type_label(f.scalar)} count=\{f.count} offset=\{f.offset}",
    )
  }
}

///|
/// Read from a single handle, imposing a hard bound even if the file grows.
async fn read_input(
  path : String,
  header_only : Bool,
  follow_symlink~ : Bool = true,
) -> Bytes {
  guard @fs.kind(path, follow_symlink~) == Regular else {
    fail("expected a regular file")
  }
  let f = @fs.open(path, mode=ReadOnly)
  defer f.close()
  let size = f.size()
  if header_only && size > 65536L {
    return f.read_exactly(65537)
  }
  guard size <= 134217728L else { raise @pcd.Limit("input exceeds 128 MiB") }
  f.read_exactly(size.to_int())
}

///|
async fn read_cloud_with_encoding(path : String) -> (@pcd.Cloud, @pcd.Encoding) {
  let input = read_input(path, false)
  let mode = @pcd.parse_header(input).encoding
  (@pcd.decode(input), mode)
}

///|
fn box_coordinate(token : String) -> Double raise @pcd.PcdError {
  @string.parse_double(token) catch {
    _ => raise @pcd.Invalid("crop: invalid box coordinate '\{token}'")
  }
}

///|
async fn execute(args : Array[String]) -> Unit {
  match args {
    [_, "info", path] => describe(@pcd.parse_header(read_input(path, true)))
    [_, "check", path] => {
      @pcd.validate(read_input(path, false))
      println("\{path}: OK")
    }
    [_, "check-dir", root] => run_check_dir(root, false)
    [_, "check-dir", root, "--jsonl"] => run_check_dir(root, true)
    [_, "convert", source, dest, "--to", mode] => {
      let format : @pcd.Encoding = match mode {
        "ascii" => Ascii
        "binary" => Binary
        "binary_compressed" => BinaryCompressed
        _ => {
          eprintln(usage())
          @env.exit(1)
        }
      }
      let c = @pcd.decode(read_input(source, false))
      let output = @pcd.encode(c, format)
      save_new(dest, output)
      println("\{dest}: wrote \{c.meta.points} points (\{mode})")
    }
    [_, "diff", expected, actual, .. options] =>
      run_diff(expected, actual, options)
    [_, "diff-dir", expected, actual, .. options] =>
      run_diff_dir(expected, actual, options)
    [_, "select", source, dest, .. names] if !names.is_empty() => {
      let (cloud, mode) = read_cloud_with_encoding(source)
      let selected = cloud.select_fields(names)
      save_new(dest, @pcd.encode(selected, mode)) catch {
        err => exit_with_error(dest, err)
      }
      println(
        "\{dest}: wrote \{selected.meta.points} points, \{names.length()} fields",
      )
    }
    [_, "stats", source, .. names] =>
      print_stats(@pcd.decode(read_input(source, false)), names)
    [_, "crop", source, dest, "--box", xmin, ymin, zmin, xmax, ymax, zmax] => {
      let minimum = (
        box_coordinate(xmin),
        box_coordinate(ymin),
        box_coordinate(zmin),
      )
      let maximum = (
        box_coordinate(xmax),
        box_coordinate(ymax),
        box_coordinate(zmax),
      )
      let (cloud, mode) = read_cloud_with_encoding(source)
      let cropped = cloud.crop_box(minimum, maximum)
      save_new(dest, @pcd.encode(cropped, mode)) catch {
        err => exit_with_error(dest, err)
      }
      println(
        "\{dest}: kept \{cropped.meta.points} of \{cloud.meta.points} points",
      )
    }
    [_, "--help"] | [_, "-h"] => println(usage())
    _ => {
      eprintln(usage())
      @env.exit(1)
    }
  }
}

///|
fn[A] exit_with_error(path : String, error : Error) -> A {
  match error {
    @pcd.Invalid(msg) => {
      eprintln("\{path}: \{msg}")
      @env.exit(2)
    }
    @pcd.Unsupported(msg) | @pcd.Limit(msg) => {
      eprintln("\{path}: \{msg}")
      @env.exit(3)
    }
    err => {
      eprintln("\{path}: \{err}")
      @env.exit(1)
    }
  }
}

///|
async fn main {
  let args = @env.args()
  let path = if args.length() >= 3 { args[2] } else { "moonpcd" }
  execute(args) catch {
    err => exit_with_error(path, err)
  }
}
