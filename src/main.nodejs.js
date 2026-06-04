"use strict";

const net = require("net");
const tls = require("tls");

const DEFAULT_DEVICE_IDS = "";
const DEFAULT_DISCOVERY_PREFIX = "homeassistant";
const DEFAULT_BASE_TOPIC = "scrypted_ha";
const DEFAULT_BROKER_URL = "mqtt://homeassistant.local:1883";
const DEFAULT_OBJECT_RESET_SECONDS = 90;
const BRIDGE_AVAILABILITY = "bridge/status";
const OBJECT_GROUPS = [
  {
    kind: "object_person",
    name: "Person",
    classes: ["person"],
    device_class: "occupancy",
    icon: "mdi:account",
  },
  {
    kind: "object_vehicle",
    name: "Vehicle",
    classes: ["vehicle", "car", "truck", "bus", "motorcycle", "bicycle", "boat", "train"],
    icon: "mdi:car",
  },
  {
    kind: "object_animal",
    name: "Animal",
    classes: ["animal", "dog", "cat", "bird", "horse", "sheep", "cow", "bear", "deer", "rabbit", "fox", "squirrel"],
    icon: "mdi:paw",
  },
  {
    kind: "object_package",
    name: "Package",
    classes: ["package", "parcel"],
    icon: "mdi:package-variant-closed",
  },
  {
    kind: "object_face",
    name: "Face",
    classes: ["face"],
    icon: "mdi:face-recognition",
  },
  {
    kind: "object_any",
    name: "Object",
    classes: [],
    icon: "mdi:shape-outline",
  },
];

function encodeString(value) {
  const body = Buffer.from(String(value ?? ""), "utf8");
  const header = Buffer.alloc(2);
  header.writeUInt16BE(body.length, 0);
  return Buffer.concat([header, body]);
}

function encodeRemainingLength(length) {
  const bytes = [];
  do {
    let encoded = length % 128;
    length = Math.floor(length / 128);
    if (length > 0)
      encoded |= 128;
    bytes.push(encoded);
  } while (length > 0);
  return Buffer.from(bytes);
}

function makePacket(type, body) {
  return Buffer.concat([Buffer.from([type]), encodeRemainingLength(body.length), body]);
}

function normalizeBool(value) {
  return !!value ? "ON" : "OFF";
}

function storageGet(storage, key, fallback = "") {
  const value = storage.getItem(key);
  if (value === undefined || value === null || value === "")
    return fallback;
  return value;
}

function storageBool(storage, key, fallback) {
  const value = storage.getItem(key);
  if (value === undefined || value === null || value === "")
    return fallback;
  if (typeof value === "boolean")
    return value;
  return ["true", "1", "yes", "on"].includes(String(value).toLowerCase());
}

function safeId(id) {
  return String(id).replace(/[^A-Za-z0-9_]+/g, "_");
}

