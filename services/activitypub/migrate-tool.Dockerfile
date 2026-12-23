# Replaces the published golang-migrate binary in the upstream migrate image with
# one built here from golang-migrate's own source at v4.20.1, checksum-pinned, with
# a current Go toolchain (pinned by digest). The published binary was built with
# go1.26.7 and older modules, and the scan blocks on those; this build takes only
# the modules the scan flags, at their fixed releases.
#
# Built on top of the licence overlay (licence.Dockerfile) for the migrate image,
# so the licence and apk upgrade still apply. Keeps the upstream entrypoint, command,
# port and user unchanged.
ARG UPSTREAM_IMAGE
ARG GO_IMAGE=golang:1.27.5-alpine3.24@sha256:73ccbb50bd7aee45389a12248d61e76f144a841429551fd6208201b535b09868

FROM ${GO_IMAGE} AS build

ARG MIGRATE_SOURCE_URL=https://github.com/golang-migrate/migrate/archive/refs/tags/v4.20.1.tar.gz
ARG MIGRATE_SOURCE_SHA256=365a1c5b517348301a540b04bda5d8778e61bff7e68583bcf2f278da570f4b46

RUN apk add --no-cache ca-certificates wget

WORKDIR /src

RUN wget -qO migrate.tar.gz "${MIGRATE_SOURCE_URL}" \
    && echo "${MIGRATE_SOURCE_SHA256}  migrate.tar.gz" | sha256sum -c - \
    && tar xzf migrate.tar.gz --strip-components=1 \
    && rm migrate.tar.gz

# Only the six modules the scan flags, each pinned to an exact version: the ones
# CI run 46148853836 resolved, except golang.org/x/net at v0.64.0 and the
# golang.org/x/crypto v0.60.0 that release requires. No -u:
# every other module keeps the version golang-migrate pins, so the only changes to
# go.mod are these six and the requirements they need.
RUN go get \
        golang.org/x/net@v0.64.0 \
        golang.org/x/text@v0.44.0 \
        golang.org/x/crypto@v0.60.0 \
        google.golang.org/grpc@v1.85.0 \
        github.com/klauspost/compress@v1.20.5 \
        github.com/go-jose/go-jose/v4@v4.1.9 \
    && go mod tidy

# The MySQL driver and the file source are what the upstream migrate image runs.
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -X main.Version=v4.20.1' \
        -tags 'mysql file' -o /out/migrate ./cmd/migrate

FROM ${UPSTREAM_IMAGE}

COPY --from=build /out/migrate /usr/bin/migrate
