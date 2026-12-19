import { z } from "zod";
import { FakeSources, type FakeMail } from "./fake.js";

// Dev and CI only: stands in for Google and HubSpot with a made-up sales team and five deals, dated from today.
const { PORT } = z.object({ PORT: z.coerce.number().default(4100) }).parse(process.env);
const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const ahead = (days: number) => ago(-days);

const fake = new FakeSources();
const MAYA = "maya@northpeak.example";
const JON = "jon@northpeak.example";
fake.mailboxes.set("demo-maya-token", MAYA).set("demo-jon-token", JON);
fake.hubspotTokens.add("demo-hubspot-token");
for (const [id, label] of [
  ["qualified", "Qualified"],
  ["demo", "Demo done"],
  ["proposal", "Proposal sent"],
  ["contract", "Contract review"],
] as const)
  fake.stages.set(id, label);
fake.owners.set("71", "Maya Lindqvist").set("72", "Jon Abara");
const people = [
  ["201", "priya.rao@harborline.example", "Priya", "Rao"],
  ["202", "daniel.costa@harborline.example", "Daniel", "Costa"],
  ["203", "helen.marsh@calderclinics.example", "Helen", "Marsh"],
  ["204", "tomas.berg@fernway.example", "Tomas", "Berg"],
  ["205", "aisha.khan@brightline.example", "Aisha", "Khan"],
  ["206", "leo.park@brightline.example", "Leo", "Park"],
  ["207", "ines.moreau@ospreyfreight.example", "Ines", "Moreau"],
] as const;
for (const [id, email, first, last] of people) fake.contacts.set(id, { email, first, last });

const deal = (
  id: string,
  name: string,
  amount: string,
  stage: string,
  d: { owner: string; age: number; inStage: number; close: number; contacts: string[] },
) =>
  fake.deals.set(id, {
    id,
    name,
    amount,
    stage,
    owner: d.owner,
    contacts: d.contacts,
    createdAt: ago(d.age),
    stageSince: ago(d.inStage),
    closeDate: ahead(d.close),
    modifiedAt: ago(1),
  });
deal("9001", "Calder Clinics: 14 sites", "126000", "contract", { owner: "71", age: 74, inStage: 38, close: 9, contacts: ["203"] });
deal("9002", "Harborline: dispatch rollout", "84000", "proposal", {
  owner: "71",
  age: 41,
  inStage: 12,
  close: 27,
  contacts: ["201", "202"],
});
deal("9003", "Brightline Schools: pilot", "52000", "demo", { owner: "72", age: 23, inStage: 8, close: 40, contacts: ["205", "206"] });
deal("9004", "Fernway Foods: two depots", "38000", "demo", { owner: "72", age: 30, inStage: 11, close: 33, contacts: ["204"] });
deal("9005", "Osprey Freight: renewal", "19500", "qualified", { owner: "72", age: 17, inStage: 17, close: -3, contacts: ["207"] });

