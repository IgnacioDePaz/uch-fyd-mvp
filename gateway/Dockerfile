FROM nginx:alpine

COPY frontend/ /usr/share/nginx/html/
COPY gateway/nginx.template.conf /tmp/nginx.template.conf
COPY gateway/docker-entrypoint.sh /docker-entrypoint.d/30-template.sh

RUN chmod +x /docker-entrypoint.d/30-template.sh

EXPOSE 80
