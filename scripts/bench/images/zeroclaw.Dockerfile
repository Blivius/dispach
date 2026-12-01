# ZeroClaw for the harness benchmark: its release binary, version pinned, checked against the
# release's own SHA256SUMS. jq is the bench's, to read a reply from its session file.
FROM debian:trixie-slim
ARG VERSION
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl jq \
 && rm -rf /var/lib/apt/lists/* \
 && case "$TARGETARCH" in arm64) T=aarch64-unknown-linux-gnu ;; amd64) T=x86_64-unknown-linux-gnu ;; *) exit 1 ;; esac \
 && cd /tmp \
 && curl -fsSLO "https://github.com/zeroclaw-labs/zeroclaw/releases/download/v${VERSION}/zeroclaw-$T.tar.gz" \
 && curl -fsSLO "https://github.com/zeroclaw-labs/zeroclaw/releases/download/v${VERSION}/SHA256SUMS" \
 && grep " zeroclaw-$T.tar.gz\$" SHA256SUMS | sha256sum -c - \
 && tar -xzf "zeroclaw-$T.tar.gz" \
 && install -m 0755 "$(find /tmp -type f -name zeroclaw | head -1)" /usr/local/bin/zeroclaw \
 && rm -rf /tmp/*
CMD ["sleep", "infinity"]
