import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..", "..");
const imageName = process.env.CCR_DOCKER_TEST_IMAGE || "claude-code-router:local";
const token = process.env.CCR_DOCKER_TEST_WEB_AUTH_TOKEN || "token+/&=#?";
const testId = randomUUID().slice(0, 8);
const containerName = `ccr-docker-smoke-${testId}`;
const volumeName = `ccr-docker-smoke-${testId}`;
const startupTimeoutMs = 45_000;
const gatewayApiKey = `gateway-${testId}`;
const redPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let containerStarted = false;
let volumeCreated = false;
let providerStub;

try {
  if (process.env.CCR_DOCKER_TEST_SKIP_BUILD !== "1") {
    run("docker", ["build", "-t", imageName, "."], { cwd: projectRoot });
  }

  providerStub = await startProviderStub();
  const hostPort = await findAvailablePort();
  run("docker", ["volume", "create", volumeName]);
  volumeCreated = true;
  seedLegacyDockerConfig(volumeName);

  const containerId = run("docker", [
    "run",
    "-d",
    "--name",
    containerName,
    "--add-host",
    "host.docker.internal:host-gateway",
    "-p",
    `${hostPort}:8080`,
    "-e",
    `CCR_WEB_AUTH_TOKEN=${token}`,
    "-e",
    "CCR_PUBLIC_HOST=127.0.0.1",
    "-e",
    `CCR_PUBLIC_PORT=${hostPort}`,
    "-v",
    `${volumeName}:/data`,
    imageName
  ]).trim();
  containerStarted = true;
  const baseUrl = `http://127.0.0.1:${hostPort}`;

  await waitFor(async () => {
    const response = await fetch(baseUrl, { redirect: "manual" }).catch(() => undefined);
    return response?.status === 302;
  }, "Docker Nginx entrypoint");

  const ports = dockerPorts(containerId);
  assert.ok(ports["8080/tcp"], "Docker container must publish only the Nginx port");
  assert.equal(ports["3456/tcp"], undefined, "Docker container must not publish the internal gateway port");

  const redirect = await fetch(baseUrl, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  const redirectLocation = redirect.headers.get("location");
  assert.equal(redirectLocation, `/pages/home/index.html?ccr_web_token=${encodeURIComponent(token)}`);

  const page = await fetch(`${baseUrl}${redirectLocation}`);
  assert.equal(page.status, 200);
  const pageHtml = await page.text();
  assert.match(pageHtml, /Claude Code Router/);
  assert.match(pageHtml, /web-client-bridge\.js/);

  const bridge = await fetch(`${baseUrl}/assets/web-client-bridge.js`);
  assert.equal(bridge.status, 200);
  assert.match(await bridge.text(), /getProviderPresets/);

  // Nginx serves the SPA shell for unknown paths, so a missing worker bundle
  // reaches the browser as HTML and every request log body stalls on "Loading
  // body..." behind a worker load error instead of failing the build.
  const logBodyWorker = await fetch(`${baseUrl}/assets/log-body.worker.js`);
  assert.equal(logBodyWorker.status, 200);
  assert.match(logBodyWorker.headers.get("content-type") ?? "", /javascript/);
  assert.match(await logBodyWorker.text(), /format-result/);

  await waitFor(async () => {
    const response = await rpc(baseUrl, "getAppInfo", token).catch(() => undefined);
    return response?.status === 200;
  }, "Docker core management RPC");

  const unauthorized = await rpc(baseUrl, "getAppInfo");
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).ok, false);

  const appInfo = await rpc(baseUrl, "getAppInfo", token);
  assert.equal(appInfo.status, 200);
  const appInfoPayload = await appInfo.json();
  assert.equal(appInfoPayload.ok, true);
  assert.equal(appInfoPayload.value.configDir, "/data/.claude-code-router");

  const presets = await rpc(baseUrl, "getProviderPresets", token);
  assert.equal(presets.status, 200);
  const presetsPayload = await presets.json();
  assert.equal(presetsPayload.ok, true);
  assert.ok(presetsPayload.value.some((preset) => preset.id === "openai"));

  const usageStatsWithNullFilter = await rpc(baseUrl, "getUsageStats", token, ["7d", null]);
  assert.equal(usageStatsWithNullFilter.status, 200);
  const usageStatsPayload = await usageStatsWithNullFilter.json();
  assert.equal(usageStatsPayload.ok, true);
  assert.equal(usageStatsPayload.value.range, "7d");
  assert.doesNotMatch(run("docker", ["logs", containerId]), /Failed to read usage stats/);

  const config = await rpc(baseUrl, "getConfig", token);
  assert.equal(config.status, 200);
  const configPayload = await config.json();
  assert.equal(configPayload.ok, true);
  assert.equal(configPayload.value.routerEndpoint, baseUrl);
  assert.equal(configPayload.value.HOST, "127.0.0.1");
  assert.equal(configPayload.value.PORT, 3456);
  assert.equal(configPayload.value.gateway.host, "127.0.0.1");
  assert.equal(configPayload.value.gateway.port, 3456);

  const gatewayHealth = await fetch(`${baseUrl}/health`);
  assert.equal(gatewayHealth.status, 502, "Gateway health should be proxied by Nginx and fail while no models are configured");

  const openRouterConfig = {
    ...configPayload.value,
    Providers: [
      {
        apiKey: "test-openrouter-key",
        baseUrl: "https://openrouter.ai/api/v1",
        capabilities: [
          { baseUrl: "https://openrouter.ai/api/v1", source: "preset", type: "openai_chat_completions" },
          { baseUrl: "https://openrouter.ai/api/v1", source: "preset", type: "openai_responses" },
          { baseUrl: "https://openrouter.ai/api", endpoint: "https://openrouter.ai/api/v1/messages", source: "detected", type: "anthropic_messages" }
        ],
        models: ["qwen/qwen3.5-122b-a10b"],
        name: "OpenRouter",
        type: "openai_responses"
      }
    ],
    preferredProvider: "OpenRouter"
  };
  const savedConfig = await rpc(baseUrl, "saveConfig", token, [openRouterConfig, { applyProfile: false }]);
  assert.equal(savedConfig.status, 200);
  assert.equal((await savedConfig.json()).ok, true);

  const startedGateway = await rpc(baseUrl, "startGateway", token);
  assert.equal(startedGateway.status, 200);
  const startedGatewayPayload = await startedGateway.json();
  assert.equal(startedGatewayPayload.ok, true);
  assert.equal(startedGatewayPayload.value.state, "running");

  const restartedGateway = await rpc(baseUrl, "startGateway", token);
  assert.equal(restartedGateway.status, 200);
  const restartedGatewayPayload = await restartedGateway.json();
  assert.equal(restartedGatewayPayload.ok, true);
  assert.equal(restartedGatewayPayload.value.state, "running");

  await new Promise((resolve) => setTimeout(resolve, 1000));
  const restartedGatewayStatus = await rpc(baseUrl, "getGatewayStatus", token);
  assert.equal(restartedGatewayStatus.status, 200);
  const restartedGatewayStatusPayload = await restartedGatewayStatus.json();
  assert.equal(restartedGatewayStatusPayload.ok, true);
  assert.equal(restartedGatewayStatusPayload.value.state, "running");

  const runningGatewayHealth = await fetch(`${baseUrl}/health`);
  assert.equal(runningGatewayHealth.status, 200);
  assert.equal((await runningGatewayHealth.json()).status, "running");

  const configStorage = dockerConfigStorage(containerId);
  assert.equal(configStorage.configDatabase, true);
  assert.equal(configStorage.legacyConfigJson, false);
  assert.equal(configStorage.gatewayConfigJson, false);
  assert.equal(configStorage.gatewayRuntimeJson, false);

  await assertImagesReachChatCompletionsProvider(baseUrl);

  console.log(`Docker smoke test passed for ${imageName} on ${baseUrl}`);
} finally {
  providerStub?.close();
  if (containerStarted) {
    run("docker", ["rm", "-f", containerName], { allowFailure: true });
  }
  if (volumeCreated) {
    run("docker", ["volume", "rm", "-f", volumeName], { allowFailure: true });
  }
}

