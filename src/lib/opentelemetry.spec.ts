import { createServer } from "net";
import { metrics } from "@opentelemetry/api";
import { initOpenTelemetry } from "./opentelemetry";

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to reserve ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("initOpenTelemetry", () => {
  const originalOtlpEndpoint = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
  const originalSdkDisabled = process.env["OTEL_SDK_DISABLED"];
  let sigtermListenersBefore: NodeJS.SignalsListener[] = [];

  beforeEach(() => {
    sigtermListenersBefore = process.listeners("SIGTERM");
  });

  afterEach(() => {
    if (originalOtlpEndpoint === undefined) {
      delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
    } else {
      process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = originalOtlpEndpoint;
    }

    if (originalSdkDisabled === undefined) {
      delete process.env["OTEL_SDK_DISABLED"];
    } else {
      process.env["OTEL_SDK_DISABLED"] = originalSdkDisabled;
    }

    const addedListeners = process
      .listeners("SIGTERM")
      .filter((listener) => !sigtermListenersBefore.includes(listener));
    for (const listener of addedListeners) {
      process.removeListener("SIGTERM", listener);
    }

    metrics.disable();
  });

  it("serves Prometheus metrics over IPv4 loopback and shuts down cleanly", async () => {
    const metricsPort = await reservePort();
    delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
    process.env["OTEL_SDK_DISABLED"] = "true";

    const runtime = await initOpenTelemetry("otel-v3-test", {
      metricsPort,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(typeof body).toBe("string");
    } finally {
      await runtime.shutdown();
    }
  });

  it("initializes OTLP trace and log exporters with NodeSDK v3 and shuts down cleanly", async () => {
    process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = "http://127.0.0.1:4317";
    delete process.env["OTEL_SDK_DISABLED"];

    const runtime = await initOpenTelemetry("otel-v3-otlp-test", {
      metricsEnabled: false,
    });

    await expect(runtime.shutdown()).resolves.toBeUndefined();
  });
});
