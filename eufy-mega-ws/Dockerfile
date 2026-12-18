FROM ghcr.io/home-assistant/base:3.23 AS standalone-reader-builder
RUN apk add --no-cache git nodejs npm
WORKDIR /build/standalone-reader
RUN git init && git remote add origin https://github.com/mscodemonkey/eufy-mega-security.git \
    && git fetch --depth 1 origin d31959d20aa335ae0304166f71917e9418ba16b3 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = d31959d20aa335ae0304166f71917e9418ba16b3
WORKDIR /build/standalone-reader/eufy_event_gateway
RUN npm ci --ignore-scripts --no-audit --no-fund \
    && node_modules/.bin/esbuild src/stream/first-party-ppcs.ts --bundle --platform=node --target=node24 --format=cjs --outfile=/tmp/standalone-reader.cjs \
    && cp node_modules/jpeg-js/LICENSE /tmp/jpeg-js-LICENSE

FROM ghcr.io/home-assistant/base:3.23 AS s100-reader-builder
RUN apk add --no-cache git nodejs npm
WORKDIR /build/s100-reader
RUN git init && git remote add origin https://github.com/mega-yfue/eufy-sdk.git \
    && git fetch --depth 1 origin 9c2e8daef5c81e6e65e5d259759c8bc3aca4e38c \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 9c2e8daef5c81e6e65e5d259759c8bc3aca4e38c
COPY vendor/s100-reader/timestamp-gap.patch /tmp/s100-gap.patch
COPY vendor/s100-reader/s100-recording-reader.ts ./src/transport/p2p/s100-recording-reader.ts
COPY vendor/s100-reader/s100-recording-reader.spec.ts ./src/transport/p2p/__tests__/s100-recording-reader.spec.ts
RUN git apply /tmp/s100-gap.patch \
    && npm ci --ignore-scripts --no-audit --no-fund \
    && npm test -- src/transport/p2p/__tests__/s100-recording-reader.spec.ts src/transport/p2p/__tests__/recording-download.spec.ts \
    && node_modules/.bin/esbuild src/transport/p2p/s100-recording-reader.ts \
        --bundle --platform=node --target=node24 --format=cjs --outfile=/tmp/s100-reader.cjs

FROM ghcr.io/home-assistant/base:3.23 AS client-builder

RUN apk add --no-cache nodejs npm

WORKDIR /build/eufy-security-client
COPY vendor/eufy-security-client/ ./

# Build the reviewed, vendored client and package only its runtime output.
RUN \
    set -eux \
    && node --version \
    && case "$(node --version)" in v24.*) ;; *) echo "Expected Node 24" >&2; exit 1 ;; esac \
    && npm ci --no-audit --no-fund \
    && npm run build \
    && npm pack --ignore-scripts --pack-destination /tmp \
    && test -s /tmp/eufy-security-client-4.1.1-mega.110.tgz

COPY vendor/native-rtc/ /build/native-rtc/
RUN node /build/native-rtc/build.cjs

FROM ghcr.io/home-assistant/base:3.23 AS server-builder

RUN apk add --no-cache nodejs npm

WORKDIR /build/eufy-security-ws
COPY vendor/eufy-security-ws/ ./
COPY --from=client-builder /tmp/eufy-security-client-4.1.1-mega.110.tgz /tmp/eufy-security-client-4.1.1-mega.110.tgz

# Compile the exact schema-21 server source and retain only its locked runtime dependencies.
RUN \
    set -eux \
    && node --version \
    && case "$(node --version)" in v24.*) ;; *) echo "Expected Node 24" >&2; exit 1 ;; esac \
    && npm ci --no-audit --no-fund \
    && rm -rf node_modules/eufy-security-client \
    && mkdir -p node_modules/eufy-security-client \
    && tar -xzf /tmp/eufy-security-client-4.1.1-mega.110.tgz \
        --strip-components=1 \
        -C node_modules/eufy-security-client \
    && npm run build \
    && npm prune --omit=dev --no-audit --no-fund \
    && test "$(node -p "require('./package.json').version")" = "3.1.0" \
    && grep -q "maxSchemaVersion = 21" dist/lib/const.js

# Keep Python/WebRTC dependencies independent of client/dashboard source changes.
# Camera fixes must not recompile the native RTC stack on every ARM update.
FROM ghcr.io/home-assistant/base:3.23 AS runtime-deps
RUN apk add --no-cache jq nodejs python3 py3-pip curl ffmpeg
RUN python3 -m venv /opt/baiamonte-pro-events/venv \
    && /opt/baiamonte-pro-events/venv/bin/pip install --no-cache-dir \
        aiortc==1.17.2 av==17.1.0 websockets==17.3 aiohttp==3.14.5 truststore==0.10.5

FROM runtime-deps

ARG BUILD_ARCH
ARG BUILD_VERSION

LABEL \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.type="app" \
    io.hass.arch="${BUILD_ARCH}" \
    org.opencontainers.image.title="Baiamonte eufy Bridge" \
    org.opencontainers.image.description="Baiamonte Home Assistant bridge and dashboard for eufy Mega, legacy fallback, and P2P" \
    org.opencontainers.image.licenses="MIT" \
    org.opencontainers.image.source="https://github.com/drahamin/baiamonte-eufy-bridge" \
    org.opencontainers.image.version="${BUILD_VERSION}"

