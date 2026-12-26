import { Suspense } from "react";

import { InfiniteCanvasWorkspace } from "@/components/canvas/InfiniteCanvasWorkspace";

export default function CanvasPage() {
  return (
    <Suspense
      fallback={<div className="studio-card p-10 text-center text-sm text-slate-400">加载无限画布中...</div>}
    >
      <InfiniteCanvasWorkspace />
    </Suspense>
  );
}
