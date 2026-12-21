import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type * as http from "node:http";
import express, { type Express } from "express";
import request from "supertest";

type MockRequestHandler = (
  options: http.RequestOptions,
  cb: (
    res: EventEmitter & {
      statusCode?: number;
      headers: Record<string, string>;
      destroy: ReturnType<typeof vi.fn>;
    },
  ) => void,
) => EventEmitter & {
  end: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const mockHttpRequest = vi.fn<MockRequestHandler>();
const mockHttpsRequest = vi.fn<MockRequestHandler>();

vi.mock("http", async (importOriginal) => {
  const real = await importOriginal<typeof import("http")>();
  return {
    ...real,
    request: (...args: Parameters<MockRequestHandler>) =>
      mockHttpRequest(...args),
  };
});

vi.mock("https", async (importOriginal) => {
  const real = await importOriginal<typeof import("https")>();
  return {
    ...real,
    request: (...args: Parameters<MockRequestHandler>) =>
      mockHttpsRequest(...args),
  };
});

vi.mock("@workspace/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@workspace/db")>();
  return {
    ...real,
    db: {},
  };
});

vi.mock("../middleware/auth", () => ({
  requireAuth: (
    req: { session?: { userId?: number } },
    _res: unknown,
    next: () => void,
  ) => {
    req.session = { userId: 1 };
    next();
  },
}));

vi.mock("../middleware/owner", () => ({
  requireOwner: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("../lib/bucket-provisioning", () => ({
  provisionAllBuckets: vi.fn(),
}));

vi.mock("../lib/comm-check-scheduler", () => ({
  runDailyCommCheck: vi.fn(),
  runPhoneCommCheck: vi.fn(),
  runChannelCheck: vi.fn(),
  getEffectiveDateString: vi.fn(),
  getEffectiveTimezone: vi.fn(),
  isFullCommCheckSuccessful: vi.fn(),
}));

import hubRouter from "./hub";

function createFakeReq() {
  const req = new EventEmitter() as EventEmitter & {
    end: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  };
  req.end = vi.fn();
  req.destroy = vi.fn();
  return req;
}

function createFakeRes(
  statusCode: number,
  headers: Record<string, string> = {},
) {
  const res = new EventEmitter() as EventEmitter & {
    statusCode: number;
    headers: Record<string, string>;
    destroy: ReturnType<typeof vi.fn>;
  };
  res.statusCode = statusCode;
  res.headers = headers;
  res.destroy = vi.fn();
  return res;
}

function buildApp(): Express {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, ReturnType<typeof vi.fn>> }).log =
      {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
    next();
  });
  app.use("/api", hubRouter);
  return app;
}

describe("GET /api/hub/rss", () => {
  const app = buildApp();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::7f00:1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://127.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
  ])("returns 400 and never connects for SSRF target %s", async (target) => {
    const res = await request(app).get("/api/hub/rss").query({ url: target });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Internal addresses are not allowed");
    expect(mockHttpRequest).not.toHaveBeenCalled();
    expect(mockHttpsRequest).not.toHaveBeenCalled();
  });

  it("returns 413 and destroys stream when chunked response exceeds 2 MB without Content-Length", async () => {
    const capturedRes = createFakeRes(200, {}); // intentionally omits Content-Length
    mockHttpsRequest.mockImplementationOnce((_options, cb) => {
      const req = createFakeReq();
      queueMicrotask(() => {
        cb(capturedRes);
        const chunk = Buffer.alloc(1024 * 1024, 0x78); // 1 MB
        capturedRes.emit("data", chunk);
        capturedRes.emit("data", chunk);
        capturedRes.emit("data", Buffer.from("overflow")); // crosses 2 MB
      });
      return req;
    });

    const res = await request(app)
      .get("/api/hub/rss")
      .query({ url: "https://feeds.example.com/giant.xml" });

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too large/i);
    expect(capturedRes.destroy).toHaveBeenCalledTimes(1);
  });

  it("returns 200 with parsed items for a valid RSS feed", async () => {
    const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Household News</title>
          <item>
            <title>First Post</title>
            <link>https://feeds.example.com/1</link>
            <description>Hello world</description>
            <pubDate>Sun, 20 Dec 2026 12:00:00 GMT</pubDate>
          </item>
        </channel>
      </rss>`;

    mockHttpsRequest.mockImplementationOnce((_options, cb) => {
      const req = createFakeReq();
      const res = createFakeRes(200, {});
      queueMicrotask(() => {
        cb(res);
        res.emit("data", Buffer.from(sampleRss));
        res.emit("end");
      });
      return req;
    });

    const res = await request(app)
      .get("/api/hub/rss")
      .query({ url: "https://feeds.example.com/rss.xml" });

    expect(res.status).toBe(200);
    expect(res.body.feedTitle).toBe("Household News");
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].title).toBe("First Post");
  });
});
