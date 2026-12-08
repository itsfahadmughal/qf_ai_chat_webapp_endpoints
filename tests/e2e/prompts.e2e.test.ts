import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { registerJWT } from "../../src/auth.js";
import {
  prismaMock,
  resetTestState,
  createHotel,
  createUser
} from "./mockPrisma.js";

vi.mock("../../src/db.js", () => ({
  prisma: prismaMock
}));

let app: FastifyInstance;
let token: string;
let hotelId: string;

async function buildServer() {
  const server = Fastify();
  await server.register(cors, { origin: true });
  await server.register(multipart);
  await registerJWT(server);
  const { promptRoutes } = await import("../../src/routes/prompts.js");
  await promptRoutes(server);
  await server.ready();
  return server;
}

describe("prompts e2e", () => {
  beforeEach(async () => {
    resetTestState();
    const hotel = createHotel({ name: "Prompt Hotel" });
    const user = createUser({ email: "author@example.com", hotelId: hotel.id, role: "author" });
    hotelId = hotel.id;
    app = await buildServer();
    token = app.jwt.sign({ id: user.id, email: user.email, role: "author" });
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it("creates and lists prompt categories", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: "/prompt-categories",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "FAQ" }
    });
    expect(createRes.statusCode).toBe(200);

    const listRes = await app.inject({
      method: "GET",
      url: "/prompt-categories",
      headers: { authorization: `Bearer ${token}` }
    });
    expect(listRes.statusCode).toBe(200);
    const categories = listRes.json();
    expect(categories).toHaveLength(1);
    expect(categories[0].name).toBe("FAQ");
  });

  it("creates a prompt and returns it in listings", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: "/prompts",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        title: "Welcome email",
        body: "Draft a warm welcome email for new guests"
      }
    });
    expect(createRes.statusCode).toBe(200);
    const prompt = createRes.json();
    expect(prompt.title).toBe("Welcome email");
    expect(prompt.referencedPromptIds).toEqual([]);

    const listRes = await app.inject({
      method: "GET",
      url: "/prompts",
      headers: { authorization: `Bearer ${token}` }
    });
    const prompts = listRes.json();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].title).toBe("Welcome email");
    expect(prompts[0].referencedPromptIds).toEqual([]);
  });

  it("creates and edits ordered prompt references without changing prompt text", async () => {
    const headers = { authorization: `Bearer ${token}` };
    const create = (title: string, referencedPromptIds?: string[]) => app.inject({
      method: "POST",
      url: "/prompts",
      headers,
      payload: { title, body: `Text for ${title}`, referencedPromptIds }
    });

    const first = (await create("Refund policy")).json();
    const second = (await create("Brand tone")).json();
    const created = await create("Guest reply", [second.id, first.id, second.id]);
    expect(created.statusCode).toBe(200);
    const prompt = created.json();
    const url = `/prompts/${prompt.id}`;
    const fetchPrompt = async () => (await app.inject({ method: "GET", url, headers })).json();
    const edit = (payload: Record<string, unknown>) => app.inject({ method: "PATCH", url, headers, payload });

    expect(prompt.referencedPromptIds).toEqual([second.id, first.id]);
    expect((await fetchPrompt()).referencedPromptIds).toEqual([second.id, first.id]);
    const list = (await app.inject({ method: "GET", url: "/prompts", headers })).json();
    expect(list.find((item: { id: string }) => item.id === prompt.id).referencedPromptIds)
      .toEqual([second.id, first.id]);

    const renamed = await edit({ title: "Guest follow-up" });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().referencedPromptIds).toEqual([second.id, first.id]);
    const replacement = await edit({ referencedPromptIds: [first.id, second.id] });
    expect(replacement.statusCode).toBe(200);
    expect(replacement.json().referencedPromptIds).toEqual([first.id, second.id]);
    expect((await edit({ referencedPromptIds: [prompt.id] })).statusCode).toBe(400);

    const deleted = await app.inject({ method: "DELETE", url: `/prompts/${first.id}`, headers });
    expect(deleted.statusCode).toBe(200);
    expect((await fetchPrompt()).referencedPromptIds).toEqual([second.id]);
    expect((await edit({ referencedPromptIds: [] })).statusCode).toBe(200);
    expect(await fetchPrompt()).toMatchObject({ body: "Text for Guest reply", referencedPromptIds: [] });
  });

  it("rejects nonexistent and cross-hotel references", async () => {
    const foreignHotel = createHotel({ name: "Other hotel" });
    const foreignAuthor = createUser({ email: "foreign@example.com", hotelId: foreignHotel.id, role: "author" });
    const foreign = await prismaMock.prompt.create({
      data: { hotelId: foreignHotel.id, authorId: foreignAuthor.id, title: "Private", body: "Private" }
    });
    for (const id of ["missing", foreign.id]) {
      const response = await app.inject({
        method: "POST",
        url: "/prompts",
        headers: { authorization: `Bearer ${token}` },
        payload: { title: "Invalid references", body: "Text", referencedPromptIds: [id] }
      });
      expect(response.statusCode).toBe(400);
    }
  });
});
