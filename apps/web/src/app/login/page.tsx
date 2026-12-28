import { Suspense } from "react";

import { LoginPageView } from "@/components/auth/LoginPageView";

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-dvh bg-[#0e0f12]" />}>
      <LoginPageView />
    </Suspense>
  );
}
