import { useSyncExternalStore } from "react";
import type { ProviderState } from "@/lib/explain/provider";
import { explanationProvider as p } from "@/lib/explain/engine";

export function useProviderState(): ProviderState {
  return useSyncExternalStore(
    (cb) => p.subscribe(cb),
    () => p.state(),
    () => p.state(),
  );
}
