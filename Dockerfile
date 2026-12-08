# RD support platform: the Go server plus the web assets, for Render (runtime: docker).
#
#   stage 1 (node):  npm run build  -> dist/web  (inbox, admin, widget)
#   stage 2 (go):    static rd binary from go/cmd/rd
#   final:           distroless, non-root: /app/rd, /app/web, /app/migrations
#
# Settings come from the environment (Render's env vars). No .env file is ever
# copied: .dockerignore excludes .env*, and only the paths below are copied.

# ---------------------------------------------------------------- web assets
FROM node:24-bookworm-slim AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY tsconfig.json tsconfig.web.json ./
COPY scripts ./scripts
COPY src ./src
# Also compiles the Node API (as before); only dist/web is used afterwards.
RUN npm run build && test -f dist/web/inbox.html && test -f dist/web/widget.js

# ---------------------------------------------------------------- go binary
FROM golang:1.27-bookworm AS go
# go.mod asks for go 1.27.4; "auto" fetches that exact toolchain if the image
# has an older 1.27.x.
ENV GOTOOLCHAIN=auto CGO_ENABLED=0 GOFLAGS=-trimpath
WORKDIR /src
COPY go/go.mod go/go.sum ./
RUN go mod download
COPY go/ ./
RUN go build -ldflags="-s -w" -o /out/rd ./cmd/rd

# ---------------------------------------------------------------- runtime
# Static distroless: CA certificates included (TLS to Supabase); time zone
# data is compiled into rd (time/tzdata).
FROM gcr.io/distroless/static-debian12:nonroot
WORKDIR /app
COPY --from=go /out/rd /app/rd
COPY --from=web /src/dist/web /app/web
COPY migrations /app/migrations
ENV NODE_ENV=production \
    WEB_DIR=/app/web \
    MIGRATIONS_DIR=/app/migrations \
    PORT=3000
# Render sets PORT itself; rd listens on it. Health check: GET /health.
EXPOSE 3000
USER nonroot:nonroot
ENTRYPOINT ["/app/rd"]
CMD ["serve"]
