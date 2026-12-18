# The Linux test machine: Rust, the tools the escape suite's cases call, and bubblewrap, socat and
# ripgrep for srt, the oracle. The build and cargo's cache live in named volumes owned by `dev`.
FROM rust:1-slim-trixie
RUN rustup component add clippy rustfmt \
 && apt-get update && apt-get install -y --no-install-recommends git python3 curl ca-certificates \
    netcat-openbsd openssh-client procps nodejs bubblewrap socat ripgrep \
 && rm -rf /var/lib/apt/lists/* && useradd -m -u 1000 dev && mkdir -p /cargo /target \
 && chown dev /cargo /target
ENV CARGO_HOME=/cargo CARGO_TARGET_DIR=/target
USER dev
WORKDIR /src
