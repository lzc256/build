# searxng-search

用你自己的 SearXNG 应答两个客户端的联网搜索，替掉上游厂商的服务端搜索：

- **Claude Code**：`POST /v1/messages`（请求处理插件 `ingress`）
- **Codex standalone**：`POST /v1/alpha/search`（任务插件 native route）

## Claude Code 侧

Claude Code 的 `WebSearch` 是**客户端**工具：真到联网时它会自己再发一次 `/v1/messages`，请求里带
`tools:[{type:"web_search_20250305",...}]`，最后一条 user 消息是 `Perform a web search for the query: <关键词>`，
等上游模型做服务端搜索。本插件在请求进上游之前改写它：

1. 摘掉 hosted 搜索工具（换成同名客户端工具 `web_search`，其它工具保留）；
2. 用 `utils.fetch` 直接查 SearXNG：`GET {url}/search?q=...&format=json&safesearch=..`；
3. 追加一对 `assistant: tool_use(web_search)` + `user: tool_result(结果文本)`；
4. 把 `system` 换成"把结果原样输出"的提示词，`tool_choice` 设为 `none`。

于是上游只做一次普通生成，把搜索结果原样吐回客户端。厂商服务端搜索不再发生，也不再按搜索计费。

## Codex 侧

Codex CLI 的独立联网搜索是 `POST /v1/alpha/search`，请求体带 `commands`，响应是 Codex 的 `SearchResponse`
（模型看到的 tool 输出就是其中的 `output` 字符串）。插件把它注册成任务插件 native route：

- `commands.search_query`（或 `literature_search_query`）有搜索词：真的查 SearXNG，
  返回 HTTP 200 `{"output": "<编号的结果列表>"}`；
- 只有抓网页类命令（`open`/`click`/`find`/`screenshot`/`finance`/`weather`/`sports`/`time`，以及 `image_query`）：
  返回 HTTP 200 `{"output": "Not supported, please invoke local cURL instead."}`；
- 两者同时出现：搜索结果后追加一行上面那句固定话语；
- SearXNG 非 2xx 或响应读不出来：任务 FAILURE，宿主返回 400，Codex 把错误文本交给模型。

`decodeAlphaSearch` 返回的任务模型固定为 `searxng-search`（`meta.models`），
`usageSchema` 只有一个计数事实 `searches`（`extractUsage` 恒返回 1）。

## 生效范围

- `/v1/messages`（`claude`），且 `tools[].type` 以 `web_search` 开头、最后一条 user 消息能取到关键词：
  改写请求，让上游模型用 SearXNG 的结果作答。
- `POST /v1/alpha/search`：交给插件的任务 native route（见下）。
- 其余请求（别的端点、别的格式、没开搜索的普通对话）一律原样透传；插件禁用或实例不存在时同样零影响。

## 安装

1. 上传源码（RootAuth）：

```http
POST /api/plugin/task
{"source": "<plugin.js 的内容>", "enabled": true}
```

2. Claude Code 侧建请求处理实例（RootAuth）：

```http
PUT /api/request_plugin/instances
{"instances":[{"id":"searxng","name":"SearXNG","plugin":"searxng-search",
  "enabled":true,"global":true,
  "config":{"url":"http://192.168.1.2:8888","max_results":8}}]}
```

`global: true` 表示对所有渠道、所有分组生效；不带 `global` 就只作用于在渠道设置里绑定了该实例的渠道。

3. Codex 侧需要宿主小补丁 + 一个 type-61 渠道 + 模型价格，见下节。

## Codex 侧需要的宿主补丁

上游在 `router/relay-router.go` 注册了 `POST /v1/alpha/search`；插件路由与宿主静态路由同方法同路径会被判成
`host_route` 跳过（`router/plugin-router.go:310-345`），插件只能挂在 `/searxng-search/v1/alpha/search`，而 Codex
只请求 `/v1/alpha/search`。build 仓的补丁 `new-api/patches/alpha-search-plugin-route` 只做一件事：**删掉宿主
那条 6 行的 `/alpha/search` 注册**（连带删掉 `router/provider_plugin_relay_test.go` 里对应的一个表项）。

