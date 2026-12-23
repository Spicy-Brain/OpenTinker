# A disposable server for transports/run.mjs: PHP, a small Composer project and
# sshd. Nothing here is meant to be reachable from outside the machine.
FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends php-cli php-mbstring openssh-server ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /run/sshd
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
RUN useradd --create-home --shell /bin/bash deploy \
    && mkdir -p /srv/app \
    # Servers that greet every session must not confuse the worker's output.
    && sed -i '1i echo "Welcome to the test server"' /home/deploy/.bashrc
WORKDIR /srv/app
RUN echo '<?php function answer(): string { return "one"; }' > helpers.php \
    && echo '{"autoload":{"files":["helpers.php"]},"require":{"psy/psysh":"^0.12"}}' > composer.json \
    && COMPOSER_ALLOW_SUPERUSER=1 composer install --no-interaction --quiet \
    && chown -R deploy:deploy /srv/app
CMD ["/usr/sbin/sshd", "-D", "-e", "-o", "PasswordAuthentication=no", "-o", "PermitRootLogin=no"]
