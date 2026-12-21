///|
priv struct DiffBatchTally {
  counts : Map[String, Int32]
  mut input_errors : Int32
  mut scan_errors : Int32
  mut code : Int32
}

///|
fn diff_scan_error(entry : BatchEntry?) -> BatchProblem? {
  match entry {
    Some(ScanError(message)) => Some(scan_problem(message))
    _ => None
  }
}

///|
fn unseen_path(inventory : Map[String, BatchEntry], path : String) -> Bool {
  let mut parent = "."
  for segment in path.split("/") {
    if inventory.get(parent) is Some(ScanError(_)) {
      return true
    }
    parent = relative_child(parent, segment.to_owned())
  }
  false
}

///|
async fn batch_decode(
  root : String,
  path : String,
  present : Bool,
) -> Result[@pcd.Cloud?, BatchProblem] {
  if !present {
    return Ok(None)
  }
  try {
    let input = read_input(batch_path(root, path), false, follow_symlink=false)
    Ok(Some(@pcd.decode(input)))
  } catch {
    err => Err(batch_problem(err))
  }
}

///|
fn put_side_problem(
  record : Map[String, Json],
  side : String,
  problem : BatchProblem,
  jsonl : Bool,
) -> Unit {
  if jsonl {
    let error : Json = { "status": problem.status, "message": problem.message }
    record["\{side}_error"] = error
  } else {
    let message = Json::string(problem.message).stringify()
    println("  \{side}: \{problem.status} \{message}")
  }
}

///|
fn json_difference(difference : @pcd.Difference) -> Json {
  let (location, expected, actual) = difference_labels(difference)
  let detail : Map[String, Json] = {
    "location": Json::string(location),
    "expected": Json::string(expected),
    "actual": Json::string(actual),
  }
  match difference {
    Shape(_, _) => detail["kind"] = Json::string("shape")
    Viewpoint(index, _, _) => {
      detail["kind"] = Json::string("viewpoint")
      detail["index"] = Json::number(index.to_double())
    }
    FieldDeclaration(index, _, _) => {
      detail["kind"] = Json::string("field")
      detail["index"] = Json::number((index + 1).to_double())
    }
    Component(point, field, component, _, _) => {
      detail["kind"] = Json::string("component")
      detail["point"] = Json::number((point + 1).to_double())
      detail["field"] = Json::string(field.name)
      detail["component"] = Json::number(component.to_double())
    }
  }
  Json::object(detail)
}

///|
fn report_diff_scan_errors(
  path : String,
  expected : BatchProblem?,
  actual : BatchProblem?,
  tally : DiffBatchTally,
  jsonl : Bool,
) -> Unit {
  let record : Map[String, Json] = {
    "type": Json::string("directory"),
    "path": Json::string(path),
    "status": Json::string("scan_error"),
  }
  if !jsonl {
    println("\{Json::string(path).stringify()}: scan_error")
  }
  for (side, error) in [("expected", expected), ("actual", actual)] {
    if error is Some(problem) {
      tally.scan_errors += 1
      tally.code = batch_exit_code(tally.code, problem.code)
      put_side_problem(record, side, problem, jsonl)
    }
  }
  if jsonl {
    println(Json::object(record).stringify())
  }
}

