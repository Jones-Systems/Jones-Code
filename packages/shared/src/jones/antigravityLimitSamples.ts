import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

export interface AntigravityLimitSample {
  readonly window: ServerProviderUsageWindow;
  readonly checkedAt: string;
  readonly sourceKey: string;
}

const bucketKey = (window: ServerProviderUsageWindow) => `${window.kind}:${window.id}`;

export function mergeAntigravityLimitSamples(
  left: Iterable<AntigravityLimitSample>,
  right: Iterable<AntigravityLimitSample>,
): ReadonlyMap<string, AntigravityLimitSample> {
  const samples = new Map<string, AntigravityLimitSample>();
  for (const batch of [left, right]) {
    for (const sample of batch) {
      const key = bucketKey(sample.window);
      const previous = samples.get(key);
      const byTime = previous ? Date.parse(sample.checkedAt) - Date.parse(previous.checkedAt) : 0;
      if (!previous || byTime > 0 || (byTime === 0 && sample.sourceKey < previous.sourceKey)) {
        samples.set(key, sample);
      }
    }
  }
  return new Map([...samples].sort(([left], [right]) => left.localeCompare(right)));
}

export function antigravityBucketCheckedAt(
  samples: ReadonlyMap<string, AntigravityLimitSample> | undefined,
  window: ServerProviderUsageWindow,
) {
  return samples?.get(bucketKey(window))?.checkedAt;
}
