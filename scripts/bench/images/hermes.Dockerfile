# Hermes Agent for the harness benchmark: its own published image, version pinned. PyPI's hermes-agent
# stopped at 0.19.0 (2026-07-20) while releases continued on GitHub, and a release tag refuses to
# build as a plain pip wheel (its setup.py sends you to the installer or the image). The image's own
# entrypoint still runs (s6 seeds HERMES_HOME=/opt/data), then idles so turns arrive as `docker exec`.
ARG VERSION
FROM nousresearch/hermes-agent:v${VERSION}
CMD ["sleep", "infinity"]
