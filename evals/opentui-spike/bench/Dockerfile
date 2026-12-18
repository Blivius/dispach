# The shipped image's runtime base, plus what the bench needs: bun to build, git for the file list, pyte to read the screen.
FROM node:26.13.0-trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pyte git ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --no-audit --no-fund bun@1.4.5
