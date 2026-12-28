
FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV PORT=3000 DATA_DIR=/data
EXPOSE 3000
CMD ["node", "server.js"]
