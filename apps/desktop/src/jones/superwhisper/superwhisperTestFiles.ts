/**
 * A WAV of the given length at 100 bytes a second, which keeps long recordings small. A live one
 * still has the empty sizes that Superwhisper fills in when the recording stops.
 */
export function wav(seconds: number, live = false): Buffer {
  const audio = Math.round(seconds * 100);
  const bytes = Buffer.alloc(44 + audio);
  bytes.write("RIFF", 0, "latin1");
  bytes.writeUInt32LE(live ? 0 : 36 + audio, 4);
  bytes.write("WAVEfmt ", 8, "latin1");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt32LE(100, 28);
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(live ? 0 : audio, 40);
  return bytes;
}
