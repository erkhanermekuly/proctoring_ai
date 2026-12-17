function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 hex digest of a Blob or ArrayBuffer using Web Crypto. */
export async function sha256Hex(data: Blob | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes =
    data instanceof Blob ? await data.arrayBuffer() : data instanceof Uint8Array ? data : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(digest);
}
