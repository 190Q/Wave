export async function reportInitialization(
  initialize: () => Promise<string | null>,
  waitForArtwork: () => Promise<void>,
  device: () => string,
  report: (ready: boolean, detail: string) => Promise<void>,
): Promise<string | null> {
  try {
    const error = await initialize();
    if (error) throw new Error(error);
    void Promise.resolve().then(waitForArtwork).catch(() => {});
    void report(true, device()).catch(() => {});
    return null;
  } catch (error) {
    void report(false, String(error)).catch(() => {});
    return String(error);
  }
}
