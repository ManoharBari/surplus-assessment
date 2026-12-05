FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
# Next bakes rewrites at build time, so the backend URL is a build arg.
ARG BACKEND_URL=http://api:3000
ENV BACKEND_URL=$BACKEND_URL
RUN npm run build
EXPOSE 3001
CMD ["npm", "start"]
