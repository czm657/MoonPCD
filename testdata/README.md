# Synthetic test data

The four pairs (`xyz`, `mixed`, `typed`, `reordered`) have independent reference
values in [expected.json](expected.json). Preserve byte-for-byte line endings.
The first byte of the mixed binary payload is 0x20. Its unaligned Float64
timestamp starts at byte 18 of each 38-byte record.

Eight malformed samples start with `bad_`. The compressed sample contains
a header only. The padding sample adds trailing zero bytes. `changed.pcd`
is valid but the second point has ring 6 instead of 7. These synthetic data
were constructed for this project without using the library under test.
