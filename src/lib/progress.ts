import { formatTotalDuration } from "./format";

export function remainingLabel({ done, total, startedAt }: { done: number; total: number; startedAt: number }): string {
  if (done <= 0 || done >= total || startedAt <= 0) return "";
  const elapsed = Date.now() - startedAt;
  if (elapsed < 5_000) return "";
  const left = (elapsed / done) * (total - done);
  if (left < 45_000) return "Less than a minute left.";
  const perMinute = done / (elapsed / 60_000);
  const rate = perMinute >= 1 ? `, about ${Math.round(perMinute)} a minute` : "";
  return `About ${formatTotalDuration(left)} left${rate}.`;
}
