FROM rust:1-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libdbus-1-dev \
    libayatana-appindicator3-dev librsvg2-dev libgstreamer1.0-dev \
    libunwind-dev && rm -rf /var/lib/apt/lists/*
