FROM docker:29-dind-rootless@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9 AS engine
FROM tailscale/tailscale:stable@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4 AS tailscale
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node
FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709
USER root
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && apt-get install -y --no-install-recommends \
      busybox-static ca-certificates git gh openssh-client bash curl jq tmux tini zsh \
      iptables iproute2 slirp4netns uidmap procps libcap2-bin && \
    rm -rf /var/lib/apt/lists/* && \
    grep -q '^bun:' /etc/subuid && grep -q '^bun:' /etc/subgid
# Debian's setuid helpers can lose the capability needed to write the
# child namespace maps. Give each helper only its own mapping capability.
RUN chmod 0755 /usr/bin/newuidmap /usr/bin/newgidmap && \
    setcap cap_setuid=ep /usr/bin/newuidmap && \
    setcap cap_setgid=ep /usr/bin/newgidmap
COPY --from=engine /usr/local/bin/ /opt/engine/
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=tailscale /usr/local/bin/tailscale* /usr/local/bin/
ENV PATH="/usr/local/bin:/opt/engine:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME=/home/bun XDG_RUNTIME_DIR=/dev/shm/ork-worker \
    DOCKER_HOST=unix:///dev/shm/ork-worker/docker.sock \
    ORKESTRATOR_PORTABLE_WORKER=1
# Moby seccomp/v0.3.0. The Docker client must supply the profile explicitly.
ADD --checksum=sha256:cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 https://raw.githubusercontent.com/moby/profiles/4b8214fc4971e06172938a1f1554ccff6647ee80/LICENSE /usr/local/share/moby-profiles/LICENSE
ADD --checksum=sha256:6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6 https://raw.githubusercontent.com/moby/profiles/4b8214fc4971e06172938a1f1554ccff6647ee80/seccomp/default.json /usr/local/share/moby-profiles/default.json
COPY seccomp.jq /usr/local/share/moby-profiles/
RUN cd /usr/local/share/moby-profiles && chmod 644 default.json LICENSE && \
    jq -ce -f seccomp.jq default.json > /usr/local/share/worker-seccomp.json
COPY --chmod=755 start worker-seed worker-login worker-pair worker-probe preflight /usr/local/bin/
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