///|
async fn diff_batch_file(
  path : String,
  expected_root : String,
  actual_root : String,
  expected_present : Bool,
  actual_present : Bool,
  unverified : Bool,
  by_name : Bool,
  limit : Int32,
  tally : DiffBatchTally,
  jsonl : Bool,
) -> Unit {
  let expected = batch_decode(expected_root, path, expected_present)
  let actual = batch_decode(actual_root, path, actual_present)
  let comparison = match (expected, actual) {
    (Ok(Some(a)), Ok(Some(b))) =>
      Some(a.compare(b, by_name~, max_details=limit))
    _ => None
  }
  let status = match comparison {
    Some(c) => if c.difference_count == 0 { "equal" } else { "different" }
    None if unverified => "unverified"
    None if !actual_present => "missing"
    None if !expected_present => "extra"
    None => "error"
  }
  tally.counts[status] += 1
  if status == "different" || status == "missing" || status == "extra" {
    tally.code = batch_exit_code(tally.code, 4)
  }
  if !jsonl && status == "equal" {
    return
  }
  let record : Map[String, Json] = {
    "type": Json::string("file"),
    "path": Json::string(path),
    "status": Json::string(status),
    "expected_listed": Json::boolean(expected_present),
    "actual_listed": Json::boolean(actual_present),
  }
  if !jsonl {
    println("\{Json::string(path).stringify()}: \{status}")
  }
  for (side, result) in [("expected", expected), ("actual", actual)] {
    if result is Err(problem) {
      tally.input_errors += 1
      tally.code = batch_exit_code(tally.code, problem.code)
      put_side_problem(record, side, problem, jsonl)
    }
  }
  if comparison is Some(c) {
    if jsonl {
      record["difference_count"] = Json::number(c.difference_count.to_double())
      record["points_compared"] = Json::boolean(c.points_compared)
      record["details"] = Json::array(
        c.details.iter().map(json_difference).collect(),
      )
    } else {
      for detail in c.details {
        let (location, before, after) = difference_labels(detail)
        println("  \{location}: expected \{before}, actual \{after}")
      }
      if !c.points_compared {
        println(
          "  point values skipped: different point counts or field declarations",
        )
      }
      println(
        "  differences: \{c.difference_count} (shown \{c.details.length()})",
      )
    }
  }
  if jsonl {
    println(Json::object(record).stringify())
  }
}

///|
async fn run_diff_dir(
  expected_root : String,
  actual_root : String,
  options : ArrayView[String],
) -> Unit {
  let (by_name, limit, jsonl) = diff_options(options, allow_jsonl=true)
  let expected = batch_inventory(expected_root)
  let actual = batch_inventory(actual_root)
  let paths = expected
    .keys()
    .concat(actual.keys().filter(path => !expected.contains(path)))
    .collect()
  paths.sort_by(String::lexical_compare)
  let counts = {
    "equal": 0,
    "different": 0,
    "missing": 0,
    "extra": 0,
    "error": 0,
    "unverified": 0,
  }
  let tally = { counts, input_errors: 0, scan_errors: 0, code: 0, }
  let mut files = 0
  for path in paths {
    let a = expected.get(path)
    let b = actual.get(path)
    let a_scan = diff_scan_error(a)
    let b_scan = diff_scan_error(b)
    if a_scan is Some(_) || b_scan is Some(_) {
      report_diff_scan_errors(path, a_scan, b_scan, tally, jsonl)
    }
    let a_present = a is Some(Candidate)
    let b_present = b is Some(Candidate)
    if a_present || b_present {
      files += 1
      let unverified = (!a_present && unseen_path(expected, path)) ||
        (!b_present && unseen_path(actual, path))
      diff_batch_file(
        path, expected_root, actual_root, a_present, b_present, unverified, by_name,
        limit, tally, jsonl,
      )
    }
  }
  let status = match tally.code {
    0 if files == 0 => {
      tally.code = 1
      "no_matches"
    }
    0 => "equal"
    4 => "different"
    _ => "failed"
  }
  counts["files"] = files
  counts["input_errors"] = tally.input_errors
  counts["scan_errors"] = tally.scan_errors
  if jsonl {
    let summary : Map[String, Json] = {
      "type": Json::string("summary"),
      "status": Json::string(status),
      "exit_code": Json::number(tally.code.to_double()),
    }
    for name, count in counts {
      summary[name] = Json::number(count.to_double())
    }
    println(Json::object(summary).stringify())
  } else {
    let fields = counts
      .iter()
      .map(pair => {
        let (name, count) = pair
        "\{name}=\{count}"
      })
      .join(" ")
    println("diff-dir: \{status} \{fields}")
  }
  if tally.code != 0 {
    @env.exit(tally.code)
  }
}
