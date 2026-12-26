# صورة الخادم — للاستضافة على Render.
# البناء من جذر المشروع:
#   docker build -t madrasati .
FROM node:20-slim

WORKDIR /app

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

COPY server ./server
COPY files ./files

WORKDIR /app/server
ENV PORT=3001
EXPOSE 3001
CMD ["node", "index.js"]
