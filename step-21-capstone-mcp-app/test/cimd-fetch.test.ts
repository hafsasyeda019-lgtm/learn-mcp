// The fetcher for Client ID Metadata Documents must never follow a redirect
// (a redirect could lead the server somewhere the URL check never saw), but
// must let 304 Not Modified through, because Better Auth revalidates a cached
// document with If-None-Match. fetch() is replaced with a stub, so no real
// network call is made.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

const URL_OK = "https://app.example.com/oauth/client.json";

function stubFetch(response: Response) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

afterEach(() => vi.restoreAllMocks());

describe("fetchClientMetadataResource", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      stubFetch(new Response(null, { status, headers: { Location: "https://elsewhere.example/" } }));
      await expect(fetchClientMetadataResource(URL_OK)).rejects.toThrow(/redirect/);
    });
  }

  it("asks fetch() not to follow redirects itself", async () => {
    const spy = stubFetch(Response.json({ client_name: "x" }));
    await fetchClientMetadataResource(URL_OK);
    expect(spy.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it("lets 304 Not Modified through for cache revalidation", async () => {
    stubFetch(new Response(null, { status: 304 }));
    const response = await fetchClientMetadataResource(URL_OK, { headers: { "If-None-Match": '"abc"' } });
    expect(response.status).toBe(304);
  });

  it("returns a normal 200 document", async () => {
    stubFetch(Response.json({ client_name: "Test app", redirect_uris: ["https://app.example.com/cb"] }));
    const response = await fetchClientMetadataResource(URL_OK);
    expect((await response.json<any>()).client_name).toBe("Test app");
  });

  it("refuses http and IP-address hosts before fetching", async () => {
    const spy = stubFetch(Response.json({}));
    await expect(fetchClientMetadataResource("http://app.example.com/c.json")).rejects.toThrow(/https/);
    await expect(fetchClientMetadataResource("https://10.0.0.1/c.json")).rejects.toThrow(/IP address/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses a document over 64 KB", async () => {
    stubFetch(new Response("x".repeat(70 * 1024), { status: 200 }));
    await expect(fetchClientMetadataResource(URL_OK)).rejects.toThrow(/too large/);
  });
});