function slug(value, fallback) {
  return friendlyName(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function friendlyName(value, fallback) {
  return String(value || fallback || "").trim() || fallback;
}

class MinimalMqttClient {
  constructor(options, log) {
    this.options = options;
    this.log = log || console;
    this.packetId = 1;
    this.buffer = Buffer.alloc(0);
    this.connected = false;
    this.stopped = false;
    this.queue = [];
    this.messageListeners = new Set();
    this.connectListeners = new Set();
  }

  onConnect(listener) {
    this.connectListeners.add(listener);
  }

  onMessage(listener) {
    this.messageListeners.add(listener);
  }

  start() {
    this.stopped = false;
    this.openSocket();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    this.connected = false;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.end();
      this.socket.destroy();
      this.socket = undefined;
    }
  }

  openSocket() {
    if (this.stopped)
      return;

    const { host, port, protocol } = this.options;
    const socket = protocol === "mqtts:" ? tls.connect({ host, port }) : net.connect({ host, port });
    this.socket = socket;
    socket.on("connect", () => this.sendConnect());
    socket.on("data", chunk => this.handleData(chunk));
    socket.on("error", error => {
      this.log.warn?.("MQTT socket error", error?.message || error);
    });
    socket.on("close", () => {
      const wasConnected = this.connected;
      this.connected = false;
      clearInterval(this.pingTimer);
      if (!this.stopped) {
        if (wasConnected)
          this.log.warn?.("MQTT connection closed; reconnecting.");
        this.reconnectTimer = setTimeout(() => this.openSocket(), 5000);
      }
    });
  }

  sendConnect() {
    const { username, password, clientId } = this.options;
    let flags = 0x02;
    const payload = [encodeString(clientId)];
    if (username) {
      flags |= 0x80;
      payload.push(encodeString(username));
      if (password !== undefined && password !== null) {
        flags |= 0x40;
        payload.push(encodeString(password));
      }
    }

    const variableHeader = Buffer.concat([
      encodeString("MQTT"),
      Buffer.from([4, flags, 0, 60]),
    ]);
    this.write(makePacket(0x10, Buffer.concat([variableHeader, ...payload])));
  }

  handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      let multiplier = 1;
      let value = 0;
      let offset = 1;
      let encoded;
      do {
        if (offset >= this.buffer.length)
          return;
        encoded = this.buffer[offset++];
        value += (encoded & 127) * multiplier;
        multiplier *= 128;
      } while ((encoded & 128) !== 0);

      if (this.buffer.length < offset + value)
        return;

      const packetType = this.buffer[0] >> 4;
      const flags = this.buffer[0] & 0x0f;
      const body = this.buffer.subarray(offset, offset + value);
      this.buffer = this.buffer.subarray(offset + value);
      this.handlePacket(packetType, flags, body);
    }
  }

  handlePacket(packetType, flags, body) {
    if (packetType === 2) {
      if (body[1] !== 0)
        throw new Error(`MQTT broker rejected connection with code ${body[1]}`);
      this.connected = true;
      this.log.log?.("MQTT connected.");
      this.pingTimer = setInterval(() => this.write(Buffer.from([0xc0, 0x00])), 30000);
      for (const listener of this.connectListeners)
        Promise.resolve().then(listener).catch(error => this.log.error?.("MQTT connect listener failed", error));
      this.flush();
      return;
    }

    if (packetType === 3) {
      const topicLength = body.readUInt16BE(0);
      const topic = body.subarray(2, 2 + topicLength).toString();
      let payloadOffset = 2 + topicLength;
      if ((flags & 0x06) !== 0)
        payloadOffset += 2;
      const payload = body.subarray(payloadOffset);
      for (const listener of this.messageListeners)
        Promise.resolve().then(() => listener(topic, payload)).catch(error => this.log.error?.("MQTT message listener failed", error));
    }
  }

  write(packet) {
    if (!this.socket || this.socket.destroyed)
      return false;
    return this.socket.write(packet);
  }

  publish(topic, payload, retain = false) {
    const body = Buffer.concat([encodeString(topic), Buffer.from(String(payload ?? ""), "utf8")]);
    const packet = makePacket(0x30 | (retain ? 1 : 0), body);
    if (!this.connected) {
      if (this.queue.length > 500)
        this.queue.shift();
      this.queue.push(packet);
      return;
    }
    this.write(packet);
  }

  subscribe(topic) {
    const packetId = this.packetId++;
    const packetIdBuffer = Buffer.alloc(2);
    packetIdBuffer.writeUInt16BE(packetId, 0);
    const body = Buffer.concat([packetIdBuffer, encodeString(topic), Buffer.from([0])]);
    this.write(makePacket(0x82, body));
  }

  flush() {
    const queued = this.queue.splice(0);
    for (const packet of queued)
      this.write(packet);
  }
}

class ScryptedHaMqttBridge {
  constructor() {
    this.storage = deviceManager.getDeviceStorage();
    this.console = deviceManager.getDeviceConsole();
    this.listeners = [];
    this.discoveryTopics = new Set();
    this.objectState = new Map();
    this.entityStateCache = new Map();
    this.resetTimers = new Map();
    process.nextTick(() => this.restart().catch(error => this.console.error("bridge startup failed", error)));
  }

