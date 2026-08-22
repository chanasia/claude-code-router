/**
 * Restores the image blocks that the core gateway drops while translating an
 * Anthropic /v1/messages request into an OpenAI chat/completions request.
 *
 * @the-next-ai/ai-gateway normalizes Anthropic content through
 * extractAnthropicMessageContent(), whose standard content union has no image
 * variant: an image block matches neither the tool_use nor the tool_result
 * branch, reaches the trailing text extraction, yields no text and is discarded
 * with no diagnostic. The translated request therefore reaches the provider
 * without the image and the model answers as if none was sent
 * (musistudio/claude-code-router#1678, still present in ai-gateway 1.0.18).
 *
 * Provider request hooks run at the boundary where both the untranslated client
 * body and the built upstream body are in scope, so the images can be read from
 * the former and re-attached to the latter. Only OpenAI chat/completions targets
 * are handled — the protocol Claude Code users hit through OpenAI-compatible
 * relays. Other targets keep the upstream body untouched.
 *
 * Delete this module once the gateway carries images through its own standard
 * request shape.
 */
type UpstreamRequest = {
  body: unknown;
  bodyEncoding?: "bytes" | "form" | "json" | "none" | "text";
  headers: Record<string, string>;
  method?: string;
  url: string;
};

type ImageRestoreHookInput = {
  passthrough?: boolean;
  request?: {
    body?: unknown;
  };
  targetProviderConfig?: {
    type?: string;
  };
  upstreamRequest: UpstreamRequest;
};

type OpenAITextPart = { type: "text"; text: string };
type OpenAIImagePart = { type: "image_url"; image_url: { url: string } };

const openAIChatProviderTypes = new Set(["openai", "openai_chat", "openai_chat_completions"]);

export function createAnthropicImageRestoreHook() {
  return {
    key: "ccr-anthropic-image-restore",
    transformRequest(input: ImageRestoreHookInput) {
      const upstreamRequest = input.upstreamRequest;
      if (input.passthrough || !openAIChatProviderTypes.has(input.targetProviderConfig?.type?.trim().toLowerCase() ?? "")) {
        return { ok: true as const, value: upstreamRequest };
      }

      return {
        ok: true as const,
        value: {
          ...upstreamRequest,
          body: restoreAnthropicImages(input.request?.body, upstreamRequest.body)
        }
      };
    }
  };
}

/**
 * Walks the client and upstream message lists in step and re-attaches every
 * dropped image to the upstream message its Anthropic turn produced.
 */
export function restoreAnthropicImages(clientBody: unknown, upstreamBody: unknown): unknown {
  if (!isRecord(clientBody) || !isRecord(upstreamBody)) {
    return upstreamBody;
  }

  const clientMessages = Array.isArray(clientBody.messages) ? clientBody.messages : undefined;
  const upstreamMessages = Array.isArray(upstreamBody.messages) ? upstreamBody.messages : undefined;
  if (!clientMessages || !upstreamMessages) {
    return upstreamBody;
  }

  if (!clientMessages.some((message) => isRecord(message) && anthropicImageUrls(message.content).length > 0)) {
    return upstreamBody;
  }

  const messages = [...upstreamMessages];
  let index = 0;
  while (index < messages.length && messageRole(messages[index]) === "system") {
    index += 1;
  }

  for (const clientMessage of clientMessages) {
    if (!isRecord(clientMessage)) {
      continue;
    }

    // An assistant turn produces at most one upstream message, and none at all
    // when it carried neither text, tool calls nor reasoning.
    if (clientMessageRole(clientMessage) === "assistant") {
      if (messageRole(messages[index]) === "assistant") {
        index += 1;
      }
      continue;
    }

    // A user turn produces one message per tool result, then a single text
    // message that is omitted when the turn carried no text.
    while (index < messages.length && messageRole(messages[index]) === "tool") {
      index += 1;
    }

    const expectedText = anthropicMessageText(clientMessage.content);
    const targetIndex = messageRole(messages[index]) === "user" && upstreamMessageText(messages[index]) === expectedText
      ? index
      : -1;
    if (targetIndex >= 0) {
      index += 1;
    }

    const imageParts: OpenAIImagePart[] = anthropicImageUrls(clientMessage.content)
      .map((url) => ({ type: "image_url", image_url: { url } }));
    if (imageParts.length === 0) {
      continue;
    }

    if (targetIndex < 0) {
      // An image-only turn produces no upstream message to attach to.
      messages.splice(index, 0, { role: "user", content: imageParts });
      index += 1;
      continue;
    }

    messages[targetIndex] = {
      ...(messages[targetIndex] as Record<string, unknown>),
      content: [...upstreamTextParts(messages[targetIndex]), ...imageParts]
    };
  }

  return { ...upstreamBody, messages };
}

/**
 * Collects every image an Anthropic message carries, including the ones nested
 * in tool results — Claude Code's Read tool returns .png files that way.
 */
export function anthropicImageUrls(content: unknown): string[] {
  const urls: string[] = [];
  for (const block of contentBlocks(content)) {
    const url = anthropicImageUrl(block);
    if (url) {
      urls.push(url);
      continue;
    }
    if (isRecord(block) && block.type === "tool_result") {
      for (const nested of contentBlocks(block.content)) {
        const nestedUrl = anthropicImageUrl(nested);
        if (nestedUrl) {
          urls.push(nestedUrl);
        }
      }
    }
  }
  return urls;
}

function anthropicImageUrl(block: unknown): string | undefined {
  if (!isRecord(block) || block.type !== "image" || !isRecord(block.source)) {
    return undefined;
  }

  const source = block.source;
  if (source.type === "base64" && typeof source.data === "string" && source.data) {
    const mediaType = typeof source.media_type === "string" && source.media_type ? source.media_type : "image/png";
    return `data:${mediaType};base64,${source.data}`;
  }
  return typeof source.url === "string" && source.url ? source.url : undefined;
}

/**
 * Reproduces the text the gateway extracts from an Anthropic message: every
 * text block trimmed, empty ones dropped, the rest joined by newlines. Matching
 * on it keeps images off a message their turn did not produce.
 */
export function anthropicMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  return contentBlocks(content)
    .map(blockText)
    .filter(Boolean)
    .join("\n")
    .trim();
}

function blockText(block: unknown): string {
  if (typeof block === "string") {
    return block.trim();
  }
  if (!isRecord(block)) {
    return "";
  }
  for (const field of ["text", "input_text", "output_text"]) {
    const value = block[field];
    if (typeof value === "string") {
      return value.trim();
    }
  }
  return "";
}

function upstreamMessageText(message: unknown): string {
  if (isRecord(message) && typeof message.content === "string") {
    return message.content;
  }
  return upstreamTextParts(message).map((part) => part.text).join("\n");
}

function upstreamTextParts(message: unknown): OpenAITextPart[] {
  const content = isRecord(message) ? message.content : undefined;
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content
    .filter((part): part is OpenAITextPart => isRecord(part) && part.type === "text" && typeof part.text === "string");
}

function messageRole(message: unknown): string {
  return isRecord(message) && typeof message.role === "string" ? message.role : "";
}

function clientMessageRole(message: unknown): "assistant" | "user" {
  const role = messageRole(message).trim().toLowerCase();
  return role === "assistant" || role === "model" ? "assistant" : "user";
}

function contentBlocks(content: unknown): unknown[] {
  if (content === undefined || content === null) {
    return [];
  }
  return Array.isArray(content) ? content : [content];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