WORKDIR /usr/src/app/node_modules/eufy-security-ws
COPY --from=server-builder /build/eufy-security-ws/dist ./dist
COPY --from=server-builder /build/eufy-security-ws/node_modules ./node_modules
COPY --from=server-builder /build/eufy-security-ws/package.json ./package.json
COPY --from=server-builder /build/eufy-security-ws/LICENSE ./LICENSE

COPY --from=client-builder /tmp/eufy-security-client-4.1.1-mega.110.tgz /tmp/eufy-security-client-4.1.1-mega.110.tgz

# eufy-security-ws 3.1.0 pins client 4.1.0 exactly. Replace that package with the compatible
# 4.1.1-mega.110 source build carrying authenticated HomeBase 3 media decode
# and cipher-0 standalone-camera live-view support,
# evidence-ranked native catalogs, safe value profiles, T9000, and snapshot fixes.
RUN \
    set -eux \
    && node --version \
    && case "$(node --version)" in v24.*) ;; *) echo "Expected Node 24" >&2; exit 1 ;; esac \
    && rm -rf node_modules/eufy-security-client \
    && mkdir -p node_modules/eufy-security-client \
    && tar -xzf /tmp/eufy-security-client-4.1.1-mega.110.tgz \
        --strip-components=1 \
        -C node_modules/eufy-security-client \
    && package_tmp="$(mktemp)" \
    && jq '.dependencies["eufy-security-client"] = "4.1.1-mega.110"' \
        package.json > "${package_tmp}" \
    && mv "${package_tmp}" package.json \
    && test "$(node -p "require('./node_modules/eufy-security-client/package.json').version")" = "4.1.1-mega.110" \
    && grep -q "retrying request after fresh key exchange" \
        node_modules/eufy-security-client/build/http/megaApi.js \
    && grep -q "snapshotCache" node_modules/eufy-security-client/build/eufysecurity.js \
    && grep -q "or_and" node_modules/eufy-security-client/build/http/station.js \
    && rm /tmp/eufy-security-client-4.1.1-mega.110.tgz

COPY --from=standalone-reader-builder /tmp/standalone-reader.cjs /opt/baiamonte-standalone/reader.cjs
COPY --from=s100-reader-builder /tmp/s100-reader.cjs /opt/baiamonte-standalone/s100-reader.cjs
COPY --from=s100-reader-builder /build/s100-reader/LICENSE /opt/baiamonte-standalone/s100-reader-LICENSE
COPY --from=standalone-reader-builder /tmp/jpeg-js-LICENSE /opt/baiamonte-standalone/jpeg-js-LICENSE
COPY vendor/standalone-playback/ /opt/baiamonte-standalone/
COPY dashboard/ /opt/baiamonte-eufy-dashboard/
COPY pro-events/ /opt/baiamonte-pro-events/
COPY --from=client-builder /build/native-rtc/dist/ /opt/baiamonte-pro-events/native-rtc/
COPY --from=client-builder /build/native-rtc/package.json /opt/baiamonte-pro-events/native-rtc/package.json
COPY --from=client-builder /build/native-rtc/LICENSE /opt/baiamonte-pro-events/native-rtc/LICENSE
COPY --from=client-builder /build/native-rtc/PROVENANCE.json /opt/baiamonte-pro-events/native-rtc/PROVENANCE.json
# The subset's lazy protobuf decoder uses the exact existing client runtime.
RUN ln -s /usr/src/app/node_modules/eufy-security-ws/node_modules /opt/baiamonte-pro-events/node_modules
RUN \
    set -eux \
    && mkdir -p /opt/baiamonte-pro-events/worker \
    && curl -fsSL https://security.eufy.com/plugin/libsctp_0_0_4.js \
        -o /opt/baiamonte-pro-events/worker/libsctp_0_0_4.js \
    && curl -fsSL https://security.eufy.com/plugin/libsctp_0_0_4.wasm \
        -o /opt/baiamonte-pro-events/worker/libsctp_0_0_4.wasm \
    && echo "1cf0326ab7b14a986af654d704f2eadcd9edb5e1290ca3f1a53a819d2054ea6a  /opt/baiamonte-pro-events/worker/libsctp_0_0_4.js" | sha256sum -c - \
    && echo "f9b49bca7611956f75f6198d1d05f5132e72a1fd1002522c15db15114584b227  /opt/baiamonte-pro-events/worker/libsctp_0_0_4.wasm" | sha256sum -c - \
    && chmod 0755 /opt/baiamonte-pro-events/pro_event_helper.py \
    && /opt/baiamonte-pro-events/venv/bin/python -I /opt/baiamonte-pro-events/pro_event_helper.py --native-selftest \
    && /opt/baiamonte-pro-events/venv/bin/python /opt/baiamonte-pro-events/pro_event_helper.py --codec-selftest \
    && (node /opt/baiamonte-pro-events/sctp_oracle.cjs </dev/null >/tmp/sctp-selftest.out 2>/tmp/sctp-selftest.err & \
        oracle_pid=$!; ready=0; \
        for attempt in 1 2 3 4 5 6 7 8 9 10; do \
            if grep -q '"event":"ready"' /tmp/sctp-selftest.out; then ready=1; break; fi; \
            sleep 1; \
        done; \
        kill "${oracle_pid}" 2>/dev/null || true; wait "${oracle_pid}" || true; \
        test "${ready}" -eq 1) \
    && grep -q '"event":"ready"' /tmp/sctp-selftest.out \
    && rm -f /tmp/sctp-selftest.out /tmp/sctp-selftest.err
COPY run.sh /
RUN chmod 0755 /run.sh

WORKDIR /data
CMD ["/run.sh"]
