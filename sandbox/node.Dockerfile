# Base image for every Node service in the sandbox.
# libfaketime is installed for the clock-skew fault but only preloaded when that fault is set.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends faketime \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s "$(dpkg -L libfaketime | grep '/libfaketime.so.1$' | head -n 1)" /usr/local/lib/libfaketime.so.1 \
 && test -e /usr/local/lib/libfaketime.so.1
