#!/bin/bash
# Fetches magpie at build time and copies its rule engine into the target.
# This cannot be a .patch: the source is intentionally not stored in this repo.

set -euo pipefail

if [ -z "${1:-}" ]; then
    echo "Usage: $0 <new-api-source-dir>" >&2
    exit 1
fi

TARGET="$(cd "$1" && pwd)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"

MAGPIE_REPO="${MAGPIE_REPO:-https://github.com/yetone/magpie.git}"
MAGPIE_REF="${MAGPIE_REF:-main}"
MAGPIE_DIR="${MAGPIE_DIR:-$BUILD_DIR/.upstream-repos/magpie-src}"

echo "========================================="
echo "Patch: privacy-masking engine (magpie)"
echo "Target: $TARGET"
echo "Magpie: $MAGPIE_REPO @ $MAGPIE_REF"
echo "========================================="

mkdir -p "$(dirname "$MAGPIE_DIR")"
# A build must not fail on one flaky connection: retry, and say what failed.
retry() {
    local attempt=1
    while ! "$@"; do
        if [ "$attempt" -ge 4 ]; then
            echo "error: failed after 4 attempts: $*" >&2
            return 1
        fi
        attempt=$((attempt + 1))
        echo "retrying ($attempt/4): $*" >&2
        sleep 5
    done
}
if [ -d "$MAGPIE_DIR/.git" ]; then
    echo "Fetching magpie..."
else
    echo "Cloning magpie..."
    retry git clone --no-checkout --depth 1 "$MAGPIE_REPO" "$MAGPIE_DIR"
fi
retry git -C "$MAGPIE_DIR" fetch --depth 1 origin "$MAGPIE_REF"
git -C "$MAGPIE_DIR" checkout -q --detach "$(git -C "$MAGPIE_DIR" rev-parse FETCH_HEAD)"
MAGPIE_COMMIT="$(git -C "$MAGPIE_DIR" rev-parse HEAD)"
echo "Magpie commit: $MAGPIE_COMMIT"

REDACT_DST="$TARGET/internal/privacy/redact"
LAZYRE_DST="$TARGET/internal/privacy/lazyre"
GUARD_DST="$TARGET/internal/privacy/guard"
FILEID_DST="$TARGET/internal/privacy/fileid"
SHELF_DST="$TARGET/internal/privacy/shelf"
STUB_SUBDIRS="steady guard/levelzero"
mkdir -p "$REDACT_DST" "$LAZYRE_DST" "$GUARD_DST/coreml" "$FILEID_DST" "$SHELF_DST"
for sub in $STUB_SUBDIRS; do
    mkdir -p "$TARGET/internal/privacy/$sub"
done

