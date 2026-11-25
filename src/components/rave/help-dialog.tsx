import * as Dialog from "@radix-ui/react-dialog";
import { Link } from "@tanstack/react-router";
import { ArrowRight, HelpCircle } from "lucide-react";
import { useState } from "react";

/** Non-interrupting quick reference modal with direct link to the full Help Centre. */
export function HelpDialog({
  triggerClassName = "classic-topbar-link",
  label = "Rules",
}: {
  triggerClassName?: string;
  label?: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className={`${triggerClassName} gap-1.5 uppercase`}
          aria-label="Quick help and Help Centre"
        >
          <HelpCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{label}</span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="classic-dialog-overlay" />
        <Dialog.Content className="classic-dialog-content classic-panel max-w-lg p-5 sm:p-6">
          <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/30 pb-3">
            <Dialog.Title className="account-title text-2xl">Quick guide</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="classic-btn classic-btn--tiny">
                Close
              </button>
            </Dialog.Close>
          </div>

          <div className="mt-4 space-y-4 text-sm leading-relaxed text-[#d9f3ec]">
            <ol className="list-decimal space-y-1.5 pl-5 text-xs sm:text-sm">
              <li>Play unlimited free Demo tables anytime, or join an Account room to compete.</li>
              <li>Start with $1,500 MM in table cash. Roll dice, buy properties, auction, and build evenly.</li>
              <li>Doubles roll again (3 doubles = Jail); active turn choices use a 90-second clock.</li>
              <li>Allowlisted SPL payouts from finished matches credit directly to your Game Balance Wallet.</li>
            </ol>

            <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3">
              <div className="min-w-0">
                <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                  Need detailed tutorials?
                </p>
                <p className="text-xs text-[#a9e9df]/85">
                  Interactive board, wallet, and account walkthroughs.
                </p>
              </div>
              <Link
                to="/help"
                onClick={() => setOpen(false)}
                className="classic-btn classic-btn--green classic-btn--tiny gap-1.5"
              >
                <span>Help Centre</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
