# Local stand-in for the mail spool, used only where the pinned mailgun-shim
# image cannot be pulled. See server.js. CI runs the pinned digest instead.
FROM node:26.5.0-bookworm-slim@sha256:2d49d876e96237d76de412761cf05dbfe5aee325cc4406a4d41d5824c5bb8beb
WORKDIR /app
COPY server.js ./server.js
COPY cli.js ./dist/cli.js
USER 31000:31000
# The stand-in's unauthenticated /healthz answers 'ok' once it is listening (CON-14).
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "server.js"]
