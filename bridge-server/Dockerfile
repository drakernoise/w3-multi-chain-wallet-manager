FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.js ./

ENV PORT=3030
EXPOSE 3030
USER node

CMD ["node", "index.js"]
