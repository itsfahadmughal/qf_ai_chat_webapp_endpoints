import { afterEach, describe, expect, it, vi } from "vitest";
import { makeClaudeProvider } from "../../src/providers/claude.js";
import { makeOpenAICompatibleProvider } from "../../src/providers/openaiCompatible.js";
import type { ChatMessage } from "../../src/providers/types.js";

const messages: ChatMessage[] = [
  { role: "user", content: "Earlier message" },
  { role: "user", content: "Describe this", images: [{ mimeType: "image/png", base64: "aW1hZ2U=" }] }
];

describe("provider image input", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["openai", "deepseek"] as const)("encodes images for %s chat completions", async (name) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ choices: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await makeOpenAICompatibleProvider(name, "test-key", "https://example.test")
      .chat({ model: name === "openai" ? "gpt-4o-mini" : "deepseek-flash", messages });
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload.messages).toEqual([
      { role: "user", content: "Earlier message" },
      { role: "user", content: [
        { type: "text", text: "Describe this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } }
      ] }
    ]);
  });

  it("encodes images in Claude Messages API blocks", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ content: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await makeClaudeProvider("claude", "test-key", "https://example.test")
      .chat({ model: "claude-sonnet-4-5", messages });
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload.messages[1].content).toEqual([
      { type: "text", text: "Describe this" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } }
    ]);
  });
});
