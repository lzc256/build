# searxng-search-hijack

把客户端自带的原生联网搜索（Claude Code 的 `web_search_20250305`、Codex 的 hosted
`web_search`）改为由网关调用 SearXNG，不再走上游厂商的服务端搜索。

## 为什么可行

Claude Code 的 `WebSearch` 是一个**客户端工具**：主请求里模型只发一个普通 `tool_use`，
Claude Code 自己再发一次**独立的** `/v1/messages` 请求去真正搜索：

```
system:  ["You are an assistant for performing a web search tool use"]
messages:[{role:"user", content:"Perform a web search for the query: <query>"}]
tools:   [{type:"web_search_20250305", name:"web_search", max_uses:8}]
```

这个嵌套请求里 **query 已经在 body 里**，而客户端只读取响应中的
`server_tool_use` / `web_search_tool_result`（标题和链接）以及可选的文本块
（`cli.js` 的 `deY()`），**不检查 `stop_reason`**。

因此网关可以完全自己作答：查一次 SearXNG，合成 `server_tool_use` +
`web_search_tool_result`，以 `end_turn` 结束。**零次上游模型调用**，搜索成本只落在
SearXNG 上；主对话那一轮仍走原来的渠道，完全不受影响。

> `pause_turn` 不适用：`cli.js` 里 8 处 `pause_turn` 全部是内嵌文档字符串，可执行代码
> 只处理 `max_tokens`；嵌套搜索调用连 `stop_reason` 都不读。

## 开关与作用范围

新增全局配置 `search_hijack_setting`（自动出现在 `/api/option/`，无需前端改动）：

| key | 含义 |
|---|---|
| `search_hijack_setting.enabled` | 总开关，默认 `false`；关掉即完全等于没打补丁 |
| `search_hijack_setting.searxng_url` | SearXNG 地址，如 `http://searxng:8080`（自动补 `/search`） |
| `search_hijack_setting.model_regex` | 模型正则数组，空 = 所有模型 |
| `search_hijack_setting.path_regex` | 路径正则数组，空 = 所有路径 |
| `search_hijack_setting.max_results` | 回传结果条数上限，默认 8 |
| `search_hijack_setting.timeout_seconds` | 单次 SearXNG 超时，默认 10 |
| `search_hijack_setting.include_text` | Claude 侧是否追加一行文本块（默认不追加） |
| `search_hijack_setting.bill_searches` | 是否按 web search 计费（仅当渠道有搜索价格键） |

开启示例：

```bash
curl -X POST "$NEWAPI/api/option/" -H "Authorization: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"search_hijack_setting.enabled","value":"true"}'
curl -X POST "$NEWAPI/api/option/" -H "Authorization: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"search_hijack_setting.searxng_url","value":"http://searxng:8080"}'
# 数组字段传 JSON 字符串
curl -X POST "$NEWAPI/api/option/" -H "Authorization: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"search_hijack_setting.model_regex","value":"[\"^claude-.*$\"]"}'
```

## 命中条件

公共前提：`enabled` 为真且 `searxng_url` 非空，且模型命中 `model_regex`、路径命中
`path_regex`（空列表 = 命中）。在此之上分两条路：

### Claude Messages（`/v1/messages`）

1. `tools` 里声明了原生搜索工具（`type` 以 `web_search` 开头）；
2. user 消息里带有 `Perform a web search for the query:` 前缀（即 Claude Code 的嵌套搜索请求）。

普通对话即使声明了 `web_search`（query 还不存在）也走原路径，交给模型。

### Codex Responses（`/v1/responses`）

1. 渠道上游是 OpenAI Responses 原生协议（`info.ApiType == APITypeOpenAI`）；
2. `tools` 里声明了 hosted 搜索工具（`type` 以 `web_search` 开头，如 `{"type":"web_search"}`）；
3. `input` 是 item 数组（不是字符串）。

## Codex 分支怎么工作

hosted `web_search` 是服务端工具，query 由模型产生，所以**不能零调用**，必须循环：

