# MoonPCD 点云查看器

在仓库根目录运行一条命令。需要 MoonBit 和 Python 3，Windows 可在 WSL 中构建。

```sh
python3 integrations/viewer/build.py
```

用浏览器打开生成的 `_build/moonpcd-viewer.html`。它是独立 HTML，可复制到另一台机器离线打开。初始场景是用固定随机种子生成的 4,972 个道路回波，包含四辆车、车道线和路侧立柱。

- **打开 PCD** 支持 ASCII、binary 和 binary_compressed。解码由 MoonPCD 的 JavaScript 构建在 Web Worker 中完成。选择的文件只在浏览器内处理。
- **拖动**旋转，**滚轮**缩放。画布获得焦点时也可用方向键和 `+` / `-`。
- **着色字段**可选 `intensity`、`velocity` 等任意数值字段或单个分量。范围取可见预览记录中的有限值，跨零的速度使用以零为中心的对称范围。
- **点击**查看原文件点号及字段值，保留整数、浮点和多分量显示。开启**框选**再拖动矩形可高亮该屏幕区域内的预览点。

## 预览边界

输入文件最多 128 MiB，解码后的紧密点记录最多 64 MiB。查看器先用 MoonPCD 校验并解码整份文件，再按原始点序均匀取样，最多保留 30,000 点及 8 MiB 样本记录。采样后跳过 XYZ 含 NaN 的点。采样可能遗漏稀疏目标，色标和框选只反映预览点。点云必须包含名称为 `x`、`y`、`z` 的单分量坐标字段。

当前用 Canvas 2D 投影绘制三维点，保存原始记录用于点选。框选涵盖投影落入矩形的点，包括被遮挡的点。暂未提供跨文件差异高亮和超大文件流式预览。

## 浏览器回归

构建 HTML 后，下面的命令使用已有 Chrome 或 Chromium 从 `file://` 打开它。脚本检查换色、旋转、缩放、单点与框选、本地文件载入、采样、损坏输入和窄屏布局。设置 `VIEWER_SCREENSHOT` 还可保存初始画面。

```sh
npm --prefix _build/browser install --no-audit --no-fund playwright-core@1.57.0
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/check_browser.cjs
```
