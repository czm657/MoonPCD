///|
/// The total uses Int64 because a large binary file can contain more than
/// Int32::MAX comparable components. Detail indexes are global and zero-based.
pub struct BinaryComparisonResult {
  difference_count : Int64
  details : ArrayView[Difference]
  points_compared : Bool
}

///|
/// Compare pairs of validated blocks, retaining only requested details.
pub struct BinaryComparison {
  points_compared : Bool
  priv expected : Metadata
  priv actual : Metadata
  priv plan : ComparisonPlan
  priv tally : DifferenceTally
  priv mut seen : Int32
}

///|
/// Use the same block_bytes for both readers so compatible blocks align.
pub fn binary_comparison(
  expected : Metadata,
  actual : Metadata,
  max_details~ : Int32 = 20,
  by_name~ : Bool = false,
) -> BinaryComparison {
  let tally = { count: 0L, max_details, details: [], }
  let plan = comparison_plan(expected, actual, tally, by_name)
  {
    points_compared: plan.points_compared,
    expected,
    actual,
    plan,
    tally,
    seen: 0,
  }
}

///|
/// Compare the next pair. A metadata-only plan does not accept block pairs.
pub fn BinaryComparison::add(
  self : BinaryComparison,
  expected : BinaryBlock,
  actual : BinaryBlock,
) -> Unit raise PcdError {
  guard self.points_compared &&
    expected.first_point == self.seen &&
    actual.first_point == self.seen &&
    expected.points == actual.points &&
    expected.points <= self.expected.points - self.seen &&
    expected.layout.fields() == self.expected.layout.fields() &&
    actual.layout.fields() == self.actual.layout.fields() else {
    raise Invalid(
      "comparison blocks have unexpected point offsets, lengths or layouts",
    )
  }
  compare_records(
    expected.data,
    actual.data,
    self.expected.layout.stride,
    expected.points,
    self.seen,
    self.plan,
    self.tally,
  )
  self.seen += expected.points
}

///|
/// Return the result after the caller has finished and verified both sources.
/// For incompatible metadata, drain both streams to validate all records.
pub fn BinaryComparison::finish(
  self : BinaryComparison,
) -> BinaryComparisonResult raise PcdError {
  guard !self.points_compared || self.seen == self.expected.points else {
    raise Invalid(
      "comparison requires all \{self.expected.points} point pairs, got \{self.seen}",
    )
  }
  {
    difference_count: self.tally.count,
    details: self.tally.details[:],
    points_compared: self.points_compared,
  }
}
