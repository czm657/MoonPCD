# MoonPCD

A MoonBit library for PCD 0.7 point clouds. The goal is to preserve arbitrary
attributes such as ring numbers, timestamps and multi-component descriptors
when loading and saving data. Development targets Linux x86-64 Native, including WSL2.

## Status

The library supports ASCII and little-endian binary I/O, header inspection,
checked component access and creation from typed rows. Command-line support
is under development.

## Development

Tested with MoonBit v1.0.0-rc2 on Linux. From the module root run

```sh
moon check --target native
moon build --target native
moon test --target native
```

The design follows the [PCL PCD file format](https://pointclouds.org/documentation/tutorials/pcd_file_format.html).
The library uses MoonBit core and does not require PCL or a GPU.
