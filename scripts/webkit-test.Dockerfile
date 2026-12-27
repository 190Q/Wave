ARG BASE_IMAGE=alpine:3.22
FROM ${BASE_IMAGE}

RUN apk add --no-cache \
    webkit2gtk-4.1 \
    xvfb \
    dbus \
    python3 \
    py3-gobject3 \
    py3-atspi \
    xdotool \
    xwd \
    imagemagick \
    font-dejavu \
    gst-plugins-base \
    gst-plugins-good \
    && adduser -D wave