/**
 * The core gateway translates Anthropic content through a standard shape that
 * has no image variant, so images reach an OpenAI chat/completions provider
 * only because a CCR provider hook re-attaches them. Routing a real request
 * through a stub provider is the only way to catch a gateway upgrade that moves
 * the translation out from under that hook.
 */
async function assertImagesReachChatCompletionsProvider(baseUrl) {
  const savedKeys = await rpc(baseUrl, "saveApiKeys", token, [[{
    createdAt: new Date().toISOString(),
    id: `smoke-${testId}`,
    key: gatewayApiKey,
    name: "docker smoke"
  }]]);
  assert.equal((await savedKeys.json()).ok, true);

  // Read the config back so saving providers does not restore the API key list
  // that was in place before the key above was added.
  const currentConfig = (await (await rpc(baseUrl, "getConfig", token)).json()).value;
  const providerBaseUrl = `http://host.docker.internal:${providerStub.port}/v1`;
  const savedConfig = await rpc(baseUrl, "saveConfig", token, [{
    ...currentConfig,
    Providers: [{
      apiKey: "stub-key",
      baseUrl: providerBaseUrl,
      capabilities: [{ baseUrl: providerBaseUrl, source: "preset", type: "openai_chat_completions" }],
      models: ["stub-model"],
      name: "stub",
      type: "openai_chat_completions"
    }],
    preferredProvider: "stub"
  }, { applyProfile: false }]);
  assert.equal((await savedConfig.json()).ok, true);

  assert.equal((await (await rpc(baseUrl, "startGateway", token)).json()).ok, true);
  await waitFor(async () => (await fetch(`${baseUrl}/health`).catch(() => undefined))?.status === 200, "stub provider gateway");

  const withImage = await anthropicMessages(baseUrl, [{
    role: "user",
    content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: redPng } },
      { type: "text", text: "What color is this image?" }
    ]
  }]);
  assert.equal(withImage, 200);
  assert.deepEqual(providerStub.lastRequest()?.messages?.at(-1)?.content, [
    { type: "text", text: "What color is this image?" },
    { type: "image_url", image_url: { url: `data:image/png;base64,${redPng}` } }
  ]);

  const textOnly = await anthropicMessages(baseUrl, [{ role: "user", content: [{ type: "text", text: "Hello there." }] }]);
  assert.equal(textOnly, 200);
  assert.equal(
    providerStub.lastRequest()?.messages?.at(-1)?.content,
    "Hello there.",
    "text-only turns must keep the string content the gateway builds"
  );
}

