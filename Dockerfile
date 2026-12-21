# syntax=docker/dockerfile:1

# ---- build stage: compile TypeScript ----
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci && npm run build

# ---- runtime stage: prod deps + compiled JS only ----
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# data dir must exist and be writable by the non-root runtime user
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 8300
CMD ["node", "dist/index-http.js"]
