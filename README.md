# MoonPCD

A MoonBit library for PCD 0.7 point clouds. The goal is to preserve arbitrary
attributes such as ring numbers, timestamps and multi-component descriptors
when loading and saving data. Development targets Linux x86-64 Native, including WSL2.

## Status

The library supports ASCII and little-endian binary I/O, header inspection,
checked component access and creation from typed rows. Use the native CLI to inspect the header or check the entire file.

## Development

Tested with MoonBit v1.0.0-rc2 on Linux. From the module root run

```sh
moon check --target native
moon build --target native
moon test --target native
python3 tools/check_cli.py
moon run cmd/moonpcd --target native -- info testdata/mixed_binary.pcd
moon run cmd/moonpcd --target native -- check testdata/typed_ascii.pcd
moon run cmd/moonpcd --target native -- convert testdata/mixed_ascii.pcd _build/out.pcd --to binary
```

`convert` requires a new destination path and refuses to replace existing files.
Exit codes are 0 for success, 1 for usage or file errors, 2 for invalid data
and 3 for unsupported features or resource limits.

The design follows the [PCL PCD file format](https://pointclouds.org/documentation/tutorials/pcd_file_format.html).
The library uses MoonBit core and does not require PCL or a GPU.