  async getReadmeMarkdown() {
    return [
      "# Scrypted HA MQTT Bridge",
      "",
      "Publishes curated Home Assistant MQTT discovery entities for selected Scrypted devices.",
      "",
      "The plugin publishes motion, online, occupancy, binary, audio, and object detection sensors. Camera On/Off switches are disabled by default.",
    ].join("\n");
  }

  async getSettings() {
    return [
      {
        key: "enabled",
        title: "Enabled",
        type: "boolean",
        value: storageBool(this.storage, "enabled", true),
      },
      {
        key: "brokerUrl",
        title: "MQTT Broker URL",
        type: "string",
        value: storageGet(this.storage, "brokerUrl", DEFAULT_BROKER_URL),
      },
      {
        key: "username",
        title: "Username",
        type: "string",
        value: storageGet(this.storage, "username", ""),
      },
      {
        key: "password",
        title: "Password",
        type: "password",
        value: storageGet(this.storage, "password", ""),
      },
      {
        key: "discoveryPrefix",
        title: "Discovery Prefix",
        type: "string",
        value: storageGet(this.storage, "discoveryPrefix", DEFAULT_DISCOVERY_PREFIX),
      },
      {
        key: "baseTopic",
        title: "Base Topic",
        type: "string",
        value: storageGet(this.storage, "baseTopic", DEFAULT_BASE_TOPIC),
      },
      {
        key: "deviceIds",
        title: "Device IDs",
        type: "string",
        value: storageGet(this.storage, "deviceIds", DEFAULT_DEVICE_IDS),
        description: "Comma-separated Scrypted device ids to expose to Home Assistant.",
      },
      {
        key: "includeCameraSwitches",
        title: "Publish On/Off Switches",
        type: "boolean",
        value: storageBool(this.storage, "includeCameraSwitches", false),
      },
      {
        key: "includeObjectDetections",
        title: "Publish Object Detection Sensors",
        type: "boolean",
        value: storageBool(this.storage, "includeObjectDetections", true),
      },
      {
        key: "objectResetSeconds",
        title: "Object Detection Reset Seconds",
        type: "number",
        value: Number(storageGet(this.storage, "objectResetSeconds", String(DEFAULT_OBJECT_RESET_SECONDS))),
      },
      {
        key: "status",
        title: "Status",
        readonly: true,
        value: this.status || "starting",
      },
    ];
  }

  async putSetting(key, value) {
    if (value === undefined || value === null)
      this.storage.removeItem(key);
    else
      this.storage.setItem(key, String(value));
    await this.restart();
  }

  async restart() {
    this.stop();
    if (!storageBool(this.storage, "enabled", true)) {
      this.status = "disabled";
      return;
    }

    const options = this.getMqttOptions();
    this.mqtt = new MinimalMqttClient(options, this.console);
    this.mqtt.onConnect(async () => {
      this.publishAvailability("online");
      this.mqtt.subscribe(`${this.discoveryPrefix()}/status`);
      await this.publishDiscoveryAndStates();
    });
    this.mqtt.onMessage(async (topic, payload) => {
      if (topic === `${this.discoveryPrefix()}/status` && payload.toString().trim().toLowerCase() === "online")
        await this.publishDiscoveryAndStates();
    });
    this.setupDeviceListeners();
    this.mqtt.start();
    this.status = `connecting to ${options.host}:${options.port}`;
  }

  stop() {
    for (const listener of this.listeners.splice(0)) {
      try {
        listener?.removeListener?.();
      }
      catch (error) {
        this.console.warn?.("failed removing device listener", error);
      }
    }
    for (const timer of this.resetTimers.values())
      clearTimeout(timer);
    this.resetTimers.clear();
    if (this.mqtt) {
      try {
        this.publishAvailability("offline");
        this.mqtt.stop();
      }
      catch (error) {
        this.console.warn?.("failed stopping MQTT client", error);
      }
      this.mqtt = undefined;
    }
  }

  release() {
    this.stop();
  }

