import assert from "node:assert/strict";
import test from "node:test";
import {
  anthropicImageUrls,
  createAnthropicImageRestoreHook,
  restoreAnthropicImages
} from "@ccr/core/gateway/core-runtime/anthropic-image-restore.ts";

const redPng = "iVBORw0KGgoAAAANSUhEUg==";
const redPngUrl = `data:image/png;base64,${redPng}`;
const imageBlock = { type: "image", source: { type: "base64", media_type: "image/png", data: redPng } };

function openAIChatInput(clientBody, upstreamBody) {
  return {
    request: { body: clientBody },
    targetProviderConfig: { type: "openai_chat_completions" },
    upstreamRequest: {
      body: upstreamBody,
      headers: { "content-type": "application/json" },
      method: "POST",
      url: "https://relay.example/v1/chat/completions"
    }
  };
}

test("base64 and url image blocks become OpenAI image parts on their own turn", () => {
  const restored = restoreAnthropicImages(
    {
      messages: [
        { role: "user", content: [imageBlock, { type: "text", text: "What color is this image?" }] },
        { role: "assistant", content: [{ type: "text", text: "Red." }] },
        {
          role: "user",
          content: [
            { type: "text", text: "And this one?" },
            { type: "image", source: { type: "url", url: "https://cdn.example/blue.png" } }
          ]
        }
      ]
    },
    {
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "What color is this image?" },
        { role: "assistant", content: "Red." },
        { role: "user", content: "And this one?" }
      ]
    }
  );

  assert.deepEqual(restored.messages, [
    { role: "system", content: "You are helpful." },
    {
      role: "user",
      content: [
        { type: "text", text: "What color is this image?" },
        { type: "image_url", image_url: { url: redPngUrl } }
      ]
    },
    { role: "assistant", content: "Red." },
    {
      role: "user",
      content: [
        { type: "text", text: "And this one?" },
        { type: "image_url", image_url: { url: "https://cdn.example/blue.png" } }
      ]
    }
  ]);
});

test("several images on one turn keep their order", () => {
  const restored = restoreAnthropicImages(
    {
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "one" } },
          { type: "text", text: "Compare these." },
          { type: "image", source: { type: "base64", data: "two" } }
        ]
      }]
    },
    { messages: [{ role: "user", content: "Compare these." }] }
  );

  assert.deepEqual(restored.messages[0].content, [
    { type: "text", text: "Compare these." },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,one" } },
    { type: "image_url", image_url: { url: "data:image/png;base64,two" } }
  ]);
});

test("an image-only turn gains the user message the translation dropped", () => {
  const restored = restoreAnthropicImages(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "Look:" }] },
        { role: "assistant", content: [{ type: "text", text: "Sure." }] },
        { role: "user", content: [imageBlock] }
      ]
    },
    {
      messages: [
        { role: "user", content: "Look:" },
        { role: "assistant", content: "Sure." }
      ]
    }
  );

  assert.deepEqual(restored.messages, [
    { role: "user", content: "Look:" },
    { role: "assistant", content: "Sure." },
    { role: "user", content: [{ type: "image_url", image_url: { url: redPngUrl } }] }
  ]);
});

test("images inside a tool result follow the tool message instead of replacing it", () => {
  const restored = restoreAnthropicImages(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "Read screenshot.png" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Reading." },
            { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "screenshot.png" } }
          ]
        },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [imageBlock, { type: "text", text: "screenshot.png" }]
          }]
        }
      ]
    },
    {
      messages: [
        { role: "user", content: "Read screenshot.png" },
        {
          role: "assistant",
          content: "Reading.",
          tool_calls: [{ id: "toolu_1", type: "function", function: { name: "Read", arguments: "{}" } }]
        },
        { role: "tool", tool_call_id: "toolu_1", content: "screenshot.png" }
      ]
    }
  );

  assert.equal(restored.messages.length, 4);
  assert.equal(restored.messages[2].role, "tool");
  assert.deepEqual(restored.messages[3], {
    role: "user",
    content: [{ type: "image_url", image_url: { url: redPngUrl } }]
  });
});

test("a turn carrying both a tool result and text keeps the image on its text message", () => {
  const restored = restoreAnthropicImages(
    {
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "done" }] },
            imageBlock,
            { type: "text", text: "Now describe it." }
          ]
        }
      ]
    },
    {
      messages: [
        { role: "assistant", content: "", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "Read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "toolu_1", content: "done" },
        { role: "user", content: "Now describe it." }
      ]
    }
  );

  assert.deepEqual(restored.messages[2].content, [
    { type: "text", text: "Now describe it." },
    { type: "image_url", image_url: { url: redPngUrl } }
  ]);
});

test("text-only conversations are returned untouched", () => {
  const upstreamBody = {
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" }
    ]
  };

  assert.equal(
    restoreAnthropicImages({ messages: [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi" }] }, upstreamBody),
    upstreamBody
  );
});

test("bodies without a message array are left alone", () => {
  const upstreamBody = { input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }] };

  assert.equal(restoreAnthropicImages({ messages: [{ role: "user", content: [imageBlock] }] }, upstreamBody), upstreamBody);
  assert.equal(restoreAnthropicImages(undefined, upstreamBody), upstreamBody);
});

test("tool result images are collected alongside top level ones", () => {
  assert.deepEqual(
    anthropicImageUrls([
      imageBlock,
      { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "image", source: { type: "url", url: "https://cdn.example/a.png" } }] },
      { type: "image", source: { type: "file", file_id: "file_1" } }
    ]),
    [redPngUrl, "https://cdn.example/a.png"]
  );
});

test("the hook rewrites OpenAI chat requests and skips every other target", () => {
  const clientBody = { messages: [{ role: "user", content: [imageBlock, { type: "text", text: "Hi" }] }] };
  const upstreamBody = { messages: [{ role: "user", content: "Hi" }] };
  const hook = createAnthropicImageRestoreHook();

  const chat = hook.transformRequest(openAIChatInput(clientBody, upstreamBody));
  assert.equal(chat.ok, true);
  assert.deepEqual(chat.value.body.messages[0].content, [
    { type: "text", text: "Hi" },
    { type: "image_url", image_url: { url: redPngUrl } }
  ]);
  assert.equal(chat.value.url, "https://relay.example/v1/chat/completions");

  const responses = hook.transformRequest({
    ...openAIChatInput(clientBody, upstreamBody),
    targetProviderConfig: { type: "openai_responses" }
  });
  assert.equal(responses.value.body, upstreamBody);

  const passthrough = hook.transformRequest({ ...openAIChatInput(clientBody, upstreamBody), passthrough: true });
  assert.equal(passthrough.value.body, upstreamBody);
});

test("the plugin module keeps the header sanitizer first and registers the image hook", async () => {
  const { createGatewayPlugin } = await import("@ccr/core/gateway/core-runtime/upstream-header-sanitizer.ts");
  const keys = createGatewayPlugin().providerHooks.map((hook) => hook.key);

  // Later hooks may come and go; only the sanitizer's position is load-bearing.
  assert.equal(keys[0], "ccr-upstream-header-sanitizer");
  assert.ok(keys.includes("ccr-anthropic-image-restore"), keys.join(", "));
});
