# Scrypted Home Assistant MQTT Bridge

[![CI](https://github.com/xuio/scrypted-home-assistant-mqtt-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/xuio/scrypted-home-assistant-mqtt-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A lightweight Scrypted plugin that publishes curated Home Assistant MQTT discovery entities for cameras, motion sensors, online status, and object detection events.

This is useful when Scrypted is already doing camera and object-detection work, but you want clean Home Assistant entities without exposing every raw Scrypted property.

## Features

- Home Assistant MQTT discovery support
- Motion, online, occupancy, binary, audio, and optional switch entities
- Object-detection entities for person, vehicle, animal, package, face, and generic object events
- Object count and object classes sensors with JSON attributes for the latest detections
- State-change deduplication to avoid flooding Home Assistant Recorder with repeated object-detection frames
- Retained state publishing so Home Assistant recovers after restart
- Republish on `homeassistant/status = online`
- No npm runtime dependencies
- MQTT 3.1.1 client implemented with Node.js `net`/`tls`

## Entity Model

For each selected Scrypted device, the bridge publishes entities based on the interfaces the device exposes.

| Scrypted capability | Home Assistant entity |
| --- | --- |
| `MotionSensor` | `binary_sensor.<device>_motion` |
| `Online` | `binary_sensor.<device>_online` |
| `OccupancySensor` | `binary_sensor.<device>_occupancy` |
| `BinarySensor` | `binary_sensor.<device>_binary` |
| `AudioSensor` | `binary_sensor.<device>_audio` |
| object detection events | person, vehicle, animal, package, face, object, count, classes |

Object detections reset to `OFF` after a configurable timeout. The default is 90 seconds. Object-detection entities are published only when their Home Assistant state changes; this keeps Recorder from storing every repeated Scrypted detection frame while still exposing object, person, vehicle, animal, package, face, and count state changes.

## Configuration

Configure the plugin inside Scrypted after installation.

| Setting | Default | Notes |
| --- | --- | --- |
| MQTT Broker URL | `mqtt://homeassistant.local:1883` | Use the address of your Home Assistant MQTT broker |
| Username | empty | MQTT username, if required |
| Password | empty | MQTT password, if required |
| Discovery Prefix | `homeassistant` | Home Assistant’s MQTT discovery prefix |
| Base Topic | `scrypted_ha` | State topic root |
| Device IDs | empty | Comma-separated Scrypted device IDs to expose |
| Publish On/Off Switches | `false` | Disabled by default to avoid exposing camera enable switches |
| Publish Object Detection Sensors | `true` | Publishes object event summaries |
| Object Detection Reset Seconds | `90` | How long object event binary sensors stay on |

## Build

```bash
npm run check
npm run package
```

The packaged plugin zip is written to `dist/scrypted-home-assistant-mqtt-bridge-<version>.zip`.

## Installation

This repository is intentionally small and dependency-free. The generated zip contains the files Scrypted needs:

- `main.nodejs.js`
- `package.json`
- `README.md`
- `LICENSE`

Install it through your preferred Scrypted plugin deployment workflow, then configure the MQTT broker and target device IDs in the plugin settings.

## Notes

- The bridge listens to existing Scrypted state and object-detection events. It does not run its own object detector.
- It only publishes entities for devices listed in `Device IDs`.
- It does not publish camera streams or snapshots.
- It is designed for local network Home Assistant MQTT brokers.

## Development

```bash
npm run check
npm run scan:local
npm run package
```

`scan:local` is a repository hygiene check that fails on local hostnames, private IP addresses, absolute user paths, and likely secrets.

## License

MIT
