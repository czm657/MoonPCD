///|
fn sample_document(format : Int32) -> @las.Document raise {
  let transform : @las.Transform = {
    sx: 0.001,
    sy: 0.25,
    sz: 0.125,
    ox: 650000.0,
    oy: -4000.0,
    oz: 20.0,
  }
  let points : Array[@las.Point] = []
  for i in 0..<3 {
    let gps = format == 1 || format >= 3
    let rgb = match format {
      2 | 3 | 5 | 7 | 8 | 10 => true
      _ => false
    }
    let wave = match format {
      4 | 5 | 9 | 10 => true
      _ => false
    }
    points.push({
      ..@las.Point::new(i + 1, -i, i * 4),
      intensity: 65535 - i,
      return_number: i + 1,
      returns: 3,
      classification: if format < 6 {
        31
      } else {
        201
      },
      flags: if format < 6 {
        7
      } else {
        15
      },
      scanner_channel: if format < 6 {
        0
      } else {
        3
      },
      scan_angle: if format < 6 {
        -80
      } else {
        -27530
      },
      edge: true,
      scan_direction: i == 1,
      user_data: 255,
      source_id: 61000,
      gps_time: if gps {
        Some(456789.25 + i.to_double())
      } else {
        None
      },
      rgb: if rgb {
        Some((24, 125, 65535))
      } else {
        None
      },
      nir: if format == 8 || format == 10 {
        Some(50321)
      } else {
        None
      },
      waveform: if wave {
        Some({
          descriptor_index: 0,
          byte_offset: 0UL,
          packet_size: 0U,
          location: 0.0F,
          dx: 0.0F,
          dy: 0.0F,
          dz: 0.0F,
        })
      } else {
        None
      },
      extra: b"\x00\xfe",
    })
  }
  let vlr = @las.Vlr::new("MoonPCD", 3, "custom", b"meta")
  let evlr = @las.Evlr::new("MoonPCD", 4, "more", b"tail")
  let doc = @las.create(points, format, transform, vlrs=[vlr])
  @las.decode(@las.encode(doc.with_evlrs([evlr])))
}

///|
test "all LAS 1.4 record formats survive selection via all three PCD encodings" {
  for format in 0..<11 {
    let source = sample_document(format)
    let view = export_cloud(source)
    assert_eq(view.get(0, "x"), Real(650000.001))
    assert_eq(view.get(1, "y"), Real(-4000.25))
    assert_eq(view.get(2, "z"), Real(21.0))
    assert_eq(view.get(2, "return_number"), Unsigned(3U))
    if format == 8 {
      assert_eq(view.get(1, "classification"), Unsigned(201U))
      assert_eq(view.get(1, "scan_angle_raw"), Signed(-27530))
      assert_eq(view.get(1, "blue"), Unsigned(65535U))
      assert_eq(view.get(1, "nir"), Unsigned(50321U))
      assert_eq(view.get(1, "gps_time"), Real(456790.25))
    }
    for mode in [@pcd.Ascii, Binary, BinaryCompressed] {
      let decoded = @pcd.decode(@pcd.encode(view, mode))
      let selection = decoded.crop_box(
        (650000.0015, -4500.0, 19.0),
        (650001.0, -3999.0, 21.0),
      )
      let doc = @las.decode(@las.encode(select_original(source, selection)))
      assert_eq(doc.points, [source.points[1], source.points[2]])
      assert_eq(doc.header.transform, source.header.transform)
      assert_eq(doc.header.point_count, 2)
      assert_eq(doc.header.by_return[0], 0)
      assert_eq(doc.header.by_return[1], 1)
      assert_eq(doc.vlrs, source.vlrs)
      assert_eq(doc.evlrs(), source.evlrs())
      assert_eq(
        doc.header.evlr_offset,
        source.header.evlr_offset - source.header.record_length,
      )
    }
  }
}

///|
test "field order can change, but source IDs and values must remain consistent" {
  let doc = sample_document(8)
  let cloud = export_cloud(doc)
  let names = cloud.meta.layout.fields().iter().map(f => f.name).collect()
  names.rev_in_place()
  let reordered = cloud.select_fields(names)
  assert_eq(select_original(doc, reordered).points, doc.points)
  for invalid in 0..<6 {
    let bad = @pcd.from_row_fn(cloud.meta, i => {
      let row = project(doc, i)
      if i == 1 {
        match invalid {
          0 => row[3] = Unsigned(0U)
          1 => row[3] = Unsigned(4294967295U)
          2 => row[3] = Unsigned(2U)
          3 => row[0] = Real(650000.0)
          4 => row[4] = Unsigned(7U)
          _ => row[row.length() - 1] = Unsigned(8U)
        }
      }
      row
    })
    try {
      ignore(select_original(doc, bad))
      fail("accepted changed selection")
    } catch {
      @pcd.Invalid(_) => ()
      _ => fail("unexpected selection error")
    }
  }
}

///|
test "a partial schema cannot select LAS records" {
  let doc = sample_document(0)
  let partial = export_cloud(doc).select_fields(["las_index", "x", "y", "z"])
  try {
    ignore(select_original(doc, partial))
    fail("missing LAS attributes were accepted")
  } catch {
    @pcd.Invalid(_) => ()
    _ => fail("unexpected error")
  }
}