  getMqttOptions() {
    const brokerUrl = storageGet(this.storage, "brokerUrl", DEFAULT_BROKER_URL);
    const url = new URL(brokerUrl);
    const username = storageGet(this.storage, "username", decodeURIComponent(url.username || ""));
    const password = storageGet(this.storage, "password", decodeURIComponent(url.password || ""));
    const defaultPort = url.protocol === "mqtts:" ? 8883 : 1883;
    return {
      protocol: url.protocol || "mqtt:",
      host: url.hostname,
      port: Number(url.port || defaultPort),
      username,
      password,
      clientId: `scrypted-ha-bridge-${Math.random().toString(16).slice(2)}`,
    };
  }

  discoveryPrefix() {
    return storageGet(this.storage, "discoveryPrefix", DEFAULT_DISCOVERY_PREFIX).replace(/^\/+|\/+$/g, "");
  }

  baseTopic() {
    return storageGet(this.storage, "baseTopic", DEFAULT_BASE_TOPIC).replace(/^\/+|\/+$/g, "");
  }

  publishAvailability(state) {
    this.mqtt?.publish(`${this.baseTopic()}/${BRIDGE_AVAILABILITY}`, state, true);
  }

  getTargetIds() {
    return storageGet(this.storage, "deviceIds", DEFAULT_DEVICE_IDS)
      .split(",")
      .map(id => id.trim())
      .filter(Boolean);
  }

  getTargets() {
    const devices = [];
    for (const id of this.getTargetIds()) {
      try {
        const device = systemManager.getDeviceById(id);
        if (device)
          devices.push(device);
        else
          this.console.warn?.(`Scrypted device ${id} not found.`);
      }
      catch (error) {
        this.console.warn?.(`Failed loading Scrypted device ${id}`, error);
      }
    }
    return devices;
  }

  hasInterface(device, iface) {
    return Array.isArray(device.interfaces) && device.interfaces.includes(iface);
  }

  hasObjectDetection(device) {
    if (!storageBool(this.storage, "includeObjectDetections", true))
      return false;
    return Array.isArray(device.interfaces) && device.interfaces.some(iface => iface === "ObjectDetector" || iface === "ObjectDetection" || String(iface).startsWith("ObjectDetection:"));
  }

  getSpecs(device) {
    const specs = [];
    if (this.hasInterface(device, "MotionSensor"))
      specs.push({ kind: "motion", component: "binary_sensor", property: "motionDetected", name: "Motion", device_class: "motion" });
    if (this.hasInterface(device, "Online"))
      specs.push({ kind: "online", component: "binary_sensor", property: "online", name: "Online", device_class: "connectivity" });
    if (this.hasInterface(device, "OccupancySensor"))
      specs.push({ kind: "occupancy", component: "binary_sensor", property: "occupied", name: "Occupancy", device_class: "occupancy" });
    if (this.hasInterface(device, "BinarySensor"))
      specs.push({ kind: "binary", component: "binary_sensor", property: "binaryState", name: "Binary" });
    if (this.hasInterface(device, "AudioSensor"))
      specs.push({ kind: "audio", component: "binary_sensor", property: "audioDetected", name: "Audio", device_class: "sound" });
    if (this.hasObjectDetection(device)) {
      specs.push({ kind: "object_count", component: "sensor", objectSummary: "count", name: "Object Count", icon: "mdi:counter", attributes: true });
      specs.push({ kind: "object_classes", component: "sensor", objectSummary: "classes", name: "Object Classes", icon: "mdi:shape-outline", attributes: true });
      for (const group of OBJECT_GROUPS)
        specs.push({ ...group, component: "binary_sensor", objectGroup: group.kind, attributes: true });
    }
    if (storageBool(this.storage, "includeCameraSwitches", false) && this.hasInterface(device, "OnOff"))
      specs.push({ kind: "enabled", component: "switch", property: "on", name: "Enabled" });
    return specs;
  }

  uniqueId(device, spec) {
    return `scrypted_ha_${safeId(device.id)}_${spec.kind}`;
  }

