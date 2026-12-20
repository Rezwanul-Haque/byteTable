// `crypto.randomUUID` only exists on secure origins (https, localhost). The
// published demo has one, but `make demo-preview` opened from a phone is plain
// http on a LAN address, where the app's first use of it (opening a workspace)
// throws. `getRandomValues` works everywhere, so build a v4 UUID from it there.

type Uuid = ReturnType<Crypto["randomUUID"]>;

if (typeof crypto.randomUUID !== "function") {
  crypto.randomUUID = (): Uuid => {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    const hex = Array.from(b, (n) => n.toString(16).padStart(2, "0"));
    return [
      hex.slice(0, 4).join(""),
      hex.slice(4, 6).join(""),
      hex.slice(6, 8).join(""),
      hex.slice(8, 10).join(""),
      hex.slice(10).join(""),
    ].join("-") as Uuid;
  };
}
