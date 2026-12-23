// Fast local scan path: demux the MP4 with mp4box.js and decode every frame with
// WebCodecs, straight into the luminance grid. No seeks, no real-time playback.

import MP4Box from "mp4box";
import { drawFrameRotated, toneLuma } from "./ascii.js";

export function supportsWebCodecs() {
  return (
    typeof VideoDecoder !== "undefined" &&
    typeof EncodedVideoChunk !== "undefined" &&
    typeof VideoFrame !== "undefined"
  );
}

/**
 * Rebuild the H.264 decoder configuration record (the payload of the MP4's
 * avcC box) from the parsed track. WebCodecs wants this raw record, not the box.
 */
function getAvcDescription(file, trackId) {
  const trak = file.getTrackById(trackId);
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
  const box = entry?.avcC;
  if (!box) return null;

  const chunks = [];
  const pushU8 = (value) => chunks.push(value & 0xff);
  const pushU16 = (value) => chunks.push((value >> 8) & 0xff, value & 0xff);

  pushU8(box.configurationVersion ?? 1);
  pushU8(box.AVCProfileIndication);
  pushU8(box.profile_compatibility);
  pushU8(box.AVCLevelIndication);
  pushU8(0xfc | (box.lengthSizeMinusOne & 0x03));
  pushU8(0xe0 | (box.SPS.length & 0x1f));
  for (const sps of box.SPS) {
    pushU16(sps.length);
    for (let i = 0; i < sps.length; i += 1) pushU8(sps.nalu[i]);
  }
  pushU8(box.PPS.length);
  for (const pps of box.PPS) {
    pushU16(pps.length);
    for (let i = 0; i < pps.length; i += 1) pushU8(pps.nalu[i]);
  }
  if (box.ext) {
    for (let i = 0; i < box.ext.length; i += 1) pushU8(box.ext[i]);
  }
  return new Uint8Array(chunks);
}

/**
 * Parse the MP4 and pull every compressed video sample in one pass.
 * Extraction starts inside onReady so samples are captured as the mdat is read.
 */
function demuxMp4(arrayBuffer) {
  const file = MP4Box.createFile();
  let info = null;
  let parseError = null;
  const samples = [];

  file.onError = (message) => {
    parseError = new Error(`MP4 parse failed: ${message}`);
  };
  file.onSamples = (id, _user, chunk) => {
    if (!info || id !== info.videoTracks?.[0]?.id) return;
    for (const sample of chunk) samples.push(sample);
  };
  file.onReady = (parsedInfo) => {
    info = parsedInfo;
    const track = parsedInfo.videoTracks?.[0];
    if (!track) return;
    file.setExtractionOptions(track.id, null, { nbSamples: 1_000_000 });
    file.start();
  };

  // mp4box.js expects each appended chunk to carry its byte offset.
  arrayBuffer.fileStart = 0;
  file.appendBuffer(arrayBuffer);
  file.flush();

  if (parseError) throw parseError;
  if (!info?.videoTracks?.[0]) throw new Error("The MP4 has no video track.");

  return { file, info, samples };
}

/**
 * Decode the clip with WebCodecs and sample every presented frame.
 * Falls back to the caller's slower path when the codec or API is unavailable.
 *
 * @param {object} options
 * @param {string} options.url
 * @param {number} options.cols
 * @param {number} options.rows
 * @param {number} [options.fps]
 * @param {number} [options.rotation]  Degrees counter-clockwise (0/90/180/270).
 * @param {(progress: {frame: number, frameCount: number, luma: Uint8Array}) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 */
export async function sampleWithWebCodecs({
  url,
  cols,
  rows,
  fps = 30,
  rotation = 90,
  onProgress,
  signal,
}) {
  if (!supportsWebCodecs()) throw new Error("WebCodecs is not available.");

  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Could not fetch the clip (${response.status}).`);
  const arrayBuffer = await response.arrayBuffer();

  const { file, info, samples } = demuxMp4(arrayBuffer);
  const track = info.videoTracks[0];

  const description = getAvcDescription(file, track.id);
  if (!description) throw new Error("Unsupported codec configuration for the fast scan.");

  const frameCount = Math.max(
    1,
    track.nb_samples || Math.floor((track.duration / track.timescale) * fps + 0.05)
  );
  if (samples.length < 1) throw new Error("No video samples were found in the MP4.");

  const cellCount = cols * rows;
  const data = new Uint8Array(cellCount * frameCount);
  const grid = document.createElement("canvas");
  grid.width = cols;
  grid.height = rows;
  const ctx = grid.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Could not create the frame sampler canvas.");

  let written = 0;
  let decodeError = null;

  const writeFrame = (frame) => {
    if (decodeError) {
      frame.close();
      return;
    }
    try {
      const slot = Math.min(written, frameCount - 1);
      drawFrameRotated(ctx, frame, cols, rows, rotation);
      const pixels = ctx.getImageData(0, 0, cols, rows).data;
      const offset = slot * cellCount;
      for (let cell = 0; cell < cellCount; cell += 1) {
        const p = cell * 4;
        const luma =
          (pixels[p] * 0.2126 + pixels[p + 1] * 0.7152 + pixels[p + 2] * 0.0722) / 255;
        data[offset + cell] = Math.round(toneLuma(luma) * 255);
      }
      written += 1;
      onProgress?.({
        frame: Math.min(written - 1, frameCount - 1),
        frameCount,
        luma: data.subarray(offset, offset + cellCount),
      });
    } catch (error) {
      decodeError = error;
    } finally {
      frame.close();
    }
  };

  const decoder = new VideoDecoder({
    output: writeFrame,
    error: (error) => {
      decodeError = error;
    },
  });

  try {
    decoder.configure({
      codec: track.codec,
      codedWidth: track.video.width,
      codedHeight: track.video.height,
      description,
    });

    // Samples arrive in decode order; EncodedVideoChunks take presentation
    // timestamps so the decoder can emit frames in display order.
    for (const sample of samples) {
      if (signal?.aborted) throw new DOMException("Scan aborted", "AbortError");
      if (decodeError) throw decodeError;
      const timestamp = Math.round((sample.cts * 1_000_000) / sample.timescale);
      const duration = Math.round((sample.duration * 1_000_000) / sample.timescale);
      decoder.decode(
        new EncodedVideoChunk({
          type: sample.is_sync ? "key" : "delta",
          timestamp,
          duration,
          data: sample.data,
        })
      );
    }

    await decoder.flush();
    if (decodeError) throw decodeError;
    if (written < frameCount * 0.98) {
      throw new Error(`Fast scan decoded only ${written} of ${frameCount} frames.`);
    }
  } finally {
    if (decoder.state !== "closed") decoder.close();
    try {
      file.stop();
      file.flush();
    } catch {
      /* mp4box cleanup is best-effort */
    }
  }

  // Extremely defensive: pad any trailing slots with the last decoded frame.
  if (written < frameCount) {
    const last = data.subarray((written - 1) * cellCount, written * cellCount);
    for (let frame = written; frame < frameCount; frame += 1) {
      data.set(last, frame * cellCount);
    }
  }

  return {
    cols,
    rows,
    fps,
    frameCount,
    duration: track.duration / track.timescale,
    videoWidth: track.video.width,
    videoHeight: track.video.height,
    data,
  };
}
