FROM docker:29-dind-rootless@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9 AS engine
FROM tailscale/tailscale:stable@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4 AS tailscale
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node
FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e
USER root
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && apt-get install -y --no-install-recommends \
      busybox-static ca-certificates git gh openssh-client bash curl jq tmux tini zsh \
      iptables iproute2 slirp4netns uidmap procps libcap2-bin && \
    rm -rf /var/lib/apt/lists/* && \
    grep -q '^bun:' /etc/subuid && grep -q '^bun:' /etc/subgid
COPY --from=engine /usr/local/bin/ /opt/engine/
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=tailscale /usr/local/bin/tailscale* /usr/local/bin/
ENV PATH="/usr/local/bin:/opt/engine:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME=/home/bun XDG_RUNTIME_DIR=/dev/shm/ork-worker \
    DOCKER_HOST=unix:///dev/shm/ork-worker/docker.sock \
    ORKESTRATOR_PORTABLE_WORKER=1
COPY --chmod=755 start worker-seed worker-login worker-pair preflight /usr/local/bin/
WORKDIR /opt/seed
COPY cli/resources/release-runtime/ ./
RUN bun install --frozen-lockfile --ignore-scripts --linker=hoisted && \
    docker --version && dockerd --version && rootlesskit --version && \
    tailscale version && node --version
COPY cli/ node_modules/orkestrator/
USER bun
WORKDIR /home/bun
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["start"]
