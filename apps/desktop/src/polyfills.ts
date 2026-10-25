/**
 * Runtime gaps in older system WebViews. The macOS build renders in the
 * system WKWebView, so the app's real floor is whatever Safari ships with the
 * user's macOS (macOS 11 = Safari 14). Imported first in main.tsx so it runs
 * before any app or dependency code.
 */
import { deepClone } from "./domain/deepClone";

export function installPolyfills(target: typeof globalThis = globalThis): void {
  // Safari < 15.4 (macOS < 12.3 without a Safari update): structuredClone,
  // Object.hasOwn (react-markdown) and .at() (jsPDF's PNG decoder) are all
  // missing; the app's own code is held to ES2020 by tsconfig, dependencies are not.
  if (typeof target.structuredClone !== "function") {
    Object.defineProperty(target, "structuredClone", {
      value: deepClone,
      writable: true,
      configurable: true,
    });
  }

  const objectCtor = target.Object as { hasOwn?: unknown } | undefined;
  if (objectCtor && typeof objectCtor.hasOwn !== "function") {
    Object.defineProperty(objectCtor, "hasOwn", {
      value: (object: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(object, key),
      writable: true,
      configurable: true,
    });
  }

  const at = function at(this: ArrayLike<unknown> | string, index: number): unknown {
    const length = this.length;
    const relative = Math.trunc(Number(index)) || 0;
    const position = relative < 0 ? length + relative : relative;
    return position < 0 || position >= length ? undefined : this[position];
  };
  const protos: object[] = [target.Array?.prototype, target.String?.prototype].filter(Boolean);
  if (target.Uint8Array) protos.push(Object.getPrototypeOf(target.Uint8Array.prototype) as object);
  for (const proto of protos) {
    if (typeof (proto as { at?: unknown }).at !== "function") {
      Object.defineProperty(proto, "at", { value: at, writable: true, configurable: true });
    }
  }
}

installPolyfills();
