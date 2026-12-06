FROM node:18-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY deploy/canary-gateway.cjs ./deploy/canary-gateway.cjs
EXPOSE 9000
CMD ["node", "src/index.js"]
