# HTTP API 服务

本项目提供与模型交互的 HTTP API，客户端通过 HTTPS 使用 JSON、SSE 和二进制内容，并使用 Bearer 鉴权。根路径返回服务状态 JSON，无需数据库、后台任务或网页。

## 更新现有 Lovable 项目

将本版本同步到原项目的代码仓库，再在 Lovable 中发布更新。如果使用随源码提供的 Git 补丁，请在与原 ZIP 一致的项目根目录先执行 `git apply --check <补丁路径>`，通过后执行 `git apply <补丁路径>`。补丁包含旧模板文件的删除。如果直接使用 ZIP，请使用其中完整的项目树，避免把原模板中依赖已移除组件的文件留下来。

发布时沿用 Lovable 项目当前设置的网址。客户端的 Base URL 为实际发布的 HTTPS 域名加 `/api/public/v1`。标准路径 `/v1` 也可用，访问权限取决于站点设置。首页只返回 `{"status":"ok"}`。

**Lovable 编辑器**：将源码同步后，直接使用原生 Publish 或 Publish changes。也可在项目对话中使用：“请发布当前版本，沿用当前网址，完成后提供实际地址。”

**客户端认证**：客户端使用随交付提供的调用密码。服务端已包含对应校验值，无需另行配置。

Lovable 服务端使用以下配置。

| 变量 | 用途 |
| --- | --- |
| `LOVABLE_API_KEY` | 服务端访问上游服务所需的凭据。 |
| `GATEWAY_MAX_JSON_BYTES` | 可选。单个 JSON 请求的大小上限，默认 8388608 字节（8 MiB）。发送较大的内联图片时可按宿主的内存限制调整。 |

## 环境说明

服务端配置由 Lovable Secrets 或进程环境提供。

## 调用

以下命令适用于 Bash、Git Bash 或 WSL。将 `PUBLISHED_ORIGIN` 设为当次发布的 HTTPS 地址，`GATEWAY_API_KEY` 设为调用密码。这两个变量供客户端示例使用。第一条请求只读取模型目录。

```sh
BASE="${PUBLISHED_ORIGIN%/}/api/public/v1"
curl --fail-with-body -sS "$BASE/models" -H "Authorization: Bearer $GATEWAY_API_KEY"
```

从目录选择支持 `chat-completions` 的模型。下面的流式请求会使用模型额度。

```sh
curl --fail-with-body -NsS "$BASE/chat/completions" \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"model":"google/gemini-3.1-flash-lite","stream":true,"max_tokens":32,"messages":[{"role":"user","content":"Reply OK."}]}'
```

PowerShell 中也可以直接读取目录：

```powershell
$base = $env:PUBLISHED_ORIGIN.TrimEnd('/') + '/api/public/v1'
$headers = @{ Authorization = "Bearer $env:GATEWAY_API_KEY" }
(Invoke-RestMethod -Uri "$base/models" -Headers $headers).data | Select-Object id,supported_surfaces
```

## 模型、工具和文件

- `GET /v1/models` 和 `GET /v1/models/{id}` 返回当前工作区目录和模型详情。每个运行实例按需刷新，缓存 5 分钟，并发刷新合并。目录过期且官方发现失败时返回 `503`；公共回退目录不作为工作区权限。`GET /v1/models/schema?model=...` 查询上游公布的模型契约。
- 按模型的 `supported_surfaces` 选择对应端点。支持 Chat Completions、Responses、Anthropic Messages、Interactions、Embeddings、图片生成/编辑、语音合成/转写、音乐、视频和 System One。双向实时会话 `/v1/live/sessions` 需要 WebSocket，不属于本 HTTP 网关的能力。
- JSON 请求直接转发原始字节。`tools`、`tool_choice`、并行调用、结构化输出、图文消息及厂商扩展字段均交由所选模型解释。工具由客户端执行，后续请求带上相应的 `tool_call_id`、`function_call_output` 或 `tool_result`。Anthropic `POST /v1/messages` 也接受 `x-api-key`。每个生成请求只向上游发送一次，调用方自行重试仍会创建新请求。
- SSE 直接传回，包含工具参数分片和结束事件。客户端取消时会向上游传递取消信号，已经发生的推理费用由上游决定。
- 图片编辑和音频转写支持 `multipart/form-data` 流式上传，模型字段可放在文件前后，由官方上游校验。文件不经过 JSON 大小限制，仍受宿主和上游限制。`GET /v1/videos/{id}` 查询已有任务，`GET /v1/videos/{id}/content` 下载内容，支持上游允许的 `Range` / `If-Range`。
- 上游请求发送到官方 AI 服务。视频的官方签名下载只跟随一次 HTTPS 跳转，并只转发范围请求头。鉴权、限流与余额不足都保留对应 HTTP 状态。上游失败时，客户端可读取 `Retry-After` 和可用的请求 ID。

## 本地验证

在项目根目录使用 Bun 和 Node.js 22.12 或以上版本。为进行本地真实模型调用，将环境变量设置在当前进程；离线测试使用模拟上游，无需真实密钥。

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run test
bun run build
bun run dev
```

测试覆盖两种 URL 前缀、工作区模型刷新、真实 SDK 所使用的工具消息格式、流式分片、二进制范围下载、分块上传、取消、错误状态和单次转发。构建保留 Lovable 原有的 Vite/Nitro 部署方式。
