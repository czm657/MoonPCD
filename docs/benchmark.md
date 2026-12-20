# PCD 三编码基准

## 复现

在 Linux x86-64 安装 MoonBit、Python 3 和 GNU `time`，然后从仓库根目录运行。

```sh
moon build --target native --release
python3 tools/benchmark.py --points 100000 --repeats 3
python3 tools/benchmark.py --points 1000000 --repeats 3
```

脚本由 `mixed_binary.pcd` 的四条 38 字节记录循环生成点云。每轮
`convert` 都从同一个 binary 文件读取，在临时目录中新建指定编码的文件，
并包含写入和同步时间。`check` 读取并校验完整输出。每个编码最后通过
`diff` 与原点云核对。耗时为进程墙钟时间的中位数，峰值内存是 GNU
`time` 测得的三轮最高进程 RSS（KiB）。文件大小包含头部。

## 本机结果

Ubuntu 24.04.4 LTS，WSL2 6.6.87.2，AMD Ryzen 9 8945HX，Moon
0.1.20261207、moonc v1.0.0-rc2+ca74ebe6d，Python 3.12.3。
每种规模、编码与命令各执行 3 次，使用 Native release 构建与默认
Linux 临时目录，未清除文件页缓存。

### 100,000 点

| 编码 | 文件字节数 | check 中位数（秒） | check 峰值（KiB） | convert 中位数（秒） | convert 峰值（KiB） |
| --- | ---: | ---: | ---: | ---: | ---: |
| ASCII | 4,275,188 | 0.114 | 16,180 | 0.115 | 22,904 |
| Binary | 3,800,189 | 0.032 | 6,144 | 0.064 | 13,568 |
| Binary compressed | 43,550 | 0.064 | 9,984 | 0.064 | 10,496 |

### 1,000,000 点

| 编码 | 文件字节数 | check 中位数（秒） | check 峰值（KiB） | convert 中位数（秒） | convert 峰值（KiB） |
| --- | ---: | ---: | ---: | ---: | ---: |
| ASCII | 42,750,190 | 1.117 | 159,048 | 0.866 | 154,412 |
| Binary | 38,000,191 | 0.167 | 39,680 | 0.268 | 113,920 |
| Binary compressed | 432,181 | 0.217 | 77,056 | 0.269 | 77,836 |

两种规模均通过输出一致性检查。循环记录有很强的重复性，压缩后的大小约为
binary 的 1.1%。实际雷达帧的字段值分布、磁盘和缓存条件会影响文件大小、
用时与峰值内存。本次只测了合成数据与当前工具链。
