import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { makeEagerSelectBuilder } from "../../test-helpers/db-mock";

vi.mock("../../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const selectQueue: unknown[][] = [];
const insert = vi.fn(() => ({
  values: () => ({ onConflictDoNothing: () => Promise.resolve([]) }),
}));
const update = vi.fn(() => ({
  set: () => ({ where: () => ({ returning: () => Promise.resolve([{}]) }) }),
}));

vi.mock("@workspace/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@workspace/db")>()),
  db: { select: () => makeEagerSelectBuilder(selectQueue), insert, update },
}));

const { default: messagesRouter } = await import("./messages");
const { default: typingRouter } = await import("./typing");

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  Object.assign(req, {
    session: { userId: Number(req.header("x-user") ?? 1) },
  });
  next();
});
app.use(messagesRouter);
app.use(typingRouter);

const message = [{ id: 5, conversationId: 9 }];
const member = [{ id: 1 }];

beforeEach(() => {
  selectQueue.length = 0;
  vi.clearAllMocks();
});

describe("messenger membership checks", () => {
  it("refuses a read receipt from a non-participant", async () => {
    selectQueue.push(message, []);
    const res = await request(app).post("/messages/5/read");
    expect(res.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses a reaction from a non-participant", async () => {
    selectQueue.push(message, []);
    const res = await request(app)
      .post("/messages/5/reactions")
      .send({ emoji: "👍" });
    expect(res.status).toBe(403);
    expect(insert).not.toHaveBeenCalled();
  });

  it("accepts a reaction from a participant", async () => {
    selectQueue.push(message, member);
    const res = await request(app)
      .post("/messages/5/reactions")
      .send({ emoji: "👍" });
    expect(res.status).toBe(204);
    expect(insert).toHaveBeenCalledOnce();
  });

  it("refuses a typing ping from a non-participant", async () => {
    selectQueue.push([]);
    const res = await request(app).post("/conversations/9/typing");
    expect(res.status).toBe(403);
  });

  it("only shows who is typing to participants", async () => {
    // user 2 is a participant and starts typing (name lookup follows the check)
    selectQueue.push(member, [{ displayName: "Sam" }]);
    await request(app).post("/conversations/7/typing").set("x-user", "2");

    selectQueue.push([]);
    expect((await request(app).get("/conversations/7/typing")).status).toBe(
      403,
    );
    selectQueue.push(member);
    const res = await request(app).get("/conversations/7/typing");
    expect(res.body).toEqual({ typing: [{ userId: 2, displayName: "Sam" }] });
  });
});
