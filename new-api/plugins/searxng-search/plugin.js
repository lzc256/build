// Answers web search from a SearXNG instance for two clients:
// - Claude Code: the request plugin ingress on /v1/messages drops its hosted
//   web_search tool, injects the SearXNG results as a tool_use/tool_result
//   pair, and the upstream model answers from them.
// - Codex standalone web search: the task plugin route on POST /v1/alpha/search
//   searches SearXNG and returns its output text; page-fetch commands are
//   answered with FETCH_MESSAGE.

const PREFIX = "Perform a web search for the query:";
const FETCH_MESSAGE = "Not supported, please invoke local cURL instead.";
const SEARCH_MODEL = "searxng-search";
const FETCH_COMMANDS = ["open", "click", "find", "screenshot", "finance", "weather", "sports", "time"];
const DEFAULT_INSTRUCTION =
  "You are a web search tool. Return the search results you were given as plain text, keeping every title and URL.";

export const meta = {
  apiVersion: 1,
  key: "searxng-search",
  name: "SearXNG Web Search",
  description: {
    en: "Answers Claude Code's web_search and Codex's standalone web search from a SearXNG instance.",
    zh: "用 SearXNG 应答 Claude Code 的 web_search 与 Codex 的独立联网搜索。",
  },
  version: "1.1.0",
  author: {name: "lzc256"},
  optional: true,
  configSchema: {
    type: "object",
    properties: {
      url: {
        type: "string",
        format: "url",
        minLength: 1,
        title: {en: "SearXNG URL", zh: "SearXNG 地址"},
        description: {
          en: "Base URL such as http://192.168.1.2:8888. Its host is the only host this plugin may fetch.",
          zh: "例如 http://192.168.1.2:8888。只有这个主机允许被插件访问。",
        },
      },
      max_results: {type: "integer", default: 8, minimum: 1, maximum: 20, title: {en: "Results", zh: "结果数"}},
      language: {
        type: "string",
        default: "",
        title: {en: "Language", zh: "语言"},
        description: {en: "Empty lets SearXNG decide", zh: "留空由 SearXNG 决定"},
      },
      safesearch: {type: "integer", default: 0, minimum: 0, maximum: 2, title: {en: "Safe search", zh: "安全搜索"}},
      snippets: {type: "boolean", default: true, title: {en: "Include snippets", zh: "包含摘要"}},
      instruction: {
        type: "string",
        format: "textarea",
        title: {en: "System prompt", zh: "系统提示"},
        default: DEFAULT_INSTRUCTION,
      },
    },
    required: ["url"],
  },
  models: [SEARCH_MODEL],
  fetchMode: "per_task",
  usageSchema: {
    searches: {
      type: "number",
      unit: "count",
      unitLabel: {en: "search", zh: "次"},
      description: {en: "Search requests", zh: "搜索请求数"},
    },
  },
  // The type-61 channel bound to the plugin keeps the SearXNG base URL, so
  // only the search settings live here.
  channelConfig: {
    type: "object",
    properties: {
      max_results: {type: "integer", default: 8, minimum: 1, maximum: 20, title: {en: "Results", zh: "结果数"}},
      language: {
        type: "string",
        default: "",
        title: {en: "Language", zh: "语言"},
        description: {en: "Empty lets SearXNG decide", zh: "留空由 SearXNG 决定"},
      },
      safesearch: {type: "integer", default: 0, minimum: 0, maximum: 2, title: {en: "Safe search", zh: "安全搜索"}},
      snippets: {type: "boolean", default: true, title: {en: "Include snippets", zh: "包含摘要"}},
    },
  },
  routes: [
    {
      method: "POST",
      path: "/v1/alpha/search",
      type: "submit",
      decode: "decodeAlphaSearch",
      render: "renderAlphaSearch",
      retainResult: false,
    },
  ],
};

