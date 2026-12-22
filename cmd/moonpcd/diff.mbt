///|
fn parse_diff_limit(text : String) -> Int32 {
  let limit = @string.parse_int(text, radix=10) catch { _ => -1 }
  guard limit >= 0 else {
    eprintln("moonpcd diff: --limit must be a nonnegative integer")
    @env.exit(1)
  }
  limit
}

///|
fn value_label(value : @pcd.Value) -> String {
  match value {
    Signed(x) => x.to_string()
    Unsigned(x) => x.to_string()
    Single(x) => float_label(x.to_double())
    Real(x) => float_label(x)
  }
}

///|
fn field_label(field : @pcd.Field?) -> String {
  match field {
    Some(f) => "\{f.name} \{type_label(f.scalar)} count=\{f.count}"
    None => "<absent>"
  }
}

///|
fn difference_labels(difference : @pcd.Difference) -> (String, String, String) {
  match difference {
    Shape((w1, h1), (w2, h2)) =>
      ("WIDTH x HEIGHT", "\{w1}x\{h1}", "\{w2}x\{h2}")
    Viewpoint(i, x, y) => ("VIEWPOINT[\{i}]", float_label(x), float_label(y))
    FieldDeclaration(i, x, y) =>
      ("field \{i+1}", field_label(x), field_label(y))
    Component(p, f, c, x, y) => {
      let name = if f.count == 1 { f.name } else { "\{f.name}[\{c}]" }
      ("point \{p+1} \{name}", value_label(x), value_label(y))
    }
  }
}

///|
fn print_difference(difference : @pcd.Difference) -> Unit {
  let (location, expected, actual) = difference_labels(difference)
  println("\{location}: expected \{expected}, actual \{actual}")
}

///|
fn diff_options(
  options : ArrayView[String],
  allow_jsonl~ : Bool = false,
) -> (Bool, Int32, Bool) {
  for remaining = options, by_name = false, limit = None, jsonl = false {
    match remaining {
      [] => break (by_name, limit.unwrap_or(20), jsonl)
      ["--by-name", .. rest] if !by_name => continue rest, true, limit, jsonl
      ["--limit", text, .. rest] if limit is None =>
        continue rest, by_name, Some(parse_diff_limit(text)), jsonl
      ["--jsonl", .. rest] if allow_jsonl && !jsonl =>
        continue rest, by_name, limit, true
      _ => {
        eprintln(usage())
        @env.exit(1)
      }
    }
  }
}

///|
fn report_diff(
  points : Int32,
  count : Int64,
  details : ArrayView[@pcd.Difference],
  points_compared : Bool,
) -> Unit {
  if count == 0L {
    println("equal: \{points} points")
    return
  }
  for detail in details {
    print_difference(detail)
  }
  if !points_compared {
    println(
      "point values skipped: different point counts or field declarations",
    )
  }
  println("differences: \{count} (shown \{details.length()})")
  @env.exit(4)
}

///|
priv struct DiffInput {
  path : String
  file : @fs.File
  size : Int64
  header : @pcd.Header
}

///|
async fn diff_input(path : String, file : @fs.File) -> DiffInput {
  let size = file.size() catch { error => exit_with_error(path, error) }
  let header = read_pcd_header(file, size) catch {
    error => exit_with_error(path, error)
  }
  { path, file, size, header, }
}

///|
async fn next_diff_block(
  input : DiffInput,
  stream : @pcd.BinaryStream,
  payload : @fs.FileView,
) -> @pcd.BinaryBlock? {
  next_binary(stream, payload) catch {
    error => exit_with_error(input.path, error)
  }
}

///|
async fn compare_binary_inputs(
  expected : DiffInput,
  actual : DiffInput,
  limit : Int32,
  by_name : Bool,
) -> @pcd.BinaryComparisonResult {
  let (a, a_payload) = start_binary(
    expected.file,
    expected.size,
    expected.header,
  ) catch {
    error => exit_with_error(expected.path, error)
  }
  let (b, b_payload) = start_binary(actual.file, actual.size, actual.header) catch {
    error => exit_with_error(actual.path, error)
  }
  let state = @pcd.binary_comparison(
    a.meta,
    b.meta,
    max_details=limit,
    by_name~,
  )
  if state.points_compared {
    while next_diff_block(expected, a, a_payload) is Some(a_block) {
      guard next_diff_block(actual, b, b_payload) is Some(b_block) else {
        fail("binary comparison ended before the declared point count")
      }
      state.add(a_block, b_block)
    }
    ignore(next_diff_block(actual, b, b_payload))
  } else {
    drain_binary(a, a_payload) catch {
      error => exit_with_error(expected.path, error)
    }
    drain_binary(b, b_payload) catch {
      error => exit_with_error(actual.path, error)
    }
  }
  state.finish()
}

///|
async fn run_diff(
  expected_path : String,
  actual_path : String,
  options : ArrayView[String],
) -> Unit {
  let (by_name, limit, _) = diff_options(options)
  let expected_file = open_input(expected_path)
  defer expected_file.close()
  let expected = diff_input(expected_path, expected_file)
  let actual_file = open_input(actual_path) catch {
    error => exit_with_error(actual_path, error)
  }
  defer actual_file.close()
  let actual = diff_input(actual_path, actual_file)
  if expected.header.encoding == Binary && actual.header.encoding == Binary {
    if limit <= 10000 {
      let result = compare_binary_inputs(expected, actual, limit, by_name)
      report_diff(
        expected.header.meta.points,
        result.difference_count,
        result.details,
        result.points_compared,
      )
      return
    }
    if (expected.size - expected.header.data_offset.to_int64()).max(
        actual.size - actual.header.data_offset.to_int64(),
      ) >
      67108864L {
      raise @pcd.Limit("large binary diff supports --limit up to 10000")
    }
  }
  let a = @pcd.decode(read_whole(expected.file, expected.size))
  let b = @pcd.decode(read_whole(actual.file, actual.size)) catch {
    error => exit_with_error(actual.path, error)
  }
  let result = a.compare(b, max_details=limit, by_name~)
  report_diff(
    a.meta.points,
    result.difference_count.to_int64(),
    result.details,
    result.points_compared,
  )
}
