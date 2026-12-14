# Dynmap Skyeye

Record and view dynmap tile/player history.

![Screenshot](screenshots/screenshot.png)

> **Note:** I tested this against exactly one server. Certain features such as claims, possibly image tile format, markers, etc... have not been tested on other servers.

## Features

- Download tiles across worlds with different zoom levels for (orthographic vs flat) and near claims vs in wilderness
- View player locations and timeline on an interactive copy of the dynmap map
- Follow player movements over a specified window of time
- Play a timelapse of a region over a specified window of time
- View a heatmap of player movement and activity

## Quickstart

```bash
npm install
cp config.example.yaml config.yaml
# Edit config.yaml to match your server
npm test
npm run lint
npm start
```

There is a queue page at ie `http://127.0.0.1:8772/queue` to view current download queues.
