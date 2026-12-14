FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
RUN mkdir -p /data/auth /data/data && chown -R node:node /app /data
USER node
EXPOSE 3000
CMD ["npm","start"]
