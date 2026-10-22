# Linux test image for ADR-0010 (T-403). Build context is this directory only; the repo is mounted at run time.
# The suite expects: git (worktree and clone tests), ripgrep (file search), python3 (PTY fallback and fixtures),
# zip/unzip (archive tests), and a C toolchain is NOT needed (no native add-ons are compiled).
# T-411 adds the Linux tool backends the live suite drives for real: plocate and fd (file search), bsdtar
# (archives), poppler (PDF text), xdg-open (meeting links) and LibreOffice Calc (`soffice`, recalculation).
# T-406 adds what the phase-4 golden run drives for real: ffmpeg (media conversion), pytest (test triage) and
# LibreOffice Writer (document conversion).
FROM node:22-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends ripgrep git python3 zip unzip ca-certificates procps \
      plocate fd-find libarchive-tools poppler-utils xdg-utils libreoffice-calc \
      ffmpeg python3-pytest libreoffice-writer pandoc libvips-tools \
 && rm -rf /var/lib/apt/lists/*

# Stand-ins for the docker and aws CLIs (no Docker daemon or cloud account here); the tools run them under a fixed PATH.
COPY linux-test-standins/ /usr/local/bin/
RUN chmod 755 /usr/local/bin/docker /usr/local/bin/aws

# Same pnpm as the repo's packageManager field.
RUN npm install -g pnpm@12.14.0

# A non-root user: the suite checks owner-only directories and refuses to trust root-owned ones as "someone else".
RUN useradd --create-home --uid 1001 omnis
USER omnis
ENV CI=1 \
    PNPM_HOME=/home/omnis/.pnpm \
    XDG_RUNTIME_DIR=
WORKDIR /repo
