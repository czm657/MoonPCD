# 用 MoonPCD 裁剪 LAS 点云

测量软件导出的 LAS 文件可以包含投影信息、仪器编号和厂商自定义属性。只想截取一段道路时，先把标准点属性导出成 PCD，用 MoonPCD 做空间裁剪，再按保留的记录编号从原 LAS 提取完整点记录。原始 LAS 必须保留。

`czm657/moonpcd_las` 是独立的 MoonBit 模块。它通过 [moon.work](moon.work) 使用本仓库的 MoonPCD 公开接口和 [wrMamba/moonlas 0.2.2](https://mooncakes.io/docs/wrMamba/moonlas) 的 LAS 读写接口。核心库的依赖和构建过程保持不变。

## 运行四点示例

在 Linux x86-64 或 WSL2 中使用 MoonBit Native 和 Python 3.10 以上版本。从仓库根目录执行。

```sh
cd integrations/moonlas
python3 prepare.py
moon build --target native
demo=$(mktemp -d)
python3 check_workflow.py --sample "$demo/strip.las"
out=_build/native/debug/build/czm657
bridge="$out/moonpcd_las/cmd/laspcd/laspcd.exe"
pcd="$out/moonpcd/cmd/moonpcd/moonpcd.exe"
"$bridge" export "$demo/strip.las" "$demo/view.pcd" --to binary_compressed
"$pcd" crop "$demo/view.pcd" "$demo/roi.pcd" --box 650000 3999 19 650000.01 4001 22
"$bridge" subset "$demo/strip.las" "$demo/roi.pcd" "$demo/roi.las"
"$pcd" stats "$demo/roi.pcd" las_index x
```

应选中原文件的第 1、3 条记录，`las_index` 为 0、2。两点的 X 坐标分别为 650000.001 和 650000.003。以这个量级的坐标存储毫米级差异时，Float32 会丢失精度，示例使用 Float64。输出文件均采用独占新建，重复操作时请换一个目录。

首次运行 `prepare.py` 会从 Mooncakes 下载 0.2.2 版本的源代码包，核对发布清单中的 SHA-256，并将库源码和 MIT 许可保存在本目录下的 `.deps/`。离线环境可用 `python3 prepare.py --archive /path/to/moonlas-0.2.2.zip` 指定同一份 [官方归档](https://download.mooncakes.io/user/wrMamba/moonlas/0.2.2.zip)。编译后的工具运行时无需 Python。

## 数据约定

| 操作 | 处理方式 |
| --- | --- |
| `laspcd export SOURCE.las OUTPUT.pcd [--to MODE]` | 默认输出 `binary`。还支持 `ascii` 和 `binary_compressed`。 |
| 坐标和属性 | 按 LAS 的比例与偏移计算 XYZ。保留强度、分类、回波序号与次数、标志、扫描通道、方向、扫描线边缘、原始扫描角、用户数据和点源编号。按原格式附加 GPS 时间、16 位 RGB 和近红外值。 |
| `laspcd subset SOURCE.las SELECTION.pcd OUTPUT.las` | 逐点核对所有导出字段，允许字段换序。要求 `las_index` 递增、不重复、处于原文件范围内。按原 LAS 记录重建选区，更新点数、回波统计、边界及相关偏移。 |
| 未投影到 PCD 的信息 | 坐标参考系、VLR、EVLR、额外字节与波形数据从原 LAS 取回。工具不作坐标系转换，也不复制外部波形文件。 |

此流程适用于筛选原始点。若选择文件丢列、改值或更改点序，工具会报错。请始终使用导出时的原 LAS。字段检查无法区分仅在未导出元数据上不同的两个源文件。LAS 标签或空间索引等第三方自定义记录按原内容保留，依赖旧点序的索引需要由原软件重建。

当前接入采用内存模式，沿用 MoonLAS 的默认限制（LAS 文件至多 64 MiB、100 万点）及 MoonPCD 的整云限制（打包记录至多 64 MiB、PCD 文件至多 128 MiB）。不支持 LAZ。超大 `DATA binary` PCD 的流式校验和统计请使用[核心工具](../../docs/stream-benchmark.zh-CN.md)。

## 在其他 MoonBit 包中调用

[命令行程序](cmd/laspcd/main.mbt) 仅通过公开接口调用两套库。采用 [moon.pkg 的别名](cmd/laspcd/moon.pkg)，在允许抛出错误的函数中可写成以下形式。

```moonbit
let source = @las.decode(las_bytes)
let cloud = @bridge.export_cloud(source)
let selected = cloud.crop_box((650000.0, 3999.0, 19.0), (650000.01, 4001.0, 22.0))
let output = @las.encode(@bridge.select_original(source, selected))
```

## 验证

在完成上述构建后，仍从 `integrations/moonlas` 执行。

```sh
moon test . --target native
python3 check_workflow.py
venv=$(mktemp -d)
python3 -m venv "$venv"
"$venv/bin/python" -m pip install --only-binary=:all: laspy==2.6.1 numpy==2.2.6
"$venv/bin/python" check_laspy.py
```

- MoonBit 测试覆盖 LAS 点格式 0 至 10 与三种 PCD 编码，并检查重复编号、越界、字段改值和缺列时的拒绝行为。
- `check_workflow.py` 独立构造 LAS 1.2 格式 3 文件，检查投影 GeoKey、记录间隙、选中点的原始字节和文件头统计量。它还会验证截断输入与文件覆盖保护。
- `check_laspy.py` 使用 [laspy](https://laspy.readthedocs.io/en/latest/) 写入和回读 33 组样例，检查点记录、额外维度、坐标变换及边界。全部为合成数据。带波形的格式只测试空波形引用。

## 来源

LAS 解码、校验、坐标变换、选区文档重建与编码使用 [MoonLAS](https://github.com/wrMamba/moonlas)（MIT，Copyright 2026 wrMamba）。桥接层负责映射属性、验证选区和命令行操作。重新分发含该依赖的二进制时，请一并附上 `.deps/moonlas/LICENSE`。
