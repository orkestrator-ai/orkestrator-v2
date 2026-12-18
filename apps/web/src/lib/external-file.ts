/** Matches the backend's MAX_WRITE_FILE_BYTES before reading the browser file. */
export const MAX_EXTERNAL_FILE_BYTES = 8 * 1024 * 1024;

export function encodeBytesAsBase64(bytes: Uint8Array): string {
  const chunkSize = 32 * 1024;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}
