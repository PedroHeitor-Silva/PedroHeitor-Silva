import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estimateStartedAt, parseOpenFor, parseRobRunDbLatest, parseRobRunDbMarkdown, parseWipeTime, ParseError } from "../src/shared/parse-robrundb";

const md = readFileSync(new URL("./fixtures/robrundb-servers.md", import.meta.url), "utf8");
const latest = JSON.parse(readFileSync(new URL("./fixtures/robrundb-latest.json", import.meta.url), "utf8"));
// fixture capturada em 2026-12-15 ~17:41 UTC
const NOW = Date.parse("2026-12-15T17:41:00Z");

describe("parseOpenFor", () => {
  it("lê minutos, horas e dias", () => {
    expect(parseOpenFor("4m")).toEqual({ minMs: 240_000, maxMs: 300_000 });
    expect(parseOpenFor("1h")).toEqual({ minMs: 3_600_000, maxMs: 7_200_000 });
    expect(parseOpenFor("5d 4h")).toEqual({ minMs: 5 * 86_400_000 + 4 * 3_600_000, maxMs: 5 * 86_400_000 + 5 * 3_600_000 });
    expect(parseOpenFor("now")).toEqual({ minMs: 0, maxMs: 60_000 });
    expect(parseOpenFor("0m")).toEqual({ minMs: 0, maxMs: 60_000 });
    expect(parseOpenFor("abc")).toBeNull();
    expect(parseOpenFor("4m extra")).toBeNull();
  });
});

describe("parseWipeTime", () => {
  it("interpreta UTC e escolhe o ano mais próximo", () => {
    expect(parseWipeTime("Dec 22, 5:36 PM", NOW)).toBe(Date.parse("2026-12-22T17:36:00Z"));
    expect(parseWipeTime("Dec 22, 12:05 AM", NOW)).toBe(Date.parse("2026-12-22T00:05:00Z"));
    expect(parseWipeTime("Jan 3, 12:10 PM", Date.parse("2026-12-30T00:00:00Z"))).toBe(Date.parse("2027-01-03T12:10:00Z"));
  });
});

describe("estimateStartedAt", () => {
  it("combina idade e horário de wipe com precisão < 1 min", () => {
    const now = Date.parse("2026-12-15T17:40:00Z");
    const e = estimateStartedAt("3m", "Dec 22, 5:36 PM", now)!;
    expect(Math.abs(e.startedAt - Date.parse("2026-12-15T17:36:43Z"))).toBeLessThan(60_000);
    expect(e.uncertaintyMs).toBeLessThanOrEqual(30_000);
  });
  it("aceita lista atrasada alguns minutos (o horário de wipe manda)", () => {
    const now = Date.parse("2026-12-15T17:41:00Z");
    const e = estimateStartedAt("21m", "Dec 22, 5:12 PM", now)!; // lista gerada ~7 min antes
    expect(Math.abs(e.startedAt - Date.parse("2026-12-15T17:12:09Z"))).toBeLessThan(60_000);
  });
  it("se a regra de 7 dias mudar, usa só a idade", () => {
    const now = Date.parse("2026-12-15T17:40:00Z");
    const e = estimateStartedAt("3m", "Dec 29, 5:36 PM", now)!; // wipe em 14 dias
    expect(e.startedAt).toBe(now - 210_000);
    expect(e.uncertaintyMs).toBe(30_000);
  });
});

describe("parseRobRunDbMarkdown", () => {
  const servers = parseRobRunDbMarkdown(md, NOW);
  it("lê os 4 blocos (região × tipo)", () => {
    const count = (r: string, k: string) => servers.filter((s) => s.region === r && s.kind === k).length;
    expect(count("eu", "first")).toBe(50);
    expect(count("eu", "veterans")).toBe(50);
    expect(count("us", "first")).toBe(50);
    expect(count("us", "veterans")).toBe(50);
  });
  it("extrai nome, id, lotação", () => {
    expect(servers[0]).toMatchObject({ region: "eu", kind: "first", id: 3627, name: "Coastal Ridge", population: "Medium" });
  });
  it("concorda com os timestamps exatos do JSON para servidores recentes (< 1 h) em ±90 s", () => {
    const exact = parseRobRunDbLatest(latest);
    let checked = 0;
    for (const e of exact) {
      const m = servers.find((s) => s.region === e.region && s.id === e.id);
      expect(m, `${e.region} ${e.id}`).toBeDefined();
      expect(m!.kind).toBe(e.kind);
      if (NOW - e.startedAt < 3600_000) {
        expect(Math.abs(m!.startedAt - e.startedAt)).toBeLessThan(90_000);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
  });
  it("falha alto se o layout mudar", () => {
    expect(() => parseRobRunDbMarkdown("# Server list\n\nnada aqui", NOW)).toThrow(ParseError);
    expect(() => parseRobRunDbMarkdown("<html>Just a moment...</html>", NOW)).toThrow(ParseError);
  });
});

describe("layout v2 (16/12/2026, uma linha por servidor)", () => {
  const md2 = readFileSync(new URL("./fixtures/robrundb-servers-v2.md", import.meta.url), "utf8");
  const now2 = Date.parse("2026-12-16T13:21:30Z"); // captura feita ~13:21 UTC
  const s2 = parseRobRunDbMarkdown(md2, now2);
  it("lê os 4 blocos com 60 servidores cada", () => {
    const count = (r: string, k: string) => s2.filter((s) => s.region === r && s.kind === k).length;
    expect([count("eu", "first"), count("eu", "veterans"), count("us", "first"), count("us", "veterans")]).toEqual([60, 60, 60, 60]);
  });
  it("extrai nome, id, lotação e abertura", () => {
    const x = s2.find((s) => s.id === 5453)!;
    expect(x).toMatchObject({ region: "eu", kind: "first", name: "Lone Tierra", population: "Large" });
    expect(Math.abs(x.startedAt - Date.parse("2026-12-16T12:55:30Z"))).toBeLessThanOrEqual(30_000);
    expect(s2.find((s) => s.id === 6515)).toMatchObject({ name: "Wild Desierto", population: "Medium" });
  });
});
