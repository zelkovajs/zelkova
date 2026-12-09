# @zelkovajs/adapter-browser

The browser adapter of Zelkova, a framework for AI agent workflows. It reaches a
website that has no API through Playwright scripts on a browser worker.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

> This version holds only the browser worker. The adapter itself comes in a later
> version.

## The browser worker

The directory `worker/` holds the container definition of the browser worker. The
worker runs Playwright `run-server` on the official Playwright image. A gate in front
of it accepts only a connection with the worker secret. A filter proxy in the
container passes on only the requests to the allowed origins of a connection.

Build the image from the installed package:

    docker build -t zelkova-browser-worker node_modules/@zelkovajs/adapter-browser/worker

The deploy guide of the Zelkova documentation states how to run the worker:
<https://zelkovajs.com/guides/deploy.html>. `zelkova dev` starts a local worker itself.
