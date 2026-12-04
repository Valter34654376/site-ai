FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js store.js connections.js notifications.js ./
ENV NODE_ENV=production
CMD ["node", "server.js"]