async function anthropicMessages(baseUrl, messages) {
  const response = await fetch(`${baseUrl}/v1/messages`, {
    body: JSON.stringify({ max_tokens: 64, messages, model: "stub,stub-model" }),
    headers: {
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "x-api-key": gatewayApiKey
    },
    method: "POST"
  });
  return response.status;
}

async function startProviderStub() {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      try {
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        requests.push(undefined);
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ finish_reason: "stop", index: 0, message: { content: "red", role: "assistant" } }],
        created: 0,
        id: "chatcmpl-smoke",
        model: "stub-model",
        object: "chat.completion",
        usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 }
      }));
    });
  });

  const port = await findAvailablePort();
  await new Promise((resolve) => server.listen(port, "0.0.0.0", resolve));
  return {
    close: () => server.close(),
    lastRequest: () => requests.at(-1),
    port
  };
}

function seedLegacyDockerConfig(volume) {
  const script = `
const fs = require("node:fs");
const path = require("node:path");
const configDir = "/data/.claude-code-router";
const config = {
  HOST: "0.0.0.0",
  PORT: 3456,
  Providers: [],
  gateway: {
    coreHost: "127.0.0.1",
    corePort: 3457,
    enabled: true,
    host: "0.0.0.0",
    port: 3456
  },
  routerEndpoint: "http://127.0.0.1:3456"
};
fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(configDir, "app-data"), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(config, null, 2) + "\\n", { mode: 0o600 });
`;
  run("docker", ["run", "--rm", "-v", `${volume}:/data`, "--entrypoint", "node", imageName, "-e", script]);
}

async function rpc(baseUrl, method, authToken, args = []) {
  return fetch(`${baseUrl}/api/ccr/rpc`, {
    body: JSON.stringify({ args, method }),
    headers: {
      "content-type": "application/json",
      ...(authToken ? { "x-ccr-web-auth": authToken } : {})
    },
    method: "POST"
  });
}

function dockerPorts(containerId) {
  const raw = run("docker", ["inspect", "--format", "{{json .NetworkSettings.Ports}}", containerId]);
  return JSON.parse(raw);
}

function dockerConfigStorage(containerId) {
  const script = `
const fs = require("node:fs");
const path = require("node:path");
const configDir = "/data/.claude-code-router";
process.stdout.write(JSON.stringify({
  configDatabase: fs.existsSync(path.join(configDir, "config.sqlite")),
  gatewayConfigJson: fs.existsSync(path.join(configDir, "gateway.config.json")),
  gatewayRuntimeJson: fs.existsSync(path.join(configDir, "gateway-runtime.json")),
  legacyConfigJson: fs.existsSync(path.join(configDir, "config.json"))
}));
`;
  return JSON.parse(run("docker", ["exec", containerId, "node", "-e", script]));
}

async function waitFor(check, label) {
  const startedAt = Date.now();
  let lastError;
  while (Date.now() - startedAt < startupTimeoutMs) {
    try {
      if (await check()) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const logs = containerStarted
    ? run("docker", ["logs", containerName], { allowFailure: true })
    : "";
  throw new Error(`${label} was not ready within ${startupTimeoutMs}ms.${lastError ? ` Last error: ${lastError}` : ""}\n${logs}`);
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : undefined;
      server.close(() => {
        if (!port) {
          reject(new Error("Failed to allocate a Docker test port."));
          return;
        }
        resolve(port);
      });
    });
  });
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? projectRoot,
    encoding: "utf8",
    stdio: options.stdio ?? "pipe"
  });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error([
      `${command} ${args.join(" ")} failed with code ${result.status ?? "unknown"}`,
      result.stdout,
      result.stderr
    ].filter(Boolean).join("\n"));
  }
  return result.stdout.trim();
}
