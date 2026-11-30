# Friends match server: Paper, the referee and the arena command line. Built from the project root.
FROM eclipse-temurin:21-jdk AS plugins
WORKDIR /plugins
COPY arena/minecraft/plugins/ ./
# A checkout on Windows may have turned the line endings around.
RUN sed -i 's/\r$//' gradlew && chmod +x gradlew && ./gradlew --no-daemon -q :arena-referee:jar :arena-pregen:jar

FROM node:22-bookworm-slim AS node

FROM eclipse-temurin:21-jre
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-minimal libpython3-stdlib libstdc++6 libatomic1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /arena
COPY arena/cli arena/cli
COPY arena/scoring arena/scoring
COPY arena/minecraft/server arena/minecraft/server
COPY infra/friends/fetch-paper.mjs infra/friends/fetch-paper.mjs
COPY --from=plugins /plugins/arena-referee/build/libs/arena-referee.jar arena/minecraft/plugins/arena-referee/build/libs/arena-referee.jar
COPY --from=plugins /plugins/arena-pregen/build/libs/arena-pregen.jar arena/minecraft/plugins/arena-pregen/build/libs/arena-pregen.jar
RUN node infra/friends/fetch-paper.mjs && chmod -R a+rX /arena
ENV ARENA_CONTAINER=1 ARENA_MATCH_DIR=/match ARENA_JAVA=/opt/java/openjdk/bin/java ARENA_PYTHON=python3 PYTHONDONTWRITEBYTECODE=1
# Overridden in compose.yaml on Linux, so that the match folder belongs to whoever hosts.
USER 1000:1000
ENTRYPOINT ["node", "arena/cli/arena.mjs", "friends", "start"]
