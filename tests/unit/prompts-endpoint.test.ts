import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { registerJWT } from "../../src/auth.js";

const prismaMock = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  prompt: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  },
  promptCategory: { findFirst: vi.fn(), upsert: vi.fn() },
  promptFeedback: { findMany: vi.fn() },
  promptUsage: { create: vi.fn(), groupBy: vi.fn() }
}));

vi.mock("../../src/db.js", () => ({
  prisma: prismaMock
}));

const HOTEL_ID = "hotel-1";

let app: FastifyInstance;

async function buildServer() {
  const server = Fastify();
  await registerJWT(server);
  const { promptRoutes } = await import("../../src/routes/prompts.js");
  await promptRoutes(server);
  await server.ready();
  return server;
}

function tokenFor(role: "author" | "reader", id = `${role}-1`) {
  return app.jwt.sign({ id, email: `${id}@example.com`, role });
}

function stubHotelUser(
  role: "author" | "reader",
  id = `${role}-1`,
  hotelId = HOTEL_ID
) {
  prismaMock.user.findUnique.mockResolvedValue({
    id,
    email: `${id}@example.com`,
    role,
    hotelId,
    hotel: { id: hotelId, name: "Harbour Hotel", isActive: true }
  });
}

describe("prompts route (unit)", () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    app = await buildServer();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it("GET /prompts scopes the query to the caller's hotel, hides archived prompts by default and derives usage tags", async () => {
    stubHotelUser("author", "author-1");
    prismaMock.prompt.findMany.mockResolvedValue([
      { id: "p1", title: "Welcome", body: "Welcome text", references: [] },
      { id: "p2", title: "Upsell", body: "Upsell text", references: [] }
    ]);
    prismaMock.promptFeedback.findMany.mockResolvedValue([
      { promptId: "p1", feedbackScore: 90, reaction: "like" },
      { promptId: "p1", feedbackScore: 70, reaction: "like" },
      { promptId: "p1", feedbackScore: 20, reaction: "dislike" }
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/prompts?search=welcome",
      headers: { authorization: `Bearer ${tokenFor("author", "author-1")}` }
    });

    expect(res.statusCode).toBe(200);
    const where = prismaMock.prompt.findMany.mock.calls[0][0].where;
    expect(where.hotelId).toBe(HOTEL_ID);
    expect(where.archived).toBe(false);
    expect(where.AND).toEqual([
      {
        OR: [
          { title: { contains: "welcome", mode: "insensitive" } },
          { body: { contains: "welcome", mode: "insensitive" } },
          { tags: { has: "welcome" } }
        ]
      }
    ]);

    const body = res.json();
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({
      id: "p1",
      feedbackCount: 3,
      usageTag: "mostly used",
      referencedPromptIds: []
    });
    expect(body[1]).toMatchObject({
      id: "p2",
      feedbackCount: 0,
      usageTag: "saved",
      referencedPromptIds: []
    });
  });

  it("GET /prompts includes archived prompts only when explicitly requested", async () => {
    stubHotelUser("author", "author-1");
    prismaMock.prompt.findMany.mockResolvedValue([]);

    const res = await app.inject({
      method: "GET",
      url: "/prompts?archived=true",
      headers: { authorization: `Bearer ${tokenFor("author", "author-1")}` }
    });

    expect(res.statusCode).toBe(200);
    expect(prismaMock.prompt.findMany.mock.calls[0][0].where).toMatchObject({
      hotelId: HOTEL_ID,
      archived: true
    });
    expect(prismaMock.promptFeedback.findMany).not.toHaveBeenCalled();
    expect(res.json()).toEqual([]);
  });

  it("GET /prompts/:id returns 404 when the prompt is not in the caller's hotel", async () => {
    stubHotelUser("reader", "reader-1");
    prismaMock.prompt.findFirst.mockResolvedValue(null);

    const res = await app.inject({
      method: "GET",
      url: "/prompts/p-other",
      headers: { authorization: `Bearer ${tokenFor("reader", "reader-1")}` }
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Not found" });
    expect(prismaMock.prompt.findFirst.mock.calls[0][0].where).toEqual({
      id: "p-other",
      hotelId: HOTEL_ID
    });
  });

  it("POST /prompts rejects readers before touching the database", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/prompts",
      headers: { authorization: `Bearer ${tokenFor("reader", "reader-1")}` },
      payload: { title: "Nope", body: "Body" }
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "Only authors can modify prompts" });
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.prompt.create).not.toHaveBeenCalled();
  });

  it("POST /prompts deduplicates and orders referenced prompt ids before creating", async () => {
    stubHotelUser("author", "author-1");
    prismaMock.prompt.findMany.mockResolvedValue([{ id: "r1" }, { id: "r2" }]);
    prismaMock.prompt.create.mockImplementation(async ({ data }: any) => ({
      id: "new-prompt",
      ...data,
      references: (data.references?.createMany?.data ?? []).map((row: any) => ({
        referencedPromptId: row.referencedPromptId
      }))
    }));

    const res = await app.inject({
      method: "POST",
      url: "/prompts",
      headers: { authorization: `Bearer ${tokenFor("author", "author-1")}` },
      payload: {
        title: "Reply",
        body: "Body",
        referencedPromptIds: ["r2", "r1", "r2"]
      }
    });

    expect(res.statusCode, res.body).toBe(200);
    const data = prismaMock.prompt.create.mock.calls[0][0].data;
    expect(data.hotelId).toBe(HOTEL_ID);
    expect(data.authorId).toBe("author-1");
    expect(data.references).toEqual({
      createMany: {
        data: [
          { referencedPromptId: "r2", position: 0 },
          { referencedPromptId: "r1", position: 1 }
        ]
      }
    });
    expect(res.json().referencedPromptIds).toEqual(["r2", "r1"]);
  });

  it("PATCH /prompts/:id forbids authors who do not own the prompt", async () => {
    stubHotelUser("author", "author-1");
    prismaMock.prompt.findFirst.mockResolvedValue({
      id: "p1",
      hotelId: HOTEL_ID,
      authorId: "other-author"
    });

    const res = await app.inject({
      method: "PATCH",
      url: "/prompts/p1",
      headers: { authorization: `Bearer ${tokenFor("author", "author-1")}` },
      payload: { title: "Hijacked" }
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "Only the creator can update this prompt" });
    expect(prismaMock.prompt.findFirst.mock.calls[0][0].where).toEqual({
      id: "p1",
      hotelId: HOTEL_ID
    });
    expect(prismaMock.prompt.update).not.toHaveBeenCalled();
  });

  it("PATCH /prompts/:id rejects an empty update payload", async () => {
    stubHotelUser("author", "author-1");
    prismaMock.prompt.findFirst.mockResolvedValue({
      id: "p1",
      hotelId: HOTEL_ID,
      authorId: "author-1"
    });

    const res = await app.inject({
      method: "PATCH",
      url: "/prompts/p1",
      headers: { authorization: `Bearer ${tokenFor("author", "author-1")}` },
      payload: {}
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "No fields to update" });
    expect(prismaMock.prompt.update).not.toHaveBeenCalled();
  });
});
