/**
 * G.711 mu-law, as a phone line carries it: 8 kHz, one byte a sample. Shared
 * by the talk page (in the browser) and its check in node, so the browser
 * sends exactly what Twilio would.
 */

const BIAS = 0x84;
const CLIP = 32635;

/** One 16-bit sample to one mu-law byte. */
export function encodeSample(sample) {
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; exponent -= 1, mask >>= 1);
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** One mu-law byte to one 16-bit sample. */
export function decodeSample(byte) {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const s = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return sign ? -s : s;
}

/** Floats in -1..1 to mu-law bytes. */
export function encodeFloats(floats) {
  const out = new Uint8Array(floats.length);
  for (let i = 0; i < floats.length; i += 1) out[i] = encodeSample(floats[i] * 32767);
  return out;
}

/** Mu-law bytes to floats in -1..1. */
export function decodeBytes(bytes) {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[i] = decodeSample(bytes[i]) / 32768;
  return out;
}

export function bytesToBase64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
  return btoa(text);
}

export function base64ToBytes(base64) {
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i);
  return out;
}