1. 把 hosted `web_search` 换成同名 function tool（`{"type":"function","name":"web_search"}`，
   参数只有 `query`），强制选择时 `tool_choice` 一并改写，`stream` 去掉（探测轮走 JSON）；
2. `PrepareResponsesRequest` 只做一次（模型映射、参数覆盖、出站钩子都在这一层），之后每轮只改
   `input`；
3. 每轮上游返回后找 `function_call` / `name=web_search`：有就用它的 `query` 查 SearXNG，
   把这一轮的全部 output items 加上 `function_call_output` 追加进 `input` 再来一轮；
4. 同一轮里模型还调了别的函数（Codex 自己的 shell 等）时，给它们一条"稍后再试"的输出，
   让模型在拿到搜索结果后重新发起，不会把内部轮次泄漏给客户端；
5. 直到某轮不再搜（或跑满 8 轮后把搜索工具摘掉逼出最终答复），把这一轮的响应原样返回：
   非流式直接 JSON，流式补出 `response.created` → `output_item.added/done` →
   `output_text.*` → `response.completed` 事件序列；`usage` 是各轮之和。

已知取舍：最终 `output` 里不会凭空插入 `web_search_call` item（客户端会把它回放到下一轮
history，而我们上游是 function tool，插进去有被拒风险），所以 Codex 侧只看到答案文本，
看不到"搜索中…"的 UI 提示；模型下一轮也不会自动继承 SearXNG 的结果，需要时会再搜一次
（仍然走 SearXNG）。

## 改动面

| 文件 | 说明 |
|---|---|
| `setting/operation_setting/search_hijack_setting.go` | 新增，注册全局配置 |
| `relay/searchhijack/searchhijack.go` | 新增，开关与正则匹配 |
| `relay/searchhijack/searxng.go` | 新增，SearXNG 查询 |
| `relay/searchhijack/claude.go` | 新增，Claude Messages 应答合成（JSON + SSE） |
| `relay/searchhijack/responses.go` | 新增，Responses 工具改写、调用解析、应答合成（JSON + SSE） |
| `relay/claude_handler.go` | 挂钩：模型映射后、adaptor 之前，`TryClaude` 命中即返回 |
| `relay/responses_hijack.go` | 新增，Codex 侧多轮循环编排（调 `PrepareResponsesRequest` + adaptor） |
| `relay/responses_handler.go` | 挂钩：`PrepareResponsesRequest` 之前，命中即接管整条请求 |
| `relay/searchhijack/claude_test.go` | 新增，工具检测/取 query/块结构/SSE 帧单测 |
| `relay/searchhijack/responses_test.go` | 新增，工具改写/调用解析/输出项/SSE 帧单测 |
| `relay/responses_hijack_test.go` | 新增，假上游 + 假 SearXNG 的整条循环测试 |

## 已验证

- `git apply --3way` 应用到 upstream `main`（`65e80c7`）干净通过；
- `go build ./relay/ ./relay/searchhijack/ ./setting/...` 通过；
- `go vet ./relay/ ./relay/searchhijack/` 通过；
- `go test ./relay/ ./relay/searchhijack/` 通过（含 4 项 Claude 单测、6 项 Responses 单测、
  1 项完整循环测试：假上游第一轮返回 `web_search` 调用 → 查假 SearXNG → 第二轮返回文本，
  校验工具改写、query 传给 SearXNG、结果回填 `input`、usage 求和、流式帧完整）。

## 尚未实现

- WebSocket 版 `/v1/responses`（`relay/responses_websocket.go`）没有挂钩，只接了 HTTP。
- 计费细化：Claude 侧把一次搜索记为一次 web search（需渠道设置搜索价格键才实际扣费）；
  Codex 侧按各轮模型 token 之和计费，搜索本身不计费。

## 回退

把 `search_hijack_setting.enabled` 设为 `false`，行为立即回到未打补丁状态（每个请求只多一次
布尔判断）。