const [priya, daniel, helen, tomas, aisha, leo] = people.map(([, email, first, last]) => `${first} ${last} <${email}>`);
const maya = `Maya Lindqvist <${MAYA}>`;
const jon = `Jon Abara <${JON}>`;
const quoted = (who: string, text: string) => `\n\nOn Mon, ${who} wrote:\n> ${text}`;
const mail = (boxes: string[], from: string, to: string, daysAgo: number, subject: string, text: string, cc?: string): FakeMail => ({
  boxes,
  from,
  to,
  subject,
  text,
  at: ago(daysAgo),
  ...(cc ? { cc } : {}),
});
fake.addMail(
  mail(
    [MAYA],
    helen!,
    maya,
    33,
    "Contract draft",
    "Hi Maya,\n\nThe draft is with our legal team. We want all 14 clinics live before the spring audit.\n\nHelen",
  ),
  mail(
    [MAYA],
    helen!,
    maya,
    19,
    "Re: Contract draft",
    "Hi Maya,\n\nOne thing you should know: my last day at Calder is the 31st, and my replacement has not been named yet. Legal review is still open on the liability clause.",
  ),
  mail(
    [MAYA],
    maya,
    helen!,
    16,
    "Re: Contract draft",
    "Hi Helen,\n\nThank you for telling me. Could you introduce me to whoever takes this over before you go?",
  ),

  mail(
    [MAYA],
    priya!,
    maya,
    20,
    "Dispatch tool: what we need",
    "Hi Maya,\n\nWe need to replace our dispatch spreadsheets in three depots before March. Our CFO, Robert Lane, signs anything over $50,000.\n\nPriya",
  ),
  mail(
    [MAYA],
    maya,
    priya!,
    14,
    "Proposal",
    "Hi Priya,\n\nThe proposal is attached: $84,000 for three depots, with onboarding included.",
    daniel,
  ),
  mail(
    [MAYA, JON],
    daniel!,
    maya,
    9,
    "Security questionnaire",
    "Hello Maya,\n\nBefore we can go further, our security team needs the SOC 2 report and the completed questionnaire. Can you send both by Friday?",
    `${priya}, ${jon}`,
  ),
  mail(
    [MAYA, JON],
    maya,
    daniel!,
    8,
    "Re: Security questionnaire",
    `Hi Daniel,\n\nI'll send the SOC 2 report and the questionnaire by ${ago(4).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}.${quoted("Daniel Costa", "Can you send both by Friday?")}`,
    `${priya}, ${jon}`,
  ),
  mail(
    [MAYA],
    priya!,
    maya,
    1.2,
    "Re: Proposal",
    "Hi Maya,\n\nRobert likes the plan, but $84,000 is over budget for this quarter. Could you share a version that starts with one depot?",
  ),

  mail(
    [JON],
    aisha!,
    jon,
    12,
    "Pilot dates",
    "Hi Jon,\n\nThe demo went down well with our heads. We would like to pilot in two schools from 11 January.",
  ),
  mail(
    [JON],
    jon,
    aisha!,
    11,
    "Re: Pilot dates",
    "Hi Aisha,\n\n11 January works. Please send the two school names and I will set up the accounts.",
    leo,
  ),
  mail(
    [JON],
    leo!,
    jon,
    2.3,
    "Re: Pilot dates",
    "Hi Jon,\n\nThe schools are Elm Park and Northgate. Our data team confirmed the student export format.",
  ),
  mail(
    [JON],
    jon,
    leo!,
    1.1,
    "Re: Pilot dates",
    "Hi Leo,\n\nPerfect, both accounts are ready. I'll send the training invite tomorrow.",
    aisha,
  ),

  mail(
    [JON],
    jon,
    tomas!,
    10,
    "Great to meet you",
    "Hi Tomas,\n\nThanks for your time today. The recording and the price list are attached.",
  ),
  mail(
    [JON],
    tomas!,
    jon,
    5.1,
    "Re: Great to meet you",
    "Hi Jon,\n\nUseful, thanks. We are also looking at Routewise, and they include driver messaging in the base price. Can you confirm whether yours is extra?",
  ),
  // Not about any deal: it must never be stored.
  mail([MAYA], "Payroll <payroll@northpeak.example>", maya, 2, "Your payslip", "Your December payslip is ready."),
);

// Mail added from here on gets ids above any an earlier run gave out, as a connected mailbox remembers where it got to.
fake.nextId = Date.now();

const app = fake.app();
// Lets a demo or the smoke test make something happen: a new email, or a close date that slips.
const Address = z.string().min(3).max(200);
app.post("/demo/mail", (req, res) => {
  const m = z.object({ from: Address, to: Address, subject: z.string(), text: z.string() }).parse(req.body);
  fake.addMail({ ...m, boxes: [MAYA, JON].filter((b) => `${m.from} ${m.to}`.includes(b)), at: new Date() });
  res.status(201).json({ ok: true });
});
app.post("/demo/slip", (req, res) => {
  const { id, days } = z.object({ id: z.string(), days: z.number().int().positive() }).parse(req.body);
  const d = fake.deals.get(id);
  if (!d) return void res.status(404).json({ error: "Not found" });
  d.closeDate = new Date(+d.closeDate + days * 86_400_000);
  d.modifiedAt = new Date();
  res.json({ closeDate: d.closeDate });
});

const server = app.listen(PORT, () => console.log(`fake Google and HubSpot on :${PORT}`));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
