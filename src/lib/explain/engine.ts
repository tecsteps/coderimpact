import { subscribeSettings } from "../cache/settings";
import { LocalAgentProvider, usesLocalAgent } from "./localAgent";
import type { ChatMessage } from "./prompt";
import { getProvider, type ExplanationProvider } from "./provider";

const local = new LocalAgentProvider();

/** The provider chosen in Settings: the online free models, or (Mac app) a local coding agent. */
function current(): ExplanationProvider {
  return usesLocalAgent() ? local : getProvider();
}

/** Follows the Settings choice, so a switch applies to the next explanation and to the status shown. */
export const explanationProvider: ExplanationProvider = {
  state: () => current().state(),
  subscribe(l: () => void) {
    const offs = [subscribeSettings(l), getProvider().subscribe(l)];
    return () => offs.forEach((off) => off());
  },
  complete: (messages: ChatMessage[], signal?: AbortSignal) => current().complete(messages, signal),
  retry: () => current().retry(),
};
