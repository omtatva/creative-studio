"use client";

import { Card, CardHeader, CardTitle } from "@/components/ui/Card";
import type { VideoBucket } from "@/hooks/useVideoBuckets";
import type { AssetGroup } from "@/lib/utils/assetVersions";

const BARS: { key: Exclude<VideoBucket, "comments">; label: string; color: string }[] = [
  { key: "changes", label: "Changes", color: "var(--color-warning)" },
  { key: "review", label: "Review", color: "var(--color-primary)" },
  { key: "progress", label: "Doing", color: "var(--color-info)" },
  { key: "approved", label: "Done", color: "var(--color-success)" },
];

const BASE = 108;
const TALLEST = 84;

/** How many videos sit at each step, drawn as 3D blocks. */
export function VideoPipeline({ buckets, isLoading }: { buckets: Record<VideoBucket, AssetGroup[]>; isLoading: boolean }) {
  const counts = BARS.map((b) => buckets[b.key].length);
  const max = Math.max(1, ...counts);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Video pipeline</CardTitle>
      </CardHeader>
      <svg viewBox="0 0 220 128" width="100%" role="img" aria-label={BARS.map((b, i) => `${counts[i]} ${b.label}`).join(", ")}>
        <path d={`M6 ${BASE}L20 ${BASE - 8}H218L204 ${BASE}Z`} fill="rgb(var(--color-border))" />
        {BARS.map((b, i) => {
          const x = 18 + i * 50;
          const h = isLoading || counts[i] === 0 ? 3 : Math.max(8, Math.round((counts[i]! / max) * TALLEST));
          const y = BASE - h;
          return (
            <g key={b.key}>
              <path d={`M${x} ${y}h28v${h}h-28z`} fill={`rgb(${b.color})`} />
              <path d={`M${x} ${y}l9-6h28l-9 6z`} fill={`rgb(${b.color} / 0.55)`} />
              <path d={`M${x + 28} ${y}l9-6v${h}l-9 6z`} fill={`rgb(${b.color})`} />
              <path d={`M${x + 28} ${y}l9-6v${h}l-9 6z`} fill="rgba(0,0,0,0.25)" />
              <text x={x + 18} y={y - 9} textAnchor="middle" fontSize="11" fill="rgb(var(--color-foreground))">{isLoading ? "" : counts[i]}</text>
              <text x={x + 14} y={BASE + 15} textAnchor="middle" fontSize="11" fill="rgb(var(--color-foreground-muted))">{b.label}</text>
            </g>
          );
        })}
      </svg>
    </Card>
  );
}
