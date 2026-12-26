import { Suspense } from "react";

import { TimelineWorkspace } from "@/components/timeline/TimelineWorkspace";

export default function TimelinePage() {
  return (
    <Suspense
      fallback={<div className="studio-card p-10 text-center text-sm text-slate-400">加载多轨时间轴中...</div>}
    >
      <TimelineWorkspace />
    </Suspense>
  );
}
