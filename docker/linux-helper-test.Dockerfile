# T-410: the Linux native-helper test image. Rust toolchain plus the services the live suite talks to.
# Build context is the docker/ directory only: no source, no home directory.
FROM rust:1-bookworm

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      pulseaudio pulseaudio-utils \
      dbus gnome-keyring \
      xvfb x11-xserver-utils x11-utils xclip xdotool wmctrl openbox xterm \
      libglib2.0-bin procps util-linux ca-certificates \
      libasound2-dev libasound2-plugins pkg-config \
      speech-dispatcher speech-dispatcher-espeak-ng espeak-ng \
 && rm -rf /var/lib/apt/lists/*

# The live suite runs unprivileged: PulseAudio and the keyring both refuse to behave as root.
RUN useradd --create-home --shell /bin/bash tester \
 && mkdir -p /work && chown tester:tester /work
