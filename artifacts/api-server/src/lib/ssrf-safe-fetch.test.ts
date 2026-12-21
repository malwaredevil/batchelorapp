import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type * as http from "node:http";

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

const mockDnsLookup =
  vi.fn<(hostname: string, options: unknown, cb: LookupCallback) => void>();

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

vi.mock("dns", () => ({
  lookup: (...args: [string, unknown, LookupCallback]) =>
    mockDnsLookup(...args),
}));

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

import {
  isPrivateAddress,
  assertSsrfSafe,
  assertSsrfSafeDns,
  fetchTextSafe,
  SsrfBlockedError,
  FetchTooLargeError,
  FetchTimeoutError,
} from "./ssrf-safe-fetch";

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

describe("ssrf-safe-fetch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("isPrivateAddress", () => {
    it("blocks IPv4-mapped IPv6 addresses in hex and dotted-decimal forms", () => {
      // Hex IPv4-mapped loopback (127.0.0.1) and cloud metadata (169.254.169.254)
      expect(isPrivateAddress("::ffff:7f00:1", 6)).toBe(true);
      expect(isPrivateAddress("::ffff:a9fe:a9fe", 6)).toBe(true);
      expect(isPrivateAddress("::ffff:0a00:0001", 6)).toBe(true);
      expect(isPrivateAddress("::ffff:c0a8:0101", 6)).toBe(true);
      // Dotted-decimal IPv4-mapped forms
      expect(isPrivateAddress("::ffff:127.0.0.1", 6)).toBe(true);
      expect(isPrivateAddress("::ffff:169.254.169.254", 6)).toBe(true);
      // Auto-detected family
      expect(isPrivateAddress("::ffff:7f00:1")).toBe(true);
      expect(isPrivateAddress("::ffff:a9fe:a9fe")).toBe(true);
      expect(isPrivateAddress("::ffff:127.0.0.1")).toBe(true);
    });

    it("blocks IPv4-compatible, IPv4-translated, and NAT64 IPv6 ranges", () => {
      // Deprecated IPv4-compatible (::/96)
      expect(isPrivateAddress("::7f00:1", 6)).toBe(true);
      expect(isPrivateAddress("::127.0.0.1", 6)).toBe(true);
      expect(isPrivateAddress("::a9fe:a9fe", 6)).toBe(true);
      // IPv4-translated (::ffff:0:0:0/96)
      expect(isPrivateAddress("::ffff:0:7f00:1", 6)).toBe(true);
      // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48)
      expect(isPrivateAddress("64:ff9b::7f00:1", 6)).toBe(true);
      expect(isPrivateAddress("64:ff9b::127.0.0.1", 6)).toBe(true);
      expect(isPrivateAddress("64:ff9b:1::1", 6)).toBe(true);
    });

    it("blocks standard private/loopback/link-local IPv4 and IPv6 addresses", () => {
      expect(isPrivateAddress("127.0.0.1", 4)).toBe(true);
      expect(isPrivateAddress("10.0.0.1", 4)).toBe(true);
      expect(isPrivateAddress("169.254.169.254", 4)).toBe(true);
      expect(isPrivateAddress("172.16.0.1", 4)).toBe(true);
      expect(isPrivateAddress("192.168.1.1", 4)).toBe(true);
      expect(isPrivateAddress("0.0.0.0", 4)).toBe(true);
      expect(isPrivateAddress("100.64.0.1", 4)).toBe(true);
      expect(isPrivateAddress("::", 6)).toBe(true);
      expect(isPrivateAddress("::1", 6)).toBe(true);
      expect(isPrivateAddress("fc00::1", 6)).toBe(true);
      expect(isPrivateAddress("fd12::1", 6)).toBe(true);
      expect(isPrivateAddress("fe80::1", 6)).toBe(true);
      expect(isPrivateAddress("ff02::1", 6)).toBe(true);
      expect(isPrivateAddress("not-an-ip")).toBe(true);
    });

    it("allows public IPv4 and IPv6 addresses", () => {
      expect(isPrivateAddress("93.184.216.34", 4)).toBe(false);
      expect(isPrivateAddress("8.8.8.8", 4)).toBe(false);
      expect(isPrivateAddress("2606:2800:220:1:248:1893:25c8:1946", 6)).toBe(
        false,
      );
    });
  });

  describe("assertSsrfSafe", () => {
    it.each([
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::7f00:1]/",
      "http://[64:ff9b::7f00:1]/",
      "http://127.0.0.1/",
      "http://169.254.169.254/",
      "http://localhost/",
    ])("throws SsrfBlockedError for %s", (urlStr) => {
      expect(() => assertSsrfSafe(new URL(urlStr))).toThrow(SsrfBlockedError);
    });

    it("allows public hostnames", () => {
      expect(() =>
        assertSsrfSafe(new URL("https://feeds.example.com/rss.xml")),
      ).not.toThrow();
    });
  });

  describe("assertSsrfSafeDns", () => {
    it("blocks hostnames whose AAAA record is a hex IPv4-mapped address", async () => {
      mockDnsLookup.mockImplementationOnce((_host, _opts, cb) => {
        cb(null, [{ address: "::ffff:7f00:1", family: 6 }]);
      });
      await expect(assertSsrfSafeDns("attacker.example")).rejects.toThrow(
        /private\/reserved/,
      );

      mockDnsLookup.mockImplementationOnce((_host, _opts, cb) => {
        cb(null, [{ address: "::ffff:a9fe:a9fe", family: 6 }]);
      });
      await expect(assertSsrfSafeDns("imds.attacker.example")).rejects.toThrow(
        /private\/reserved/,
      );
    });

    it("allows hostnames resolving to public addresses", async () => {
      mockDnsLookup.mockImplementationOnce((_host, _opts, cb) => {
        cb(null, [{ address: "93.184.216.34", family: 4 }]);
      });
      await expect(
        assertSsrfSafeDns("feeds.example.com"),
      ).resolves.toBeUndefined();
    });
  });

  describe("fetchTextSafe", () => {
    it("rejects IPv4-mapped IPv6 literals without opening any connection", async () => {
      for (const target of [
        "http://[::ffff:7f00:1]/",
        "http://[::ffff:a9fe:a9fe]/",
        "http://[::ffff:127.0.0.1]/",
      ]) {
        await expect(fetchTextSafe(target)).rejects.toThrow(SsrfBlockedError);
      }
      expect(mockHttpRequest).not.toHaveBeenCalled();
      expect(mockHttpsRequest).not.toHaveBeenCalled();
    });

    it("rejects DNS AAAA responses returning hex IPv4-mapped addresses via safeLookup", async () => {
      mockDnsLookup.mockImplementationOnce((_host, _opts, cb) => {
        cb(null, [{ address: "::ffff:7f00:1", family: 6 }]);
      });

      mockHttpsRequest.mockImplementationOnce((options) => {
        const req = createFakeReq();
        queueMicrotask(() => {
          const lookup = options.lookup as (
            hostname: string,
            opts: { all?: boolean },
            cb: LookupCallback,
          ) => void;
          lookup(options.hostname ?? "", { all: true }, (err) => {
            if (err) req.emit("error", err);
          });
        });
        return req;
      });

      await expect(
        fetchTextSafe("https://attacker.example/feed.xml"),
      ).rejects.toThrow(SsrfBlockedError);
    });

    it("blocks redirects to IPv4-mapped IPv6 addresses", async () => {
      mockHttpsRequest.mockImplementationOnce((_options, cb) => {
        const req = createFakeReq();
        const res = createFakeRes(302, {
          location: "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
        });
        queueMicrotask(() => cb(res));
        return req;
      });

      await expect(
        fetchTextSafe("https://feeds.example.com/redirect"),
      ).rejects.toThrow(SsrfBlockedError);
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("rejects immediately when Content-Length exceeds maxBytes", async () => {
      const capturedRes = createFakeRes(200, { "content-length": "5000" });
      mockHttpsRequest.mockImplementationOnce((_options, cb) => {
        const req = createFakeReq();
        queueMicrotask(() => cb(capturedRes));
        return req;
      });

      await expect(
        fetchTextSafe("https://feeds.example.com/huge.xml", { maxBytes: 1024 }),
      ).rejects.toThrow(FetchTooLargeError);
      expect(capturedRes.destroy).toHaveBeenCalledTimes(1);
    });

    it("cancels and rejects chunked streams immediately once bytes exceed maxBytes", async () => {
      const capturedReq = createFakeReq();
      const capturedRes = createFakeRes(200, {}); // no Content-Length

      mockHttpsRequest.mockImplementationOnce((_options, cb) => {
        queueMicrotask(() => {
          cb(capturedRes);
          capturedRes.emit("data", Buffer.alloc(600, 0x61));
          capturedRes.emit("data", Buffer.alloc(600, 0x62)); // crosses 1024
          // Subsequent chunks must not be buffered or cause errors
          capturedRes.emit("data", Buffer.alloc(10_000, 0x63));
        });
        return capturedReq;
      });

      await expect(
        fetchTextSafe("https://feeds.example.com/stream.xml", {
          maxBytes: 1024,
        }),
      ).rejects.toThrow(FetchTooLargeError);
      expect(capturedRes.destroy).toHaveBeenCalledTimes(1);
      expect(capturedReq.destroy).toHaveBeenCalledTimes(1);
    });

    it("enforces the abort deadline through body consumption after headers arrive", async () => {
      const capturedReq = createFakeReq();
      const capturedRes = createFakeRes(200, {});

      mockHttpsRequest.mockImplementationOnce((_options, cb) => {
        // Headers arrive immediately, partial chunk sent, then server stalls forever
        queueMicrotask(() => {
          cb(capturedRes);
          capturedRes.emit("data", Buffer.from("<rss><channel>"));
        });
        return capturedReq;
      });

      await expect(
        fetchTextSafe("https://feeds.example.com/slow.xml", {
          timeoutMs: 50,
          maxBytes: 1024,
        }),
      ).rejects.toThrow(FetchTimeoutError);
      expect(capturedRes.destroy).toHaveBeenCalledTimes(1);
      expect(capturedReq.destroy).toHaveBeenCalledTimes(1);
    });

    it("returns decoded UTF-8 body when response is within limits", async () => {
      const xml = "<rss><channel><title>Test</title></channel></rss>";
      mockHttpsRequest.mockImplementationOnce((_options, cb) => {
        const req = createFakeReq();
        const res = createFakeRes(200, {});
        queueMicrotask(() => {
          cb(res);
          res.emit("data", Buffer.from(xml.slice(0, 15)));
          res.emit("data", Buffer.from(xml.slice(15)));
          res.emit("end");
        });
        return req;
      });

      const result = await fetchTextSafe("https://feeds.example.com/rss.xml", {
        maxBytes: 1024,
        timeoutMs: 1000,
      });
      expect(result.body).toBe(xml);
      expect(result.statusCode).toBe(200);
    });
  });
});
