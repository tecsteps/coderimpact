import { IS_NATIVE, nativeCall } from "../native";
import { EXPLAIN_ENGINES, getSettings, subscribeSettings } from "../cache/settings";
import type { ChatMessage } from "./prompt";
import { ProviderError, type ExplanationProvider, type ProviderState } from "./provider";

/** The project folder the agent runs in (the Mac app's open local folder); empty for GitHub repositories. */
let agentRoot = "";
export function setAgentRoot(root: string) {
  agentRoot = root;
}

/**
 * Explanations from a local coding agent (Claude Code, Codex, Gemini CLI or a
 * custom command), run by the Mac app in the project folder with read-only
 * tools. The prompt is the same as for the online models.
 */
export class LocalAgentProvider implements ExplanationProvider {
  private cached: { for: object; state: ProviderState } | null = null;

  /** The same object while the settings do not change (React compares snapshots by identity). */
  state(): ProviderState {
    const s = getSettings();
    if (this.cached?.for !== s) this.cached = { for: s, state: this.compute() };
    return this.cached.state;
  }

  private compute(): ProviderState {
    const s = getSettings();
    if (s.explainEngine === "custom" && !s.explainCommand.trim()) {
      return { state: "unavailable", reason: "Set the command for the custom agent in Settings.", retryable: false };
    }
    return { state: "ready", models: [this.label()] };
  }

  subscribe(l: () => void) {
    return subscribeSettings(l);
  }

  retry() {}

  private label(): string {
    const s = getSettings();
    const name = EXPLAIN_ENGINES.find((e) => e.id === s.explainEngine)?.label ?? s.explainEngine;
    return s.explainModel ? `${name} (${s.explainModel})` : name;
  }

  async complete(messages: ChatMessage[], signal?: AbortSignal): Promise<{ text: string; model: string }> {
    const s = getSettings();
    const prompt = [
      ...messages.map((m) => (m.role === "system" ? m.content : `${m.role === "user" ? "" : "Assistant: "}${m.content}`)),
      "Answer only with the explanation in the format asked for above. Do not change any files.",
    ].join("\n\n");
    const run = nativeCall<string>("agentRun", { root: agentRoot, agent: s.explainEngine, model: s.explainModel, command: s.explainCommand, prompt });
    // Cancel: the answer is dropped (the agent finishes on its own, within its time limit).
    const aborted = new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
    try {
      const text = await Promise.race([run, aborted]);
      return { text, model: this.label() };
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new ProviderError(e instanceof Error ? e.message : String(e), true);
    }
  }
}

export const usesLocalAgent = () => IS_NATIVE && getSettings().explainEngine !== "online";
