#!/bin/bash
# Drop the host POST /v1/alpha/search route so plugin routes serve it instead.
# A patch script, not a git patch: privacy-masking edits router/relay-router.go
# with perl, which leaves the file dirty and makes git apply --3way refuse.
set -e
TARGET="$1"
ROUTER="$TARGET/router/relay-router.go"
TEST="$TARGET/router/provider_plugin_relay_test.go"

perl -0pi -e 's{\t\t// alpha search related routes \(Codex standalone web search\)\n\t\thttpRouter\.POST\("/alpha/search", func\(c \*gin\.Context\) \{\n\t\t\tcontroller\.Relay\(c, types\.RelayFormatOpenAIAlphaSearch\)\n\t\t\}\)\n\n}{\t\t// /v1/alpha/search (Codex standalone web search) has no host route: a\n\t\t// static route here would shadow plugin routes as host_route, and the\n\t\t// plugin dispatcher answers the path instead.\n\n}' "$ROUTER"
if grep -q 'POST("/alpha/search"' "$ROUTER"; then echo "alpha search host route still registered" >&2; exit 1; fi

# The upstream test case asserts the host relay answers /v1/alpha/search with
# an AdvancedCustom or provider plugin channel; that route no longer exists.
perl -0pi -e 's{\t\t"alpha search": \{path: "/v1/alpha/search"[^\n]*\n}{}' "$TEST"
if grep -q '"alpha search"' "$TEST"; then echo "alpha search test case still present" >&2; exit 1; fi

exit 0
