FROM oven/bun:1

WORKDIR /app

COPY package.json ./
RUN bun install --production

COPY . .

ENV NODE_ENV=production
ENV PORT=8081
EXPOSE 8081

CMD ["bun", "run", "start"]
