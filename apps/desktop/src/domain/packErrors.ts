/**
 * A deliberate, user-explainable refusal to open a vault's form (too new,
 * invalid, incompatible). Anything else thrown while resolving the pack is a
 * bug or an environment gap and must not be presented as "needs a newer app".
 */
export class PackBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackBlockedError";
  }
}
