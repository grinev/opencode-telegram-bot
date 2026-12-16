import { afterEach, describe, expect, it, vi } from "vitest";
import { createV2OpencodeClient, type V2ClientExtension } from "../../../src/opencode/v2/client.js";
import { parseUsageLimits } from "../../../src/opencode/v2/usage.js";

const meter = { percent: 42.5, limited: false, resetsAt: 1_798_000_000_000 };
const go = { rolling: meter, weekly: meter, monthly: meter };

function createUsageClient() {
  return (
    createV2OpencodeClient({ baseUrl: "http://localhost:4096" }) as unknown as V2ClientExtension
  ).usage;
}

describe("OpenCode V2 usage client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("fetches each snapshot from the current URL and auth, with an optional directory", async () => {
    let active = { baseUrl: "http://localhost:4096/proxy", authorization: "Basic first" };
    const usage = (
      createV2OpencodeClient({
        get baseUrl() {
          return active.baseUrl;
        },
        get headers() {
          return { Authorization: active.authorization };
        },
      }) as unknown as V2ClientExtension
    ).usage;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: null }))
      .mockResolvedValueOnce(Response.json({ data: { workspace: { name: "Team" }, go } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(usage.limits()).resolves.toEqual({ data: null, error: undefined });
    active = { baseUrl: "http://localhost:49152/", authorization: "Basic second" };
    const directory = "D:\\Repo & café";
    await expect(usage.limits({ directory })).resolves.toEqual({
      data: { workspaceName: "Team", ...go },
      error: undefined,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL("http://localhost:4096/proxy/api/experimental/usage/limits"),
      {
        headers: { Authorization: "Basic first", "Cache-Control": "no-cache, no-store" },
        signal: expect.any(AbortSignal),
      },
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL(
        `http://localhost:49152/api/experimental/usage/limits?${new URLSearchParams({ "location[directory]": directory })}`,
      ),
      {
        headers: { Authorization: "Basic second", "Cache-Control": "no-cache, no-store" },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it.each([
    ["HTTP error", () => Promise.resolve(new Response(null, { status: 503 })), /HTTP 503/],
    ["network error", () => Promise.reject(new TypeError("fetch failed")), /fetch failed/],
    ["malformed JSON", () => Promise.resolve(new Response("{")), /JSON/],
    ["unusable payload", () => Promise.resolve(Response.json({})), /Invalid OpenCode usage data/],
  ] as const)("returns an error for %s", async (_case, fetchMock, error) => {
    vi.stubGlobal("fetch", fetchMock);
    const result = await createUsageClient().limits();
    expect(result.data).toBeUndefined();
    expect(result.error).toEqual(
      expect.objectContaining({ message: expect.stringMatching(error) }),
    );
  });

  it("uses a bounded timeout and reports a body read aborted by it as an error", async () => {
    const error = new DOMException("timed out", "TimeoutError");
    const signal = AbortSignal.abort(error);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(signal);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_input, options) => {
        expect(options?.signal).toBe(signal);
        const response = Response.json({ data: null });
        vi.spyOn(response, "json").mockRejectedValueOnce(options?.signal?.reason);
        return response;
      }),
    );

    await expect(createUsageClient().limits()).resolves.toEqual({ data: undefined, error });
    expect(timeout).toHaveBeenCalledWith(20_000);
  });
});

describe("OpenCode V2 usage mapping", () => {
  it("keeps only Go fields, excluding the usage URL, Zen budgets and extra fields", () => {
    expect(
      parseUsageLimits({
        location: { directory: "/project" },
        data: {
          workspace: { id: "ws-1", name: "Team", usageURL: "https://example.test/usage" },
          go: { ...go, rolling: { ...meter, limited: true, extra: 1 } },
          budgets: [],
          future: true,
        },
      }),
    ).toEqual({ workspaceName: "Team", ...go, rolling: { ...meter, limited: true } });
  });

  it("allows an unnamed workspace and returns null for no login or no Go", () => {
    expect(parseUsageLimits({ data: { workspace: {}, go } })).toEqual(go);
    expect(parseUsageLimits({ data: { go } })).toEqual(go);
    expect(parseUsageLimits({ data: null })).toBeNull();
    expect(parseUsageLimits({ data: { budgets: [] } })).toBeNull();
  });

  it.each([
    undefined,
    null,
    {},
    { ...meter, percent: 101 },
    { ...meter, limited: 1 },
    { ...meter, resetsAt: "1798000000000" },
  ])("rejects a malformed required meter (%j)", (weekly) => {
    expect(() => parseUsageLimits({ data: { workspace: {}, go: { ...go, weekly } } })).toThrow(
      "Invalid OpenCode usage meter",
    );
  });
});
