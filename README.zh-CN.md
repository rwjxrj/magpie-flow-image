[English](README.md) | [中文](README.zh-CN.md)

# magpie-flow-image

![Google Flow](icon.png)

[![CI](https://github.com/rwjxrj/magpie-flow-image/actions/workflows/ci.yml/badge.svg)](https://github.com/rwjxrj/magpie-flow-image/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/magpie-flow-image.svg)](https://www.npmjs.com/package/magpie-flow-image)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

将 **Google Flow** 生图能力封装为 [Magpie](https://usemagpie.ai) 与 OpenCode 原生模型供应商（`flow-image`）的插件。对外提供标准的 OpenAI `/v1/images/generations` 与 `/v1/images/edits` 接口，可在 Magpie **设置 → 图片 → 图片生成**、内置 `generate_image` 工具或任意 OpenAI 生图客户端中直接调用，直接使用你自己的 Google Flow 额度。

## 架构概览

```
 Magpie / Claude Code / Codex / OpenCode / OpenAI 客户端
        │  POST /v1/images/generations · /v1/images/edits
        ▼
 Magpie Gateway
        │  OpenAI Images API (JSON / multipart/form-data)
        ▼
 magpie-flow-image ── 动态目录 · 参数映射 · 额度拦截 · 本地缓存
        ├──▶ 按需静默 --headless=new Chrome（CDP 9334，10 分钟空闲自动回收）
        ├──▶ https://flow.google.com/?hl=en（自动复用或新建项目）
        └──▶ 原生 FIFE =s0 直链并行拉取 / 4K-8K 放大下载
```

## 核心特性

- **原生兼容 OpenAI Images API**：注册 `flow-image/nano-banana-3`、`flow-image/nano-banana-2.1`、`flow-image/nano-banana-2-lite`（声明 `output: ["image"]`），标准返回 `b64_json`（支持 `response_format: "url"`；落盘目录仅由插件选项 `saveDir` 决定，请求体里的 `output_dir` 会被忽略）。
- **随 Flow 更新自动发现最新选项**：`provider.models()` 实时读取网页端当前可用模型、14 种画幅比例、生成分辨率（`1k`/`2k`）与思考深度（`Low`/`Medium`/`High`）。
- **无感静默生命周期管理**：
  - 仅首次 Google 登录时打开可见浏览器窗口，登录保存后自动收起；
  - 日常生图默认 `--headless=new` 后台静默执行（`FLOW_IMAGE_HEADLESS=0` 可调出窗口）；
  - 10 分钟空闲自动关闭托管浏览器并释放内存（`FLOW_IMAGE_IDLE_MIN` 可调），宿主退出时联动回收；
  - `models()` 与 `usage()` 在浏览器休眠时直接命中本地缓存（`~/.flow-image-mcp/magpie-cache.json`），绝不后台误唤醒 Chrome。
- **全参数支持与额度保护**：
  - `aspect_ratio` 或 OpenAI `size`（自动折算至最接近的 Flow 14 种比例）
  - `resolution`（`1k`、`2k`、`highest`）或 OpenAI `quality`（`standard`→`1k`、`hd`/`high`→`2k`）
  - `thinking_level` / `reasoning_effort` / `x-magpie-effort`（`Low` / `Medium` / `High`）
  - `n`（`1–4` 变体）、`/v1/images/edits` 参考图改图（JSON `data:` URL / base64 与 `multipart/form-data`，最多 3 张）
  - `download_quality`：`original`、`upscaled`、`4k`、`8k`
  - `max_credits` 额度上限拦截（默认 `20`）

## 快速上手

```sh
magpie plugin add magpie-flow-image
magpie plugin login flow-image
```

或从本地源码安装：

```sh
git clone https://github.com/rwjxrj/magpie-flow-image.git
cd magpie-flow-image
npm install
magpie plugin add .
magpie plugin login flow-image
```

随后在 Magpie **设置 → 图片 → 图片生成** 中选择 `flow-image/nano-banana-3` 即可使用。

## 环境变量（可选）

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `FLOW_IMAGE_PROJECT_URL` | Flow 入口或指定项目地址 | `https://flow.google.com/` |
| `FLOW_IMAGE_HOME` | Chrome Profile 与缓存目录 | `~/.flow-image-mcp` |
| `FLOW_IMAGE_CDP_PORT` | Chrome CDP 调试端口 | `9334` |
| `FLOW_IMAGE_CHROME` | 自定义 Chrome 可执行文件路径 | 自动探测 |
| `FLOW_IMAGE_HEADLESS` | 是否静默无头运行（`0` 显示窗口） | `1` |
| `FLOW_IMAGE_IDLE_MIN` | 空闲多少分钟后自动关闭 Chrome（`0` 不关闭） | `10` |

## 开发与测试

```sh
npm test
bun test
```

## 开源协议

[MIT](LICENSE)
