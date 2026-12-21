///|
priv enum BatchEntry {
  Candidate
  ScanError(String)
}

///|
fn relative_child(parent : String, name : String) -> String {
  if parent == "." {
    name
  } else {
    "\{parent}/\{name}"
  }
}

///|
fn batch_path(root : String, relative : String) -> String {
  if relative == "." {
    root
  } else if root is [.., '/'] {
    root + relative
  } else {
    "\{root}/\{relative}"
  }
}

///|
async fn scan_directory(
  root : String,
  relative : String,
  pending : Array[String],
  entries : Map[String, BatchEntry],
) -> Unit {
  let path = batch_path(root, relative)
  // Directory entries identify subdirectories without following symlinks.
  // Recheck before opening a child in case it disappeared during the scan.
  guard @fs.kind(path, follow_symlink=relative == ".") == Directory else {
    fail("expected a directory")
  }
  let dir = @fs.opendir(path)
  defer dir.close()
  let mut ambiguous_name = false
  while dir.next() is Some(entry) {
    let pcd = entry.name is [.., '.', 'p' | 'P', 'c' | 'C', 'd' | 'D']
    // The filesystem API replaces invalid UTF-8 with U+FFFD. Do not open a
    // potentially unrelated path or merge two entries with the same spelling.
    if (entry.is_dir || pcd) && entry.name.contains("\u{fffd}") {
      ambiguous_name = true
      continue
    }
    let child = relative_child(relative, entry.name)
    if entry.is_dir {
      pending.push(child)
    } else if pcd {
      entries[child] = Candidate
    }
  }
  if ambiguous_name {
    fail("directory or PCD name contains U+FFFD or invalid UTF-8")
  }
}

///|
async fn batch_inventory(root : String) -> Map[String, BatchEntry] {
  let entries = Map([])
  let pending = ["."]
  while pending.pop() is Some(relative) {
    scan_directory(root, relative, pending, entries) catch {
      err => entries[relative] = ScanError(err.to_string())
    }
  }
  entries
}

///|
priv struct BatchProblem {
  status : String
  message : String
  code : Int32
}

///|
fn batch_problem(error : Error) -> BatchProblem {
  match error {
    @pcd.Invalid(message) => { status: "invalid", message, code: 2, }
    @pcd.Unsupported(message) | @pcd.Limit(message) =>
      { status: "unsupported", message, code: 3, }
    err => { status: "read_error", message: err.to_string(), code: 1, }
  }
}

///|
fn scan_problem(message : String) -> BatchProblem {
  { status: "scan_error", message, code: 1, }
}

///|
fn batch_exit_code(current : Int32, next : Int32) -> Int32 {
  // An incomplete scan/read takes priority, followed by unsupported data,
  // invalid data and differences between valid inputs.
  match (current, next) {
    (1, _) | (_, 1) => 1
    (3, _) | (_, 3) => 3
    (2, _) | (_, 2) => 2
    _ => current.max(next)
  }
}

///|
fn print_batch_problem(
  path : String,
  problem : BatchProblem,
  jsonl : Bool,
) -> Unit {
  if jsonl {
    let record : Json = {
      "type": if problem.status == "scan_error" {
        "directory"
      } else {
        "file"
      },
      "path": path,
      "status": problem.status,
      "message": problem.message,
    }
    println(record.stringify())
  } else {
    let label = Json::string(path).stringify()
    let message = Json::string(problem.message).stringify()
    println("\{label}: \{problem.status} \{message}")
  }
}

///|
async fn check_batch_file(root : String, path : String) -> BatchProblem? {
  try {
    let input = read_input(batch_path(root, path), false, follow_symlink=false)
    @pcd.validate(input)
    None
  } catch {
    err => Some(batch_problem(err))
  }
}

///|
async fn run_check_dir(root : String, jsonl : Bool) -> Unit {
  let entries = batch_inventory(root)
  let paths = entries.keys().collect()
  paths.sort_by(String::lexical_compare)
  let mut ok = 0
  let mut invalid = 0
  let mut unsupported = 0
  let mut read_errors = 0
  let mut scan_errors = 0
  let mut code = 0
  for path in paths {
    let problem = match entries[path] {
      Candidate => check_batch_file(root, path)
      ScanError(message) => Some(scan_problem(message))
    }
    if problem is Some(err) {
      code = batch_exit_code(code, err.code)
      match err.status {
        "invalid" => invalid += 1
        "unsupported" => unsupported += 1
        "read_error" => read_errors += 1
        _ => scan_errors += 1
      }
      print_batch_problem(path, err, jsonl)
    } else {
      ok += 1
      if jsonl {
        let record : Json = { "type": "file", "path": path, "status": "ok" }
        println(record.stringify())
      }
    }
  }
  let files = ok + invalid + unsupported + read_errors
  let status = if paths.is_empty() {
    code = 1
    "no_matches"
  } else if code == 0 {
    "ok"
  } else {
    "failed"
  }
  if jsonl {
    let summary : Json = {
      "type": "summary",
      "status": status,
      "files": files,
      "ok": ok,
      "invalid": invalid,
      "unsupported": unsupported,
      "read_errors": read_errors,
      "scan_errors": scan_errors,
      "exit_code": code,
    }
    println(summary.stringify())
  } else {
    println(
      "check-dir: \{status} files=\{files} ok=\{ok} invalid=\{invalid} unsupported=\{unsupported} read_errors=\{read_errors} scan_errors=\{scan_errors}",
    )
  }
  if code != 0 {
    @env.exit(code)
  }
}