  stateTopic(device, spec) {
    return `${this.baseTopic()}/${safeId(device.id)}/${spec.kind}`;
  }

  attributesTopic(device, spec) {
    return `${this.stateTopic(device, spec)}/attributes`;
  }

  discoveryTopic(device, spec) {
    return `${this.discoveryPrefix()}/${spec.component}/${this.uniqueId(device, spec)}/config`;
  }

  deviceInfo(device) {
    const info = device.info || {};
    const identifiers = [`scrypted_device_${safeId(device.id)}`];
    return {
      identifiers,
      name: friendlyName(device.name, `Scrypted ${device.id}`),
      manufacturer: friendlyName(info.manufacturer, "Scrypted"),
      model: friendlyName(info.model, device.type || "Device"),
      sw_version: info.version,
    };
  }

  discoveryPayload(device, spec) {
    const payload = {
      name: spec.name,
      unique_id: this.uniqueId(device, spec),
      object_id: `${slug(device.name, `scrypted_${device.id}`)}_${spec.kind}`,
      has_entity_name: true,
      state_topic: this.stateTopic(device, spec),
      availability_topic: `${this.baseTopic()}/${BRIDGE_AVAILABILITY}`,
      payload_available: "online",
      payload_not_available: "offline",
      device: this.deviceInfo(device),
    };
    if (spec.component === "binary_sensor" || spec.component === "switch") {
      payload.payload_on = "ON";
      payload.payload_off = "OFF";
    }
    if (spec.device_class)
      payload.device_class = spec.device_class;
    if (spec.icon)
      payload.icon = spec.icon;
    if (spec.attributes)
      payload.json_attributes_topic = this.attributesTopic(device, spec);
    if (spec.component === "switch")
      payload.command_topic = `${this.stateTopic(device, spec)}/set`;
    return payload;
  }

  async publishDiscoveryAndStates() {
    if (!this.mqtt)
      return;
    let count = 0;
    for (const device of this.getTargets()) {
      for (const spec of this.getSpecs(device)) {
        this.mqtt.publish(this.discoveryTopic(device, spec), JSON.stringify(this.discoveryPayload(device, spec)), true);
        this.discoveryTopics.add(this.discoveryTopic(device, spec));
        this.publishState(device, spec, undefined, { force: true });
        count++;
      }
    }
    this.status = `published ${count} entities`;
    this.console.log?.(`published ${count} Home Assistant MQTT discovery entities`);
  }

  publishEntityState(device, spec, statePayload, attributesPayload, options = {}) {
    if (!this.mqtt)
      return false;

    const topic = this.stateTopic(device, spec);
    if (!options.force && this.entityStateCache.get(topic) === statePayload)
      return false;

    this.entityStateCache.set(topic, statePayload);
    this.mqtt.publish(topic, statePayload, true);
    if (spec.attributes && attributesPayload !== undefined)
      this.mqtt.publish(this.attributesTopic(device, spec), attributesPayload, true);
    return true;
  }

  publishState(device, spec, explicitValue, options = {}) {
    if (spec.objectSummary || spec.objectGroup) {
      this.publishObjectSpecState(device, spec, this.objectState.get(device.id), options);
      return;
    }
    const value = explicitValue !== undefined ? explicitValue : device[spec.property];
    this.publishEntityState(device, spec, normalizeBool(value), undefined, options);
  }

  defaultObjectState(device) {
    return {
      deviceId: device.id,
      count: 0,
      classes: [],
      detections: [],
      detectionId: undefined,
      sourceId: undefined,
      timestamp: undefined,
      seenAt: undefined,
    };
  }

  simplifyDetection(detection) {
    return {
      id: detection.id,
      className: detection.className,
      label: detection.label,
      score: typeof detection.score === "number" ? Number(detection.score.toFixed(3)) : detection.score,
      labelScore: typeof detection.labelScore === "number" ? Number(detection.labelScore.toFixed(3)) : detection.labelScore,
      zones: detection.zones,
      boundingBox: detection.boundingBox,
    };
  }

