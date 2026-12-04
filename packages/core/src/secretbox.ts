// SPDX-License-Identifier: AGPL-3.0-or-later
import { b64decode, b64encode } from "./ids";

/** AES-256-GCM sealing for secrets at rest. Key is derived from an arbitrary secret string with SHA-256. */
export class SecretBox {
  #key: Promise<CryptoKey>;
  constructor(secret: string) {
    if (!secret || secret.length < 16) throw new Error("ENCRYPTION_KEY must be at least 16 characters");
    this.#key = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(`cronlatch-secretbox:${secret}`))
      .then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
  }
  async seal(plaintext: string, context: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) },
      await this.#key,
      new TextEncoder().encode(plaintext),
    );
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv);
    out.set(new Uint8Array(ct), 12);
    return `v1.${b64encode(out)}`;
  }
  async open(sealed: string, context: string): Promise<string> {
    if (!sealed.startsWith("v1.")) throw new Error("unknown sealed format");
    const raw = b64decode(sealed.slice(3));
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: raw.slice(0, 12), additionalData: new TextEncoder().encode(context) },
      await this.#key,
      raw.slice(12),
    );
    return new TextDecoder().decode(pt);
  }
  async sealJson(v: unknown, context: string): Promise<string> { return this.seal(JSON.stringify(v), context); }
  async openJson<T>(sealed: string, context: string): Promise<T> { return JSON.parse(await this.open(sealed, context)) as T; }
}
