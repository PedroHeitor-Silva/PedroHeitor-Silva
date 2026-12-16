import { describe, expect, it } from "vitest";
import { DICT, detectLang, LANGS } from "../src/shared/i18n";

describe("i18n", () => {
  it("todos os idiomas têm as mesmas chaves e nenhuma vazia", () => {
    const base = Object.keys(DICT.pt).sort();
    for (const { code } of LANGS) {
      expect(Object.keys(DICT[code]).sort()).toEqual(base);
      for (const [k, v] of Object.entries(DICT[code])) if (typeof v === "string") expect(v.length, `${code}.${k}`).toBeGreaterThan(0);
      expect(Object.keys(DICT[code].region)).toEqual(["eu", "us"]);
      expect(Object.keys(DICT[code].kind)).toEqual(["first", "veterans"]);
    }
  });
  it("detecta idioma do aparelho", () => {
    expect(detectLang("pt-BR")).toBe("pt");
    expect(detectLang("en-US")).toBe("en");
    expect(detectLang("es-MX")).toBe("es");
    expect(detectLang("fr-FR")).toBe("pt");
  });
});
