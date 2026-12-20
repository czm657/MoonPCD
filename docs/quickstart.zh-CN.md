# MoonPCD 中文快速上手

MoonPCD 读写 PCD 0.7 的 ASCII、binary 和 binary_compressed。核心库使用纯
MoonBit，命令行和库都可以在 Linux x86-64 Native 上使用。Windows 用户可在 WSL2
Ubuntu 中构建和运行。

## 构建与自检

安装 [MoonBit 工具链](https://www.moonbitlang.com/download)，然后在仓库根目录运行。
仓库的 CI 使用固定的 moonc v1.0.0-rc2+ca74ebe6d。可用
`bash tools/install-ci-moonbit.sh /tmp/moonpcd-toolchain` 安装同一套工具链，再把
该目录设为 `MOON_HOME` 并把其 `bin` 加入 `PATH`。

```sh
moon version --all
moon check --target native
moon build --target native
moon test --target native
python3 tools/check_cli.py
```

## 雷达点云处理

先用 `info` 确认实际字段名、类型、分量和点数，再用 `check` 验证完整输入。
以下命令使用仓库自带的合成样例。处理自己的帧时，把 `source` 换成本地文件。
实际雷达字段名由上游定义，例如径向速度可能叫 `v_r_compensated`，坐标和速度的单位
也应沿用上游约定。

```sh
pcd=_build/native/debug/build/cmd/moonpcd/moonpcd.exe
source=testdata/mixed_binary.pcd
"$pcd" info "$source"
"$pcd" check "$source"
"$pcd" stats "$source" x y z ring time
"$pcd" convert "$source" _build/frame-compressed.pcd --to binary_compressed
"$pcd" diff "$source" _build/frame-compressed.pcd
```

`stats` 可以看到坐标范围、有限值数量和 NaN 数量。`diff` 核对转存前后的尺寸、
视点、字段声明和逐点值，退出码 0 表示相等，4 表示有差异。用 `--limit 0` 只打印
总数。输出文件须使用新路径。

如果上游软件改变了声明顺序，使用 `diff --by-name` 按原字段名对齐后再比较。
同名字段仍需匹配类型和分量数，缺列、多列和不匹配的声明都会列为差异。

如果只关心空间中的一块区域，先按原坐标裁剪，再导出下游需要的字段。
下面的裁剪框按 `XMIN YMIN ZMIN XMAX YMAX ZMAX` 排列，裁剪包含边界上的点。
输出保留选中点的原始顺序及属性，组织维度变为单行。

```sh
"$pcd" crop _build/frame-compressed.pcd _build/region.pcd --box -1 1 2 0.125 2 3
"$pcd" select _build/region.pcd _build/radar-fields.pcd x y z ring time
```

## 支持范围

- 支持低位在前的紧密排列记录、8/16/32 位整数、Float32、Float64 以及多分量字段。
  压缩格式按 PCD 规定先按字段重排，再使用 LZF。
- 压缩和普通 binary 保留 NaN 位模式，ASCII 保留 NaN 位置。有限浮点值保留精度和负零。
- 文件头上限 64 KiB，点记录上限 64 MiB，文件输入和输出上限 128 MiB。
  当前使用内存处理。空点云、显式填充、64 位整数、旧版 Float32 打包颜色和无穷值会
  返回错误。
- GitHub Actions 检查格式、Native 构建、单元测试和 CLI 黑盒。
  [PCL 互读](../README.md#independent-pcl-validation)是可选本地验收。

压缩布局和 LZF 字节格式分别参考
[PCL 的 PCD 0.7 文档](https://pointclouds.org/documentation/tutorials/pcd_file_format.html)
与 [LZF 格式说明](https://docs.racket-lang.org/lzf/index.html)。读写实现独立编写。
测试数据来源见[合成样例说明](../testdata/README.md)，
性能数据见[三编码基准](benchmark.md)。
