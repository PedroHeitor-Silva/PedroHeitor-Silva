import { describe, expect, it } from "vitest";
import { diffSnapshot, formatAge, trackKey } from "../src/shared/detect";
import type { ServerObservation } from "../src/shared/types";

const NOW = 1_800_000_000_000;
const obs = (id: number, ageMs: number, extra: Partial<ServerObservation> = {}): ServerObservation => ({
  region: "eu", kind: "first", id, name: `S${id}`, startedAt: NOW - ageMs, startedAtUncertaintyMs: 30_000, population: "Low", ...extra,
});

describe("diffSnapshot", () => {
  it("detecta servidor novo (≤ 5 min) e marca crítico quando < 1 min", () => {
    const r = diffSnapshot(new Map(), [obs(1, 20_000), obs(2, 200_000), obs(3, 3600_000)], NOW);
    expect(r.upserts).toHaveLength(3);
    expect(r.detections.map((d) => [d.server.id, d.priority])).toEqual([[1, "critical"], [2, "high"]]);
  });
  it("não notifica servidor antigo visto pela primeira vez (ex.: primeiro boot)", () => {
    const r = diffSnapshot(new Map(), [obs(9, 6 * 60_000)], NOW);
    expect(r.detections).toHaveLength(0);
    expect(r.upserts[0].notified).toBe(false);
  });
  it("não duplica: servidor já conhecido não gera nova detecção, mesmo com estimativa oscilando", () => {
    const known = new Map([[trackKey({ region: "eu", id: 1 }), { startedAt: NOW - 20_000, notified: true }]]);
    const r = diffSnapshot(known, [obs(1, 50_000)], NOW + 30_000);
    expect(r.detections).toHaveLength(0);
    expect(r.upserts).toHaveLength(0);
    expect(r.stillSeen).toEqual(["eu:1"]);
  });
  it("ID reutilizado dias depois é tratado como servidor novo", () => {
    const known = new Map([["eu:1", { startedAt: NOW - 8 * 86400_000, notified: true }]]);
    const r = diffSnapshot(known, [obs(1, 10_000)], NOW);
    expect(r.detections).toHaveLength(1);
  });
  it("mesma região+id repetido na mesma foto conta uma vez; regiões diferentes são servidores diferentes", () => {
    const r = diffSnapshot(new Map(), [obs(5, 1000), obs(5, 1000), obs(5, 1000, { region: "us" })], NOW);
    expect(r.detections).toHaveLength(2);
  });
  it("relógio adiantado da fonte não gera idade negativa", () => {
    const r = diffSnapshot(new Map(), [obs(7, -5000)], NOW);
    expect(r.detections[0].ageMs).toBe(0);
  });
});

it("formatAge", () => {
  expect(formatAge(32_000)).toBe("00:32");
  expect(formatAge(3 * 60_000 + 5000)).toBe("03:05");
  expect(formatAge(2 * 3600_000 + 7 * 60_000)).toBe("2h 07m");
  expect(formatAge(5 * 86400_000 + 4 * 3600_000)).toBe("5d 4h");
});
