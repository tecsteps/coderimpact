import { useState } from "react";
import { Dialog as D } from "radix-ui";
import { Files } from "lucide-react";
import { IS_NATIVE } from "@/lib/native";
import { Button } from "../ui/button";

export type ClashChoice = "keep" | "replace" | "skip";

export interface Clash {
  name: string;
  isDir: boolean;
  /** Where it goes, as shown. */
  where: string;
  canReplace: boolean;
  /** Further clashes after this one. */
  more: number;
  answer: (a: { choice: ClashChoice; all: boolean } | null) => void;
}

/** A pasted, moved or dropped item has the name of one that is there already. Nothing is changed until every clash is answered. */
export function TransferDialog({ clash }: Readonly<{ clash: Clash }>) {
  const [all, setAll] = useState(false);
  const answer = (choice: ClashChoice) => clash.answer({ choice, all });
  return (
    <D.Root open onOpenChange={(o) => !o && clash.answer(null)}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-[70] bg-black/45" />
        <D.Content
          onCloseAutoFocus={(e) => e.preventDefault()}
          className="fixed top-1/2 left-1/2 z-[71] flex w-[min(480px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-xl border border-border bg-surface p-5 text-foreground shadow-pop outline-none"
        >
          <div className="flex items-start gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <Files className="size-5" strokeWidth={1.75} />
            </span>
            <div className="flex min-w-0 flex-col gap-1">
              <D.Title className="text-[15px] font-semibold break-words">
                “{clash.name}” already exists in {clash.where}
              </D.Title>
              <D.Description className="text-[13px] text-muted-foreground">
                {clash.canReplace
                  ? `Replace ${clash.isDir ? "the whole folder" : "it"}, or keep both under different names? ${IS_NATIVE ? "The replaced item goes to the Trash." : "A replaced item cannot be brought back."}`
                  : "It holds the item you are pasting, so it cannot be replaced. Keep both under different names?"}
              </D.Description>
            </div>
          </div>
          {clash.more ? (
            <label className="flex cursor-pointer items-center gap-2 text-[13px]">
              <input type="checkbox" className="accent-[var(--accent)]" checked={all} onChange={(e) => setAll(e.target.checked)} />
              Do the same for {clash.more === 1 ? "the other name that exists" : `the ${clash.more} other names that exist`}
            </label>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => clash.answer(null)}>
              Cancel
            </Button>
            <Button variant="outline" onClick={() => answer("skip")}>
              Skip
            </Button>
            <Button variant="outline" disabled={!clash.canReplace} onClick={() => answer("replace")}>
              Replace
            </Button>
            <Button autoFocus onClick={() => answer("keep")}>
              Keep both
            </Button>
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
