import { Suspense } from "react";

import { ScriptStudioWorkspace } from "@/components/script/ScriptStudioWorkspace";

export default function ScriptPage() {
  return (
    <Suspense
      fallback={<div className="studio-card p-10 text-center text-sm text-slate-400">加载剧本工作台中...</div>}
    >
      <ScriptStudioWorkspace />
    </Suspense>
  );
}
