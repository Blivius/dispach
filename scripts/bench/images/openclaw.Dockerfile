# OpenClaw for the harness benchmark: installed the way its docs say, version pinned.
# The postinstall builds its bundled plugins; npm blocks install scripts unless they are allowed.
FROM node:24-bookworm
ARG VERSION
RUN npm i -g --allow-scripts=@google/genai,esbuild,koffi,protobufjs,openclaw openclaw@${VERSION}
CMD ["sleep", "infinity"]
