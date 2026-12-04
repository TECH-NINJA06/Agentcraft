FROM node:22-slim

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY agent.mjs ./

USER node
CMD ["node", "agent.mjs"]