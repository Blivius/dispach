set -e
cd /tmp
size() { du -sk node_modules | cut -f1; }
mkdir ink && cd ink && npm init -y >/dev/null && npm install --omit=dev --ignore-scripts --no-audit --no-fund ink@8.0.0 react@19.3.1 >/dev/null 2>&1 && echo "ink+react: $(size) kB, $(ls node_modules | wc -l) top-level"
cd /tmp && mkdir otui && cd otui && npm init -y >/dev/null && npm install --omit=dev --ignore-scripts --no-audit --no-fund @opentui/core@0.9.17 @opentui/react@0.9.17 react@19.3.1 >/dev/null 2>&1 && echo "opentui+react: $(size) kB, $(ls node_modules | wc -l) top-level"
du -sk node_modules/* node_modules/@opentui/* 2>/dev/null | sort -n | tail -8
cat > /tmp/imp-ink.mjs <<'X'
const t=performance.now(); await import("/tmp/ink/node_modules/ink/build/index.js"); await import("/tmp/ink/node_modules/react/index.js"); console.log(Math.round(performance.now()-t))
X
cat > /tmp/otui/imp.mjs <<'X'
const t=performance.now(); await import("@opentui/core"); await import("@opentui/react"); await import("react"); console.log(Math.round(performance.now()-t))
X
for i in 1 2 3 4 5 6 7; do a=$(node /tmp/imp-ink.mjs); b=$(cd /tmp/otui && node --no-warnings imp.mjs); echo "import ink=$a ms opentui=$b ms"; done
