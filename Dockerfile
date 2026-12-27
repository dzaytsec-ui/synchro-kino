FROM node:22-alpine

RUN apk add --no-cache ffmpeg

ENV NODE_ENV=production
ENV PORT=3000

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY public ./public

RUN mkdir -p /app/uploads && chown -R node:node /app/uploads

EXPOSE 3000

USER node

CMD ["node", "server.js"]