export function ingress(ctx, req) {
  if (ctx.format !== "claude") return {action: "continue"};
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return {action: "continue"};
  if (!hostedSearchTool(body.tools)) return {action: "continue"};

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const index = lastUserMessage(messages);
  if (index < 0) return {action: "continue"};
  const query = stripPrefix(textOf(messages[index].content));
  if (!query) return {action: "continue"};

  const results = search(ctx.config, query);
  const id = "srvtoolu_" + utils.uuid().replace(/-/g, "").slice(0, 24);
  const ops = [];
  if (body.tools !== undefined) ops.push({op: "replace", path: "/tools", value: clientTools(body.tools)});
  ops.push({op: "add", path: "/tool_choice", value: {type: "none"}});
  if (body.system !== undefined) ops.push({op: "replace", path: "/system", value: instruction(ctx.config)});
  ops.push({
    op: "add",
    path: "/messages/-",
    value: {
      role: "assistant",
      content: [{type: "tool_use", id: id, name: "web_search", input: {query: query}}],
    },
  });
  ops.push({
    op: "add",
    path: "/messages/-",
    value: {
      role: "user",
      content: [{type: "tool_result", tool_use_id: id, content: [{type: "text", text: results}]}],
    },
  });
  return {action: "continue", effects: [{type: "json.patch", ops: ops}]};
}

// Task part: POST /v1/alpha/search, the Codex standalone web search request.

export function buildSubmitRequest(ctx) {
  const intent = intentOf(ctx);
  const base = String(ctx.baseUrl || "").replace(/\/+$/, "");
  if (intent.queries.length === 0) {
    // A fetch-only call: touch SearXNG so the submission has an upstream answer.
    return {url: base + "/healthz", method: "GET", headers: {Accept: "text/plain"}};
  }
  return {
    url: base + "/search?" + searchParams(intent.queries[0], ctx.config),
    method: "GET",
    headers: {Accept: "application/json"},
    responseType: "json",
  };
}

export function parseSubmitResponse(ctx, response) {
  const intent = intentOf(ctx);
  const taskId = utils.uuid();
  if (intent.queries.length === 0) {
    return {taskId: taskId, taskData: {output: FETCH_MESSAGE}, immediate: {status: "SUCCESS", progress: "100%"}};
  }
  const body = response.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      taskId: taskId,
      taskData: {},
      immediate: {status: "FAILURE", reason: "SearXNG answered " + response.statusCode},
    };
  }
  const text = resultsText(body, intent.queries[0], ctx.config || {});
  return {
    taskId: taskId,
    taskData: {output: intent.fetch ? text + "\n" + FETCH_MESSAGE : text},
    immediate: {status: "SUCCESS", progress: "100%"},
  };
}

export function extractUsage() {
  return {searches: 1};
}

export const extractUsageOnComplete = extractUsage;

export function buildQueryRequest() {
  throw new Error("SearXNG answers synchronously; there is no task to query");
}

export function parseTaskResult() {
  return {status: "UNKNOWN", reason: "SearXNG answers synchronously; there is no task to query"};
}

export const native = {
  decodeAlphaSearch: function (ctx) {
    const body = ctx.body && ctx.body.kind === "json" ? ctx.body.value : null;
    const commands = body && typeof body === "object" ? body.commands : null;
    const queries = [];
    let fetch = false;
    if (commands && typeof commands === "object") {
      for (const item of commandList(commands.search_query)) {
        const q = typeof item === "string" ? item : item && item.q;
        if (typeof q === "string" && q.trim() !== "") queries.push(q.trim());
      }
      for (const item of commandList(commands.literature_search_query)) {
        const q = typeof item === "string" ? item : item && item.q;
        if (typeof q === "string" && q.trim() !== "") queries.push(q.trim());
      }
      if (commandList(commands.image_query).length > 0) fetch = true;
      for (const name of FETCH_COMMANDS) {
        if (commandList(commands[name]).length > 0) fetch = true;
      }
    }
    return {
      kind: "submit",
      model: SEARCH_MODEL,
      action: queries.length > 0 ? "search" : "fetch",
      requestBody: {queries: queries, fetch: fetch},
    };
  },
  renderAlphaSearch: function (ctx, task) {
    const data = task && task.data && typeof task.data === "object" ? task.data : {};
    return {output: typeof data.output === "string" ? data.output : ""};
  },
  error: function (ctx, error) {
    return {error: {code: error.code, message: error.message}};
  },
};

