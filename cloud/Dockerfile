# HEAPY Edge Cloud: one container, data in /data (mount it). Outbound nothing; boxes connect in.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY core ./core
COPY cloud ./cloud
COPY contracts ./contracts
ENV EDGE_CLOUD_DATA=/data EDGE_CLOUD_PORT=8780 EDGE_CLOUD_BIND=0.0.0.0 EDGE_CLOUD_TRUST_PROXY=1 NODE_ENV=production
VOLUME /data
EXPOSE 8780
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8780/api/edge/health || exit 1
CMD ["node", "--no-warnings", "cloud/server.js"]
