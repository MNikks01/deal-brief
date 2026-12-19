"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { apiDelete, apiPost, apiPut, Id } from "@/lib/api";

export type FormState = { error: string | null; done: number; message?: string };

const field = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === "string" ? v.trim() : "";
};

export async function addNote(prev: FormState, form: FormData): Promise<FormState> {
  const id = Id.parse(form.get("id"));
  const on = field(form, "date");
  const res = await apiPost(`/v1/deals/${id}/notes`, {
    title: field(form, "title"),
    body: field(form, "body"),
    ...(on ? { occurredAt: `${on}T12:00:00Z` } : {}),
  });
  if (!res.ok) return { ...prev, error: res.error };
  revalidatePath(`/deals/${id}`);
  return { error: null, done: prev.done + 1, message: "Added. The brief is being rewritten." };
}

export async function decide(prev: FormState, form: FormData): Promise<FormState> {
  const id = Id.parse(form.get("id"));
  const res = await apiPut(`/v1/deals/${id}/decisions`, {
    item: field(form, "item"),
    source: field(form, "source"),
    quote: form.get("quote"),
    done: field(form, "done") === "true",
  });
  revalidatePath(`/deals/${id}`);
  return res.ok ? { error: null, done: prev.done + 1 } : { ...prev, error: res.error };
}

export async function rewrite(prev: FormState, form: FormData): Promise<FormState> {
  const id = Id.parse(form.get("id"));
  const res = await apiPost(`/v1/deals/${id}/brief`, {});
  revalidatePath(`/deals/${id}`);
  return res.ok ? { error: null, done: prev.done + 1 } : { ...prev, error: res.error };
}

const Kind = z.enum(["gmail", "hubspot"]);
export async function connect(prev: FormState, form: FormData): Promise<FormState> {
  const kind = Kind.parse(form.get("kind"));
  const secret = field(form, "secret");
  const res = await apiPut(`/v1/connections/${kind}`, kind === "gmail" ? { refreshToken: secret } : { token: secret });
  if (!res.ok) return { ...prev, error: res.error };
  revalidatePath("/connections");
  return { error: null, done: prev.done + 1, message: "Connected. The first sync has started." };
}

export async function disconnect(form: FormData): Promise<void> {
  await apiDelete(`/v1/connections/${Id.parse(form.get("id"))}`);
  revalidatePath("/connections");
  redirect("/connections");
}
