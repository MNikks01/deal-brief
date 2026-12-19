"use client";

import { useRouter } from "next/navigation";
import { useActionState, useEffect, type ReactNode } from "react";
import { box, button, input, quiet } from "@/lib/styles";
import { addNote, connect, decide, rewrite, type FormState } from "./actions";

const initial: FormState = { error: null, done: 0 };
const Field = ({ name, children }: { name: string; children: ReactNode }) => (
  <label className="flex flex-col gap-1 text-sm">
    {name}
    {children}
  </label>
);
function Submit({ pending, state, children }: { pending: boolean; state: FormState; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button disabled={pending} className={button}>
        {pending ? "Saving…" : children}
      </button>
      <p role="status" className={`text-sm ${state.error ? "text-red-700 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}>
        {state.error ?? state.message}
      </p>
    </div>
  );
}

/** Reloads the server-rendered page on an interval, so new mail shows up by itself. */
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}

export function NoteForm({ id }: { id: number }) {
  const [state, action, pending] = useActionState(addNote, initial);
  return (
    <form action={action} className={box}>
      <h2 className="text-lg font-semibold">Add call notes</h2>
      <input type="hidden" name="id" value={id} />
      <div className="flex flex-wrap items-end gap-3">
        <Field name="Title">
          <input name="title" required maxLength={200} className={`${input} w-64`} />
        </Field>
        <Field name="Date of the call">
          <input name="date" type="date" className={input} />
        </Field>
      </div>
      <Field name="Notes or transcript">
        <textarea name="body" required rows={5} maxLength={100_000} className={input} />
      </Field>
      <Submit pending={pending} state={state}>
        Add to the deal
      </Submit>
    </form>
  );
}

/** Marks a step done or a flag dismissed, or takes the mark off. */
export function Decide(p: { id: number; item: "step" | "risk"; source: string; quote: string; done: boolean; about: string }) {
  const [state, action, pending] = useActionState(decide, initial);
  const label = p.done ? "Undo" : p.item === "step" ? "Done" : "Dismiss";
  return (
    <form action={action} className="shrink-0 text-right">
      <input type="hidden" name="id" value={p.id} />
      <input type="hidden" name="item" value={p.item} />
      <input type="hidden" name="source" value={p.source} />
      <input type="hidden" name="quote" value={p.quote} />
      <input type="hidden" name="done" value={String(!p.done)} />
      <button disabled={pending} className={quiet} aria-label={`${label}: ${p.about}`}>
        {label}
      </button>
      {state.error ? (
        <p role="status" className="text-xs text-red-700 dark:text-red-400">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}

export function Rewrite({ id, updating }: { id: number; updating: boolean }) {
  const [state, action, pending] = useActionState(rewrite, initial);
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <button disabled={pending || updating} className={quiet}>
        {updating ? "Updating…" : "Rewrite the brief"}
      </button>
      <span role="status" className="ml-2 text-xs text-red-700 dark:text-red-400">
        {state.error}
      </span>
    </form>
  );
}

export function ConnectForm({ kind, name, label, help }: { kind: "gmail" | "hubspot"; name: string; label: string; help: string }) {
  const [state, action, pending] = useActionState(connect, initial);
  return (
    <form action={action} className={box}>
      <h2 className="text-lg font-semibold">{name}</h2>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">{help}</p>
      <input type="hidden" name="kind" value={kind} />
      <Field name={label}>
        <input name="secret" type="password" required minLength={10} autoComplete="off" className={input} />
      </Field>
      <Submit pending={pending} state={state}>
        Connect
      </Submit>
    </form>
  );
}
