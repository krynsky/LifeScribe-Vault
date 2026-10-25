import { afterEach, describe, expect, it, vi } from "vitest";
import { deepClone } from "./deepClone";
import { installPolyfills } from "../polyfills";
import { rebaseCustomPack } from "./packRebase";
import basePackJson from "../../src-tauri/resources/packs/default-pack.json";
import type { FormPack } from "./formModel";

describe("deepClone", () => {
  it("copies nested objects and arrays without sharing references", () => {
    const source = { a: [1, { b: "x" }], c: { d: null, e: undefined, f: false } };
    const copy = deepClone(source);
    expect(copy).toEqual(source);
    expect(copy).not.toBe(source);
    expect(copy.a).not.toBe(source.a);
    expect(copy.a[1]).not.toBe(source.a[1]);
    (copy.a[1] as { b: string }).b = "changed";
    expect((source.a[1] as { b: string }).b).toBe("x");
    expect("e" in copy.c).toBe(true);
  });

  it("copies Dates, Maps, Sets and RegExps as their own instances", () => {
    const date = new Date("2026-01-02T03:04:05.000Z");
    const source = {
      date,
      map: new Map<string, unknown>([["k", { n: 1 }]]),
      set: new Set([1, 2]),
      re: /a+/gi,
    };
    const copy = deepClone(source);
    expect(copy.date).toBeInstanceOf(Date);
    expect(copy.date).not.toBe(date);
    expect(copy.date.getTime()).toBe(date.getTime());
    expect(copy.map).not.toBe(source.map);
    expect(copy.map.get("k")).toEqual({ n: 1 });
    expect(copy.map.get("k")).not.toBe(source.map.get("k"));
    expect([...copy.set]).toEqual([1, 2]);
    expect(copy.re.flags).toBe("gi");
    expect(copy.re.source).toBe("a+");
  });

  it("preserves shared and cyclic references", () => {
    const shared = { v: 1 };
    const source: Record<string, unknown> = { one: shared, two: shared };
    source.self = source;
    const copy = deepClone(source);
    expect(copy.one).toBe(copy.two);
    expect(copy.one).not.toBe(shared);
    expect(copy.self).toBe(copy);
  });

  it("copies typed arrays by value", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const copy = deepClone(bytes);
    copy[0] = 9;
    expect(bytes[0]).toBe(1);
    expect(Array.from(copy)).toEqual([9, 2, 3]);
  });

  it("refuses functions like structuredClone does", () => {
    expect(() => deepClone({ f: () => 1 })).toThrow(TypeError);
  });
});

describe("installPolyfills", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("installs a working structuredClone when the global is missing", () => {
    const target = {} as typeof globalThis;
    installPolyfills(target);
    const date = new Date(0);
    const cloned = target.structuredClone({ date, map: new Map([[1, { x: 1 }]]) });
    expect(cloned.date).toBeInstanceOf(Date);
    expect(cloned.date).not.toBe(date);
    expect(cloned.map.get(1)).toEqual({ x: 1 });
  });

  it("leaves a native structuredClone alone", () => {
    const native = () => "native";
    const target = { structuredClone: native } as unknown as typeof globalThis;
    installPolyfills(target);
    expect(target.structuredClone).toBe(native);
  });
});

describe("rebaseCustomPack without structuredClone", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not depend on the global", () => {
    const oldBase = JSON.parse(JSON.stringify(basePackJson)) as FormPack;
    const custom = JSON.parse(JSON.stringify(oldBase)) as FormPack;
    custom.sections[0].title = "Renamed";
    const newBase = JSON.parse(JSON.stringify(oldBase)) as FormPack;
    vi.stubGlobal("structuredClone", undefined);
    const rebased = rebaseCustomPack(oldBase, custom, newBase);
    expect(rebased.sections[0].title).toBe("Renamed");
    expect(rebased).not.toBe(custom);
  });
});

describe("installPolyfills for older WebKit", () => {
  it("adds Object.hasOwn and .at() to a realm that lacks them", () => {
    const realm = {
      Object: function () {} as unknown as ObjectConstructor,
      Array: { prototype: {} },
      String: { prototype: {} },
      Uint8Array,
    } as unknown as typeof globalThis;
    installPolyfills(realm);
    expect((realm.Object as unknown as { hasOwn: (o: object, k: string) => boolean }).hasOwn({ a: 1 }, "a")).toBe(true);
    expect((realm.Object as unknown as { hasOwn: (o: object, k: string) => boolean }).hasOwn({ a: 1 }, "b")).toBe(false);
    const at = (realm.Array.prototype as unknown as { at: (i: number) => unknown }).at;
    expect(at.call([1, 2, 3], -1)).toBe(3);
    expect(at.call([1, 2, 3], 0)).toBe(1);
    expect(at.call([1, 2, 3], 5)).toBeUndefined();
    expect(at.call("abc", -2)).toBe("b");
  });
});
