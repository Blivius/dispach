# Sourced by codex-job and codex-reply: refuse to start Codex without what the hook and MCP need,
# rather than start a job whose questions and report can never reach the owner.
for name in CODEX_CONTROL_MCP_URL API_TOKEN; do
    eval "value=\${$name:-}"
    if [ -z "$value" ]; then
        echo "codex-control: $name is not set. hint: add it to the agent's .env (see .env.example) and restart the agent." >&2
        exit 2
    fi
done
command -v codex >/dev/null 2>&1 || {
    echo "codex-control: the codex CLI is not on PATH. hint: install Codex and sign in once with \`codex\`." >&2
    exit 2
}
