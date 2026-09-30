# syntax=docker/dockerfile:1
#
# MinIO server, MinIO client (mc) and the backup tool image, built from pinned upstream sources.
#
# Why: the upstream projects no longer publish container images or binaries (Docker Hub/quay.io
# deny the old digests, dl.min.io answers 410), so a clean host cannot pull minio/minio or
# minio/mc any more. The images below are reproducible from public sources:
#   - sources are cloned at a release TAG and the checked-out commit must equal the pinned SHA;
#   - Go modules are verified against go.sum (GOFLAGS=-mod=readonly, GONOSUMDB unset -> sum.golang.org);
#   - base images are pinned by digest; everything runs as a non-root user.
#
# Targets (docker compose builds them; see infra/docker/compose.yml):
#   minio         MinIO server           -> ${MINIO_IMAGE}
#   mc            MinIO client + init    -> ${MC_IMAGE}  (bucket, bucket-scoped app account)
#   backup-tools  mc, age, gpg, jq, mysqlbinlog 8.4 -> ${BACKUP_TOOLS_IMAGE} (infra/backup/*.sh)
#
# Air-gapped hosts: build once on a connected machine and ship the images with
# infra/release/make-bundle.sh (docker save); see docs/operations/deployment.md.
#
# License note: MinIO and mc are AGPL-3.0. The images contain unmodified upstream code; the exact
# source is identified by the OCI labels (source, revision, version) of each image.

ARG GO_IMAGE=golang:1.24-alpine@sha256:8bee1901f1e530bfb4a7850aa7a479d17ae3a18beb6e09064ed54cfd245b7191
ARG ALPINE_IMAGE=alpine:3.22@sha256:5291449c3df73caf6ed85e649dec1b9e818b39a5d8c871e97afc13e9cd5e8fa8
ARG DEBIAN_IMAGE=debian:bookworm-slim@sha256:3783cc01769c7b2b1b83a5c5ad96c815348e28ed7da68e2e3687004faa906251

# ------------------------------------------------------------------------------------------
FROM ${GO_IMAGE} AS go-base
RUN apk add --no-cache git ca-certificates
ARG GOPROXY=https://proxy.golang.org,direct
ENV CGO_ENABLED=0 \
    GOTOOLCHAIN=local \
    GOFLAGS=-mod=readonly \
    GOPROXY=${GOPROXY}

# ------------------------------------------------------------------------------------------
FROM go-base AS minio-build
ARG MINIO_RELEASE=RELEASE.2025-10-15T17-29-55Z
ARG MINIO_COMMIT=9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a
WORKDIR /src/minio
RUN git -c advice.detachedHead=false clone --quiet --depth 1 --branch "${MINIO_RELEASE}" \
        https://github.com/minio/minio.git . \
    && actual="$(git rev-parse HEAD)" \
    && if [ "$actual" != "${MINIO_COMMIT}" ]; then \
         echo "minio: tag ${MINIO_RELEASE} resolves to $actual, expected ${MINIO_COMMIT}" >&2; exit 1; \
       fi
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    tag="${MINIO_RELEASE#RELEASE.}"; \
    version="$(echo "$tag" | sed -E 's/T([0-9]{2})-([0-9]{2})-([0-9]{2})Z$/T\1:\2:\3Z/')"; \
    short="$(echo "${MINIO_COMMIT}" | cut -c1-12)"; \
    pkg=github.com/minio/minio/cmd; \
    go build -trimpath -tags kqueue \
      -ldflags "-s -w -X ${pkg}.Version=${version} -X ${pkg}.CopyrightYear=${tag%%-*} \
                -X ${pkg}.ReleaseTag=${MINIO_RELEASE} -X ${pkg}.CommitID=${MINIO_COMMIT} \
                -X ${pkg}.ShortCommitID=${short}" \
      -o /out/minio . \
    && /out/minio --version

# ------------------------------------------------------------------------------------------
FROM go-base AS mc-build
ARG MC_RELEASE=RELEASE.2025-08-13T08-35-41Z
ARG MC_COMMIT=7394ce0dd2a80935aded936b09fa12cbb3cb8096
WORKDIR /src/mc
RUN git -c advice.detachedHead=false clone --quiet --depth 1 --branch "${MC_RELEASE}" \
        https://github.com/minio/mc.git . \
    && actual="$(git rev-parse HEAD)" \
    && if [ "$actual" != "${MC_COMMIT}" ]; then \
         echo "mc: tag ${MC_RELEASE} resolves to $actual, expected ${MC_COMMIT}" >&2; exit 1; \
       fi
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    tag="${MC_RELEASE#RELEASE.}"; \
    version="$(echo "$tag" | sed -E 's/T([0-9]{2})-([0-9]{2})-([0-9]{2})Z$/T\1:\2:\3Z/')"; \
    short="$(echo "${MC_COMMIT}" | cut -c1-12)"; \
    pkg=github.com/minio/mc/cmd; \
    go build -trimpath -tags kqueue \
      -ldflags "-s -w -X ${pkg}.Version=${version} -X ${pkg}.CopyrightYear=${tag%%-*} \
                -X ${pkg}.ReleaseTag=${MC_RELEASE} -X ${pkg}.CommitID=${MC_COMMIT} \
                -X ${pkg}.ShortCommitID=${short}" \
      -o /out/mc . \
    && /out/mc --version

