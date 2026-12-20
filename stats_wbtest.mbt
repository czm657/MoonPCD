///|
async test "stats preserve integer extremes and separate descriptor components" {
  let typed = decode(@fs.read_binary("testdata/typed_binary.pcd"))
  assert_eq(typed.field_stats("label")[0].bounds, Some((0.0, 4294967295.0)))
  assert_eq(
    typed.field_stats("shift")[0].bounds,
    Some((-2147483648.0, 2147483647.0)),
  )
  let mixed = decode(@fs.read_binary("testdata/mixed_ascii.pcd"))
  assert_eq(
    mixed.field_stats("time")[0].bounds,
    Some((1700000000.125, 1700000000.5)),
  )
  let components = mixed.field_stats("descriptor")
  assert_eq(components.length(), 3)
  for i, component in components {
    assert_eq((component.finite_count, component.nan_count), (4, 0))
    assert_eq(
      component.bounds,
      Some((1.0 + i.to_double(), 10.0 + i.to_double())),
    )
  }
}

///|
test "stats ignore NaNs in bounds and distinguish signed zeros" {
  let schema = layout([("v", F64, 2)])
  let nan = Real(@double.not_a_number)
  let cloud = from_rows(metadata(schema, 3, 1), [
    [Real(0.0), nan],
    [nan, nan],
    [Real(-0.0), nan],
  ])
  let components = cloud.field_stats("v")
  assert_eq((components[0].finite_count, components[0].nan_count), (2, 1))
  guard components[0].bounds is Some((lower, upper)) else {
    fail("expected bounds for the finite zeros")
  }
  assert_eq(lower.reinterpret_as_uint64(), 0x8000000000000000UL)
  assert_eq(upper.reinterpret_as_uint64(), 0UL)
  assert_eq((components[1].finite_count, components[1].nan_count), (0, 3))
  assert_true(components[1].bounds is None)
  let message = try {
    ignore(cloud.field_stats("V"))
    ""
  } catch {
    Invalid(msg) => msg
    err => raise err
  }
  assert_eq(message, "unknown field: V")
}
