import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";

export type WalletAccountKind = "game" | "external";

export function WalletAccountSelector({
  value,
  onChange,
  gameSubtitle,
  externalSubtitle,
  externalNetwork,
}: {
  value: WalletAccountKind;
  onChange: (next: WalletAccountKind) => void;
  gameSubtitle: string;
  externalSubtitle: string;
  externalNetwork?: string;
}) {
  const activeLabel = value === "game" ? "Game Balance Wallet" : "External Wallet";

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="wallet-account-trigger"
          aria-label={`Select wallet account, currently ${activeLabel}`}
        >
          <span>{activeLabel}</span>
          <ChevronDown className="h-4 w-4 shrink-0 text-[#a9e9df]" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content className="wallet-account-menu classic-panel" align="start" sideOffset={8}>
          <DropdownMenu.Label className="px-2.5 pb-1.5 pt-1 text-[10px] font-bold tracking-[0.16em] text-[#a9e9df] uppercase">
            Switch wallet account
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={value}
            onValueChange={(next) => {
              if (next === "game" || next === "external") onChange(next);
            }}
          >
            <DropdownMenu.RadioItem value="game" className="wallet-account-item">
              <div className="min-w-0 flex-1">
                <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">Game Balance Wallet</p>
                <p className="mt-0.5 truncate text-xs text-[#a9e9df]/90">
                  {gameSubtitle} · Tokens earned through finished games
                </p>
              </div>
              <DropdownMenu.ItemIndicator className="ml-2 shrink-0 text-[#8ef06a]">
                <Check className="h-4 w-4" aria-hidden="true" />
              </DropdownMenu.ItemIndicator>
            </DropdownMenu.RadioItem>

            <DropdownMenu.RadioItem value="external" className="wallet-account-item">
              <div className="min-w-0 flex-1">
                <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">External Wallet</p>
                <p className="mt-0.5 truncate text-xs text-[#a9e9df]/90">
                  {externalSubtitle} · Outside-the-game Solana ({externalNetwork ?? "wallet"})
                </p>
              </div>
              <DropdownMenu.ItemIndicator className="ml-2 shrink-0 text-[#8ef06a]">
                <Check className="h-4 w-4" aria-hidden="true" />
              </DropdownMenu.ItemIndicator>
            </DropdownMenu.RadioItem>
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
