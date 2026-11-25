import { ClassicSkyline } from "@/components/game/classic/classic-chrome.tsx";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";

const FALLBACK_MESSAGE = "An unexpected error occurred. Try reloading the page.";

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return FALLBACK_MESSAGE;
}

export function AppErrorComponent({ error }: ErrorComponentProps) {
  return (
    <main className="classic-screen relative grid min-h-dvh place-items-center px-4 py-10">
      <ClassicSkyline />
      <section className="classic-panel relative z-10 w-full max-w-md p-6 text-center" role="alert">
        <span className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-full bg-[#3a0602]/60 text-[#ffb4a8]" aria-hidden="true">
          <TriangleAlert className="size-6" strokeWidth={2} />
        </span>
        <p className="account-label mt-3 text-[11px]">Rave Republic</p>
        <h1 className="account-title mt-1 text-2xl">Something went wrong</h1>
        <p className="mt-2 break-words text-sm leading-relaxed text-[#d9f3ec]">
          {errorMessage(error)}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            className="classic-btn classic-btn--green"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
          <Link to="/" className="classic-btn">
            Back to floor
          </Link>
        </div>
      </section>
    </main>
  );
}
