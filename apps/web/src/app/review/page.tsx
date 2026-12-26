import { Suspense } from "react";

import { ReviewWorkspace } from "@/components/review/ReviewWorkspace";

export default function ReviewPage() {
  return (
    <Suspense
      fallback={<div className="studio-card p-10 text-center text-sm text-slate-400">加载三审三校工作台中...</div>}
    >
      <ReviewWorkspace />
    </Suspense>
  );
}