# Production files only: magpie's redact tests pull in optional model/pii
# packages we deliberately do not build.
for f in "$MAGPIE_DIR"/internal/redact/*.go; do
    case "$(basename "$f")" in
        *_test.go) continue ;;
    esac
    cp "$f" "$REDACT_DST/"
done
cp "$MAGPIE_DIR/internal/redact/bip39english.txt" "$REDACT_DST/"
cp "$MAGPIE_DIR/internal/redact/zhdict.txt" "$REDACT_DST/"
cp "$MAGPIE_DIR/LICENSE" "$REDACT_DST/LICENSE"
for d in lazyre fileid shelf; do
    case "$d" in
        lazyre) dst="$LAZYRE_DST" ;;
        fileid) dst="$FILEID_DST" ;;
        shelf) dst="$SHELF_DST" ;;
    esac
    for f in "$MAGPIE_DIR"/internal/$d/*.go; do
        case "$(basename "$f")" in
            *_test.go) continue ;;
        esac
        cp "$f" "$dst/"
    done
done

# AstrLink Guard is a pure-Go int8 ONNX classifier. Copy only its inference
# package and embedded CoreML layout; the model files themselves are marked
# below and downloaded at runtime by new-api.
for f in "$MAGPIE_DIR"/internal/pii/guard/*.go "$MAGPIE_DIR"/internal/pii/guard/*.s; do
    case "$(basename "$f")" in
        *_test.go) continue ;;
    esac
    cp "$f" "$GUARD_DST/"
done
cp "$MAGPIE_DIR/internal/pii/guard/coreml.json" "$GUARD_DST/"
cp "$MAGPIE_DIR/internal/pii/guard/coreml.mlmodel" "$GUARD_DST/"
for f in "$MAGPIE_DIR"/internal/pii/guard/coreml/*.go; do
    case "$(basename "$f")" in
        *_test.go) continue ;;
    esac
    cp "$f" "$GUARD_DST/coreml/"
done

# magpie's redact and guard code also reads its steady (file replacement safe
# on Windows) and Level Zero (Intel NPU) helpers. Production files only, as
# their tests use magpie's test harness.
for f in "$MAGPIE_DIR"/internal/steady/*.go; do
    case "$(basename "$f")" in
        *_test.go) continue ;;
    esac
    cp "$f" "$TARGET/internal/privacy/steady/"
done
for f in "$MAGPIE_DIR"/internal/pii/guard/levelzero/*.go; do
    case "$(basename "$f")" in
        *_test.go) continue ;;
    esac
    cp "$f" "$GUARD_DST/levelzero/"
done
# Guard's CoreML first-open helper also uses magpie's edit.WriteAtomic and
# proc.CommandContext. Those packages pull in much of magpie's CLI, so give
# guard two small stdlib shims under internal/privacy instead.
mkdir -p "$TARGET/internal/privacy/edit" "$TARGET/internal/privacy/proc"
cat > "$TARGET/internal/privacy/edit/edit.go" <<'EOF'
package edit

import "os"

// WriteAtomic writes data to path via a temp file in the same directory and
// renames it into place, so a crash cannot leave a half-written file behind.
func WriteAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(dirOf(path), ".tmp-write-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func dirOf(path string) string {
	for i := len(path) - 1; i >= 0; i-- {
		if path[i] == '/' {
			return path[:i]
		}
	}
	return "."
}
EOF
cat > "$TARGET/internal/privacy/proc/proc.go" <<'EOF'
package proc

import (
	"context"
	"os/exec"
	"time"
)

// CommandContext runs a subprocess with a bounded WaitDelay, matching
// magpie's proc.CommandContext for the CoreML first-open helper.
func CommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = 5 * time.Second
	return cmd
}
EOF

# Rewrite magpie's internal imports to their new location under new-api.
find "$TARGET/internal/privacy" -type f -name '*.go' -print0 | \
    xargs -0 perl -pi -e \
    's{github\.com/yetone/magpie/internal/lazyre}{github.com/QuantumNous/new-api/internal/privacy/lazyre}g; s{github\.com/yetone/magpie/internal/steady}{github.com/QuantumNous/new-api/internal/privacy/steady}g; s{github\.com/yetone/magpie/internal/fileid}{github.com/QuantumNous/new-api/internal/privacy/fileid}g; s{github\.com/yetone/magpie/internal/shelf}{github.com/QuantumNous/new-api/internal/privacy/shelf}g; s{github\.com/yetone/magpie/internal/edit}{github.com/QuantumNous/new-api/internal/privacy/edit}g; s{github\.com/yetone/magpie/internal/proc}{github.com/QuantumNous/new-api/internal/privacy/proc}g'
perl -pi -e \
    's{github\.com/yetone/magpie/internal/pii/guard/coreml}{github.com/QuantumNous/new-api/internal/privacy/guard/coreml}g; s{github\.com/yetone/magpie/internal/pii/guard/levelzero}{github.com/QuantumNous/new-api/internal/privacy/guard/levelzero}g' \
    "$GUARD_DST"/*.go

# Older magpie only memoized texts of 256+ bytes (ruleMemoMin); current magpie
# caches every non-empty text natively and removed ruleMemoMin. Keep the rewrite
# for older MAGPIE_REF pins and verify native short-text caching on newer ones.
RULEMEMO="$TARGET/internal/privacy/redact/rulememo.go"
if grep -q 'ruleMemoMin[[:space:]]*=' "$RULEMEMO"; then
    perl -pi -e 's/ruleMemoMin(\s*)= \d+/ruleMemoMin$1= 2/' "$RULEMEMO"
    grep -q 'ruleMemoMin[[:space:]]*= 2[[:space:]]' "$RULEMEMO" || {
        echo "error: magpie's rule memo threshold moved, short texts would not be cached" >&2
        exit 1
    }
else
    grep -q 'ruleMemo\.cur\.get(k)' "$RULEMEMO" || {
        echo "error: magpie rule memo lookup changed; check short-text caching" >&2
        exit 1
    }
    echo "magpie caches short texts natively (no ruleMemoMin threshold)"
fi

# NOTICE is generated because the commit comes from MAGPIE_REF at build time.
mkdir -p "$TARGET/privacy"
cat > "$TARGET/privacy/NOTICE" <<EOF

This build includes the rule engine and the AstrLink Guard inference code
from github.com/yetone/magpie (commit $MAGPIE_COMMIT), licensed under the
MIT License. The full license text is at internal/privacy/redact/LICENSE.
No magpie source is stored in this repository; it is fetched at build time.

AstrLink Guard model files (Apache-2.0) are downloaded at runtime from
https://huggingface.co/QuantumNous/astrlink-guard and are not part of this
repository or the container image until downloaded. See the model card for
the model's license and terms.
EOF

echo "Applied privacy-masking engine"
echo "========================================="
