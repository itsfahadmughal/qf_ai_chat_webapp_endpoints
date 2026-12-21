import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import { mkdir, mkdtemp, writeFile, stat, rm } from "node:fs/promises";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { registerJWT } from "../../src/auth.js";
import type { LLMProvider } from "../../src/providers/types.js";
import {
  prismaMock,
  resetTestState,
  createHotel,
  createUser,
  createConversationRecord,
  createMessageRecord,
  createVectorStore,
  testState
} from "./mockPrisma.js";

const mockChat = vi.fn(async (_options: Parameters<LLMProvider["chat"]>[0]) => ({
  content: "Mock assistant reply",
  usage: { total_tokens: 42 }
}));
const mockSearchVectorStore = vi.fn(async () => [
  {
    content: [{ text: { value: "Important hotel policy" } }],
    score: 0.92
  }
]);
const mockGetHotelOpenAIClient = vi.fn(async () => ({}));

vi.mock("../../src/db.js", () => ({
  prisma: prismaMock
}));
vi.mock("../../src/lib/fineTuning.js", () => ({
  scheduleFineTuneUpload: vi.fn().mockResolvedValue(null)
}));
vi.mock("../../src/lib/training/examples.js", () => ({
  upsertConversationSummaryExample: vi.fn().mockResolvedValue(null)
}));
vi.mock("../../src/lib/training/vectorStore.js", () => ({
  syncTrainingExamplesToVectorStore: vi.fn().mockResolvedValue(null)
}));
vi.mock("../../src/lib/openai.js", () => ({
  getHotelOpenAIClient: mockGetHotelOpenAIClient,
  searchVectorStore: mockSearchVectorStore
}));
vi.mock("../../src/providers/index.js", () => ({
  Providers: {
    openai: { chat: mockChat },
    deepseek: { chat: mockChat },
    perplexity: { chat: mockChat },
    claude: { chat: mockChat }
  }
}));

let app: FastifyInstance;
let userToken: string;
let userId: string;
let hotelId: string;

async function buildServer() {
  const server = Fastify();
  await server.register(cors, { origin: true });
  await server.register(multipart);
  await registerJWT(server);
  const { chatRoutes } = await import("../../src/routes/chat.js");
  await chatRoutes(server);
  await server.ready();
  return server;
}

