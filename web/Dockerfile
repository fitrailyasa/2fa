FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.27-alpine
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY 05-server-name.envsh /docker-entrypoint.d/05-server-name.envsh
RUN sed -i 's/\r$//' /docker-entrypoint.d/05-server-name.envsh /etc/nginx/templates/default.conf.template
COPY --from=build /src/dist /usr/share/nginx/html
EXPOSE 5173
