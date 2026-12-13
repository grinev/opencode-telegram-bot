import { parentPort, workerData } from "node:worker_threads";
import { Mp3Encoder } from "@breezystack/lamejs";

const PCM_SUBFORMAT = "0100000000001000800000aa00389b71";
const SAMPLES_PER_BLOCK = 1152;

function readPcm16(wav: Buffer) {
  const invalid = new Error("TTS API returned audio that is not a PCM16 WAV");
  if (
    wav.length < 12 ||
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.toString("latin1", 8, 12) !== "WAVE"
  ) {
    throw invalid;
  }

  const riffEnd = 8 + wav.readUInt32LE(4);
  if (riffEnd < 12 || riffEnd > wav.length) {
    throw invalid;
  }

  let format: Buffer | undefined;
  let samples: Buffer | undefined;
  for (let offset = 12; offset < riffEnd;) {
    const start = offset + 8;
    if (start > riffEnd) {
      throw invalid;
    }
    const size = wav.readUInt32LE(offset + 4);
    const end = start + size;
    const next = end + (size % 2);
    if (next > riffEnd) {
      throw invalid;
    }

    const id = wav.toString("latin1", offset, offset + 4);
    if (id === "fmt ") {
      if (format || size < 16) {
        throw invalid;
      }
      format = wav.subarray(start, end);
    } else if (id === "data") {
      if (!format || samples || size === 0) {
        throw invalid;
      }
      samples = wav.subarray(start, end);
    }
    offset = next;
  }

  if (!format || !samples) {
    throw invalid;
  }

  const tag = format.readUInt16LE(0);
  const channels = format.readUInt16LE(2);
  const sampleRate = format.readUInt32LE(4);
  const frameSize = channels * 2;
  const isExtensiblePcm =
    tag === 0xfffe &&
    format.length >= 40 &&
    format.readUInt16LE(16) >= 22 &&
    18 + format.readUInt16LE(16) <= format.length &&
    format.readUInt16LE(18) === 16 &&
    format.toString("hex", 24, 40) === PCM_SUBFORMAT;
  if (
    (tag !== 1 && !isExtensiblePcm) ||
    (channels !== 1 && channels !== 2) ||
    sampleRate < 8000 ||
    sampleRate > 192000 ||
    format.readUInt32LE(8) !== sampleRate * frameSize ||
    format.readUInt16LE(12) !== frameSize ||
    format.readUInt16LE(14) !== 16 ||
    samples.length % frameSize !== 0
  ) {
    throw invalid;
  }

  return { channels, sampleRate, frameSize, samples };
}

function wavToMp3(wav: Buffer): Buffer {
  const { channels, sampleRate, frameSize, samples } = readPcm16(wav);
  const encoder = new Mp3Encoder(channels, sampleRate, 64);
  const chunks: Uint8Array[] = [];
  const left = new Int16Array(SAMPLES_PER_BLOCK);
  const right = channels === 2 ? new Int16Array(SAMPLES_PER_BLOCK) : undefined;
  for (let offset = 0; offset < samples.length;) {
    const count = Math.min(SAMPLES_PER_BLOCK, (samples.length - offset) / frameSize);
    for (let i = 0; i < count; i++) {
      left[i] = samples.readInt16LE(offset);
      if (right) {
        right[i] = samples.readInt16LE(offset + 2);
      }
      offset += frameSize;
    }
    chunks.push(encoder.encodeBuffer(left.subarray(0, count), right?.subarray(0, count)));
  }
  chunks.push(encoder.flush());
  // lamejs returns Int8Array chunks despite its type declarations.
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
  );
}

if (parentPort) {
  const wav: Uint8Array = workerData;
  const mp3 = wavToMp3(Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength));
  parentPort.postMessage(mp3);
}
