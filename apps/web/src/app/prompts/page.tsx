import { Suspense } from "react";

import { PromptSkillCenterWorkspace } from "@/components/prompts/PromptSkillCenterWorkspace";

export default function PromptsPage() {
  return (
    <Suspense fallback={<div className="p-6 text-xs text-zinc-500">加载提示词与 Skill 中心...</div>}>
      <PromptSkillCenterWorkspace />
    </Suspense>
  );
}