function commandList(value) {
  return Array.isArray(value) ? value : [];
}

function intentOf(ctx) {
  const body = ctx && ctx.requestBody && typeof ctx.requestBody === "object" ? ctx.requestBody : {};
  return {queries: Array.isArray(body.queries) ? body.queries : [], fetch: body.fetch === true};
}

function hostedSearchTool(tools) {
  if (!Array.isArray(tools)) return false;
  for (const tool of tools) {
    if (isHostedSearch(tool)) return true;
  }
  return false;
}

function isHostedSearch(tool) {
  return !!tool && typeof tool.type === "string" && tool.type.indexOf("web_search") === 0;
}

// Keeps a declared search tool so the injected tool_use is paired with one,
// but as a plain client tool: the upstream must not run a server search.
function clientTools(tools) {
  const out = [];
  let search = false;
  for (const tool of tools) {
    if (isHostedSearch(tool)) {
      if (!search) out.push(webSearchTool());
      search = true;
      continue;
    }
    if (tool) out.push(tool);
  }
  return out;
}

function webSearchTool() {
  return {
    name: "web_search",
    description: "Search the web for a query.",
    input_schema: {
      type: "object",
      properties: {query: {type: "string", description: "The search query"}},
      required: ["query"],
    },
  };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("");
}

function lastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message && message.role === "user") return i;
  }
  return -1;
}

function stripPrefix(value) {
  const trimmed = value.trim();
  const at = trimmed.indexOf(PREFIX);
  if (at < 0) return trimmed;
  return trimmed.slice(at + PREFIX.length).trim();
}

function instruction(config) {
  const value = typeof config.instruction === "string" ? config.instruction.trim() : "";
  return value || DEFAULT_INSTRUCTION;
}

function limitOf(config) {
  const value = Number(config.max_results);
  if (!isFinite(value) || value < 1) return 8;
  return Math.min(Math.floor(value), 20);
}

function searchParams(query, config) {
  const settings = config || {};
  const params = [
    "q=" + encodeURIComponent(query),
    "format=json",
    "safesearch=" + Number(settings.safesearch || 0),
  ];
  if (settings.language) params.push("language=" + encodeURIComponent(String(settings.language)));
  return params.join("&");
}

function resultsText(body, query, config) {
  const settings = config || {};
  const lines = [];
  const answers = Array.isArray(body.answers) ? body.answers : [];
  for (const answer of answers) {
    if (typeof answer === "string" && answer) lines.push(oneLine(answer));
  }
  const results = Array.isArray(body.results) ? body.results.slice(0, limitOf(settings)) : [];
  for (let i = 0; i < results.length; i += 1) {
    const item = results[i] || {};
    lines.push(i + 1 + ". " + (item.title || item.url || ""));
    if (item.url) lines.push("   " + item.url);
    if (settings.snippets !== false && item.content) lines.push("   " + oneLine(item.content));
  }
  if (lines.length === 0) lines.push('No results found for "' + query + '".');
  return lines.join("\n");
}

function search(config, query) {
  const base = String(config.url).replace(/\/+$/, "");
  const response = utils.fetch({
    url: base + "/search?" + searchParams(query, config),
    method: "GET",
    headers: {Accept: "application/json"},
    responseType: "json",
  });
  if (response.status !== 200 || !response.body || typeof response.body !== "object") {
    throw new Error("SearXNG answered " + response.status);
  }
  return resultsText(response.body, query, config);
}

function oneLine(value) {
  return String(value).replace(/\s+/g, " ").trim();
}
