FROM docker:29-dind-rootless@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9 AS engine
FROM tailscale/tailscale:stable@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4 AS tailscale
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS node
FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS portable-browser
USER root
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && apt-get install -y --no-install-recommends \
      libatomic1 busybox-static ca-certificates git gh openssh-client bash curl jq tmux tini zsh \
      xz-utils zip unzip wget gnupg2 locales ripgrep fzf less man-db nano vim sudo dnsutils inotify-tools python3 \
      build-essential pkg-config libssl-dev \
      iptables iproute2 slirp4netns uidmap procps libcap2-bin bubblewrap socat && \
    sed -i '/en_US.UTF-8/s/^# //g' /etc/locale.gen && locale-gen && \
    rm -rf /var/lib/apt/lists/* && \
    grep -q '^bun:' /etc/subuid && grep -q '^bun:' /etc/subgid
# Debian's setuid helpers can lose the capability needed to write the
# child namespace maps. Give each helper only its own mapping capability.
RUN chmod 0755 /usr/bin/newuidmap /usr/bin/newgidmap && \
    setcap cap_setuid=ep /usr/bin/newuidmap && \
    setcap cap_setgid=ep /usr/bin/newgidmap
ENV LANG=en_US.UTF-8 LANGUAGE=en_US:en LC_ALL=en_US.UTF-8 SHELL=/bin/zsh

ARG GIT_DELTA_VERSION=0.21.2
RUN ARCH=$(dpkg --print-architecture) && \
  case "$ARCH" in \
    amd64) GIT_DELTA_SHA=a4e159f91f97ebee8db223b697a81356c0cfedd312af6f1c161bdc4176b03d9d ;; \
    arm64) GIT_DELTA_SHA=fe53d5a3d07687a8f444e419a0ae4ed1098792658af58e4006b012e5c5c198b0 ;; \
    *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;; \
  esac && \
  wget "https://github.com/dandavison/delta/releases/download/${GIT_DELTA_VERSION}/git-delta_${GIT_DELTA_VERSION}_${ARCH}.deb" && \
  printf '%s  %s\n' "$GIT_DELTA_SHA" "git-delta_${GIT_DELTA_VERSION}_${ARCH}.deb" | sha256sum -c - && \
  dpkg -i "git-delta_${GIT_DELTA_VERSION}_${ARCH}.deb" && \
  rm "git-delta_${GIT_DELTA_VERSION}_${ARCH}.deb"

# Keep the large browser layer ahead of shell tools, engine and release files.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
ARG PLAYWRIGHT_VERSION=1.66.1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY install-playwright.sh /usr/local/share/
RUN bash /usr/local/share/install-playwright.sh "$PLAYWRIGHT_VERSION" && \
    chown -R bun:bun /ms-playwright && apt-get clean && rm -rf /var/lib/apt/lists/*
COPY verify-playwright.cjs /usr/local/share/
USER bun
RUN NODE_PATH=/opt/playwright/node_modules node /usr/local/share/verify-playwright.cjs

# Qualification builds through the browser launch above without packaging a CLI.
FROM portable-browser
USER root

ARG STARSHIP_VERSION=1.27.0
RUN ARCH="$(dpkg --print-architecture)" && \
  case "$ARCH" in \
    amd64) STARSHIP_TARGET=x86_64-unknown-linux-musl; STARSHIP_SHA=10c8eb4cb3b761d9bf59ea828444c2dab36c900b7d69a69e08814b286969df89 ;; \
    arm64) STARSHIP_TARGET=aarch64-unknown-linux-musl; STARSHIP_SHA=341f5cbf24699fa0b27ec88965ad25f862ea09e15d35a543fd6ffdff1d2aa00d ;; \
    *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;; \
  esac && \
  STARSHIP_TARBALL="starship-${STARSHIP_TARGET}.tar.gz" && \
  curl -fsSL "https://github.com/starship/starship/releases/download/v${STARSHIP_VERSION}/${STARSHIP_TARBALL}" -o "/tmp/${STARSHIP_TARBALL}" && \
  printf '%s  %s\n' "$STARSHIP_SHA" "/tmp/${STARSHIP_TARBALL}" | sha256sum -c - && \
  tar -xzf "/tmp/${STARSHIP_TARBALL}" -C /usr/local/bin starship --no-same-owner && \
  chmod 755 /usr/local/bin/starship && \
  rm -f "/tmp/${STARSHIP_TARBALL}" && \
  starship --version

ENV MISE_SELF_UPDATE_AVAILABLE=false
ARG MISE_VERSION=2026.11.12
RUN ARCH="$(dpkg --print-architecture)" && \
  case "$ARCH" in \
    amd64) MISE_ARCH=x64; MISE_SHA=4b029e19afc575875a4962dfe5d5e31cc93ab0317242768d0234adec219d3e14 ;; \
    arm64) MISE_ARCH=arm64; MISE_SHA=9a125763f8445ea28d2da0e943fe5ad7d81b397d78f173cc07c1cc18ee2bee47 ;; \
    *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;; \
  esac && \
  MISE_TARBALL="mise-v${MISE_VERSION}-linux-${MISE_ARCH}.tar.gz" && \
  curl -fsSL "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/${MISE_TARBALL}" -o "/tmp/${MISE_TARBALL}" && \
  printf '%s  %s\n' "$MISE_SHA" "/tmp/${MISE_TARBALL}" | sha256sum -c - && \
  mkdir -p /opt/mise && \
  tar -xzf "/tmp/${MISE_TARBALL}" -C /opt/mise --strip-components=1 --no-same-owner && \
  ln -s /opt/mise/bin/mise /usr/local/bin/mise && \
  chmod 755 /opt/mise/bin/mise && \
  test "$(/usr/local/bin/bun --version)" = "1.5.0" && \
  mkdir -p /opt/bun/bin && \
  ln -s /usr/local/bin/bun /opt/bun/bin/bun && \
  ln -s bun /opt/bun/bin/bunx && \
  MISE_DATA_DIR=/usr/local/share/mise mise link bun@1.5.0 /opt/bun && \
  rm -rf /usr/local/share/mise/shims && \
  BUN_INSTALL_DIR="$(mise where bun@1.5.0)" && \
  test -x "$BUN_INSTALL_DIR/bin/bun" && \
  test "$(readlink -f "$BUN_INSTALL_DIR/bin/bun")" = /usr/local/bin/bun && \
  mise exec bun@1.5.0 -- bun --version && \
  rm -rf "/tmp/${MISE_TARBALL}" /root/.cache/mise && \
  mise --version

# A retained home hides image dotfiles. Activate only for bun, and leave
# trust to each checkout's explicit mise trust (no shared trusted parent).
COPY starship.toml /etc/starship.toml
COPY container-git-aliases.zsh /etc/orkestrator/git-aliases.zsh
COPY container-zshrc.zsh /etc/orkestrator/zshrc
ENV STARSHIP_CONFIG=/etc/starship.toml
RUN printf '%s\n' 'if [[ $EUID == '"$(id -u bun)"' ]]; then' \
      '  source /etc/orkestrator/zshrc' \
      '  export HISTFILE=$HOME/.zsh_history' \
      '  eval "$(/usr/local/bin/mise activate zsh)"' \
      'fi' >> /etc/zsh/zshrc

COPY --from=engine /usr/local/bin/ /opt/engine/
COPY --from=tailscale /usr/local/bin/tailscale* /usr/local/bin/
ENV PATH="/usr/local/bin:/opt/engine:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME=/home/bun XDG_RUNTIME_DIR=/dev/shm/ork-worker \
    DOCKER_HOST=unix:///dev/shm/ork-worker/docker.sock \
    ORKESTRATOR_PORTABLE_WORKER=1
# Debian's /etc/profile gives every sh and bash login shell a PATH of its own,
# without /opt/engine and the sbin folders. Test commands run in such a shell.
# Put the PATH above back, written from it so that the two cannot differ. A login
# over SSH starts without this environment, so the tools' other variables get
# the image's value where they are missing.
# zsh keeps the PATH it inherits, which may hold more. If a folder of the image is
# missing there, the PATH above follows the entries that are not in it.
RUN { printf '%s\n' "export PATH='$PATH'" && \
      for name in DOCKER_HOST LANG LANGUAGE LC_ALL PLAYWRIGHT_BROWSERS_PATH \
        MISE_SELF_UPDATE_AVAILABLE STARSHIP_CONFIG; do \
        value=$(printenv "$name") || exit 1; \
        printf 'export %s="${%s:-%s}"\n' "$name" "$name" "$value"; \
      done; } > /etc/profile.d/ork-worker.sh && \
    chmod 644 /etc/profile.d/ork-worker.sh && \
    printf '%s\n' '() {' \
      '  local -a inherited missing' \
      '  inherited=($path)' \
      '  . /etc/profile.d/ork-worker.sh' \
      '  missing=(${path:|inherited})' \
      '  if (( $#missing )); then path=(${inherited:|path} $path); else path=($inherited); fi' \
      '}' >> /etc/zsh/zprofile
# Moby seccomp/v0.3.0. The Docker client must supply the profile explicitly.
ADD --checksum=sha256:cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 https://raw.githubusercontent.com/moby/profiles/4b8214fc4971e06172938a1f1554ccff6647ee80/LICENSE /usr/local/share/moby-profiles/LICENSE
ADD --checksum=sha256:6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6 https://raw.githubusercontent.com/moby/profiles/4b8214fc4971e06172938a1f1554ccff6647ee80/seccomp/default.json /usr/local/share/moby-profiles/default.json
COPY seccomp.jq /usr/local/share/moby-profiles/
RUN cd /usr/local/share/moby-profiles && chmod 644 default.json LICENSE && \
    jq -ce -f seccomp.jq default.json > /usr/local/share/worker-seccomp.json
COPY --chmod=755 start worker-seed worker-admin worker-helper worker-login worker-pair worker-probe preflight /usr/local/bin/
# Read by ork-worker on the Docker host. Its presence also tells ork-worker
# that this image can activate its bundled release and keep a sign-in.
COPY --chmod=644 ork-worker /usr/local/share/ork-worker-command
WORKDIR /opt/seed
COPY cli/resources/release-runtime/ ./
# Docker copies the image's home into each new volume, ownership included.
# Root must leave nothing there: keep its Bun cache out of HOME, and drop the
# base image's empty root-owned app directory.
RUN export BUN_INSTALL_CACHE_DIR=/tmp/seed-cache && \
    bun install --frozen-lockfile --ignore-scripts --linker=hoisted && \
    rm -rf "$BUN_INSTALL_CACHE_DIR" && rm -df /home/bun/app && \
    docker --version && dockerd --version && rootlesskit --version && \
    tailscale version && node --version && \
    test -z "$(find /home/bun ! -user bun -print -quit)"
COPY cli/ node_modules/orkestrator/
USER bun
WORKDIR /home/bun
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["start"]
