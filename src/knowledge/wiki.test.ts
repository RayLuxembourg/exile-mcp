import { beforeEach, describe, expect, it, vi } from "vitest";
import { EXILE_MCP_USER_AGENT } from "../net/userAgent.js";
import { fetchPoe2dbModifiers, fetchPoe2dbPage } from "./poe2db.js";
import { clearPoe2WikiCache, fetchPoe2WikiSummary } from "./wiki.js";

function mockFetch(pages?: Record<string, unknown>) {
  return vi.fn(async (_url: string | URL | Request) => {
    const body = {
      query: {
        pages: pages ?? {
          "42": { pageid: 42, index: 1, title: "Spark", extract: "Spark fires projectiles." },
        },
      },
    };
    return { ok: true, status: 200, json: async () => body } as Response;
  });
}

describe("fetchPoe2WikiSummary", () => {
  beforeEach(() => clearPoe2WikiCache());

  it("uses one generator=search request with prop=extracts and sends the User-Agent", async () => {
    const f = mockFetch();
    const r = await fetchPoe2WikiSummary("Spark", { fetchImpl: f as unknown as typeof fetch });
    expect(r?.title).toBe("Spark");
    expect(r?.extract).toContain("projectiles");
    expect(r?.url).toBe("https://www.poe2wiki.net/wiki/Spark");
    expect(f).toHaveBeenCalledTimes(1);
    const url = String(f.mock.calls[0]![0]);
    expect(url).toContain("action=query");
    expect(url).toContain("generator=search");
    expect(url).toContain("gsrsearch=Spark");
    expect(url).toContain("prop=extracts");
    expect(url).not.toContain("list=search");
    const init = f.mock.calls[0]![1] as unknown as RequestInit;
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe(EXILE_MCP_USER_AGENT);
  });

  it("picks the lowest-index page with an extract when generator returns several", async () => {
    const f = mockFetch({
      "2": { index: 2, title: "Spark (support)", extract: "Support gem." },
      "1": { index: 1, title: "Spark", extract: "Spark fires projectiles." },
      "3": { index: 3, title: "Empty", extract: "   " },
    });
    const r = await fetchPoe2WikiSummary("Spark", { fetchImpl: f as unknown as typeof fetch });
    expect(f).toHaveBeenCalledTimes(1);
    expect(r?.title).toBe("Spark");
  });

  it("serves repeat queries from cache without another request", async () => {
    const f = mockFetch();
    await fetchPoe2WikiSummary("Spark", { fetchImpl: f as unknown as typeof fetch });
    await fetchPoe2WikiSummary("spark", { fetchImpl: f as unknown as typeof fetch });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("returns null on empty query, missing pages, HTTP 500, and timeout, never throws", async () => {
    const f = mockFetch();
    expect(await fetchPoe2WikiSummary("   ", { fetchImpl: f as unknown as typeof fetch })).toBeNull();
    expect(f).not.toHaveBeenCalled();

    const noPages = mockFetch({});
    expect(await fetchPoe2WikiSummary("nopages", { fetchImpl: noPages as unknown as typeof fetch })).toBeNull();

    const f500 = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as Response);
    expect(await fetchPoe2WikiSummary("x500", { fetchImpl: f500 as unknown as typeof fetch })).toBeNull();
    const slow = vi.fn(
      (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted")))),
    );
    expect(await fetchPoe2WikiSummary("slow", { fetchImpl: slow as unknown as typeof fetch, timeoutMs: 20 })).toBeNull();
  });
});

describe("poe2db.tw lookups", () => {
  const mod = (str: string, extra: object = {}) => ({ Name: "of Bameth", Level: "81", ModGenerationTypeID: "2", ModFamilyList: ["ChaosResistance"], DropChance: 250, str, mod_no: ["<span>Chaos</span>"], ...extra });
  const view = { baseitem: { cn: "Ring" }, normal: [mod("+(<b>24</b>&ndash;27)% to Chaos {Resistance}"), mod("+(20-23)% to Chaos Resistance", { Level: "68" })], corrupted: [mod("+(13-19)% to Chaos Resistance", { ModGenerationTypeID: "5" })] };
  const pages: Record<string, string> = {
    "https://poe2db.tw/us/Rings": `<script>new ModsView(${JSON.stringify(view)}); other({});</script>`,
    "https://poe2db.tw/us/Modifiers": '<script src="/js/poedb_header.abc1.js"></script>',
    "https://cdn.poe2db.tw/js/poedb_header.abc1.js": 'x="autocompletecb_us.def2.json"',
    "https://cdn.poe2db.tw/json/autocompletecb_us.def2.json": JSON.stringify([{ label: "Original Sin", value: "Original_Sin", desc: "Unique" }]),
    "https://poe2db.tw/us/Original_Sin": '<body><div class="newItemPopup"><div>Original Sin</div><div>+(17-23)% to Chaos Resistance</div></div><h5 class="card-header">Version history /1</h5><table><tr><td>1.0.0</td><td>Rebalanced</td></tr></table><footer></footer>',
  };
  const opts = () => ({ noCache: true, sleepImpl: async () => {}, fetchImpl: vi.fn(async (url: string) => new Response(pages[url] ?? "", { status: url in pages ? 200 : 404 })) as unknown as typeof fetch });

  it("lists an item type's modifiers from every source, best tier first", async () => {
    const r = await fetchPoe2dbModifiers({ item_type: "Ring", search: "chaos res" }, opts());
    expect(r).toMatchObject({ item_type: "Rings", total: 3, sources: { normal: 2, corrupted: 1 }, truncated: false });
    expect(r.modifiers[0]).toEqual({ text: "+(24-27)% to Chaos {Resistance}", name: "of Bameth", source: "normal", side: "suffix", item_level: 81, weight: 250, family: "ChaosResistance", tags: ["Chaos"] });
    expect((await fetchPoe2dbModifiers({ item_type: "rings", side: "suffix", item_level: 70 }, opts())).total).toBe(1);
    await expect(fetchPoe2dbModifiers({ item_type: "nonsense" }, opts())).rejects.toThrow(/no modifier table/);
  });

  it("reads any page by name", async () => {
    const r = await fetchPoe2dbPage({ name: "original sin" }, opts());
    expect(r).toMatchObject({ title: "Original Sin", category: "Unique", card: ["Original Sin", "+(17-23)% to Chaos Resistance"], sections: [{ title: "Version history /1", rows: ["1.0.0 | Rebalanced"] }], url: "https://poe2db.tw/us/Original_Sin" });
    await expect(fetchPoe2dbPage({ name: "no such page" }, opts())).rejects.toThrow(/no page/);
  });
});
