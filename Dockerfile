ARG BASE_IMAGE=git-registry.moenext.com/mycard/srvpro:lite
ARG GIT_IMAGE=alpine/git:v2.52.0@sha256:4a0e72d49596a1f5d3701aeedafdadc5c0da4062be4657c7bdc4017387f591cc
ARG MONO_IMAGE=mono:6.12@sha256:34d816779b1248b5cfd095770b64ecbaf1798e2aca693a91c11a018dce9c7ad5
ARG PM2_VERSION=7.1.4
ARG USE_APK_CHINA_MIRROR=0
ARG WINDBOT_REPO=https://code.moenext.com/mycard/windbot
ARG WINDBOT_BRANCH=master
ARG WINDBOT_TARGET_FRAMEWORK=v4.8

FROM ${GIT_IMAGE} AS windbot-source
ARG WINDBOT_REPO
ARG WINDBOT_BRANCH
WORKDIR /usr/src
RUN git clone --branch="${WINDBOT_BRANCH}" --depth=1 "${WINDBOT_REPO}" windbot-src

FROM ${MONO_IMAGE} AS windbot-builder
ARG WINDBOT_TARGET_FRAMEWORK
COPY --from=windbot-source /usr/src/windbot-src /usr/src/windbot
WORKDIR /usr/src/windbot
RUN xbuild /property:Configuration=Release /property:TargetFrameworkVersion="${WINDBOT_TARGET_FRAMEWORK}"

FROM ${BASE_IMAGE}
ARG USE_APK_CHINA_MIRROR
ARG PM2_VERSION
LABEL Author="Nanahira <nanahira@momobako.com>"

RUN if [ "${USE_APK_CHINA_MIRROR}" = "1" ]; then \
      sed -i 's/dl-cdn.alpinelinux.org/mirrors.aliyun.com/g' /etc/apk/repositories; \
    fi && \
    apk add --no-cache mono && \
    npm install -g "pm2@${PM2_VERSION}" && \
    npm cache clean --force

# windbot
COPY --from=windbot-builder /usr/src/windbot/bin/Release /ygopro-server/windbot
RUN ln -s /ygopro-server/ygopro/cards.cdb /ygopro-server/windbot/cards.cdb

CMD [ "pm2-docker", "start", "/ygopro-server/data/pm2-docker.json" ]
