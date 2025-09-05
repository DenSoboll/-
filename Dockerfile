# Simple production image
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server ./server
COPY client ./client
COPY server/schema.sql ./server/schema.sql
ENV PORT=8080
EXPOSE 8080
CMD ["npm","start"]