  objectAttributes(state) {
    const current = state || {};
    return JSON.stringify({
      count: current.count || 0,
      classes: current.classes || [],
      detections: current.detections || [],
      detectionId: current.detectionId,
      sourceId: current.sourceId,
      timestamp: current.timestamp,
      seenAt: current.seenAt,
    });
  }

  objectStatePayload(device, spec, state) {
    const current = state || this.defaultObjectState(device);
    if (spec.objectSummary === "count")
      return String(current.count || 0);
    if (spec.objectSummary === "classes")
      return current.classes?.length ? current.classes.join(", ") : "none";
    if (spec.objectGroup) {
      const group = OBJECT_GROUPS.find(candidate => candidate.kind === spec.objectGroup);
      const classes = new Set(current.classes || []);
      const detected = group?.kind === "object_any"
        ? (current.count || 0) > 0
        : !!group?.classes.some(className => classes.has(className));
      return normalizeBool(detected);
    }
    return "unknown";
  }

  publishObjectSpecState(device, spec, state, options = {}) {
    const current = state || this.defaultObjectState(device);
    this.publishEntityState(device, spec, this.objectStatePayload(device, spec, current), this.objectAttributes(current), options);
  }

  isObjectDetectionEvent(eventDetails, eventData) {
    if (Array.isArray(eventData?.detections))
      return true;
    const eventInterface = String(eventDetails?.eventInterface || "");
    return eventInterface === "ObjectDetection" || eventInterface.startsWith("ObjectDetection:");
  }

  publishObjectDetection(device, eventData) {
    const detections = Array.isArray(eventData?.detections) ? eventData.detections : [];
    const simplified = detections
      .filter(detection => detection?.className && detection.className !== "motion")
      .map(detection => this.simplifyDetection(detection));
    const classes = [...new Set(simplified.map(detection => String(detection.className).toLowerCase()))].sort();
    const state = {
      deviceId: device.id,
      count: simplified.length,
      classes,
      detections: simplified,
      detectionId: eventData?.detectionId,
      sourceId: eventData?.sourceId,
      timestamp: eventData?.timestamp,
      seenAt: new Date().toISOString(),
    };
    this.objectState.set(device.id, state);
    for (const spec of this.getSpecs(device).filter(spec => spec.objectSummary || spec.objectGroup))
      this.publishObjectSpecState(device, spec, state);
    this.scheduleObjectReset(device);
  }

  scheduleObjectReset(device) {
    const resetSeconds = Number(storageGet(this.storage, "objectResetSeconds", String(DEFAULT_OBJECT_RESET_SECONDS)));
    const key = device.id;
    clearTimeout(this.resetTimers.get(key));
    const timer = setTimeout(() => {
      const state = this.defaultObjectState(device);
      state.seenAt = new Date().toISOString();
      this.objectState.set(device.id, state);
      for (const spec of this.getSpecs(device).filter(spec => spec.objectSummary || spec.objectGroup))
        this.publishObjectSpecState(device, spec, state);
      this.resetTimers.delete(key);
    }, Math.max(5, resetSeconds) * 1000);
    this.resetTimers.set(key, timer);
  }

  setupDeviceListeners() {
    for (const device of this.getTargets()) {
      const specs = this.getSpecs(device);
      const byProperty = new Map(specs.filter(spec => spec.property).map(spec => [spec.property, spec]));
      const listenForObjects = specs.some(spec => spec.objectSummary || spec.objectGroup);
      if (!byProperty.size && !listenForObjects)
        continue;
      try {
        const listener = device.listen(undefined, (eventSource, eventDetails, eventData) => {
          const property = eventDetails?.property;
          const spec = byProperty.get(property);
          if (spec)
            this.publishState(device, spec, eventData);
          else if (listenForObjects && this.isObjectDetectionEvent(eventDetails, eventData))
            this.publishObjectDetection(device, eventData);
        });
        this.listeners.push(listener);
      }
      catch (error) {
        this.console.warn?.(`failed registering listener for ${device.id}`, error);
      }
    }
  }
}

exports.default = ScryptedHaMqttBridge;