describe("chat e2e", () => {
  beforeEach(async () => {
    resetTestState();
    const hotel = createHotel({ name: "Demo Hotel" });
    const user = createUser({ email: "agent@example.com", hotelId: hotel.id });
    hotelId = hotel.id;
    userId = user.id;
    app = await buildServer();
    userToken = app.jwt.sign({ id: user.id, email: user.email });
    mockChat.mockClear();
    mockSearchVectorStore.mockClear();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it("creates a new conversation and stores messages", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/chat",
      headers: { authorization: `Bearer ${userToken}` },
      payload: {
        messages: [{ role: "user", content: "Hello assistant" }],
        knowledge: { enabled: false }
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversationId).toBeDefined();
    expect(body.content).toBe("Mock assistant reply");
    expect(mockChat).toHaveBeenCalledTimes(1);
    expect(mockChat.mock.lastCall?.[0].messages).toEqual([{ role: "user", content: "Hello assistant" }]);
    expect(testState.conversations[0].promptId).toBeNull();
    expect(testState.conversations).toHaveLength(1);
    const storedMessages = testState.messages.filter((m) => m.conversationId === body.conversationId);
    expect(storedMessages.some((m) => m.role === "assistant" && m.content === "Mock assistant reply")).toBe(true);
  });

  it("uses saved prompt text and direct references on each turn without storing them in chat history", async () => {
    const data = { hotelId, authorId: userId };
    const reference = await prismaMock.prompt.create({
      data: { ...data, title: "Tone", body: "Use a warm tone." }
    });
    const primary = await prismaMock.prompt.create({
      data: {
        ...data, title: "Welcome", body: "Follow the hotel welcome policy.",
        references: { createMany: { data: [{ referencedPromptId: reference.id, position: 0 }] } }
      }
    });
    const send = (payload: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/chat",
      headers: { authorization: `Bearer ${userToken}` },
      payload: {
        messages: [{ role: "user", content: "Hello" }],
        knowledge: { enabled: false },
        ...payload
      }
    });

    const first = await send({ promptId: primary.id });
    expect(first.statusCode, first.body).toBe(200);
    const { conversationId } = first.json();
    expect(testState.conversations[0].promptId).toBe(primary.id);
    expect(mockChat.mock.lastCall?.[0].messages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("Primary prompt:\nFollow the hotel welcome policy.\n\nReferenced prompt 1:\nUse a warm tone.")
    });

    await prismaMock.prompt.update({ where: { id: reference.id }, data: { body: "Use a formal tone." } });
    const followUp = await send({ conversationId });
    expect(followUp.statusCode, followUp.body).toBe(200);
    expect(mockChat.mock.lastCall?.[0].messages[0].content).toContain("Use a formal tone.");
    const savedMessages = testState.messages.filter((message) => message.conversationId === conversationId);
    expect(savedMessages.filter((message) => message.role === "user").map((message) => message.content))
      .toEqual(["Hello", "Hello"]);
    for (const text of ["Follow the hotel welcome policy.", "Use a warm tone.", "Use a formal tone."]) {
      expect(JSON.stringify(savedMessages)).not.toContain(text);
      expect(first.body + followUp.body).not.toContain(text);
    }
  });

  it("continues an existing conversation", async () => {
    const conversation = createConversationRecord({
      hotelId,
      userId,
      title: "Existing",
      provider: "openai",
      model: "gpt-4o-mini"
    });
    createMessageRecord({
      conversationId: conversation.id,
      role: "user",
      content: "Earlier question"
    });

    const res = await app.inject({
      method: "POST",
      url: "/chat",
      headers: { authorization: `Bearer ${userToken}` },
      payload: {
        conversationId: conversation.id,
        messages: [{ role: "user", content: "Continue thread" }],
        knowledge: { enabled: false }
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversationId).toBe(conversation.id);
    expect(mockChat).toHaveBeenCalledTimes(1);
    const storedMessages = testState.messages.filter((m) => m.conversationId === conversation.id);
    // prior user message + new user message + assistant reply + summary memory message
    expect(storedMessages).toHaveLength(4);
  });

  it("deletes a conversation through chat routes", async () => {
    const chatRes = await app.inject({
      method: "POST",
      url: "/chat",
      headers: { authorization: `Bearer ${userToken}` },
      payload: {
        messages: [{ role: "user", content: "start" }],
        knowledge: { enabled: false }
      }
    });
    expect(chatRes.statusCode).toBe(200);
    const { conversationId } = chatRes.json();
    expect(testState.conversations.find((c) => c.id === conversationId)).toBeDefined();

    const deleteRes = await app.inject({
      method: "DELETE",
      url: `/conversations/${conversationId}`,
      headers: { authorization: `Bearer ${userToken}` }
    });

    expect(deleteRes.statusCode).toBe(200);
    expect(testState.conversations.find((c) => c.id === conversationId)).toBeUndefined();
    expect(testState.messages.some((m) => m.conversationId === conversationId)).toBe(false);
  });

  it("uses a selected image for vision, falls back to OCR for text models, and rejects foreign attachments", async () => {
    const uploadRoot = path.resolve("uploads", "conversations");
    await mkdir(uploadRoot, { recursive: true });
    const dir = await mkdtemp(path.join(uploadRoot, "vision-test-"));
    try {
      const conversation = createConversationRecord({ hotelId, userId });
      conversation.id = path.basename(dir);
      const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uQAAAAASUVORK5CYII=";
      const file = path.join(dir, "receipt.png");
      await writeFile(file, Buffer.from(base64, "base64"));
      const attachment = {
        id: "receipt", conversationId: conversation.id, userId, hotelId,
        mimeType: "image/png", originalName: "receipt.png",
        storagePath: path.relative(process.cwd(), file), extractedText: "Total: 20 EUR",
        visionSummary: "Receipt on a desk"
      };
      testState.conversationFiles.push(attachment, { ...attachment, id: "foreign", userId: "another-user" });

      const send = (model: string, attachmentIds = [attachment.id]) => app.inject({
        method: "POST",
        url: "/chat",
        headers: { authorization: `Bearer ${userToken}` },
        payload: {
          conversationId: conversation.id, model, attachmentIds,
          messages: [{ role: "user", content: "What is shown?" }],
          knowledge: { enabled: false }
        }
      });

      const rejected = await send("gpt-4o-mini", ["foreign"]);
      expect(rejected.statusCode).toBe(404);
      expect(mockChat).not.toHaveBeenCalled();

      const vision = await send("gpt-4o-mini");
      expect(vision.statusCode).toBe(200);
      expect(vision.json().attachments).toEqual([{ id: "receipt", mode: "image" }]);
      expect(mockChat).toHaveBeenLastCalledWith(expect.objectContaining({
        messages: expect.arrayContaining([{
          role: "user", content: "What is shown?", images: [{ mimeType: "image/png", base64 }]
        }])
      }));
      expect(JSON.stringify(testState.messages)).not.toContain(base64);

      const fallback = await send("gpt-3.5-turbo");
      expect(fallback.statusCode, fallback.body).toBe(200);
      expect(fallback.json().attachments).toEqual([{ id: "receipt", mode: "text" }]);
      expect(mockChat).toHaveBeenLastCalledWith(expect.objectContaining({
        messages: expect.arrayContaining([expect.objectContaining({
          role: "system", content: expect.stringContaining("Total: 20 EUR")
        })])
      }));
      expect(JSON.stringify(mockChat.mock.lastCall)).not.toContain(base64);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deletes a conversation with attachments and removes its uploaded file", async () => {
    const uploadRoot = path.resolve("uploads", "conversations");
    await mkdir(uploadRoot, { recursive: true });
    const dir = await mkdtemp(path.join(uploadRoot, "delete-test-"));
    try {
      const conversation = createConversationRecord({ hotelId, userId, title: "With attachments" });
      conversation.id = path.basename(dir);
      createMessageRecord({ conversationId: conversation.id, role: "user", content: "With a file" });
      const file = path.join(dir, "attachment.txt");
      await writeFile(file, "Attachment");
      testState.conversationFiles.push(
        { id: "attachment", conversationId: conversation.id, storagePath: path.relative(process.cwd(), file) },
        { id: "missing", conversationId: conversation.id, storagePath: path.relative(process.cwd(), path.join(dir, "missing.txt")) }
      );

      const response = await app.inject({
        method: "DELETE",
        url: `/conversations/${conversation.id}`,
        headers: { authorization: `Bearer ${userToken}` }
      });

      expect(response.statusCode).toBe(200);
      expect(testState.conversations).toHaveLength(0);
      expect(testState.messages).toHaveLength(0);
      expect(testState.conversationFiles).toHaveLength(0);
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("injects knowledge base context when enabled", async () => {
    const store = createVectorStore({ hotelId, openaiId: "vs_123" });
    const res = await app.inject({
      method: "POST",
      url: "/chat",
      headers: { authorization: `Bearer ${userToken}` },
      payload: {
        messages: [{ role: "user", content: "Where is breakfast served?" }],
        knowledge: { enabled: true }
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.knowledge).toEqual({ vectorStoreId: store.id, chunkCount: 1 });
    expect(mockSearchVectorStore).toHaveBeenCalled();
  });
});