# ------------------------------------------------------------------------------------------
# mysqlbinlog of the same MySQL release as the server image (the official mysql:8.4 image ships
# the "server-minimal" package without it). Official Oracle tarball, verified by SHA-256.
FROM ${DEBIAN_IMAGE} AS mysqlbinlog-fetch
ARG MYSQL_TARBALL_URL=https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.11-linux-glibc2.28-x86_64-minimal.tar.xz
ARG MYSQL_TARBALL_SHA256=383f54e124d5f325d67f0c6912a8f96814eedc761a17ea30112e52fa4cc6b143
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /fetch
RUN curl -fsSL --retry 3 -o mysql.tar.xz "${MYSQL_TARBALL_URL}" \
    && echo "${MYSQL_TARBALL_SHA256}  mysql.tar.xz" | sha256sum -c - \
    && mkdir -p /opt/mysql/bin /opt/mysql/lib/private \
    && tar -xJf mysql.tar.xz --strip-components=1 -C /opt/mysql \
         --wildcards '*/bin/mysqlbinlog' '*/lib/private/libssl.so.3' '*/lib/private/libcrypto.so.3' \
    && rm -f mysql.tar.xz \
    && /opt/mysql/bin/mysqlbinlog --version

# ------------------------------------------------------------------------------------------
FROM ${ALPINE_IMAGE} AS minio
ARG MINIO_RELEASE=RELEASE.2025-10-15T17-29-55Z
ARG MINIO_COMMIT=9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a
LABEL org.opencontainers.image.title="minio" \
      org.opencontainers.image.source="https://github.com/minio/minio" \
      org.opencontainers.image.version="${MINIO_RELEASE}" \
      org.opencontainers.image.revision="${MINIO_COMMIT}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN addgroup -S -g 10001 minio \
    && adduser -S -D -H -u 10001 -G minio -h /data -s /sbin/nologin minio \
    && mkdir -p /data \
    && chown minio:minio /data \
    && chmod 0750 /data
COPY --from=minio-build /out/minio /usr/bin/minio
# busybox wget (alpine base) serves the compose healthcheck: GET /minio/health/live.
USER 10001:10001
WORKDIR /data
EXPOSE 9000 9001
ENTRYPOINT ["/usr/bin/minio"]
CMD ["server", "/data", "--console-address", ":9001"]

# ------------------------------------------------------------------------------------------
FROM ${ALPINE_IMAGE} AS mc
ARG MC_RELEASE=RELEASE.2025-08-13T08-35-41Z
ARG MC_COMMIT=7394ce0dd2a80935aded936b09fa12cbb3cb8096
LABEL org.opencontainers.image.title="mc" \
      org.opencontainers.image.source="https://github.com/minio/mc" \
      org.opencontainers.image.version="${MC_RELEASE}" \
      org.opencontainers.image.revision="${MC_COMMIT}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN addgroup -S -g 10001 mc && adduser -S -D -H -u 10001 -G mc -h /tmp -s /sbin/nologin mc
COPY --from=mc-build /out/mc /usr/bin/mc
COPY --chmod=0755 minio-init.sh /usr/local/bin/proctoring-minio-init
# mc keeps its configuration in MC_CONFIG_DIR; credentials come only from MC_HOST_<alias>.
ENV HOME=/tmp MC_CONFIG_DIR=/tmp/.mc
USER 10001:10001
ENTRYPOINT ["/usr/bin/mc"]
CMD ["--help"]

# ------------------------------------------------------------------------------------------
FROM ${DEBIAN_IMAGE} AS backup-tools
ARG MC_RELEASE=RELEASE.2025-08-13T08-35-41Z
LABEL org.opencontainers.image.title="proctoring-backup-tools" \
      org.opencontainers.image.description="mc ${MC_RELEASE}, age, gnupg, jq and mysqlbinlog 8.4 for infra/backup/*.sh"
RUN apt-get update \
    && apt-get install -y --no-install-recommends age gnupg jq ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 pbackup \
    && useradd --system --uid 10001 --gid pbackup --home-dir /tmp --shell /usr/sbin/nologin pbackup
COPY --from=mc-build /out/mc /usr/local/bin/mc
COPY --from=mysqlbinlog-fetch /opt/mysql /opt/mysql
RUN ln -s /opt/mysql/bin/mysqlbinlog /usr/local/bin/mysqlbinlog \
    && mc --version >/dev/null && age --version && gpg --version | head -n 1 && mysqlbinlog --version
ENV HOME=/tmp MC_CONFIG_DIR=/tmp/.mc TZ=UTC
USER 10001:10001
WORKDIR /tmp
CMD ["bash"]