删掉后 `/v1/alpha/search` 落到 `NoRoute` 的第一个 handler `pluginDispatcher`（`router/web-router.go:26-28`），
插件声明的 native route 直接接住；没有插件接时 `/v1/*` 走 `RelayNotFound`（404）。同时宿主原生的 alpha search
转发（Codex / New API / Sub2API / AdvancedCustom 渠道）也不再存在。

## Codex 侧需要的渠道与价格

1. 建一个 **type 61（Task Plugin）** 渠道，绑定插件：

```json
{
  "type": 61,
  "name": "SearXNG Search",
  "models": "searxng-search",
  "group": "default",
  "base_url": "http://192.168.1.2:8888",
  "key": "unused",
  "setting": "{\"task_plugin_key\":\"searxng-search\",\"plugin_config\":{\"max_results\":8}}"
}
```

- `base_url` 就是 SearXNG 基址（任务钩子从 `ctx.baseUrl` 读），不用填 `/search`；
- `setting.task_plugin_key` 必须是 `searxng-search`（type-61 渠道按 key 绑定插件）；
- `settings.plugin_config` 对应下面的渠道配置项（`meta.channelConfig`），不填用默认值；
- `models` 里要有 `searxng-search`，否则选不到渠道。

2. 给模型 `searxng-search` 配价格，否则请求会被 400 `model_price_error` 挡下：

- 最简单：给 `searxng-search` 设模型固定价格（按次，可设 0）；
- 或者用计费表达式（`searches * 0` 之类，变量 `searches` 来自 `extractUsage`）。

## 配置项（请求处理实例，Claude Code 侧）

| 键 | 类型 | 默认 | 说明 |
|----|------|------|------|
| `url` | string, `format:"url"` | — | 必填。SearXNG 基址，例如 `http://192.168.1.2:8888`。**只有这个主机+端口允许被插件访问** |
| `max_results` | int 1–20 | `8` | 结果条数 |
| `language` | string | 空 | 透传给 SearXNG 的 `language`，留空由它自己决定 |
| `safesearch` | int 0–2 | `0` | 安全搜索等级 |
| `snippets` | bool | `true` | 是否附带结果摘要 |
| `instruction` | text | 内置 | 替换 `system` 的提示词 |

## 渠道配置项（`plugin_config`，Codex 侧）

| 键 | 类型 | 默认 | 说明 |
|----|------|------|------|
| `max_results` | int 1–20 | `8` | 结果条数 |
| `language` | string | 空 | 透传给 SearXNG 的 `language` |
| `safesearch` | int 0–2 | `0` | 安全搜索等级 |
| `snippets` | bool | `true` | 是否附带结果摘要 |

SearXNG 地址在渠道的 `base_url`，不在 `plugin_config` 里。

## 回退

`meta.optional = true`（只影响请求处理部分）：SearXNG 不可达、非 200、超时，该实例的 effects 被丢弃、告警进系统日志，
请求按原样继续 —— 也就是退回厂商自己的服务端搜索。想让它硬失败（宁可报错也不用厂商搜索），把 `optional` 去掉即可。

任务部分（Codex）没有这层回退：查不到就是任务失败，Codex 会把错误文本交给模型。

## 已知限制

- Claude Code 侧每次搜索比厂商服务端搜索多一次上游生成调用（用原模型，不引入小模型）。
- 结果是注入的 `tool_result`，Claude Code 界面上仍会显示一次 search。
- **抓网页做不到**：`utils.fetch` 的白名单只含 `allowedHosts` 和实例配置里 `format:"url"` 字段的主机，
  抓不了任意 URL；SearXNG 本身也没有抓取端点（只有 `/search`、`/image`、`/stats`、`/config`、`/healthz` 等）。
- Codex 一次调用里多个 `search_query` 只搜第一条（native route 每次提交只发一个上游请求）；
  `image_query` 不查 `/image`，按不支持处理。
- Codex 抓网页类命令只是回固定话语，不发任何请求（`buildSubmitRequest` 会访问 SearXNG 的 `/healthz` 占位）。
