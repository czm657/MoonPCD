# 二进制 PCD 转存实测

在本机 100 万点、每点 26 字节的合成样例上，MoonPCD 转存的中位耗时从 **199.8 ms**
降到 **114.5 ms**，峰值常驻内存从 **77.25 MiB** 降到 **27.50 MiB**。两版均保留了
每个点记录的原始字节。原版为 `e522f97`，候选版将普通 binary 文件头和已有记录分开写出，
省去了拼接完整文件的缓冲区。整云解码与大小限制仍然生效。

## 先看输出保留了什么

每种数据各测 10 万点和 100 万点。三套工具读同一文件，各自写到新路径。
结果用独立的 Python 程序核对。它解析头部，在每个字段内逐字节比较所有记录，
并单独检查列序和整个记录区，允许注释、排版和头部长度不同。

| 合成数据 | MoonPCD 两版与 PCL 1.14.0 | Open3D 0.19.0 Tensor |
| --- | --- | --- |
| XYZ，3 个 F32，12 字节 | 字段顺序、形状、视点与记录区均一致 | 同样一致 |
| 标量，加 U32 id、U16 ring 和 F64 time，26 字节 | 同上 | 列序改变，按名称核对的字段值逐位一致 |
| 有组织，再加 F32 descriptor[3]，38 字节 | 同上 | 10 行变 1 行，视点复位，descriptor 只剩 1 个分量 |

有组织输入的视点是 `1 -2 0.5 1 0 0 0`。100 万点时，Open3D 写回的点记录区为
3000 万字节，原始记录区为 3800 万字节。此行的输出内容不同，不能据此比较等量写出速度。
结论只覆盖本次 [Tensor C++ 读写接口](https://www.open3d.org/docs/release/cpp_api/namespaceopen3d_1_1t_1_1io.html)
与 [PCL 适配器](../tools/pcl_bridge.cpp) 的调用方式。

## 每轮从启动程序到文件同步

每格依次为 **耗时中位数（ms）/ 峰值常驻内存最大值（MiB）**。每个规模、每种数据、
每套程序先预热一次，再测 8 次。每轮把首个程序移到末尾，四个位置各占两次。

| 点数与字段 | MoonPCD 候选 | MoonPCD e522f97 | PCL | Open3D Tensor |
| --- | ---: | ---: | ---: | ---: |
| 10 万 XYZ | 14.9 / 3.75 | 16.7 / 6.00 | 36.4 / 26.09 | 46.1 / 31.50 |
| 10 万标量 | 18.7 / 5.00 | 22.7 / 10.00 | 49.3 / 28.50 | 94.9 / 34.25 |
| 10 万有组织 | 25.3 / 6.25 | 30.1 / 13.50 | 62.3 / 31.00 | 101.3 / 35.00 |
| 100 万 XYZ | 50.7 / 14.00 | 71.2 / 37.00 | 151.0 / 46.50 | 226.2 / 52.25 |
| 100 万标量 | 114.5 / 27.50 | 199.8 / 77.25 | 386.2 / 73.00 | 848.0 / 78.75 |
| 100 万有组织 | 190.9 / 39.00 | 302.3 / 111.50 | 465.4 / 96.00 | 972.3 / 86.75 |

环境为 AMD Ryzen 9 8945HX、WSL2 Ubuntu 24.04、Linux 6.6.87.2、glibc 2.39、
moonc v1.0.0-rc2+ca74ebe6d Native Release、C++17 `-O2`。进程固定在逻辑 CPU 0，
`OMP_NUM_THREADS=1`。程序、依赖和临时数据都在 Linux 文件系统。每次新建进程，
计入动态库加载、读写和最终 `fsync`，MoonPCD 命令内部也会同步。GNU time 的 `%M` 记录
子程序峰值，包含动态库，排除 Python 驱动。生成数据和核对输出位于计时区间外。

未清空文件缓存，也未独占整台机器。百万点标量候选版单次耗时范围为 87.5 至 170.8 ms。
这些结果适合判断此环境下单文件转存的资源开销。常驻进程、其他编码、真实扫描数据、
几何算法或 GPU 渲染需要另外测量。

## 错误能定位到哪里

- 将 100 点标量文件截短一个字节，三套工具均拒绝且未创建输出。MoonPCD 报出
  `TruncatedPayload: expected 2600 bytes, got 2599`，PCL 报文件过短，Open3D 报记录读取失败。
- 仅将第 100 点的 `ring` 从 99 改成 42，文件结构仍有效，三套工具均成功转存。
  给 MoonPCD 同时提供基准和改动文件，`diff` 返回退出码 4 并输出
  `point 100 ring: expected 99, actual 42`。这一步单独验证成对比较功能。

## 本地复现

准备 Linux、Python 3.10 或更新版本、GNU time、MoonBit、C++17 编译器、pkg-config、
PCL 1.14.0 与 [Open3D 0.19.0 CPU C++ 开发包](https://github.com/isl-org/Open3D/releases/tag/v0.19.0)。
将开发包的 `lib/pkgconfig` 加入 `PKG_CONFIG_PATH`，确保运行时能找到共享库。
只做校验程序自检时只需要 Python。以下命令在候选版根目录执行，工作目录建议位于 Linux 文件系统。

```sh
python3 tools/check_readwrite.py
moon build cmd/moonpcd --target native --release
g++ -O2 -std=c++17 tools/pcl_bridge.cpp -o _build/pcl_bridge $(pkg-config --cflags --libs pcl_io)
g++ -O2 -std=c++17 -DGLEW_NO_GLU tools/open3d_bridge.cpp -o _build/open3d_bridge $(pkg-config --cflags --libs Open3D)
python3 tools/benchmark_readwrite.py --points 100000 --repeats 6 --output _build/rw-100k.json
python3 tools/benchmark_readwrite.py --points 1000000 --repeats 6 --output _build/rw-1m.json
```

上面是三程序复测，每个起始位置两次。复现表格的四程序测试时，在另一个空目录构建旧版。
下列命令需要本地 Git 历史中的 `e522f97`。不切换当前分支，也不覆盖已有的结果。

```sh
old=$(mktemp -d)
git archive e522f97 | tar -x -C "$old"
moon -C "$old" build cmd/moonpcd --target native --release
base="$old/_build/native/release/build/cmd/moonpcd/moonpcd.exe"
python3 tools/benchmark_readwrite.py --baseline "$base" --points 100000 --repeats 8 --output _build/paired-100000.json
python3 tools/benchmark_readwrite.py --baseline "$base" --points 1000000 --repeats 8 --output _build/paired-1000000.json
```

结果文件记录输入与程序的 SHA-256、版本信息、各次计时与峰值、按字段核对结果和两种错误样例。
脚本只生成合成点云。若导出工具还会调换点序，另见[按 ID 验收的独立应用](quickstart.zh-CN.md#导出后点序变了属性还对吗)。
