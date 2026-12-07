import { assetUrl } from "./audio";

export async function decodeEditorWaveform(path: string): Promise<number[]> {
  const response = await fetch(assetUrl(path));
  if (!response.ok) throw new Error(`Audio could not be loaded (${response.status}).`);
  const context = new AudioContext();
  try {
    const audio = await context.decodeAudioData(await response.arrayBuffer());
    const count = Math.max(1, Math.min(100_000, Math.ceil(audio.duration * 20)));
    const peaks = new Array<number>(count).fill(0);
    for (let channel = 0; channel < audio.numberOfChannels; channel += 1) {
      const samples = audio.getChannelData(channel);
      for (let index = 0; index < count; index += 1) {
        const start = Math.floor(index * samples.length / count);
        const end = Math.floor((index + 1) * samples.length / count);
        let peak = peaks[index];
        for (let sample = start; sample < end; sample += 1) {
          peak = Math.max(peak, Math.abs(samples[sample]));
        }
        peaks[index] = peak;
      }
    }
    return peaks;
  } finally {
    await context.close();
  }
}
