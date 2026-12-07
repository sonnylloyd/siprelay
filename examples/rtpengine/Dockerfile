# Reproducible upstream revision with rollback/checkpoint support. Userspace forwarding, no kernel module.
# skip building in internal infra:
# DOCKER_SKIP

FROM debian:trixie-slim AS build

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  build-essential \
  ca-certificates \
  curl \
  default-libmysqlclient-dev \
  g++ \
  gcc \
  git \
  gperf \
  libavcodec-extra \
  libavfilter-dev \
  libbcg729-dev \
  libcodec2-dev \
  libcurl4-openssl-dev \
  libevent-dev \
  libglib2.0-dev \
  libhiredis-dev \
  libiptc-dev \
  libjson-glib-dev \
  libjwt-dev \
  libncursesw5-dev \
  libopus-dev \
  libpcap-dev \
  libpcre2-dev \
  libspandsp-dev \
  libssl-dev \
  libwebsockets-dev \
  make \
  markdown \
  patch

WORKDIR /usr/src/rtpengine
ADD --checksum=sha256:e68fa854b7f90315dfc6ce6bca1827d5681d7ef3588034fd2bcac40acdfad3ff https://codeload.github.com/sipwise/rtpengine/tar.gz/9cdfac1a752a99e1652fc4228ae886c97666f67e /tmp/rtpengine.tar.gz
RUN tar -xzf /tmp/rtpengine.tar.gz --strip-components=1 -C /usr/src/rtpengine && rm /tmp/rtpengine.tar.gz

FROM build AS rtpengine
WORKDIR /usr/src/rtpengine/daemon
RUN make -j2 rtpengine && \
  strip -o /usr/local/bin/rtpengine rtpengine

FROM debian:trixie-slim

ENTRYPOINT ["/bin/sh", "/start-rtpengine.sh"]

EXPOSE 20000-20999/udp 2223/udp

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  curl \
  libavcodec-extra \
  libavfilter10 \
  libbcg729-0 \
  libcurl4 \
  libevent-2.1-7 \
  libevent-pthreads-2.1-7 \
  libglib2.0-0 \
  libhiredis1.1.0 \
  libip4tc2 \
  libip6tc2 \
  libjson-glib-1.0-0 \
  libjwt2 \
  libmariadb3 \
  libncursesw6 \
  libopus0 \
  libpcap0.8 \
  libpcre2-8-0 \
  libspandsp2 \
  libssl3 \
  libwebsockets19 \
  net-tools \
  procps \
  sudo \
  && apt-get clean && rm -rf /var/lib/apt/lists/*

COPY --from=rtpengine /usr/local/bin/rtpengine /usr/local/bin/
COPY examples/rtpengine/start.sh /start-rtpengine.sh
USER 65532:65532
