# @zelkovajs/adapter-browser

The browser adapter of Zelkova, a framework for AI agent workflows. It reaches a
website that has no API through Playwright scripts on a browser worker.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## The adapter

A browser adapter declares a session check, `isLoggedIn(page)`, and its operations as
Playwright scripts. `@BrowserAdapter` and `@BrowserOperation` make a data adapter from
the class. Each call runs in a new browser context on the browser worker, with the
saved session of its browser connection.

The guide "Automate a website" of the Zelkova documentation states how to write one:
<https://zelkovajs.com/guides/browser-adapter.html>.

## The command line login

The command `zelkova-browser login --ticket <ticket>` lets a person log in to the site
on their own computer. The console gives the full command. The command starts the
installed Chrome at the login page and writes the session to an encrypted session
file. It sends no request to the instance. The person then drops the file into the
console. `--executable-path` and `--browser-arg` choose the login browser and its arguments.
`--no-device-bound-sessions` turns off device-bound session credentials (DBSC) in it.
The guide "Automate a website" states the steps.

## The browser worker

The directory `worker/` holds the container definition of the browser worker. The
worker runs Playwright `run-server` with only the full Chromium of Playwright. A gate in front
of it accepts only a connection with the worker secret. A filter proxy in the
container passes on only the requests to the allowed origins of a connection.

Build the image from the installed package:

    docker build -t zelkova-browser-worker node_modules/@zelkovajs/adapter-browser/worker

The deploy guide of the Zelkova documentation states how to run the worker:
<https://zelkovajs.com/guides/deploy.html>. `zelkova dev` starts a local worker itself.

## Test helpers

The entry point `@zelkovajs/adapter-browser/testing` gives `startFakeSite`, a small
site with a login on `127.0.0.1`, and `startTestWorker`, a local worker with the
Chromium of `playwright-core`. A test never reaches a real website. The testing guide
states the helpers: <https://zelkovajs.com/guides/testing.html>.
