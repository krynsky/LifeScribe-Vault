/**
 * Deep clone that works where `structuredClone` does not exist (Safari < 15.4,
 * i.e. the WKWebView on macOS 11 and early macOS 12). Handles the value shapes
 * the app and its dependencies produce: primitives, plain objects, arrays,
 * Date, Map, Set, RegExp, ArrayBuffer views, and shared/cyclic references.
 *
 * Like `structuredClone`, functions are not cloneable and throw; unlike it,
 * class instances are copied as plain objects (prototype dropped).
 */
export function deepClone<T>(value: T): T {
  return cloneInner(value, new Map()) as T;
}

function cloneInner(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value === "function") {
    throw new TypeError("deepClone: functions cannot be cloned");
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const cached = seen.get(value);
  if (cached !== undefined) {
    return cached;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags);
  }
  if (value instanceof ArrayBuffer) {
    return value.slice(0);
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as unknown as { buffer: ArrayBuffer; byteOffset: number; byteLength: number };
    const buffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    const Ctor = value.constructor as new (buffer: ArrayBuffer) => unknown;
    return new Ctor(buffer);
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    seen.set(value, copy);
    value.forEach((entryValue, key) => {
      copy.set(cloneInner(key, seen), cloneInner(entryValue, seen));
    });
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    seen.set(value, copy);
    value.forEach((entry) => {
      copy.add(cloneInner(entry, seen));
    });
    return copy;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = new Array(value.length);
    seen.set(value, copy);
    for (let index = 0; index < value.length; index += 1) {
      if (index in value) {
        copy[index] = cloneInner(value[index], seen);
      }
    }
    return copy;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const key of Object.keys(value)) {
    copy[key] = cloneInner((value as Record<string, unknown>)[key], seen);
  }
  return copy;
}
