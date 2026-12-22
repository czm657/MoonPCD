///|
fn print_stats(
  cloud : @pcd.Cloud,
  names : ArrayView[String],
) -> Unit raise @pcd.PcdError {
  let fields = if names.is_empty() {
    cloud.meta.layout.fields().to_owned()
  } else {
    let selected = []
    for name in names {
      guard cloud.meta.layout.field(name) is Some(field) else {
        raise @pcd.Invalid("unknown field: \{name}")
      }
      selected.push(field)
    }
    selected
  }
  for field in fields {
    print_field_stats(field, cloud.field_stats(field.name))
  }
}

///|
fn print_field_stats(
  field : @pcd.Field,
  components : ArrayView[@pcd.ComponentStats],
) -> Unit {
  for component, stats in components {
    let name = if field.count == 1 {
      field.name
    } else {
      "\{field.name}[\{component}]"
    }
    let (minimum, maximum) = match stats.bounds {
      Some((lo, hi)) => (float_label(lo), float_label(hi))
      None => ("n/a", "n/a")
    }
    println(
      "\{name} \{type_label(field.scalar)} finite=\{stats.finite_count} nan=\{stats.nan_count} min=\{minimum} max=\{maximum}",
    )
  }
}

///|
async fn run_stats(path : String, names : ArrayView[String]) -> Unit {
  let file = open_input(path)
  defer file.close()
  let size = file.size()
  let header = read_pcd_header(file, size)
  if header.encoding != Binary {
    print_stats(@pcd.decode(read_whole(file, size)), names)
    return
  }
  let (stream, payload) = start_binary(file, size, header)
  let statistics = @pcd.binary_statistics(header.meta, names) catch {
    @pcd.Invalid(message) => {
      // The single-file command has always reported bad payloads before bad names.
      while next_binary(stream, payload) is Some(_) {
        ()
      }
      raise @pcd.Invalid(message)
    }
    error => raise error
  }
  while next_binary(stream, payload) is Some(block) {
    statistics.add(block)
  }
  for field in statistics.finish() {
    print_field_stats(field.field, field.components)
  }
}
