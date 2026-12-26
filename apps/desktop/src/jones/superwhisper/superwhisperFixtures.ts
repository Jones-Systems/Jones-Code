/** What `meta.json` holds from the first audio write until the transcript is ready. */
export const EARLY_META = {
  rawResult: "",
  result: "",
  duration: 0,
  processingTime: 0,
  segments: [],
};

/**
 * A WAV of the given length at 100 bytes a second, which keeps long recordings small. Superwhisper
 * updates the sizes in the header at every write; an open one still has them empty.
 */
export function wav(seconds: number, open = false): Buffer {
  const audio = Math.round(seconds * 100);
  const bytes = Buffer.alloc(44 + audio);
  bytes.write("RIFF", 0, "latin1");
  bytes.writeUInt32LE(open ? 0 : 36 + audio, 4);
  bytes.write("WAVEfmt ", 8, "latin1");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt32LE(100, 28);
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(open ? 0 : audio, 40);
  return bytes;
}
