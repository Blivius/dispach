# nanobot for the harness benchmark: installed from PyPI the way its README says, version pinned.
FROM python:3.12-slim-bookworm
ARG VERSION
RUN pip install --no-cache-dir nanobot-ai==${VERSION}
CMD ["sleep", "infinity"]
