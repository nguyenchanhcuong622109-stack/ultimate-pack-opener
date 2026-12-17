FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ultimate_pack_opener.html ./
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
