# Native runtime image; the copied binary selects audit or production capabilities.
# Production Compose and existing Node images are deliberately untouched.
FROM ubuntu:24.04
RUN install -d -o 1000 -g 1000 /spool /app && install -d -m 0700 -o 1000 -g 1000 /app/health
COPY --chmod=0555 atodotren-native /usr/local/bin/atodotren-native
COPY migrations /app/migrations
ENV MIGRATIONS_DIR=/app/migrations ATODOTREN_HEALTH_DIR=/app/health
USER 1000:1000
WORKDIR /app
ENTRYPOINT ["/usr/local/bin/atodotren-native"]
CMD ["--version"]
HEALTHCHECK NONE
# Service-specific local healthchecks are defined by the Compose overlay.
