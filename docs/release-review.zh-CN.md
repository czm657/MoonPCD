# MoonPCD 本地发布审核

## 0.2.0 发布

[Mooncakes](https://mooncakes.io/docs/czm657/moonpcd@0.2.0) 提供 `czm657/moonpcd@0.2.0`。
新版本增加点记录编辑、四种滤波、分段读取、近邻查询、持久空间索引和双向几何比较。

在完整工程根目录运行 `python3 tools/check_package.py`。脚本核对近邻、记录验收、ROS 2、LAS 和查看器的
MoonPCD 依赖版本，再从本地生成的库包检查许可证、清单、核心源码与可执行示例。
验证某一份可信的完整源码快照时，用 `python3 tools/check_package.py --source-zip path/to/source.zip`。
可查阅[中文快速上手](quickstart.zh-CN.md#构建与自检)了解两种包的区别。

本轮新增[跨库读写复现](readwrite-comparison.zh-CN.md)和[按 ID 验收的独立示例](quickstart.zh-CN.md#导出后点序变了属性还对吗)。
复核时应将独立示例通过、第三方实际采用和对外发布分开记录。请试用者只反馈工具链版本、操作、
期望与实际输出、遇到的阻碍和复现所需的合成样例。未经授权不收集原始业务点云或个人信息。

发布后在新项目和空缓存中运行 `moon add czm657/moonpcd@0.2.0`。API 文档中的三组示例在 Native 和 JS 上均通过。
Native 质心示例读取 4 个点，二进制转存后保留了 7 个原始字段。完整的查看器通过 GitHub 源码构建。

## 0.1.0 历史记录

`0.1.0` 的发布材料从 `7f8536d` 的 MIT 版本开始准备。本文保留本地 ZIP、文档、静态站点的检查和发布流程。

### Mooncakes 候选与预检

| 项目 | 候选值 |
| --- | --- |
| 模块与主包 | `czm657/moonpcd` |
| 首次版本 | `0.1.0` |
| 许可证 | `MIT`，`Copyright (c) 2026 czm657` |
| 默认后端 | Native，CI 固定的 `moonc v1.0.0-rc2+ca74ebe6d` |
| 验证范围 | Linux x86-64 Native CLI 和库，独立 JavaScript 消费者，浏览器 JS 解码器 |
| Mooncakes 说明页 | `README.mbt.md`，API 示例由 MoonBit 文档测试执行 |

固定工具链的 `moon.mod` 接受 `repository`、`description`、`license`、`keywords`、`readme` 和 `preferred_target`。当前命令解析器会拒绝官方发布教程提到的 `homepage`，候选使用 `repository` 提供仓库入口。全后端检查在非 Native 的文件测试上遇到了标准库文件 I/O 接口差异。稳定交付范围以通过的 Native 和独立 JS 验证为准。

```sh
moon package --list
python3 tools/check_package.py
moon doc
moon view czm657/moonpcd --versions --json
moon view czm657/moonpcd@0.1.0 --json
moon view czm657 --json
```

`check_package.py` 检查实际 ZIP 内的许可证、清单与文档文件，并从归档的 API 文档抽取示例在全新的 Native 和 JS 消费者中执行。它还在解包目录运行 CLI 差异示例和质心示例。验证需要已安装的 MoonBit、Python 3 和 Node.js。`moon doc` 在 `_build/doc/` 下生成包索引、公开签名与源码文档。

初次审核时，公开注册表对上述三个查询返回 HTTP 404。发布前用 `moon whoami` 核对登录身份，再查询目标版本是否已存在。公开查询的 404 无法确认命名空间的控制权。[MoonBit 发布与元数据说明](https://docs.moonbitlang.com/en/stable/toolchain/moon/package-manage-tour.html)

### 首版发布流程

1. 按授权范围提交这组本地改动。若授权推送，等待对应提交的 CI，核对审核内容与最终归档一致。
2. 由有权使用 `czm657` 命名空间的账号在 Mooncakes 登录或注册，并核对 `moon whoami`。凭据由官方工具保存在用户环境中。若命名空间不一致或目标版本已存在，先重新审核包名或版本。
3. 重新运行 `moon view czm657/moonpcd@0.1.0 --json` 和 `python3 tools/check_package.py`，核对候选后才执行 `moon publish`。
4. 发布后运行 `moon view czm657/moonpcd@0.1.0 --json` 核对注册表元数据。在全新模块写入 `czm657/moonpcd@0.1.0` 并添加 `@moonpcd` 导入，按 API 文档运行 Native 和 JS 测试。该复验使用注册表依赖，工作区内不包含本地 MoonPCD 源码。检查 Mooncakes 上显示的说明页、许可证和公开函数。

### GitHub Pages 候选

```sh
python3 integrations/viewer/build.py --pages
python3 -m http.server 8765 --bind 127.0.0.1 --directory _build/pages-preview
```

访问 `http://127.0.0.1:8765/MoonPCD/`。部署根目录为 `_build/pages-preview/MoonPCD/`，其中有独立 `index.html`、`.nojekyll` 和许可文件。Windows 可直接打开 `index.html`。离线版另在 `_build/moonpcd-viewer.html`。

### 手动部署流程

1. 审核 [Pages 工作流](../.github/workflows/pages.yml)。它仅支持在 `main` 手动触发。
2. 用户授权更改仓库设置后，在 **Settings → Pages** 选择 **GitHub Actions**，确认公开范围和默认项目路径。
3. 在收到部署授权后，从 Actions 手动运行部署，按部署任务返回的 URL 检查站点。默认项目路径预计为 `https://czm657.github.io/MoonPCD/`，以实际部署结果为准。复验初始道路差异、窄屏、两份本地文件对比和浏览器的网络请求。

候选只把静态预览文件作为部署内容。[GitHub Pages 自定义工作流](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)
