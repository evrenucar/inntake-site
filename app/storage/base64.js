// Keep atob's validation and padding rules. Uint8Array.from(string, map)
// builds an intermediate array of one JS value per byte on large attachments.
export function base64Bytes(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
